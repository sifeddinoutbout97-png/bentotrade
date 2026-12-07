/**
 * BentoTrade V6.0 Quant Engine - Universal Broker Execution & Ledger Parser
 * Supports:
 * 1. Raw Fill Executions CSV (Tradovate, IBKR, Thinkorswim, Rithmic) with FIFO lot-matching
 * 2. Pre-paired Summary CSV (FundedNext / MT5 / Prop Firm statement CSVs with Open+Close+Profit)
 * 3. MT5 HTML Reports (<table> statement exports parsed safely via DOMParser)
 * Features locale-aware number parsing (US & European formats), XSS sanitization, and deterministic deduplication.
 */

import Papa from 'papaparse';
import { calculatePnL, getContractSpec } from './multipliers';
import { getMarketTypeFromTicker } from '@/lib/utils';
import {
  computeDeterministicTradeId,
  parseLocaleNumber,
  sanitizeText,
  sanitizeTicker,
} from '@/lib/validators';
import { Trade } from '@/types';

export type BrokerFormat =
  | 'tradovate-ninjatrader'
  | 'interactive-brokers'
  | 'thinkorswim'
  | 'rithmic'
  | 'mt5-statement'
  | 'generic';

export interface BrokerOption {
  id: BrokerFormat;
  label: string;
  description: string;
  fileHint: string;
}

export const SUPPORTED_BROKERS: BrokerOption[] = [
  {
    id: 'tradovate-ninjatrader',
    label: 'Tradovate / NinjaTrader CSV',
    description: 'Standard fill/order executions export from Tradovate or NinjaTrader 8',
    fileHint: 'Columns: Timestamp, Contract/Instrument, Action/Side, Price, Quantity, Fee',
  },
  {
    id: 'mt5-statement',
    label: 'MT5 / FundedNext Statement (CSV or HTML)',
    description: 'MetaTrader 5 HTML TradeHistory Report or FundedNext closed-positions CSV',
    fileHint: 'Supports .html reports and semicolon/comma CSVs (US & European number formats)',
  },
  {
    id: 'interactive-brokers',
    label: 'Interactive Brokers (IBKR)',
    description: 'Flex query execution report or Activity Statement trades CSV',
    fileHint: 'Columns: Date/Time, Symbol, Buy/Sell, Quantity, Price, Comm/Fee',
  },
  {
    id: 'thinkorswim',
    label: 'Thinkorswim / Charles Schwab',
    description: 'Account Statement trade history CSV export',
    fileHint: 'Columns: Exec Time, Symbol, Side, Qty, Price, Commission',
  },
  {
    id: 'rithmic',
    label: 'Rithmic / Quantower',
    description: 'Rithmic R | Trader Pro or Quantower fills blotter CSV',
    fileHint: 'Columns: Fill Time, Symbol, Side, Size, Fill Price, Account',
  },
  {
    id: 'generic',
    label: 'Universal Execution CSV',
    description: 'Generic execution or pre-paired summary table (CSV/TSV/HTML)',
    fileHint: 'Columns: Date/Timestamp, Ticker/Symbol, Side (Buy/Sell), Price, Size',
  },
];

export interface RawExecution {
  id: string;
  timestamp: string;
  tradeDate: string;
  ticker: string;
  rawSymbol: string;
  side: 'BUY' | 'SELL';
  price: number;
  quantity: number;
  fees: number;
  orderId?: string;
}

export interface GroupedTradePreview {
  id: string;
  externalId: string;
  ticker: string;
  marketType: string;
  direction: 'long' | 'short';
  entryPrice: number;
  exitPrice: number;
  positionSize: number;
  tradeDate: string;
  entryTime: string;
  exitTime: string;
  pnl: number;
  grossPnl: number;
  pointsGained: number;
  ticksGained: number;
  fees: number;
  status: 'win' | 'loss' | 'breakeven';
  multiplier: number;
  notes: string;
  tags: string[];
}

export interface ParseResult {
  success: boolean;
  rawExecutionsCount: number;
  groupedTrades: GroupedTradePreview[];
  openPositionsCount: number;
  totalProjectedPnl: number;
  grossProfit: number;
  grossLoss: number;
  winCount: number;
  lossCount: number;
  winRate: number;
  errors: string[];
}

