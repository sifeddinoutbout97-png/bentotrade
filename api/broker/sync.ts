/**
 * BentoTrade V6 - Direct Prop Firm & MT5 Ledger Ingestion Gateway
 * Endpoint: /api/broker/sync
 * Self-contained ESM handler with Bearer JWT auth, deduplicated SHA-256 trade upsert,
 * input validation, origin allowlist CORS, and sliding-window rate limiting.
 */

import { createClient, SupabaseClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 30;
const MAX_TRADES_PER_SYNC = 500;
const rateLimitStore = new Map<string, number[]>();

export interface StandardTradeRecord {
  user_id: string;
  ticker: string;
  asset_class: string;
  market_type: string;
  direction: 'long' | 'short';
  entry_price: number;
  exit_price: number;
  position_size: number;
  pnl: number;
  fees: number;
  trade_date: string;
  outcome: 'win' | 'loss' | 'breakeven';
  status: 'win' | 'loss' | 'breakeven';
  notes: string;
  tags: string[];
  external_id: string;
  created_at?: string;
}

function getAllowedOrigins(): string[] {
  const configured = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  const defaults = [
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://localhost:5173',
    'http://127.0.0.1:5173',
  ];

  if (process.env.APP_URL) defaults.push(process.env.APP_URL.trim());
  if (process.env.VERCEL_URL) defaults.push(`https://${process.env.VERCEL_URL.trim()}`);

  return Array.from(new Set([...configured, ...defaults]));
}

function applySecurityHeaders(req: any, res: any): void {
  const origin = req.headers?.origin;
  const allowedOrigins = getAllowedOrigins();

  if (origin && allowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }

  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
}

function checkRateLimit(key: string, res: any): boolean {
  const now = Date.now();
  const timestamps = (rateLimitStore.get(key) || []).filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);
  const remaining = Math.max(0, RATE_LIMIT_MAX_REQUESTS - timestamps.length - 1);

  res.setHeader('X-RateLimit-Limit', String(RATE_LIMIT_MAX_REQUESTS));
  res.setHeader('X-RateLimit-Remaining', String(remaining));
  res.setHeader('X-RateLimit-Reset', String(Math.ceil((now + RATE_LIMIT_WINDOW_MS) / 1000)));

  if (timestamps.length >= RATE_LIMIT_MAX_REQUESTS) {
    rateLimitStore.set(key, timestamps);
    return false;
  }

  timestamps.push(now);
  rateLimitStore.set(key, timestamps);
  return true;
}

function sanitizeInputText(input: unknown, maxLength = 300): string {
  if (input === null || input === undefined) return '';
  return String(input)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/<[^>]*>/g, '')
    .trim()
    .slice(0, maxLength);
}

function normalizeServerName(server: string): string {
  const clean = sanitizeInputText(server, 100);
  if (!clean) return 'FundedNext-Server 3';
  const match = clean.match(/^FundedNext-Server\s*(\d+)$/i);
  if (match) {
    return `FundedNext-Server ${match[1]}`;
  }
  return clean;
}

function detectMarketType(ticker: string): string {
  const t = ticker.toUpperCase();
  if (
    t.includes('USD') ||
    t.includes('EUR') ||
    t.includes('GBP') ||
    t.includes('JPY') ||
    t.includes('AUD') ||
    t.includes('NZD') ||
    t.includes('CAD') ||
    t.includes('CHF')
  ) {
    return 'forex';
  }
  if (t.includes('BTC') || t.includes('ETH') || t.includes('SOL') || t.includes('CRYPTO')) {
    return 'crypto';
  }
  if (
    t.includes('NAS') ||
    t.includes('US30') ||
    t.includes('US500') ||
    t.includes('SPX') ||
    t.includes('NDX') ||
    t.includes('NQ') ||
    t.includes('ES') ||
    t.includes('YM') ||
    t.includes('MNQ') ||
    t.includes('MES')
  ) {
    return 'futures';
  }
  if (t.includes('XAU') || t.includes('GOLD') || t.includes('OIL') || t.includes('WTI') || t.includes('CL') || t.includes('GC')) {
    return 'futures';
  }
  return 'forex';
}

