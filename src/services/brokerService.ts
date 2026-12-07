/**
 * BentoTrade V6 - Browser-Safe Broker Gateway Client
 * Communicates strictly with /api/broker/* using authenticated Bearer JWT headers.
 */

import { supabase } from '@/lib/supabase';
import { BrokerAccount, StandardTradeRecord } from '@/types';

export type BrokerAccountInfo = BrokerAccount;
export type { StandardTradeRecord };

export interface BrokerConnectPayload {
  login: string | number;
  server: string;
  platform?: 'mt5' | 'mt4' | 'rithmic' | 'tradovate-direct' | 'projectx-api';
  accountId?: string;
  startingBalance?: number;
}

export interface BrokerSyncPayload {
  login?: string | number;
  server?: string;
  platform?: string;
  accountId?: string;
  startingBalance?: number;
  trades?: any[];
  force?: boolean;
}

export interface BrokerConnectResult {
  balance: number;
  equity: number;
  currency: string;
  count: number;
  totalPnl: number;
  account: BrokerAccount;
  message: string;
}

export interface BrokerSyncResult {
  balance: number;
  equity: number;
  currency: string;
  count: number;
  totalPnl: number;
  tradesSynced: number;
  netPnl: number;
  trades: StandardTradeRecord[];
  syncedAt: string;
  source: string;
}

async function getBearerHeaders(): Promise<Record<string, string>> {
  const { data: { session } } = await supabase.auth.getSession();
  const token = session?.access_token;
  if (!token) {
    throw new Error('Authentication required: please sign in before connecting a broker account.');
  }
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };
}

export async function connectBrokerAccount(payload: BrokerConnectPayload): Promise<BrokerConnectResult> {
  const loginStr = String(payload.login || payload.accountId || '').trim();
  if (!loginStr) {
    throw new Error('Account Identifier or Login is required.');
  }
  if (!payload.server || !payload.server.trim()) {
    throw new Error('Target Server / Prop Gateway is required.');
  }

  const headers = await getBearerHeaders();
  const res = await fetch('/api/broker/connect', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      login: loginStr,
      accountId: loginStr,
      server: payload.server.trim(),
      platform: payload.platform || 'mt5',
      startingBalance: payload.startingBalance ?? 50000,
    }),
  });

  const json = await res.json().catch(() => ({}));
  if (!res.ok || json?.success === false) {
    throw new Error(json?.error || `Broker connection failed (${res.status}).`);
  }

  const data = json?.data ?? json;
  return data as BrokerConnectResult;
}

export async function syncBrokerTrades(payload: BrokerSyncPayload): Promise<BrokerSyncResult> {
  const headers = await getBearerHeaders();
  const res = await fetch('/api/broker/sync', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      login: payload.login || payload.accountId,
      accountId: payload.accountId || payload.login,
      server: payload.server || 'FundedNext-Server 3',
      platform: payload.platform || 'mt5',
      startingBalance: payload.startingBalance ?? 50000,
      trades: Array.isArray(payload.trades) ? payload.trades : [],
      force: Boolean(payload.force),
    }),
  });

  const json = await res.json().catch(() => ({}));
  if (!res.ok || json?.success === false) {
    throw new Error(json?.error || `Broker sync failed (${res.status}).`);
  }

  const data = json?.data ?? json;
  return data as BrokerSyncResult;
}