export function cleanTickerSymbol(raw: string): string {
  const sanitized = sanitizeTicker(raw);
  if (!sanitized || sanitized === 'UNKNOWN') return 'UNKNOWN';
  let sym = sanitized.replace(/^\/+/, '').split('.')[0].split(':')[0].trim();

  const monthCodeRegex = /^([A-Z0-9]{1,5})([FGHJKMNQUVXZ])(\d{1,2})$/i;
  const match = sym.match(monthCodeRegex);
  if (match) return match[1].toUpperCase();

  const spaceDateRegex = /^([A-Z0-9]{1,5})\s+\d{2}[-/]\d{2}$/i;
  const spaceMatch = sym.match(spaceDateRegex);
  if (spaceMatch) return spaceMatch[1].toUpperCase();

  return sym;
}

function normalizeHeaderKey(key: string): string {
  return key.toLowerCase().replace(/[\s_\-/.()]/g, '');
}

function findRowValue(row: Record<string, any>, candidates: string[]): string | undefined {
  const keys = Object.keys(row);
  for (const cand of candidates) {
    const cleanCand = normalizeHeaderKey(cand);
    for (const key of keys) {
      const cleanKey = normalizeHeaderKey(key);
      if (cleanKey === cleanCand || cleanKey.includes(cleanCand)) {
        const val = row[key];
        if (val !== undefined && val !== null && String(val).trim() !== '') {
          return sanitizeText(val, 240);
        }
      }
    }
  }
  return undefined;
}

function parseTimestamp(rawDate: string): { iso: string; dateOnly: string; timeStr: string; timeMs: number } {
  if (!rawDate) {
    const now = new Date();
    return {
      iso: now.toISOString(),
      dateOnly: now.toISOString().split('T')[0],
      timeStr: now.toLocaleTimeString('en-US', { hour12: false }),
      timeMs: now.getTime(),
    };
  }

  // Handle MT5 dot format: "2025.04.12 14:35:10" -> "2025-04-12T14:35:10"
  const mt5DotNormalized = rawDate.trim().replace(/^(\d{4})\.(\d{2})\.(\d{2})/, '$1-$2-$3');
  const parsed = new Date(mt5DotNormalized);
  if (!Number.isNaN(parsed.getTime())) {
    return {
      iso: parsed.toISOString(),
      dateOnly: parsed.toISOString().split('T')[0],
      timeStr: parsed.toLocaleTimeString('en-US', { hour12: false }),
      timeMs: parsed.getTime(),
    };
  }

  const compactMatch = mt5DotNormalized.match(/^(\d{4})(\d{2})(\d{2})[\sT](\d{2}):(\d{2}):(\d{2})/);
  if (compactMatch) {
    const d = new Date(
      Number.parseInt(compactMatch[1], 10),
      Number.parseInt(compactMatch[2], 10) - 1,
      Number.parseInt(compactMatch[3], 10),
      Number.parseInt(compactMatch[4], 10),
      Number.parseInt(compactMatch[5], 10),
      Number.parseInt(compactMatch[6], 10)
    );
    return {
      iso: d.toISOString(),
      dateOnly: d.toISOString().split('T')[0],
      timeStr: d.toLocaleTimeString('en-US', { hour12: false }),
      timeMs: d.getTime(),
    };
  }

  const fallback = new Date();
  return {
    iso: fallback.toISOString(),
    dateOnly: fallback.toISOString().split('T')[0],
    timeStr: fallback.toLocaleTimeString('en-US', { hour12: false }),
    timeMs: fallback.getTime(),
  };
}

/**
 * Extracts table rows from an MT5 HTML Report safely via DOMParser (inert document, no script execution).
 */
