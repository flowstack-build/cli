/** Hyperliquid prices carry at most 5 significant figures, and 6 minus the size decimals after the point. */
export function priceDecimals(price: number, sizeDecimals: number): number {
  if (!(price > 0)) return 2;
  return Math.max(0, Math.min(6 - sizeDecimals, 4 - Math.floor(Math.log10(price))));
}

export function formatPrice(price: number, sizeDecimals: number): string {
  if (!Number.isFinite(price)) return '-';
  const digits = priceDecimals(price, sizeDecimals);
  return price.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function formatPercent(percent: number, digits = 2): string {
  if (!Number.isFinite(percent)) return '-';
  const text = percent.toFixed(digits);
  return `${Number(text) > 0 ? '+' : ''}${text}%`;
}

const compactUsd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 1 });
export const formatUsd = (value: number) => Number.isFinite(value) ? compactUsd.format(value) : '-';

export const direction = (change: number) => change > 0 ? 'up' : change < 0 ? 'down' : 'flat';
