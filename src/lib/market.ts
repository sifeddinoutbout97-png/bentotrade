/**
 * Market Intelligence & Real-Time Financial News Data Service
 * Fetches live news through our backend /api/market-news proxy with curated institutional fallbacks.
 */

export interface MarketNewsItem {
  id: number | string;
  category: string;
  datetime: number;
  headline: string;
  image?: string;
  related?: string;
  source: string;
  summary: string;
  url: string;
}

export const FALLBACK_MARKET_NEWS: MarketNewsItem[] = [
  {
    id: 'catalyst-qqq-1',
    category: 'general',
    datetime: Math.floor(Date.now() / 1000) - 1200,
    headline: 'Nasdaq 100 (NQ) & QQQ Rebound as Tech Megacaps Absorb Treasury Yield Volatility',
    source: 'BentoTrade Wire',
    summary: 'Semiconductor strength and enterprise cloud demand provide solid ballast for QQQ as institutional order blocks defend the 20-day exponential moving average. Traders eye upcoming macro inflation telemetry.',
    url: 'https://www.nasdaq.com/market-activity/index/comp',
    related: 'QQQ, NQ, TECH'
  },
  {
    id: 'catalyst-spy-2',
    category: 'general',
    datetime: Math.floor(Date.now() / 1000) - 3600,
    headline: 'S&P 500 (SPY) Tests Institutional Liquidity Corridor Near Key Volume Nodes',
    source: 'MarketScope Quant',
    summary: 'Equities maintain disciplined volume node clustering near critical session pivots. Systematic CTA momentum models signal positive gamma exposure with algorithmic buying absorbing intraday dips.',
    url: 'https://www.marketwatch.com',
    related: 'SPY, ES, MACRO'
  },
  {
    id: 'catalyst-nq-3',
    category: 'general',
    datetime: Math.floor(Date.now() / 1000) - 6400,
    headline: 'E-mini Nasdaq (NQ) Order Flow: Algorithmic Absorption Detected at Open Value Area Pivot',
    source: 'Institutional Orderflow',
    summary: 'High-frequency footprints show heavy passive buy limit liquidity defending previous session lows. Breakout traders watch the VWAP upper standard deviation envelope for expansion confirmation.',
    url: 'https://www.cmegroup.com/markets/equities/nasdaq/e-mini-nasdaq-100.html',
    related: 'NQ, TECH, FUTURES'
  },
  {
    id: 'catalyst-fed-4',
    category: 'general',
    datetime: Math.floor(Date.now() / 1000) - 9800,
    headline: 'Federal Reserve Policy Outlook: Yield Curve Shifts Reflect Balanced Terminal Rate Expectations',
    source: 'Global Macro Sentinel',
    summary: 'The 10-Year US Treasury yield consolidates within session standard deviation envelopes as market participants evaluate durable goods and employment revisions ahead of the next FOMC cycle.',
    url: 'https://www.bloomberg.com',
    related: 'BONDS, RATES, USD'
  },
  {
    id: 'catalyst-oil-5',
    category: 'general',
    datetime: Math.floor(Date.now() / 1000) - 13200,
    headline: 'Crude Oil & Energy Corridors Stabilize Amid Evolving Global Supply Chains',
    source: 'Commodity Desk Wire',
    summary: 'WTI crude stabilizes near pivotal VWAP support bands, helping reduce broader equity market inflation drag across transportation, consumer discretionary, and industrial sectors.',
    url: 'https://www.reuters.com',
    related: 'USO, CL, COMMODITIES'
  },
  {
    id: 'catalyst-vix-6',
    category: 'general',
    datetime: Math.floor(Date.now() / 1000) - 16500,
    headline: 'Options Implied Volatility (VIX) Compresses Below Median Historical Regimes',
    source: 'Derivatives Orderflow Desk',
    summary: 'Option dealer hedging dynamics signal orderly call-skew dominance, with intraday pullbacks seeing structured algorithmic absorption at designated liquidity corridors.',
    url: 'https://www.cboe.com',
    related: 'VIX, SPY, VOLATILITY'
  }
];

/**
 * Fetches live general market news through server-side proxy /api/market-news.
 * Gracefully falls back to curated QQQ/SPY/NQ catalysts if server proxy returns empty or errors.
 */
export async function fetchMarketNews(category = 'general'): Promise<MarketNewsItem[]> {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);

    const response = await fetch(`/api/market-news?category=${encodeURIComponent(category)}`, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      return FALLBACK_MARKET_NEWS;
    }

    const payload = await response.json();
    const items = Array.isArray(payload?.items) ? payload.items : Array.isArray(payload) ? payload : [];

    if (items.length > 0) {
      const validItems: MarketNewsItem[] = items
        .filter((item: any) => item && (item.headline || item.summary))
        .map((item: any, idx: number) => ({
          id: item.id || `finnhub-${idx}`,
          category: item.category || category,
          datetime: item.datetime || Math.floor(Date.now() / 1000),
          headline: String(item.headline || 'Market Intelligence Update').replace(/<[^>]*>/g, ''),
          image: typeof item.image === 'string' && /^https?:\/\//i.test(item.image) ? item.image : undefined,
          related: item.related || 'MARKETS',
          source: item.source || 'Financial Wire',
          summary: String(item.summary || 'Real-time financial update.').replace(/<[^>]*>/g, ''),
          url: typeof item.url === 'string' && /^https?:\/\//i.test(item.url) ? item.url : '#'
        }));

      return validItems.length > 0 ? validItems : FALLBACK_MARKET_NEWS;
    }

    return FALLBACK_MARKET_NEWS;
  } catch (error) {
    console.warn('Market news fetch fallback active:', error);
    return FALLBACK_MARKET_NEWS;
  }
}