function parseHtmlReportTables(htmlContent: string): Array<Record<string, string>> {
  if (typeof DOMParser === 'undefined') return [];
  const doc = new DOMParser().parseFromString(htmlContent, 'text/html');
  const tables = Array.from(doc.querySelectorAll('table'));
  const extractedRows: Array<Record<string, string>> = [];

  for (const table of tables) {
    const trs = Array.from(table.querySelectorAll('tr'));
    let headers: string[] = [];

    for (const tr of trs) {
      const cells = Array.from(tr.querySelectorAll('th, td')).map((c) =>
        sanitizeText(c.textContent || '', 200)
      );
      if (cells.length < 4) continue;

      const joinedLower = cells.join(' ').toLowerCase();
      if (
        (joinedLower.includes('symbol') || joinedLower.includes('item') || joinedLower.includes('ticker')) &&
        (joinedLower.includes('price') || joinedLower.includes('volume') || joinedLower.includes('profit'))
      ) {
        headers = cells.map((h, idx) => h || `col_${idx}`);
        continue;
      }

      if (headers.length > 0 && cells.length >= 4) {
        const rowObj: Record<string, string> = {};
        headers.forEach((h, idx) => {
          if (cells[idx] !== undefined) {
            rowObj[h] = cells[idx];
          }
        });
        extractedRows.push(rowObj);
      }
    }
  }

  return extractedRows;
}

/**
 * Auto-detect delimiter for CSV/TSV/Semicolon statements
 */
function detectDelimiter(content: string): string {
  const sampleLines = content.split(/\r?\n/).slice(0, 5).join('\n');
  const commas = (sampleLines.match(/,/g) || []).length;
  const semis = (sampleLines.match(/;/g) || []).length;
  const tabs = (sampleLines.match(/\t/g) || []).length;
  if (tabs > commas && tabs > semis) return '\t';
  if (semis > commas) return ';';
  return ',';
}

/**
 * Checks if parsed rows represent pre-paired closed positions (e.g. FundedNext / MT5 statement rows)
 */
