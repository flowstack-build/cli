// What a strategy's own orders earned, by their fills at Hyperliquid. What they bought and did not sell counts at the current price.
import { fetchFills, type Fill } from './hyperliquid';
import { prices } from './trading';

/** The time between two questions while a fill is missing. */
const PAUSE = 5_000;
const DAY = 86_400_000;
/** How late Hyperliquid may list a fill. */
const LATE = 60_000;

interface Saved {
  /** The newest fill that was read, and the own ones shortly before that, which are read again. */
  readUntil: number;
  read: Pick<Fill, 'id' | 'time'>[];
  /** By the ID of each order that may have a fill to read: how much has filled, and how much of that was read. */
  orders: Record<string, { filled: number; read: number; isOver?: boolean }>;
  /** Dollars that came in, less those that went out, and fees. */
  cash: number;
  coins: Record<string, number>;
}

export class Earnings {
  private saved?: Saved;
  private askedAt = -Infinity;

  constructor(private address: string, private storageKey: string) {
    try { this.saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null') ?? undefined; } catch { /* Starts anew. */ }
  }

  /** Dollars after fees, without funding. Undefined while a fill or a price is missing. */
  get total(): number | undefined {
    if (!this.saved || this.isMissing()) return;
    const total = Object.entries(this.saved.coins).reduce((sum, [coin, size]) => size ? sum + size * (prices.markets.get(coin)?.price ?? NaN) : sum, this.saved.cash);
    return Number.isFinite(total) ? total : undefined;
  }

  /** Counts from zero. A device's clock can be hours ahead. */
  restart() {
    this.saved = { readUntil: Date.now() - DAY, read: [], orders: {}, cash: 0, coins: {} };
    this.save();
  }

  /** Call this before an order goes out. Throws if this browser saves nothing. */
  add(clientOrderId: string) {
    this.saved!.orders[clientOrderId] = { filled: 0, read: 0 };
    this.save();
  }

  update(clientOrderId: string, filled: number, isOver: boolean) {
    const order = this.saved?.orders[clientOrderId];
    if (!order || order.filled === filled && !isOver) return;
    Object.assign(order, { filled, isOver });
    this.settle();
  }

  /** Somebody else sold this. The last fills that are not its own say at what price and fee. What is not in them counts as sold now. */
  async giveUp(coin: string, size: number) {
    const { saved } = this;
    const price = prices.markets.get(coin)?.price ?? NaN;
    if (!saved || !(price > 0)) return;
    const fills = await fetchFills(this.address, saved.readUntil - LATE).catch((): Fill[] => []);
    let rest = Math.abs(size);
    for (const fill of fills.reverse()) {
      const isOwn = !!saved.orders[fill.clientOrderId ?? ''] || saved.read.some(({ id }) => id === fill.id);
      if (isOwn || !rest || fill.coin !== coin || (fill.side === 'sell') !== size > 0) continue;
      const part = Math.min(rest, fill.size);
      saved.cash += Math.sign(size) * part * fill.price - fill.fee * part / fill.size;
      saved.read.push({ id: fill.id, time: fill.time });
      rest = Number((rest - part).toFixed(8));
    }
    saved.cash += Math.sign(size) * rest * price;
    saved.coins[coin] = Number(((saved.coins[coin] ?? 0) - size).toFixed(8));
    this.settle();
  }

  /** Reads the fills that are missing. */
  async read() {
    const { saved } = this;
    if (!saved || !this.isMissing() || performance.now() - this.askedAt < PAUSE) return;
    this.askedAt = performance.now();
    const fills = await fetchFills(this.address, saved.readUntil - LATE).catch((): Fill[] => []);
    if (this.saved !== saved) return;
    for (const { id, time, coin, side, size, price, fee, clientOrderId } of fills) {
      saved.readUntil = Math.max(saved.readUntil, time);
      const order = saved.orders[clientOrderId ?? ''];
      if (!order || saved.read.some(other => other.id === id)) continue;
      const change = side === 'buy' ? size : -size;
      saved.read.push({ id, time });
      order.read += size;
      saved.cash -= change * price + fee;
      saved.coins[coin] = Number(((saved.coins[coin] ?? 0) + change).toFixed(8));
    }
    saved.read = saved.read.filter(({ time }) => time >= saved.readUntil - LATE);
    this.settle();
  }

  /** Drops what is complete. */
  private settle() {
    const { orders } = this.saved!;
    for (const [id, order] of Object.entries(orders)) if (order.isOver && !this.lacks(order)) delete orders[id];
    try { this.save(); } catch { /* The next order cannot go out without it, and says so. */ }
  }

  private lacks({ filled, read }: { filled: number; read: number }) { return filled > read + 1e-8; }
  private isMissing() { return Object.values(this.saved!.orders).some(this.lacks); }
  private save() { localStorage.setItem(this.storageKey, JSON.stringify(this.saved)); }
}
