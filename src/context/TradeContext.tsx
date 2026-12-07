/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { createContext, useContext, useEffect, useState, useCallback, useRef } from 'react';
import { Trade } from '@/types';
import { supabase, isJwtExpiredError } from '@/lib/supabase';
import { useAuth } from '@/lib/auth';
import { getMarketTypeFromTicker } from '@/lib/utils';
import {
  getAllTrades,
  createTrade as apiCreateTrade,
  deleteTrade as apiDeleteTrade,
  deleteAllTrades as apiDeleteAllTrades,
  updateTrade as apiUpdateTrade,
  bulkCreateTrades as apiBulkCreateTrades,
} from '@/services/tradeService';
import { RealtimeChannel } from '@supabase/supabase-js';

interface TradeContextType {
  trades: Trade[];
  loading: boolean;
  error: string | null;
  isConnected: boolean;
  refetchTrades: () => Promise<void>;
  setTrades: React.Dispatch<React.SetStateAction<Trade[]>>;
  createTrade: (trade: Omit<Trade, 'id' | 'created_at' | 'user_id'>) => Promise<Trade>;
  bulkCreateTrades: (tradesList: Array<Omit<Trade, 'id' | 'created_at' | 'user_id'>>) => Promise<Trade[]>;
  deleteTrade: (id: string) => Promise<void>;
  deleteAllTrades: () => Promise<void>;
  updateTrade: (id: string, updates: Partial<Trade>) => Promise<void>;
}

const TradeContext = createContext<TradeContextType | undefined>(undefined);

function deduplicateTrades(list: Trade[]): Trade[] {
  const byId = new Map<string, Trade>();
  const seenExternalIds = new Set<string>();

  for (const t of list) {
    if (!t || !t.id) continue;
    if (t.external_id && seenExternalIds.has(t.external_id) && !byId.has(t.id)) {
      continue;
    }
    if (t.external_id) seenExternalIds.add(t.external_id);
    byId.set(t.id, t);
  }

  return Array.from(byId.values()).sort(
    (a, b) => new Date(b.trade_date).getTime() - new Date(a.trade_date).getTime()
  );
}

export const TradeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user: authUser, isAdmin, impersonatingUserId } = useAuth();
  const effectiveUserId = (isAdmin && impersonatingUserId) ? impersonatingUserId : authUser?.id || null;

  const [trades, setTrades] = useState<Trade[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [isConnected, setIsConnected] = useState<boolean>(false);
  const channelRef = useRef<RealtimeChannel | null>(null);

  const fetchTrades = useCallback(async () => {
    if (!effectiveUserId) {
      setTrades([]);
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);

    try {
      const data = await getAllTrades(effectiveUserId);

      const fixedTrades = await Promise.all(
        data.map(async (trade) => {
          if (!trade.market_type || (trade.market_type as any) === 'UNKNOWN') {
            const ticker = trade.ticker?.toUpperCase() || '';
            const newType = getMarketTypeFromTicker(ticker);
            if (trade.market_type !== newType) {
              try {
                await apiUpdateTrade(trade.id, { market_type: newType }, effectiveUserId);
                return { ...trade, market_type: newType };
              } catch {
                return trade;
              }
            }
          }
          return trade;
        })
      );

      setTrades(deduplicateTrades(fixedTrades));
    } catch (err: any) {
      if (isJwtExpiredError(err)) {
        setTrades([]);
        setError('Your session has expired. Please sign in again.');
      } else {
        console.error('Error fetching global trades:', err);
        setError(err?.message || 'Failed to fetch trades');
      }
    } finally {
      setLoading(false);
    }
  }, [effectiveUserId]);

  useEffect(() => {
    fetchTrades();
  }, [fetchTrades]);

  useEffect(() => {
    let isMounted = true;

    if (!effectiveUserId) {
      setIsConnected(false);
      return;
    }

    try {
      if (channelRef.current) {
        supabase.removeChannel(channelRef.current);
        channelRef.current = null;
      }

      const channelName = `realtime-global-trades-${effectiveUserId}-${Date.now()}`;
      const channel = supabase
        .channel(channelName)
        .on(
          'postgres_changes',
          {
            event: 'INSERT',
            schema: 'public',
            table: 'trades',
            filter: `user_id=eq.${effectiveUserId}`,
          },
          (payload) => {
            if (!isMounted) return;
            const newTrade = payload.new as Trade;
            setTrades((prev) => deduplicateTrades([newTrade, ...prev]));
          }
        )
        .on(
          'postgres_changes',
          {
            event: 'UPDATE',
            schema: 'public',
            table: 'trades',
            filter: `user_id=eq.${effectiveUserId}`,
          },
          (payload) => {
            if (!isMounted) return;
            const updatedTrade = payload.new as Trade;
            setTrades((prev) =>
              prev.map((t) => (t.id === updatedTrade.id ? { ...t, ...updatedTrade } : t))
            );
          }
        )
        .on(
          'postgres_changes',
          {
            event: 'DELETE',
            schema: 'public',
            table: 'trades',
            filter: `user_id=eq.${effectiveUserId}`,
          },
          (payload) => {
            if (!isMounted) return;
            const deletedId = payload.old.id;
            setTrades((prev) => prev.filter((t) => t.id !== deletedId));
          }
        )
        .subscribe((status) => {
          if (!isMounted) return;
          if (status === 'SUBSCRIBED') {
            setIsConnected(true);
          } else if (status === 'CLOSED' || status === 'CHANNEL_ERROR') {
            setIsConnected(false);
          }
        });

      channelRef.current = channel;
    } catch (err: any) {
      console.error('Supabase Realtime subscription error:', err);
    }

    return () => {
      isMounted = false;
      if (channelRef.current) {
        supabase.removeChannel(channelRef.current);
        channelRef.current = null;
      }
    };
  }, [effectiveUserId]);

  const createTrade = useCallback(
    async (tradeData: Omit<Trade, 'id' | 'created_at' | 'user_id'>) => {
      const created = await apiCreateTrade(tradeData);
      setTrades((prev) => deduplicateTrades([created, ...prev]));
      return created;
    },
    []
  );

  const deleteTrade = useCallback(
    async (id: string) => {
      setTrades((prev) => prev.filter((t) => t.id !== id));
      await apiDeleteTrade(id, effectiveUserId);
    },
    [effectiveUserId]
  );

  const deleteAllTrades = useCallback(async () => {
    setTrades([]);
    await apiDeleteAllTrades(effectiveUserId);
  }, [effectiveUserId]);

  const updateTrade = useCallback(
    async (id: string, updates: Partial<Trade>) => {
      setTrades((prev) => prev.map((t) => (t.id === id ? { ...t, ...updates } : t)));
      await apiUpdateTrade(id, updates, effectiveUserId);
    },
    [effectiveUserId]
  );

  const bulkCreateTrades = useCallback(
    async (tradesList: Array<Omit<Trade, 'id' | 'created_at' | 'user_id'>>) => {
      const createdTrades = await apiBulkCreateTrades(tradesList);
      await fetchTrades();
      return createdTrades as Trade[];
    },
    [fetchTrades]
  );

  return (
    <TradeContext.Provider
      value={{
        trades,
        loading,
        error,
        isConnected,
        refetchTrades: fetchTrades,
        setTrades,
        createTrade,
        bulkCreateTrades,
        deleteTrade,
        deleteAllTrades,
        updateTrade,
      }}
    >
      {children}
    </TradeContext.Provider>
  );
};

export const useTrades = () => {
  const context = useContext(TradeContext);
  if (!context) {
    throw new Error('useTrades must be used within a TradeProvider');
  }
  return context;
};
