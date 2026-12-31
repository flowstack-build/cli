// Prices from Kraken's public API, which needs no key. If Kraken does not answer, this throws: never put another price in its place.
import { setTimeout as sleep } from 'node:timers/promises';
import { MINUTES } from './strategy.js';

/** The time from one candle to the next, in milliseconds. */
export const CANDLE_TIME = MINUTES * 60_000;

async function ask(market) {
  const answer = await fetch(`https://api.kraken.com/0/public/OHLC?interval=${MINUTES}&pair=${encodeURIComponent(market)}`, { signal: AbortSignal.timeout(5_000) });
  if (!answer.ok) throw new Error(`Kraken answered with HTTP ${answer.status}`);
  const { error, result } = await answer.json();
  if (error.length) throw new Error(`Kraken answered: ${error.join(', ')}`);
  const { last, ...lists } = result;
  // The candle after `last` has not ended yet, so its price can still change.
  const ended = Object.values(lists)[0].filter(([time]) => time <= last);
  if (!ended.length) throw new Error('Kraken has no candles');
  return ended.map(([time, open, high, low, close, , volume]) => (
    { time: time * 1_000 + CANDLE_TIME, open: Number(open), high: Number(high), low: Number(low), close: Number(close), volume: Number(volume) }));
}

/** The candles that have ended, oldest first, each with the `time` of its end. Kraken gives the last 720, without a gap. */
export async function loadCandles(market) {
  // The job starts at the full minute, when the candle that has just ended can still be missing.
  const newest = Math.floor(Date.now() / CANDLE_TIME) * CANDLE_TIME;
  let candles = await ask(market);
  for (let i = 0; i < 2 && candles.at(-1).time < newest; i++) {
    await sleep(2_000);
    candles = await ask(market);
  }
  if (candles.at(-1).time < newest - CANDLE_TIME) throw new Error(`Kraken has no new candle since ${new Date(candles.at(-1).time).toISOString()}`);
  return candles;
}
