/**
 * BentoTrade AI - Full-Stack Express Server with Vite Dev Middlewares
 * Serves secure backend API routes (/api/*) and mounts Vite dev/prod middlewares.
 */

import express from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import dotenv from 'dotenv';
import { generateInstitutionalEconomicEvents } from './src/data/mockEconomicEvents';
import connectHandler from './api/broker/connect';
import syncHandler from './api/broker/sync';

dotenv.config();

const app = express();
const PORT = 3000;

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

// Restricted CORS & Security Headers
app.use((req, res, next) => {
  const origin = req.headers.origin;
  const allowed = getAllowedOrigins();

  if (origin && allowed.includes(origin)) {
    res.header('Access-Control-Allow-Origin', origin);
    res.header('Vary', 'Origin');
  }
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  res.header('X-Content-Type-Options', 'nosniff');
  res.header('X-Frame-Options', 'SAMEORIGIN');

  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

app.use(express.json({ limit: '1mb' }));

/**
 * /api/broker/connect - Dispatched directly to Vercel Serverless Function handler
 */
app.all('/api/broker/connect', async (req, res) => {
  return connectHandler(req, res);
});

/**
 * /api/broker/sync - Dispatched directly to Vercel Serverless Function handler
 */
app.all('/api/broker/sync', async (req, res) => {
  return syncHandler(req, res);
});

/**
 * GET /api/market-news
 * Proxies Finnhub market news server-side so no API key is shipped to the client bundle.
 */
app.get('/api/market-news', async (req, res) => {
  const rawCategory = String(req.query.category || 'general').trim().toLowerCase();
  const allowedCategories = new Set(['general', 'forex', 'crypto', 'merger']);
  const category = allowedCategories.has(rawCategory) ? rawCategory : 'general';
  const apiKey = (process.env.FINNHUB_API_KEY || '').trim();

  if (!apiKey) {
    return res.json({ items: [], source: 'fallback' });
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
      return res.json({ items: [], source: 'fallback' });
    }

    const data = await response.json();
    return res.json({
      items: Array.isArray(data) ? data.slice(0, 30) : [],
      source: 'finnhub',
    });
  } catch {
    return res.json({ items: [], source: 'fallback' });
  }
});

/**
 * GET /api/economic-calendar
 * Proxies economic calendar requests to Finnhub keeping FINNHUB_API_KEY on the server.
 */
app.get('/api/economic-calendar', async (req, res) => {
  const { from, to } = req.query;
  const isKeyDefined = Boolean(process.env.FINNHUB_API_KEY && process.env.FINNHUB_API_KEY.trim().length > 0);

  if (!from || !to || !/^\d{4}-\d{2}-\d{2}$/.test(String(from)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(to))) {
    return res.status(400).json({ error: 'Valid from and to query parameters (YYYY-MM-DD) are required.' });
  }

  if (isKeyDefined) {
    try {
      const targetUrl = `https://finnhub.io/api/v1/calendar/economic?from=${encodeURIComponent(String(from))}&to=${encodeURIComponent(String(to))}&token=${encodeURIComponent(process.env.FINNHUB_API_KEY!)}`;
      const finnhubRes = await fetch(targetUrl);

      if (finnhubRes.ok) {
        const data = await finnhubRes.json();
        if (!data.error && Array.isArray(data.economicCalendar) && data.economicCalendar.length > 0) {
          return res.json({ economicCalendar: data.economicCalendar, source: 'finnhub' });
        }
      }
    } catch (e: any) {
      console.warn(`[/api/economic-calendar] Upstream fallback (${e?.message || 'network'}).`);
    }
  }

  const fallbackEvents = generateInstitutionalEconomicEvents(from as string, to as string);
  return res.json({
    economicCalendar: fallbackEvents,
    fallbackActive: true,
    source: 'institutional-telemetry',
  });
});

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[BentoTrade AI] Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
