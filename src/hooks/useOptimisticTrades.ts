import { useState, useEffect, useCallback, useRef } from 'react';
import { supabase, withAuthRetry, ensureFreshSession, isJwtExpiredError } from '../lib/supabase';
import { computeDeterministicTradeId, sanitizeText, sanitizeTicker } from '../lib/validators';
import { TradeData } from '../types';
import { toast } from 'sonner';

interface UseOptimisticTradesOptions {
  userId?: string | null;
  initialTrades?: TradeData[];
}

export function useOptimisticTrades(options: UseOptimisticTradesOptions = {}) {
  const { userId, initialTrades = [] } = options;
  const [trades, setTrades] = useState<TradeData[]>(initialTrades);
  const [loading, setLoading] = useState(true);
  const [isSyncing, setIsSyncing] = useState(false);

  const tradesSnapshotRef = useRef<TradeData[]>(trades);
  useEffect(() => {
    tradesSnapshotRef.current = trades;
  }, [trades]);

  const loadTrades = useCallback(async () => {
    try {
      setLoading(true);
      await withAuthRetry(async () => {
        let targetUserId = userId;
        if (!targetUserId) {
          targetUserId = await ensureFreshSession();
        }
        if (!targetUserId) {
          setTrades([]);
          return;
        }

        const { data, error } = await supabase
          .from('trades')
          .select('*')
          .eq('user_id', targetUserId)
          .order('trade_date', { ascending: false });

        if (error) throw error;
        setTrades((data as TradeData[]) || []);
      });
    } catch (err: any) {
      if (isJwtExpiredError(err)) {
        setTrades([]);
      } else {
        console.error('OptimisticTrades load error:', err);
        toast.error('Failed to synchronize trade portfolio from cloud');
      }
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    loadTrades();
  }, [loadTrades]);

  const logTrade = useCallback(
    async (newTradeInput: Omit<TradeData, 'id' | 'created_at'> & { id?: string }) => {
      const previousTrades = tradesSnapshotRef.current;

      const targetUserId = userId || (await ensureFreshSession());
      if (!targetUserId) {
        throw new Error('Authentication required to log a trade.');
      }

      const cleanTicker = sanitizeTicker(newTradeInput.ticker);
      const optimisticId =
        newTradeInput.id || `opt_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

      const externalId =
        newTradeInput.external_id ||
        computeDeterministicTradeId({
          userId: targetUserId,
          ticker: cleanTicker,
          tradeDate: newTradeInput.trade_date,
          direction: newTradeInput.direction,
          entryPrice: Number(newTradeInput.entry_price) || 0,
          exitPrice: newTradeInput.exit_price ?? null,
          positionSize: Number(newTradeInput.position_size) || 1,
          pnl: Number(newTradeInput.pnl) || 0,
        });

      const optimisticTrade: TradeData = {
        ...newTradeInput,
        id: optimisticId,
        user_id: targetUserId,
        ticker: cleanTicker,
        notes: newTradeInput.notes ? sanitizeText(newTradeInput.notes, 1000) : undefined,
        external_id: externalId,
        created_at: new Date().toISOString(),
      };

      setTrades((prev) => [optimisticTrade, ...prev]);
      setIsSyncing(true);

      try {
        const { data, error } = await supabase
          .from('trades')
          .insert([
            {
              user_id: targetUserId,
              ticker: optimisticTrade.ticker,
              market_type: optimisticTrade.market_type || 'futures',
              entry_price: optimisticTrade.entry_price,
              exit_price: optimisticTrade.exit_price ?? null,
              stop_loss: optimisticTrade.stop_loss ?? null,
              trade_date: optimisticTrade.trade_date,
              position_size: optimisticTrade.position_size,
              direction: optimisticTrade.direction,
              status: optimisticTrade.status,
              pnl: optimisticTrade.pnl,
              fees: optimisticTrade.fees ?? 0,
              risk_reward_ratio: optimisticTrade.risk_reward_ratio ?? null,
              notes: optimisticTrade.notes ?? null,
              image_urls: optimisticTrade.image_urls ?? [],
              external_id: externalId,
            },
          ])
          .select()
          .single();

        if (error) throw error;

        if (data) {
          setTrades((prev) => prev.map((t) => (t.id === optimisticId ? (data as TradeData) : t)));
        }

        toast.success(`Trade logged for ${optimisticTrade.ticker} (Instant Sync)`);
        return data as TradeData;
      } catch (err: any) {
        console.error('Optimistic logTrade failed, rolling back:', err);
        setTrades(previousTrades);
        toast.error(`Failed to save trade for ${optimisticTrade.ticker}. State reverted.`);
        throw err;
      } finally {
        setIsSyncing(false);
      }
    },
    [userId]
  );

  const removeTrade = useCallback(
    async (tradeId: string) => {
      const previousTrades = tradesSnapshotRef.current;
      const targetTrade = previousTrades.find((t) => t.id === tradeId);

      const targetUserId = userId || (await ensureFreshSession());
      if (!targetUserId) {
        throw new Error('Authentication required to delete a trade.');
      }

      setTrades((prev) => prev.filter((t) => t.id !== tradeId));
      setIsSyncing(true);

      try {
        const { error } = await supabase
          .from('trades')
          .delete()
          .eq('id', tradeId)
          .eq('user_id', targetUserId);

        if (error) throw error;
        toast.success('Execution deleted from journal');
      } catch (err: any) {
        console.error('Optimistic removeTrade failed, rolling back:', err);
        setTrades(previousTrades);
        toast.error(`Failed to delete trade ${targetTrade?.ticker || ''}. State reverted.`);
        throw err;
      } finally {
        setIsSyncing(false);
      }
    },
    [userId]
  );

  const updateTrade = useCallback(
    async (tradeId: string, updates: Partial<TradeData>) => {
      const previousTrades = tradesSnapshotRef.current;
      const targetUserId = userId || (await ensureFreshSession());
      if (!targetUserId) {
        throw new Error('Authentication required to update a trade.');
      }

      const { id: _ignoreId, user_id: _ignoreUser, ...safeUpdates } = updates as any;

      setTrades((prev) => prev.map((t) => (t.id === tradeId ? { ...t, ...safeUpdates } : t)));
      setIsSyncing(true);

      try {
        const { data, error } = await supabase
          .from('trades')
          .update(safeUpdates)
          .eq('id', tradeId)
          .eq('user_id', targetUserId)
          .select()
          .single();

        if (error) throw error;

        if (data) {
          setTrades((prev) => prev.map((t) => (t.id === tradeId ? (data as TradeData) : t)));
        }

        toast.success('Trade updated');
        return data as TradeData;
      } catch (err: any) {
        console.error('Optimistic updateTrade failed, rolling back:', err);
        setTrades(previousTrades);
        toast.error('Failed to update trade. Changes reverted.');
        throw err;
      } finally {
        setIsSyncing(false);
      }
    },
    [userId]
  );

  return {
    trades,
    loading,
    isSyncing,
    logTrade,
    removeTrade,
    updateTrade,
    refetch: loadTrades,
  };
}
