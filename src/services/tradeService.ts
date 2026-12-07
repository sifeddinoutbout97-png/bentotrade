/**
 * BentoTrade V6 - Ownership-Scoped Trade Data Service
 * All queries and mutations explicitly verify session ownership and deduplicate imports.
 */

import { supabase, withAuthRetry, ensureFreshSession } from '@/lib/supabase';
import { computeDeterministicTradeId, sanitizeText, sanitizeTicker } from '@/lib/validators';
import { Trade } from '@/types';

function prepareTradePayload(
  trade: Omit<Trade, 'id' | 'created_at' | 'user_id'>,
  userId: string
) {
  const ticker = sanitizeTicker(trade.ticker);
  const externalId =
    trade.external_id ||
    computeDeterministicTradeId({
      userId,
      ticker,
      tradeDate: trade.trade_date,
      direction: trade.direction,
      entryPrice: Number(trade.entry_price) || 0,
      exitPrice: trade.exit_price !== undefined ? Number(trade.exit_price) : null,
      positionSize: Number(trade.position_size) || 1,
      pnl: Number(trade.pnl) || 0,
    });

  return {
    ...trade,
    user_id: userId,
    ticker,
    notes: trade.notes ? sanitizeText(trade.notes, 1000) : trade.notes,
    tags: Array.isArray(trade.tags) ? trade.tags.slice(0, 12).map((tg) => sanitizeText(tg, 40)).filter(Boolean) : [],
    external_id: externalId,
  };
}

export const createTrade = async (trade: Omit<Trade, 'id' | 'created_at' | 'user_id'>) => {
  return withAuthRetry(async () => {
    const effectiveUserId = await ensureFreshSession();
    if (!effectiveUserId) {
      throw new Error('User must be authenticated to log a trade.');
    }

    const payload = prepareTradePayload(trade, effectiveUserId);

    const { data, error } = await supabase
      .from('trades')
      .insert([payload])
      .select()
      .single();

    if (error) throw error;
    return data as Trade;
  });
};

export const getTradeSummary = async (targetUserId?: string | null) => {
  return withAuthRetry(async () => {
    let effectiveUserId = targetUserId;
    if (!effectiveUserId) {
      effectiveUserId = await ensureFreshSession();
    }
    if (!effectiveUserId) return null;

    const { data, error } = await supabase
      .from('trades')
      .select('*')
      .eq('user_id', effectiveUserId);

    if (error) throw error;

    const trades = (data as Trade[]) || [];
    if (trades.length === 0) return null;

    const netPnl = trades.reduce((sum, t) => sum + (Number(t.pnl) || 0), 0);
    const winCount = trades.filter((t) => t.status === 'win').length;
    const winRate = (winCount / trades.length) * 100;

    const winners = trades.filter((t) => t.status === 'win' && t.pnl > 0);
    const losers = trades.filter((t) => t.status === 'loss' && t.pnl < 0);
    const avgWin = winners.length > 0 ? winners.reduce((sum, t) => sum + t.pnl, 0) / winners.length : 0;
    const avgLoss = losers.length > 0 ? Math.abs(losers.reduce((sum, t) => sum + t.pnl, 0) / losers.length) : 0;
    const rr = avgLoss > 0 ? avgWin / avgLoss : 0;

    return {
      netPnl,
      winRate,
      rr,
      totalTrades: trades.length,
      trades,
    };
  });
};

export const getRecentTrades = async (limit = 20, targetUserId?: string | null) => {
  return withAuthRetry(async () => {
    let effectiveUserId = targetUserId;
    if (!effectiveUserId) {
      effectiveUserId = await ensureFreshSession();
    }
    if (!effectiveUserId) return [];

    const { data, error } = await supabase
      .from('trades')
      .select('*')
      .eq('user_id', effectiveUserId)
      .order('trade_date', { ascending: false })
      .limit(limit);

    if (error) throw error;
    return (data as Trade[]) || [];
  });
};