function tryParsePrePairedSummaryRows(rows: Record<string, any>[]): GroupedTradePreview[] | null {
  if (!rows || rows.length === 0) return null;

  const sampleKeys = Object.keys(rows[0]).map(normalizeHeaderKey);
  const hasEntryExitOrProfit =
    (sampleKeys.some((k) => k.includes('openprice') || k.includes('entryprice')) &&
      sampleKeys.some((k) => k.includes('closeprice') || k.includes('exitprice'))) ||
    sampleKeys.some((k) => k === 'profit' || k === 'netpnl' || k === 'pnl');

  if (!hasEntryExitOrProfit) return null;

  const grouped: GroupedTradePreview[] = [];
  const seenExtIds = new Set<string>();

  rows.forEach((row, idx) => {
    const rawSide = findRowValue(row, ['type', 'side', 'direction', 'action', 'marketpos']) || '';
    const sideUpper = rawSide.toUpperCase();

    // Filter MT5 non-trade rows & opening deal legs
    if (
      sideUpper.includes('BALANCE') ||
      sideUpper.includes('CREDIT') ||
      sideUpper.includes('DEPOSIT') ||
      sideUpper.includes('WITHDRAW') ||
      sideUpper.includes('DEAL_ENTRY_IN')
    ) {
      return;
    }

    const rawTicker = findRowValue(row, ['symbol', 'contract', 'instrument', 'ticker', 'item']);
    if (!rawTicker) return;

    const ticker = cleanTickerSymbol(rawTicker);
    if (!ticker || ticker === 'UNKNOWN') return;

    const isShort = sideUpper.includes('SELL') || sideUpper.includes('SHORT');
    const isLong = sideUpper.includes('BUY') || sideUpper.includes('LONG');
    if (!isShort && !isLong) return;

    const direction: 'long' | 'short' = isShort ? 'short' : 'long';
    const entryPrice = parseLocaleNumber(
      findRowValue(row, ['openprice', 'entryprice', 'price']),
      0
    );
    const exitPrice = parseLocaleNumber(
      findRowValue(row, ['closeprice', 'exitprice', 'price']),
      entryPrice
    );
    if (entryPrice <= 0) return;

    const positionSize = Math.abs(
      parseLocaleNumber(findRowValue(row, ['volume', 'lots', 'qty', 'quantity', 'size']), 1)
    ) || 1;

    const commission = Math.abs(
      parseLocaleNumber(findRowValue(row, ['commission', 'comm', 'fee', 'fees']), 0)
    );
    const swap = parseLocaleNumber(findRowValue(row, ['swap']), 0);
    const fees = Math.round((commission + Math.abs(swap)) * 100) / 100;

    const rawPnlVal = findRowValue(row, ['netpnl', 'pnl', 'profit']);
    const grossOrNetProfit = parseLocaleNumber(rawPnlVal, 0);
    // If netpnl wasn't explicitly separated, MT5 reports store gross profit + swap - commission
    const hasNetColumn = Object.keys(row).some((k) => normalizeHeaderKey(k).includes('netpnl'));
    const netPnl = Math.round((hasNetColumn ? grossOrNetProfit : grossOrNetProfit + swap - commission) * 100) / 100;

    const openTime = parseTimestamp(
      findRowValue(row, ['opentime', 'entrytime', 'time', 'date', 'timestamp']) || ''
    );
    const closeTime = parseTimestamp(
      findRowValue(row, ['closetime', 'exittime', 'time', 'date', 'timestamp']) || openTime.iso
    );

    const status: 'win' | 'loss' | 'breakeven' =
      netPnl > 0 ? 'win' : netPnl < 0 ? 'loss' : 'breakeven';

    const orderRef = findRowValue(row, ['position', 'ticket', 'order', 'deal', 'id']) || `row-${idx}`;
    const externalId = computeDeterministicTradeId({
      ticker,
      tradeDate: closeTime.dateOnly,
      direction,
      entryPrice,
      exitPrice,
      positionSize,
      pnl: netPnl,
      orderId: orderRef,
    });

    if (seenExtIds.has(externalId)) return;
    seenExtIds.add(externalId);

    const spec = getContractSpec(ticker);
    const priceDiff = direction === 'long' ? exitPrice - entryPrice : entryPrice - exitPrice;
    const pointsGained = Math.round(priceDiff * 100) / 100;
    const ticksGained = spec.tickSize > 0 ? Math.round(priceDiff / spec.tickSize) : 0;

    grouped.push({
      id: `rt-${externalId}`,
      externalId,
      ticker,
      marketType: getMarketTypeFromTicker(ticker),
      direction,
      entryPrice,
      exitPrice,
      positionSize,
      tradeDate: closeTime.dateOnly,
      entryTime: openTime.timeStr,
      exitTime: closeTime.timeStr,
      pnl: netPnl,
      grossPnl: Math.round((netPnl + fees) * 100) / 100,
      pointsGained,
      ticksGained,
      fees,
      status,
      multiplier: spec.multiplier,
      notes: sanitizeText(
        `Statement Import (${orderRef}): ${ticker} ${direction.toUpperCase()} ${positionSize} @ ${entryPrice} -> ${exitPrice}.`,
        400
      ),
      tags: ['#Broker_Sync', `#${ticker}`, direction === 'long' ? '#Long_Position' : '#Short_Position'],
    });
  });

  return grouped.length > 0 ? grouped : null;
}

/**
 * Parse CSV string into standardized RawExecution array
 */
