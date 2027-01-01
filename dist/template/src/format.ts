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

/**
 * A size or price as typed: digits, with at most one point or comma before the decimals. Throws the reason if it can be
 * read two ways or is anything else, because a guess could be an order of 1,000 times the size.
 */
export function readNumber(typed: string): number {
  const text = typed.trim();
  // Nobody groups thousands after a leading 0.
  if (/^[1-9]\d{0,2},\d{3}$/.test(text)) throw new Error(`"${text}" can mean ${text.replace(',', '.')} or ${text.replace(',', '')}. Type one of these two.`);
  if (!/^(\d+[.,]?\d*|[.,]\d+)?$/.test(text)) throw new Error(`"${text}" is not a plain number. Type only digits and one decimal point, such as 1234.5.`);
  return Number(text.replace(',', '.'));
}

/** An address as wallets show it. */
export const shortAddress = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;
