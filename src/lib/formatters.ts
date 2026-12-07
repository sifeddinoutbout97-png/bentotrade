/**
 * BentoTrade V6 - Currency, PnL, Ratio, and Date Formatters
 */

export function formatCurrencyValue(value: number, showSign = false, decimals = 2): string {
  const safe = Number.isFinite(value) ? value : 0;
  const absFormatted = Math.abs(safe).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });

  if (safe < 0) return `-$${absFormatted}`;
  if (showSign && safe > 0) return `+$${absFormatted}`;
  return `$${absFormatted}`;
}

export function formatPercentValue(value: number, decimals = 1, showSign = false): string {
  const safe = Number.isFinite(value) ? value : 0;
  const sign = showSign && safe > 0 ? '+' : '';
  return `${sign}${safe.toFixed(decimals)}%`;
}

export function formatIsoDateOnly(input: string | Date | undefined | null): string {
  if (!input) return new Date().toISOString().split('T')[0];
  if (input instanceof Date) {
    return Number.isNaN(input.getTime())
      ? new Date().toISOString().split('T')[0]
      : input.toISOString().split('T')[0];
  }
  const str = String(input).trim();
  const isoMatch = str.match(/^(\d{4}-\d{2}-\d{2})/);
  if (isoMatch) return isoMatch[1];

  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString().split('T')[0];
  }
  return new Date().toISOString().split('T')[0];
}