function parseSafeNumber(raw: unknown, fallback = 0): number {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : fallback;
  if (raw === null || raw === undefined) return fallback;
  let str = String(raw).trim();
  if (!str) return fallback;

  let isNegative = false;
  if (str.startsWith('(') && str.endsWith(')')) {
    isNegative = true;
    str = str.slice(1, -1).trim();
  }
  if (str.includes('-')) isNegative = true;

  let cleaned = str.replace(/[\u00A0\s]+/g, '').replace(/[^0-9.,]/g, '');
  if (!cleaned) return fallback;

  const hasComma = cleaned.includes(',');
  const hasDot = cleaned.includes('.');
  if (hasComma && hasDot) {
    if (cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.')) {
      cleaned = cleaned.replace(/\./g, '').replace(',', '.');
    } else {
      cleaned = cleaned.replace(/,/g, '');
    }
  } else if (hasComma) {
    const parts = cleaned.split(',');
    if (parts.length > 2) {
      cleaned = cleaned.replace(/,/g, '');
    } else if (parts[1].length !== 3 || parts[0] === '0') {
      cleaned = `${parts[0]}.${parts[1]}`;
    } else {
      cleaned = `${parts[0]}${parts[1]}`;
    }
  } else if (hasDot) {
    const parts = cleaned.split('.');
    if (parts.length > 2) cleaned = cleaned.replace(/\./g, '');
  }

  const num = Number.parseFloat(cleaned);
  if (!Number.isFinite(num)) return fallback;
  return isNegative ? -Math.abs(num) : num;
}

function computeExternalId(params: {
  userId: string;
  ticker: string;
  tradeDate: string;
  direction: string;
  entryPrice: number;
  exitPrice: number;
  positionSize: number;
  pnl: number;
  rawId?: string;
}): string {
  const canonical = [
    params.userId,
    params.ticker,
    params.tradeDate,
    params.direction,
    params.entryPrice.toFixed(5),
    params.exitPrice.toFixed(5),
    params.positionSize.toFixed(4),
    params.pnl.toFixed(2),
    params.rawId || '',
  ].join('|');

  return `bt_${crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 24)}`;
}

function getSupabaseConfig(): { url: string; serviceKey: string; anonKey: string } | null {
  const url = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const anonKey = (process.env.SUPABASE_ANON_KEY || '').trim();

  if (!url || (!serviceKey && !anonKey)) {
    return null;
  }
  return { url, serviceKey, anonKey };
}

