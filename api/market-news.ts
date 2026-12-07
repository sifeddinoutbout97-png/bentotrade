/**
 * BentoTrade V6 - Server-side Finnhub Market News Proxy
 * Endpoint: /api/market-news
 * Keeps FINNHUB_API_KEY strictly on the server.
 */

export default async function handler(req: any, res: any) {
  if (req.method !== 'GET') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 's-maxage=120, stale-while-revalidate=300');

  const rawCategory = String(req.query?.category || 'general').trim().toLowerCase();
  const allowedCategories = new Set(['general', 'forex', 'crypto', 'merger']);
  const category = allowedCategories.has(rawCategory) ? rawCategory : 'general';
  const apiKey = (process.env.FINNHUB_API_KEY || '').trim();

  if (!apiKey) {
    return res.status(200).json({ items: [], source: 'fallback' });
  }

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    const response = await fetch(
      `https://finnhub.io/api/v1/news?category=${encodeURIComponent(category)}&token=${encodeURIComponent(apiKey)}`,
      { signal: controller.signal, headers: { Accept: 'application/json' } }
    );
    clearTimeout(timeoutId);

    if (!response.ok) {
      return res.status(200).json({ items: [], source: 'fallback' });
    }

    const data = await response.json();
    return res.status(200).json({
      items: Array.isArray(data) ? data.slice(0, 30) : [],
      source: 'finnhub',
    });
  } catch {
    return res.status(200).json({ items: [], source: 'fallback' });
  }
}