export function parseRawExecutions(csvContent: string): { executions: RawExecution[]; errors: string[] } {
  const errors: string[] = [];
  const delimiter = detectDelimiter(csvContent);

  const parseResult = Papa.parse<Record<string, any>>(csvContent, {
    header: true,
    delimiter,
    skipEmptyLines: 'greedy',
    dynamicTyping: false,
  });

  if (parseResult.errors && parseResult.errors.length > 0) {
    parseResult.errors.forEach((e) => {
      if (e.type !== 'FieldMismatch') {
        errors.push(`Line ${e.row}: ${e.message}`);
      }
    });
  }

  const rows = parseResult.data || [];
  const executions: RawExecution[] = [];

  rows.forEach((row, idx) => {
    const rawTicker = findRowValue(row, [
      'contract',
      'symbol',
      'instrument',
      'ticker',
      'product',
      'item',
      'description',
    ]);
    if (!rawTicker) return;

    const rawSide = findRowValue(row, [
      'action',
      'side',
      'bs',
      'buy/sell',
      'type',
      'marketpos',
      'transaction',
      'direction',
    ]);
    if (!rawSide) return;

    const sideUpper = rawSide.toUpperCase();
    const isBuy =
      sideUpper.includes('BUY') || sideUpper.includes('BOT') || sideUpper === 'B' || sideUpper.includes('LONG');
    const isSell =
      sideUpper.includes('SELL') || sideUpper.includes('SLD') || sideUpper === 'S' || sideUpper.includes('SHORT');
    if (!isBuy && !isSell) return;

    const rawPrice = findRowValue(row, [
      'price',
      'fillprice',
      'avgprice',
      'executionprice',
      'execprice',
      'tradeprice',
      'rate',
    ]);
    const price = rawPrice ? parseLocaleNumber(rawPrice, 0) : 0;
    if (!Number.isFinite(price) || price <= 0) return;

    const rawQty = findRowValue(row, [
      'quantity',
      'qty',
      'size',
      'filledqty',
      'contracts',
      'shares',
      'amount',
      'volume',
      'lots',
    ]);
    const quantity = rawQty ? Math.abs(parseLocaleNumber(rawQty, 1)) : 1;
    if (!Number.isFinite(quantity) || quantity <= 0) return;

    const rawTime = findRowValue(row, [
      'timestamp',
      'filltime',
      'time',
      'date',
      'datetime',
      'tradedate',
      'executiontime',
      'exectime',
    ]);
    const parsedTime = parseTimestamp(rawTime || '');

    const rawFee = findRowValue(row, ['commission', 'fee', 'comm', 'fees', 'totalfee', 'cost']);
    const fee = rawFee ? Math.abs(parseLocaleNumber(rawFee, 0)) : 0;

    const orderId = findRowValue(row, ['orderid', 'fillid', 'tradeid', 'id', 'ticket']) || `exec-${idx}`;
    const cleanTicker = cleanTickerSymbol(rawTicker);

    executions.push({
      id: `exec-${idx}-${orderId}`,
      timestamp: parsedTime.iso,
      tradeDate: parsedTime.dateOnly,
      ticker: cleanTicker,
      rawSymbol: rawTicker,
      side: isBuy ? 'BUY' : 'SELL',
      price,
      quantity,
      fees: Number.isFinite(fee) ? fee : 0,
      orderId,
    });
  });

  return { executions, errors };
}

interface OpenLot {
  side: 'BUY' | 'SELL';
  qty: number;
  price: number;
  timestamp: string;
  tradeDate: string;
  fees: number;
  rawSymbol: string;
  orderId?: string;
}

/**
 * Institutional FIFO Matching Engine
 */
