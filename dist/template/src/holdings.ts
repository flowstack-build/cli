// Positions and open orders on this page come through the trading server, sometimes minutes late. Code that buys whatever is
// missing would then buy it again. So before every order without a click, the page must show what Hyperliquid itself says.
import { fetchHoldings, type Holdings } from './hyperliquid';
import type { Exchange } from './signing-client';

/** How long Hyperliquid gets to show the last change. Also the time between two readings, because it limits those. */
export const MOMENT = 2_000;
/** The time between two readings once the page has differed for `LONG`. */
const SELDOM = 5_000;
const LONG = 60_000;

/** An answer further than this from the device's clock is old, or the clock is wrong. */
const MAX_AGE = 5_000;

export const isSame = (coin: string, id: string) => coin.toLowerCase() === id.toLowerCase();

/**
 * One line for each position and each open order that can grow one. Reduce-only orders can only shrink one.
 * `symbols` has the symbol of every listed coin, by the coin in small letters. Spot orders and delisted coins are left out.
 */
export function describe({ positions, orders }: Pick<Holdings, 'positions' | 'orders'>, symbols: Map<string, string>): string[] {
  const open = [...positions.filter(({ size }) => size), ...orders.filter(({ reduceOnly }) => !reduceOnly)];
  return open.map(row => ({ id: 'position', ...row, symbol: symbols.get(row.coin.toLowerCase()) }))
    .filter(({ symbol }) => symbol).map(({ symbol, id, size }) => `${symbol} ${id} ${size.toFixed(8)}`);
}

export function describePage({ store }: Exchange, symbols: Map<string, string>): string[] {
  const coinOf = (symbol: string) => store.markets.find(market => market.symbol === symbol)?.id ?? '';
  return describe({
    positions: store.positions.map(({ symbol, side, contracts }) => ({ coin: coinOf(symbol), size: side === 'long' ? contracts : -contracts })),
    orders: store.orders.filter(({ status }) => status !== 'creating')
      .map(({ symbol, id, amount, filled, reduceOnly }) => ({ coin: coinOf(symbol), id, size: amount - filled, reduceOnly })),
  }, symbols);
}

/** The symbol of the first line that only one of the two has, or undefined if they are the same. */
export const difference = (one: string[], other: string[]) =>
  [...one.filter(line => !other.includes(line)), ...other.filter(line => !one.includes(line))][0]?.split(' ')[0];

/** Asks Hyperliquid what an account holds, for all coins together, at most once per `MOMENT`. */
export class HoldingsReader {
  private last?: { address: string; startedAt: number; answer: Promise<Holdings & { asOf: number }> };
  /** `performance.now()` minus Hyperliquid's time. The smallest one seen: an answer above it is an older one. */
  private clockOffset = Infinity;
  /** Since when no answer was good enough to order. */
  private waitingSince?: number;

  /** `asOf` is the moment that the answer shows, in this device's `performance.now()`. An answer from before `since` is asked for anew. */
  read(address: string, since = 0) {
    const startedAt = performance.now();
    const pause = startedAt - (this.waitingSince ?? startedAt) > LONG ? SELDOM : MOMENT;
    if (!this.last || this.last.address !== address || this.last.startedAt < since || startedAt - this.last.startedAt >= pause) {
      this.last = { address, startedAt, answer: this.ask(address) };
    }
    return this.last.answer;
  }

  /** Say after each answer whether an order could go out, so that a long wait asks less often. */
  note(isWaiting: boolean) { this.waitingSince = isWaiting ? this.waitingSince ?? performance.now() : undefined; }

  private async ask(address: string) {
    const holdings = await fetchHoldings(address);
    if (Math.abs(Date.now() - holdings.time) > MAX_AGE) throw new Error('Hyperliquid answered with old numbers, or the clock of this device is wrong. Set it to the right time.');
    this.clockOffset = Math.min(this.clockOffset, performance.now() - holdings.time);
    return { ...holdings, asOf: holdings.time + this.clockOffset };
  }
}
