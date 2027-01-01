// Hyperliquid's public market data over HTTP. No key needed. Used by the page and by api/.
// Docs: https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint
const INFO_URL = 'https://api.hyperliquid.xyz/info';
export const HOUR = 3_600_000;

export const INTERVALS = { '1m': 60_000, '5m': 300_000, '15m': 900_000, '1h': HOUR, '4h': 4 * HOUR, '1d': 24 * HOUR };
export type Interval = keyof typeof INTERVALS;

export interface MarketStats {
  price: number;
  previousDayPrice: number;
  dayVolumeUsd: number;
  openInterest: number;
  hourlyFunding: number;
}

export interface Market extends MarketStats {
  coin: string;
  sizeDecimals: number;
  maxLeverage: number;
}

export interface Candle { time: number; open: number; high: number; low: number; close: number; volume: number }

/** Market stats as Hyperliquid sends them, over HTTP and in the activeAssetCtx stream. */
export interface RawStats { markPx: string; midPx: string | null; prevDayPx: string; dayNtlVlm: string; openInterest: string; funding: string }
/** A candle as Hyperliquid sends it, over HTTP and in the candle stream. */
export interface RawCandle { t: number; s: string; i: string; o: string; h: string; l: string; c: string; v: string }

class HyperliquidError extends Error { constructor(message: string, readonly status?: number) { super(message); } }
const fail = (message: string, status?: number): never => { throw new HyperliquidError(message, status); };

async function info<T>(body: object, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(10_000);
  try {
    const response = await fetch(INFO_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (response.ok) return await response.json() as T;
    if (response.status === 429) return fail('Hyperliquid is rate limiting this connection. Wait a minute and retry.', 429);
    return fail(`Hyperliquid returned an error (HTTP ${response.status}). It does this for unknown markets too.`);
  } catch (error) {
    if (signal?.aborted || error instanceof HyperliquidError) throw error;
    return fail(timeout.aborted ? 'Hyperliquid took too long to answer.' : 'Could not reach Hyperliquid.');
  }
}

/** NaN for a price that is missing or not above 0, which src/format.ts shows as "-". */
export const readPrice = (raw: string | null) => Number(raw) > 0 ? Number(raw) : NaN;

export function readStats(raw: RawStats): MarketStats {
  return {
    // Not `markPx` when there is no middle price: a delisted market keeps its last one, which would look live.
    price: readPrice(raw.midPx),
    previousDayPrice: Number(raw.prevDayPx),
    dayVolumeUsd: Number(raw.dayNtlVlm),
    openInterest: Number(raw.openInterest),
    hourlyFunding: Number(raw.funding),
  };
}

export function readCandle(raw: RawCandle): Candle {
  return { time: raw.t, open: Number(raw.o), high: Number(raw.h), low: Number(raw.l), close: Number(raw.c), volume: Number(raw.v) };
}

export interface Fill { id: number; time: number; coin: string; side: 'buy' | 'sell'; size: number; price: number; fee: number; clientOrderId?: string }

/** What an account bought and sold from this time on, the oldest first and at most 2,000. */
export async function fetchFills(address: string, startTime: number): Promise<Fill[]> {
  type RawFill = { tid: number; time: number; coin: string; side: 'B' | 'A'; sz: string; px: string; fee: string; cloid?: string };
  const fills = await info<RawFill[]>({ type: 'userFillsByTime', user: address, startTime });
  return fills.map(({ tid, time, coin, side, sz, px, fee, cloid }) => ({ id: tid, time, coin, side: side === 'B' ? 'buy' : 'sell', size: Number(sz), price: Number(px), fee: Number(fee), clientOrderId: cloid }));
}

/** Every perpetual that is currently listed, highest 24-hour volume first. */
export async function fetchMarkets(signal?: AbortSignal): Promise<Market[]> {
  type Listing = { name: string; szDecimals: number; maxLeverage: number; isDelisted?: boolean };
  const [{ universe }, stats] = await info<[{ universe: Listing[] }, RawStats[]]>({ type: 'metaAndAssetCtxs' }, signal);
  return universe
    .map((listing, i) => ({
      coin: listing.name,
      sizeDecimals: listing.szDecimals,
      maxLeverage: listing.maxLeverage,
      isDelisted: listing.isDelisted,
      ...readStats(stats[i]),
    }))
    .filter(market => !market.isDelisted)
    .sort((a, b) => b.dayVolumeUsd - a.dayVolumeUsd);
}

/** What Hyperliquid knows an address as: `agent` is an API wallet, with the `owner` it trades for, and `user` a main wallet. */
export async function fetchRole(address: string): Promise<{ role: string; owner?: string }> {
  const answer = await info<{ role: string; data?: { user?: string } } | null>({ type: 'userRole', user: address });
  const { role, data } = answer ?? fail('Hyperliquid did not say whose key this is. Try again.');
  return { role, owner: role === 'agent' ? data?.user?.toLowerCase() : undefined };
}

/** What an account holds, by Hyperliquid's own `time`. A `size` is above 0 for a long position, and for an order the part that has not filled. */
export interface Holdings {
  time: number;
  positions: { coin: string; size: number }[];
  orders: { coin: string; id: string; size: number; reduceOnly: boolean }[];
}

export async function fetchHoldings(address: string): Promise<Holdings> {
  type RawOrder = { coin: string; oid: number; sz: string; reduceOnly: boolean };
  type RawState = { time: number; assetPositions: { position: { coin: string; szi: string } }[] };
  // Orders first: one that fills in between then counts twice. The other way round it would be missing.
  const orders = await info<RawOrder[]>({ type: 'frontendOpenOrders', user: address });
  const { time, assetPositions } = await info<RawState>({ type: 'clearinghouseState', user: address });
  return {
    time,
    positions: assetPositions.map(({ position: { coin, szi } }) => ({ coin, size: Number(szi) })),
    orders: orders.map(({ coin, oid, sz, reduceOnly }) => ({ coin, id: String(oid), size: Number(sz), reduceOnly })),
  };
}

/** The USDC in an account's spot balance that does not count for perpetuals, and so cannot be used here. In a unified account there is none. */
export async function fetchSpotOnly(address: string): Promise<number> {
  const [mode, { balances }] = await Promise.all([
    info<string>({ type: 'userAbstraction', user: address }),
    info<{ balances: { coin: string; total: string; hold: string }[] }>({ type: 'spotClearinghouseState', user: address }),
  ]);
  const usdc = balances.find(({ coin }) => coin === 'USDC');
  return ['default', 'disabled'].includes(mode) && usdc ? Number(usdc.total) - Number(usdc.hold) : 0;
}

/** With `cross`, a loss can take the whole balance, and with `isolated` only what the position holds of it. */
export interface Leverage { value: number; type: 'cross' | 'isolated' }

/** The leverage that Hyperliquid has for a coin right now, such as 20. It counts for every order, and can be changed elsewhere. */
export async function fetchLeverage(address: string, coin: string): Promise<Leverage> {
  const { leverage } = await info<{ leverage: Leverage }>({ type: 'activeAssetData', user: address, coin });
  return leverage;
}

/** Candles from `startTime` (milliseconds) until now, oldest first. Hyperliquid keeps the latest 5,000 per interval. */
export async function fetchCandles(coin: string, interval: Interval, startTime: number, signal?: AbortSignal): Promise<Candle[]> {
  // Without an `endTime`: from a device whose clock is behind, it would cut off the newest candles.
  const raw = await info<RawCandle[] | null>({ type: 'candleSnapshot', req: { coin, interval, startTime } }, signal);
  return (raw ?? []).map(readCandle);
}