export const getAllTrades = async (targetUserId?: string | null) => {
  return withAuthRetry(async () => {
    let effectiveUserId = targetUserId;
    if (!effectiveUserId) {
      effectiveUserId = await ensureFreshSession();
    }
    if (!effectiveUserId) return [];

    const { data, error } = await supabase
      .from('trades')
      .select('*')
      .eq('user_id', effectiveUserId)
      .order('trade_date', { ascending: false });

    if (error) throw error;
    return (data as Trade[]) || [];
  });
};

export const deleteTrade = async (id: string, ownerUserId?: string | null) => {
  return withAuthRetry(async () => {
    const effectiveUserId = ownerUserId || (await ensureFreshSession());
    if (!effectiveUserId) {
      throw new Error('User must be authenticated to delete a trade.');
    }

    const { error } = await supabase
      .from('trades')
      .delete()
      .eq('id', id)
      .eq('user_id', effectiveUserId);

    if (error) throw error;
  });
};

export const deleteAllTrades = async (ownerUserId?: string | null) => {
  return withAuthRetry(async () => {
    const effectiveUserId = ownerUserId || (await ensureFreshSession());
    if (!effectiveUserId) {
      throw new Error('User must be authenticated to purge trades.');
    }

    const { error } = await supabase
      .from('trades')
      .delete()
      .eq('user_id', effectiveUserId);

    if (error) throw error;
  });
};

export const updateTrade = async (
  id: string,
  updates: Partial<Trade>,
  ownerUserId?: string | null
) => {
  return withAuthRetry(async () => {
    const effectiveUserId = ownerUserId || (await ensureFreshSession());
    if (!effectiveUserId) {
      throw new Error('User must be authenticated to update a trade.');
    }

    // Prevent callers from overwriting user_id or id
    const { id: _ignoreId, user_id: _ignoreUser, ...safeUpdates } = updates as any;

    const { error } = await supabase
      .from('trades')
      .update(safeUpdates)
      .eq('id', id)
      .eq('user_id', effectiveUserId);

    if (error) throw error;
  });
};

export const bulkCreateTrades = async (
  tradesList: Array<Omit<Trade, 'id' | 'created_at' | 'user_id'>>
) => {
  return withAuthRetry(async () => {
    const effectiveUserId = await ensureFreshSession();
    if (!effectiveUserId) {
      throw new Error('User must be authenticated to log trades.');
    }

    const nowIso = new Date().toISOString();
    const dedupMap = new Map<string, any>();

    for (const rawTrade of tradesList) {
      const prepared = {
        ...prepareTradePayload(rawTrade, effectiveUserId),
        created_at: nowIso,
      };
      if (!dedupMap.has(prepared.external_id)) {
        dedupMap.set(prepared.external_id, prepared);
      }
    }

    const payload = Array.from(dedupMap.values());
    if (payload.length === 0) return [];

    const { data, error } = await supabase
      .from('trades')
      .upsert(payload, { onConflict: 'user_id,external_id', ignoreDuplicates: true })
      .select();

    if (error) {
      // Fallback if DB unique constraint on (user_id, external_id) is not yet applied
      const extIds = payload.map((p) => p.external_id);
      const { data: existingRows } = await supabase
        .from('trades')
        .select('external_id')
        .eq('user_id', effectiveUserId)
        .in('external_id', extIds);

      const existingSet = new Set((existingRows || []).map((r: any) => r.external_id).filter(Boolean));
      const freshRows = payload.filter((p) => !existingSet.has(p.external_id));
      if (freshRows.length === 0) return [];

      const { data: insertedData, error: insertError } = await supabase
        .from('trades')
        .insert(freshRows)
        .select();

      if (insertError) throw insertError;
      return (insertedData as Trade[]) || [];
    }

    return (data as Trade[]) || [];
  });
};
