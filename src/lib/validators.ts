/**
 * BentoTrade V6 - Input Validators, Locale Parsers & Sanitization Utilities
 */

/**
 * Parses US ($1,234.56), European (-$5,99 / 1.234,56 / 1,12230), and accounting (($50.00)) numeric strings.
 */
export function parseLocaleNumber(raw: unknown, fallback = 0): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : fallback;
  }
  if (raw === null || raw === undefined) return fallback;

  let str = String(raw).trim();
  if (!str) return fallback;

  // Accounting parentheses indicate negative value: ($120.50) -> -120.50
  let isNegative = false;
  if (str.startsWith('(') && str.endsWith(')')) {
    isNegative = true;
    str = str.slice(1, -1).trim();
  }

  // Detect explicit leading/embedded negative sign before currency symbol (e.g. "-$5,99")
  if (str.includes('-')) {
    isNegative = true;
  }

  // Keep only digits, comma, dot, and space (strip $, €, £, +, -, NBSP, etc.)
  let cleaned = str.replace(/[\u00A0\s]+/g, '').replace(/[^0-9.,]/g, '');
  if (!cleaned) return fallback;

  const hasComma = cleaned.includes(',');
  const hasDot = cleaned.includes('.');

  if (hasComma && hasDot) {
    // Last separator determines decimal mark:
    // "1.234,56" -> comma is decimal; "1,234.56" -> dot is decimal
    const lastComma = cleaned.lastIndexOf(',');
    const lastDot = cleaned.lastIndexOf('.');
    if (lastComma > lastDot) {
      cleaned = cleaned.replace(/\./g, '').replace(',', '.');
    } else {
      cleaned = cleaned.replace(/,/g, '');
    }
  } else if (hasComma) {
    const parts = cleaned.split(',');
    if (parts.length > 2) {
      // Multiple commas -> thousands separators (e.g. "1,234,567")
      cleaned = cleaned.replace(/,/g, '');
    } else {
      const [intPart, fracPart] = parts;
      // Single comma: treat as decimal if fractional length !== 3 or integer part is 0 (e.g. "-5,99", "0,100", "1,12230")
      if (fracPart.length !== 3 || intPart === '0') {
        cleaned = `${intPart}.${fracPart}`;
      } else {
        cleaned = `${intPart}${fracPart}`;
      }
    }
  } else if (hasDot) {
    const parts = cleaned.split('.');
    if (parts.length > 2) {
      // Multiple dots -> thousands separators (e.g. "1.234.567")
      cleaned = cleaned.replace(/\./g, '');
    }
  }

  const parsed = Number.parseFloat(cleaned);
  if (!Number.isFinite(parsed)) return fallback;
  return isNegative ? -Math.abs(parsed) : parsed;
}

/**
 * Strips HTML tags, null bytes, and ASCII control chars to neutralize stored/DOM XSS vectors.
 */
export function sanitizeText(input: unknown, maxLength = 500): string {
  if (input === null || input === undefined) return '';
  return String(input)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/<[^>]*>/g, '')
    .trim()
    .slice(0, maxLength);
}

/**
 * Sanitizes CSV cells against spreadsheet formula injection (=, +, -, @, tab, CR) and quotes properly.
 */
export function sanitizeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '""';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '0';
  }

  let str = String(value).replace(/\r?\n/g, ' ').trim();
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

/**
 * Normalizes ticker symbols safely without throwing on empty/special characters.
 */
export function sanitizeTicker(raw: unknown): string {
  const cleaned = sanitizeText(raw, 32)
    .toUpperCase()
    .replace(/[^A-Z0-9._/-]/g, '');
  return cleaned || 'UNKNOWN';
}

/**
 * Computes a deterministic fingerprint ID for client-side trade deduplication across re-imports.
 */
export function computeDeterministicTradeId(parts: {
  userId?: string;
  ticker: string;
  tradeDate: string;
  direction: string;
  entryPrice: number;
  exitPrice?: number | null;
  positionSize: number;
  pnl: number;
  orderId?: string;
}): string {
  const canonical = [
    parts.userId || '',
    parts.ticker.toUpperCase().trim(),
    parts.tradeDate.trim(),
    parts.direction.toLowerCase().trim(),
    Number(parts.entryPrice || 0).toFixed(5),
    parts.exitPrice !== undefined && parts.exitPrice !== null ? Number(parts.exitPrice).toFixed(5) : '',
    Number(parts.positionSize || 0).toFixed(4),
    Number(parts.pnl || 0).toFixed(2),
    parts.orderId || ''
  ].join('|');

  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < canonical.length; i++) {
    const ch = canonical.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const hex1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const hex2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `bt_${hex1}${hex2}`;
}

export function isValidUuid(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.trim());
}
