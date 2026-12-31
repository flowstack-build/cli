// Hyperliquid's public WebSocket. Subscribe once; it reconnects and resubscribes after a drop.
// Subscribe only to coins from fetchMarkets(): Hyperliquid closes the socket on an unknown coin.
// Docs: https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/websocket/subscriptions
import type { Interval } from './hyperliquid';

const WS_URL = 'wss://api.hyperliquid.xyz/ws';
const CHECK_EVERY = 1_000;
const DEAD_AFTER = 10_000;
const STABLE_AFTER = 60_000;

export type Subscription =
  | { type: 'allMids' }
  | { type: 'activeAssetCtx' | 'bbo' | 'trades'; coin: string }
  // `fast` sends 5 levels a side about twice a second. Without it: 20 levels, but up to 20 seconds apart.
  | { type: 'l2Book'; coin: string; fast?: boolean }
  | { type: 'candle'; coin: string; interval: Interval };

const keyOf = (subscription: Subscription) => JSON.stringify(Object.entries(subscription).sort());

/** Sent every second, even when nothing changes. So silence is a lost connection, and never just a quiet market. */
const HEARTBEAT: Subscription = { type: 'activeAssetCtx', coin: 'BTC' };

export type StreamStatus = 'connecting' | 'live' | 'reconnecting';

export class HyperliquidStream {
  private socket?: WebSocket;
  private subscriptions = new Map<Subscription, (data: any) => void>();
  private live = false;
  private failures = 0;
  private connectedAt = 0;
  private lastData = 0;
  private retryTimer?: number;

  constructor(private onStatus: (status: StreamStatus) => void) {
    onStatus('connecting');
    this.subscribe(HEARTBEAT, () => {});
    this.connect();
    setInterval(() => this.checkAlive(), CHECK_EVERY);
    window.addEventListener('offline', () => this.drop());
    window.addEventListener('online', () => { if (!this.socket) this.connect(); });
  }

  /** Calls `onData` with the `data` of each message on this channel. Returns a function that unsubscribes. */
  subscribe<T>(subscription: Subscription, onData: (data: T) => void): () => void {
    // Copied so that two subscribers sharing one object still count as two.
    const mine = { ...subscription };
    if (!this.isShared(mine)) this.send({ method: 'subscribe', subscription });
    this.subscriptions.set(mine, onData);
    return () => {
      if (this.subscriptions.delete(mine) && !this.isShared(mine)) this.send({ method: 'unsubscribe', subscription });
    };
  }

  /** Whether the prices on the page are current. Ask right before an order: after a sleep, `onStatus` can still say "live". */
  isLive() {
    this.checkAlive();
    return this.live;
  }

  /** Hyperliquid keeps one subscription per channel, so it must outlive every panel but the last. */
  private isShared(subscription: Subscription) {
    const key = keyOf(subscription);
    return [...this.subscriptions.keys()].some(other => keyOf(other) === key);
  }

  private connect() {
    window.clearTimeout(this.retryTimer);
    const socket = new WebSocket(WS_URL);
    this.socket = socket;
    this.connectedAt = this.lastData = Date.now();
    socket.onopen = () => {
      const channels = new Map([...this.subscriptions.keys()].map(subscription => [keyOf(subscription), subscription]));
      for (const subscription of channels.values()) this.send({ method: 'subscribe', subscription });
    };
    socket.onmessage = event => {
      // After a sleep, a message from before it can come first. It must not pass as a sign of life.
      this.checkAlive();
      if (socket === this.socket) this.receive(JSON.parse(event.data));
    };
    socket.onclose = () => { if (socket === this.socket) this.drop(); };
  }

  private receive({ channel, data }: { channel: string; data: any }) {
    if (channel === 'error') console.error('Hyperliquid stream error:', data);
    if (['error', 'pong', 'subscriptionResponse'].includes(channel)) return;
    this.lastData = Date.now();
    if (!this.live) {
      this.live = true;
      this.onStatus('live');
    }
    // Candles name their market `s`, trades arrive as a list, other channels use `coin`.
    const coin = channel === 'candle' ? data.s : channel === 'trades' ? data[0]?.coin : data.coin;
    for (const [subscription, onData] of [...this.subscriptions]) {
      if (subscription.type !== channel) continue;
      if ('coin' in subscription && subscription.coin !== coin) continue;
      if ('interval' in subscription && subscription.interval !== data.i) continue;
      // A mistake in one panel must not freeze the others that share its channel.
      try { onData(data); } catch (error) { reportError(error); }
    }
  }

  private drop() {
    const socket = this.socket;
    this.socket = undefined;
    this.live = false;
    socket?.close();
    window.clearTimeout(this.retryTimer);
    // Not on every connection: one that keeps dropping would reconnect, and reload everything, each second.
    if (Math.abs(Date.now() - this.connectedAt) > STABLE_AFTER) this.failures = 0;
    this.retryTimer = window.setTimeout(() => this.connect(), Math.min(1_000 * 2 ** this.failures++, 15_000));
    this.onStatus('reconnecting');
  }

  /** A sleeping laptop or lost network can leave a socket open but silent, so silence counts as a drop. */
  private checkAlive() {
    // The device's clock can also jump back.
    if (this.socket && Math.abs(Date.now() - this.lastData) > DEAD_AFTER) this.drop();
  }

  private send(message: object) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }
}
