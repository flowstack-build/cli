// The rules of the paper bot. To change what it trades and when, change this file. The page shows what is set here.

/** Markets of Kraken's spot exchange. Each one has its own play money and trades for itself. */
export const MARKETS = ['BTC/USD', 'ETH/USD', 'SOL/USD'];
/** Play money for each market, from its first run on. The bot spends all of it when it buys. */
export const START_BALANCE = 10_000;

/**
 * What the exchange takes of every order: 0.8 % at Kraken for accounts with little volume (December 2026). Set here what yours takes of a market order.
 * A trade wins only if the price rises by more than FEE and SLIPPAGE twice, for buying and for selling: 1.7 % with these.
 */
export const FEE = 0.008;
/** How much worse than the price of the candle a real order would fill. */
export const SLIPPAGE = 0.0005;

/** How many minutes a candle has: 1, 5, 15, 30, 60, 240 or 1440. The bot looks once a minute, and decides when a candle has ended. */
export const MINUTES = 1;

const FAST = 20;
const SLOW = 60;
/** Set this to false with a rule of your own. Until then, the page says that the rule is only an example. */
export const IS_EXAMPLE = true;
/** The rule in words, for the page. */
export const RULE = `Buys when the average price of the last ${FAST} candles rises above that of the last ${SLOW}, and sells when it falls below. A candle has ${MINUTES} min.`;
/** How many candles decide() needs. Kraken keeps 720, so with 61 of one minute the bot can catch up on 11 hours. */
export const CANDLES = SLOW + 1;

const average = candles => candles.reduce((sum, { close }) => sum + close, 0) / candles.length;
/** How far the fast average is above the slow one, such as 0.01 for 1 %. Rounded, because the computer can take equal averages for different ones. */
const lead = candles => Number((average(candles.slice(-FAST)) / average(candles.slice(-SLOW)) - 1).toFixed(9));

/**
 * Says what to do after a candle has ended: 'buy', 'sell' or nothing. It is called once for each candle.
 * `candles` are the last ones, the newest at the end: { time, open, high, low, close, volume }. `time` is when the candle ended, in milliseconds.
 * `position` is null, or what the bot holds: { size, price, cost, time }. `price` has the slippage in it, `cost` is all that it spent, with the
 * fee, and `time` is that of the candle after which it bought. `market` is one of MARKETS.
 * Use nothing else here, not the present time either: then the bot decides the same when it has to catch up.
 */
export function decide(candles, position, market) {
  if (position) return lead(candles) < 0 ? 'sell' : undefined;
  return lead(candles) > 0 && lead(candles.slice(0, -1)) <= 0 ? 'buy' : undefined;
}