export default async function handler(req: any, res: any) {
  try {
    applySecurityHeaders(req, res);

    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }

    if (req.method !== 'GET' && req.method !== 'POST') {
      return res.status(405).json({ success: false, error: 'Method Not Allowed' });
    }

    const authHeader = req.headers?.authorization || req.headers?.Authorization || '';
    const token = typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : '';

    if (!token) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: Bearer session token is required.',
      });
    }

    const config = getSupabaseConfig();
    if (!config) {
      return res.status(503).json({
        success: false,
        error: 'Server Supabase configuration is missing.',
      });
    }

    const authClient: SupabaseClient = createClient(config.url, config.serviceKey || config.anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data: authData, error: authError } = await authClient.auth.getUser(token);
    if (authError || !authData?.user) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: Invalid or expired session token.',
      });
    }

    const verifiedUserId = authData.user.id;
    const rateKey = `sync:${verifiedUserId}`;
    if (!checkRateLimit(rateKey, res)) {
      return res.status(429).json({
        success: false,
        error: 'Too many sync requests. Please wait before retrying.',
      });
    }

    const dbClient: SupabaseClient = config.serviceKey
      ? authClient
      : createClient(config.url, config.anonKey, {
          auth: { persistSession: false, autoRefreshToken: false },
          global: { headers: { Authorization: `Bearer ${token}` } },
        });

    let body: Record<string, any> = {};
    if (req.method === 'POST') {
      if (typeof req.body === 'string') {
        try {
          body = JSON.parse(req.body);
        } catch {
          return res.status(400).json({ success: false, error: 'Malformed JSON request body.' });
        }
      } else {
        body = req.body || {};
      }
    } else {
      body = req.query || {};
    }

    if (body.userId && String(body.userId) !== verifiedUserId) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: userId does not match authenticated session.',
      });
    }

    const server = normalizeServerName(body.server || 'FundedNext-Server 3');
    const startingBalanceRaw = body.startingBalance !== undefined ? Number(body.startingBalance) : 50000;
    const startingBalance =
      Number.isFinite(startingBalanceRaw) && startingBalanceRaw > 0 && startingBalanceRaw <= 100_000_000
        ? Math.round(startingBalanceRaw * 100) / 100
        : 50000;

    const incomingTrades = Array.isArray(body.trades) ? body.trades : [];
    if (incomingTrades.length > MAX_TRADES_PER_SYNC) {
      return res.status(400).json({
        success: false,
        error: `Batch limit exceeded: maximum ${MAX_TRADES_PER_SYNC} trades per sync request.`,
      });
    }

    const now = new Date();
    const fallbackDateStr = now.toISOString().split('T')[0];
    const dedupMap = new Map<string, StandardTradeRecord>();

    for (const rawTrade of incomingTrades) {
      if (!rawTrade || typeof rawTrade !== 'object') continue;

      // Filter MT5 balance/credit & opening-only legs if raw deals are forwarded
      const dealType = String(rawTrade.type || '').toUpperCase();
      const dealEntry = String(rawTrade.entry || '').toUpperCase();
      if (
        dealType === 'DEAL_TYPE_BALANCE' ||
        dealType === 'DEAL_TYPE_CREDIT' ||
        dealType === 'DEAL_TYPE_COMMISSION' ||
        dealEntry === 'DEAL_ENTRY_IN'
      ) {
        continue;
      }

      const rawSymbol = sanitizeInputText(rawTrade.ticker || rawTrade.symbol || 'EURUSD', 32)
        .toUpperCase()
        .replace(/[^A-Z0-9._-]/g, '');
      if (!rawSymbol) continue;

      const sideStr = sanitizeInputText(rawTrade.direction || rawTrade.side || rawTrade.type || 'long', 24).toLowerCase();
      const direction: 'long' | 'short' =
        sideStr.includes('sell') || sideStr.includes('short') ? 'short' : 'long';

      const entryPrice = Math.max(0.00001, parseSafeNumber(rawTrade.entry_price ?? rawTrade.entryPrice ?? rawTrade.open_price ?? rawTrade.openPrice, 1));
      const exitPrice = Math.max(0.00001, parseSafeNumber(rawTrade.exit_price ?? rawTrade.exitPrice ?? rawTrade.close_price ?? rawTrade.closePrice, entryPrice));
      const positionSize = Math.max(0.0001, Math.abs(parseSafeNumber(rawTrade.position_size ?? rawTrade.positionSize ?? rawTrade.lots ?? rawTrade.volume ?? rawTrade.qty, 1)));

      const commission = Math.abs(parseSafeNumber(rawTrade.commission ?? rawTrade.fees ?? rawTrade.fee, 0));
      const swap = parseSafeNumber(rawTrade.swap, 0);
      const totalFees = Math.round((commission + Math.abs(swap)) * 100) / 100;

      // Use explicit net pnl if provided, else profit + swap - commission
      const rawProfit = rawTrade.pnl ?? rawTrade.net_pnl;
      const computedPnl =
        rawProfit !== undefined
          ? parseSafeNumber(rawProfit, 0)
          : parseSafeNumber(rawTrade.profit, 0) + swap - commission;
      const pnl = Math.round(computedPnl * 100) / 100;

      const status: 'win' | 'loss' | 'breakeven' = pnl > 0 ? 'win' : pnl < 0 ? 'loss' : 'breakeven';
      const rawDate = sanitizeInputText(rawTrade.trade_date || rawTrade.tradeDate || rawTrade.time || fallbackDateStr, 40);
      const tradeDate = rawDate.includes('T') ? rawDate.split('T')[0] : rawDate.split(' ')[0] || fallbackDateStr;

      const rawExternalId = sanitizeInputText(rawTrade.external_id || rawTrade.externalId || rawTrade.dealId || rawTrade.ticket || '', 64);
      const externalId = rawExternalId || computeExternalId({
        userId: verifiedUserId,
        ticker: rawSymbol,
        tradeDate,
        direction,
        entryPrice,
        exitPrice,
        positionSize,
        pnl,
      });

      const marketType = detectMarketType(rawSymbol);
      const sanitizedTags = Array.isArray(rawTrade.tags)
        ? rawTrade.tags.slice(0, 10).map((tag: unknown) => sanitizeInputText(tag, 40)).filter(Boolean)
        : ['#MT5_Direct', '#Prop_Ledger', server];

      const notes =
        sanitizeInputText(rawTrade.notes, 400) ||
        `Direct MT5 Sync: ${rawSymbol} ${direction.toUpperCase()} ${positionSize} Lot(s) on ${server}.`;

      if (!dedupMap.has(externalId)) {
        dedupMap.set(externalId, {
          user_id: verifiedUserId,
          ticker: rawSymbol,
          asset_class: marketType,
          market_type: marketType,
          direction,
          entry_price: entryPrice,
          exit_price: exitPrice,
          position_size: positionSize,
          pnl,
          fees: totalFees,
          trade_date: tradeDate,
          outcome: status,
          status,
          notes,
          tags: sanitizedTags,
          external_id: externalId,
          created_at: now.toISOString(),
        });
      }
    }

    const normalizedTrades = Array.from(dedupMap.values());

    if (normalizedTrades.length > 0) {
      const { error: upsertErr } = await dbClient
        .from('trades')
        .upsert(normalizedTrades, { onConflict: 'user_id,external_id', ignoreDuplicates: true });

      if (upsertErr) {
        // Fallback if unique index hasn't been applied yet: filter out existing external_id records
        const extIds = normalizedTrades.map((t) => t.external_id);
        const { data: existing } = await dbClient
          .from('trades')
          .select('external_id')
          .eq('user_id', verifiedUserId)
          .in('external_id', extIds);

        const existingSet = new Set((existing || []).map((r: any) => r.external_id).filter(Boolean));
        const freshRows = normalizedTrades.filter((t) => !existingSet.has(t.external_id));
        if (freshRows.length > 0) {
          await dbClient.from('trades').insert(freshRows);
        }
      }
    }

    let allUserTrades: any[] = [];
    let totalNetPnl = Math.round(normalizedTrades.reduce((sum, t) => sum + t.pnl, 0) * 100) / 100;

    const { data: fetchedTrades, error: fetchErr } = await dbClient
      .from('trades')
      .select('*')
      .eq('user_id', verifiedUserId)
      .order('trade_date', { ascending: false });

    if (!fetchErr && Array.isArray(fetchedTrades)) {
      allUserTrades = fetchedTrades;
      totalNetPnl = Math.round(fetchedTrades.reduce((sum, t) => sum + (Number(t.pnl) || 0), 0) * 100) / 100;
    }

    const totalTradesCount = allUserTrades.length;
    const liveBalance = Math.round((startingBalance + totalNetPnl) * 100) / 100;
    const bodyBalance = body.balance !== undefined ? Number(body.balance) : NaN;
    const bodyEquity = body.equity !== undefined ? Number(body.equity) : NaN;
    const finalBalance = Number.isFinite(bodyBalance) ? bodyBalance : liveBalance;
    const finalEquity = Number.isFinite(bodyEquity) ? bodyEquity : liveBalance;

    const timeStr = `${now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit' })} EST`;

    return res.status(200).json({
      success: true,
      data: {
        balance: finalBalance,
        equity: finalEquity,
        currency: 'USD',
        count: totalTradesCount,
        totalPnl: totalNetPnl,
        tradesSynced: normalizedTrades.length,
        netPnl: totalNetPnl,
        trades: normalizedTrades.length > 0 ? normalizedTrades : allUserTrades,
        syncedAt: `Just now (${timeStr})`,
        source: 'direct-prop-engine',
      },
    });
  } catch (error: any) {
    console.error('[API /api/broker/sync Error]:', error?.message || error);
    return res.status(500).json({
      success: false,
      error: 'Internal Server Error while synchronizing broker trades.',
    });
  }
}
