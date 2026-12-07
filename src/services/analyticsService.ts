/**
 * BentoTrade V6 - Quantitative Portfolio Analytics Service
 */

import { AnalyticsSummary, Trade } from '@/types';

export function computeAnalyticsSummary(trades: Trade[]): AnalyticsSummary | null {
  if (!trades || trades.length === 0) return null;

  const netPnl = trades.reduce((sum, t) => sum + (Number(t.pnl) || 0), 0);
  const winners = trades.filter((t) => t.status === 'win' || Number(t.pnl) > 0);
  const losers = trades.filter((t) => t.status === 'loss' || Number(t.pnl) < 0);

  const winCount = winners.length;
  const lossCount = losers.length;
  const winRate = trades.length > 0 ? (winCount / trades.length) * 100 : 0;

  const grossProfit = winners.reduce((sum, t) => sum + Math.max(0, Number(t.pnl) || 0), 0);
  const grossLoss = Math.abs(losers.reduce((sum, t) => sum + Math.min(0, Number(t.pnl) || 0), 0));

  const avgWin = winCount > 0 ? grossProfit / winCount : 0;
  const avgLoss = lossCount > 0 ? grossLoss / lossCount : 0;
  const rr = avgLoss > 0 ? avgWin / avgLoss : avgWin > 0 ? 2.5 : 0;
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? 9.99 : 0;

  const pWin = winRate / 100;
  const pLoss = 1 - pWin;
  const expectancy = pWin * avgWin - pLoss * avgLoss;

  return {
    netPnl: Math.round(netPnl * 100) / 100,
    winRate,
    rr,
    totalTrades: trades.length,
    winCount,
    lossCount,
    grossProfit,
    grossLoss,
    avgWin,
    avgLoss,
    profitFactor,
    expectancy,
  };
}