export function pairExecutionsFIFO(executions: RawExecution[]): {
  groupedTrades: GroupedTradePreview[];
  openPositionsCount: number;
} {
  const sorted = [...executions].sort(
    (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
  );

  const tickerMap: Record<string, RawExecution[]> = {};
  sorted.forEach((exec) => {
    if (!tickerMap[exec.ticker]) tickerMap[exec.ticker] = [];
    tickerMap[exec.ticker].push(exec);
  });

  const groupedTrades: GroupedTradePreview[] = [];
  const seenExternalIds = new Set<string>();
  let openPositionsCount = 0;

  Object.keys(tickerMap).forEach((ticker) => {
    const execs = tickerMap[ticker];
    const inventory: OpenLot[] = [];

    execs.forEach((exec) => {
      let remainingQty = exec.quantity;
      const execFeePerUnit = exec.fees / (exec.quantity || 1);

      while (inventory.length > 0 && remainingQty > 0) {
        const lot = inventory[0];
        if (lot.side === exec.side) break;

        const matchedQty = Math.min(lot.qty, remainingQty);
        const lotFeePortion = (lot.fees / (lot.qty || 1)) * matchedQty;
        const execFeePortion = execFeePerUnit * matchedQty;
        const totalTradeFees = Math.round((lotFeePortion + execFeePortion) * 100) / 100;

        const isLong = lot.side === 'BUY';
        const direction: 'long' | 'short' = isLong ? 'long' : 'short';
        const entryPrice = lot.price;
        const exitPrice = exec.price;

        const pnlRes = calculatePnL({
          direction,
          entryPrice,
          exitPrice,
          size: matchedQty,
          ticker,
          commissions: totalTradeFees,
        });

        const status: 'win' | 'loss' | 'breakeven' =
          pnlRes.pnl > 0 ? 'win' : pnlRes.pnl < 0 ? 'loss' : 'breakeven';
        const marketType = getMarketTypeFromTicker(ticker);

        const openTimeFormatted = new Date(lot.timestamp).toLocaleTimeString('en-US', { hour12: false });
        const closeTimeFormatted = new Date(exec.timestamp).toLocaleTimeString('en-US', { hour12: false });

        const externalId = computeDeterministicTradeId({
          ticker,
          tradeDate: exec.tradeDate,
          direction,
          entryPrice,
          exitPrice,
          positionSize: matchedQty,
          pnl: pnlRes.pnl,
          orderId: `${lot.orderId || ''}-${exec.orderId || ''}`,
        });

        if (!seenExternalIds.has(externalId)) {
          seenExternalIds.add(externalId);
          groupedTrades.push({
            id: `rt-${externalId}`,
            externalId,
            ticker,
            marketType,
            direction,
            entryPrice,
            exitPrice,
            positionSize: matchedQty,
            tradeDate: exec.tradeDate,
            entryTime: openTimeFormatted,
            exitTime: closeTimeFormatted,
            pnl: pnlRes.pnl,
            grossPnl: pnlRes.grossPnl,
            pointsGained: pnlRes.pointsGained,
            ticksGained: pnlRes.ticksGained,
            fees: totalTradeFees,
            status,
            multiplier: pnlRes.multiplierUsed,
            notes: sanitizeText(
              `Auto-synchronized via Broker Sync. Matched entry @ ${entryPrice.toFixed(2)} (${openTimeFormatted}) with exit @ ${exitPrice.toFixed(2)} (${closeTimeFormatted}).`,
              400
            ),
            tags: ['#Broker_Sync', `#${ticker}`, isLong ? '#Long_Position' : '#Short_Position'],
          });
        }

        lot.qty -= matchedQty;
        remainingQty -= matchedQty;
        if (lot.qty <= 0.00001) {
          inventory.shift();
        }
      }

      if (remainingQty > 0.00001) {
        inventory.push({
          side: exec.side,
          qty: remainingQty,
          price: exec.price,
          timestamp: exec.timestamp,
          tradeDate: exec.tradeDate,
          fees: execFeePerUnit * remainingQty,
          rawSymbol: exec.rawSymbol,
          orderId: exec.orderId,
        });
      }
    });

    openPositionsCount += inventory.reduce((acc, lot) => acc + lot.qty, 0);
  });

  groupedTrades.sort((a, b) => new Date(b.tradeDate).getTime() - new Date(a.tradeDate).getTime());
  return { groupedTrades, openPositionsCount };
}

function buildParseResult(
  groupedTrades: GroupedTradePreview[],
  rawExecutionsCount: number,
  openPositionsCount: number,
  errors: string[]
): ParseResult {
  const totalProjectedPnl = Math.round(groupedTrades.reduce((acc, t) => acc + t.pnl, 0) * 100) / 100;
  const grossProfit =
    Math.round(groupedTrades.filter((t) => t.pnl > 0).reduce((acc, t) => acc + t.pnl, 0) * 100) / 100;
  const grossLoss =
    Math.round(Math.abs(groupedTrades.filter((t) => t.pnl < 0).reduce((acc, t) => acc + t.pnl, 0)) * 100) /
    100;

  const winCount = groupedTrades.filter((t) => t.status === 'win').length;
  const lossCount = groupedTrades.filter((t) => t.status === 'loss').length;
  const winRate =
    groupedTrades.length > 0 ? Math.round((winCount / groupedTrades.length) * 1000) / 10 : 0;

  return {
    success: groupedTrades.length > 0,
    rawExecutionsCount,
    groupedTrades,
    openPositionsCount,
    totalProjectedPnl,
    grossProfit,
    grossLoss,
    winCount,
    lossCount,
    winRate,
    errors,
  };
}

/**
 * Universal broker CSV / MT5 HTML statement parsing pipeline
 */
export function parseBrokerCSV(content: string): ParseResult {
  const trimmed = (content || '').trim();
  if (!trimmed) {
    return buildParseResult([], 0, 0, ['Uploaded file is empty.']);
  }

  // 1. Detect MT5 HTML Report
  if (/^\s*(<!doctype|<html|<table)/i.test(trimmed) || trimmed.includes('<table')) {
    const htmlRows = parseHtmlReportTables(trimmed);
    const pairedHtml = tryParsePrePairedSummaryRows(htmlRows);
    if (pairedHtml && pairedHtml.length > 0) {
      return buildParseResult(pairedHtml, htmlRows.length, 0, []);
    }
    return buildParseResult([], htmlRows.length, 0, [
      'No closed position rows detected in HTML statement table.',
    ]);
  }

  // 2. Try pre-paired closed positions CSV (FundedNext / MT5 statement CSV)
  const delimiter = detectDelimiter(trimmed);
  const preParse = Papa.parse<Record<string, any>>(trimmed, {
    header: true,
    delimiter,
    skipEmptyLines: 'greedy',
    dynamicTyping: false,
  });

  if (Array.isArray(preParse.data) && preParse.data.length > 0) {
    const prePaired = tryParsePrePairedSummaryRows(preParse.data);
    if (prePaired && prePaired.length > 0) {
      return buildParseResult(prePaired, preParse.data.length, 0, []);
    }
  }

  // 3. Fallback to Raw Fill Execution FIFO Pairing
  const { executions, errors } = parseRawExecutions(trimmed);
  if (executions.length === 0) {
    return buildParseResult([], 0, 0, errors.length > 0 ? errors : [
      'No valid execution records found in file. Check column headers or delimiter.',
    ]);
  }

  const { groupedTrades, openPositionsCount } = pairExecutionsFIFO(executions);
  return buildParseResult(groupedTrades, executions.length, openPositionsCount, errors);
}

export function mapPreviewToTradePayload(
  preview: GroupedTradePreview,
  userId: string
): Omit<Trade, 'id'> {
  return {
    user_id: userId,
    ticker: sanitizeTicker(preview.ticker),
    asset_class: preview.marketType,
    market_type: preview.marketType,
    entry_price: preview.entryPrice,
    exit_price: preview.exitPrice,
    position_size: preview.positionSize,
    direction: preview.direction,
    outcome: preview.status,
    status: preview.status,
    pnl: preview.pnl,
    fees: preview.fees,
    trade_date: preview.tradeDate,
    notes: sanitizeText(preview.notes, 500),
    tags: preview.tags.map((t) => sanitizeText(t, 40)),
    external_id: preview.externalId,
    size_type: 'Contracts',
    created_at: new Date().toISOString(),
  };
}

export function generateSampleTradovateCSV(): string {
  const today = new Date().toISOString().split('T')[0];
  return `Timestamp,Contract,Action,Price,Quantity,Fee,OrderId
${today} 09:32:15,MNQU4,Buy,20140.25,2,1.24,TRD-9001
${today} 09:38:40,MNQU4,Sell,20165.50,2,1.24,TRD-9002
${today} 10:05:10,MESU4,Sell,5682.50,1,1.40,TRD-9003
${today} 10:14:22,MESU4,Buy,5674.25,1,1.40,TRD-9004
${today} 11:20:05,MNQU4,Buy,20185.00,4,2.48,TRD-9005
${today} 11:25:30,MNQU4,Sell,20172.25,4,2.48,TRD-9006
${today} 13:45:12,NQ 09-24,Buy,20210.00,1,2.50,TRD-9007
${today} 14:02:45,NQ 09-24,Sell,20235.00,1,2.50,TRD-9008
${today} 14:30:00,MNQU4,Buy,20220.50,2,1.24,TRD-9009
${today} 14:48:15,MNQU4,Sell,20252.75,2,1.24,TRD-9010
${today} 15:10:30,CL 08-24,Buy,78.40,1,2.10,TRD-9011
${today} 15:25:50,CL 08-24,Sell,79.15,1,2.10,TRD-9012`;
}
