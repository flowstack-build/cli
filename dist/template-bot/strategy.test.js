import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CANDLES, decide, MARKETS } from './strategy.js';

/** What the rule does after each candle of a price history, such as "buy 75": it bought after the candle with the number 75. */
function follow(closes) {
  const candles = closes.map((close, i) => ({ time: (i + 1) * 60_000, open: close, high: close, low: close, close, volume: 1 }));
  const trades = [];
  let position = null;
  for (let i = CANDLES - 1; i < candles.length; i++) {
    const side = decide(candles.slice(i + 1 - CANDLES, i + 1), position, MARKETS[0]);
    if (!side) continue;
    trades.push(`${side} ${i}`);
    position = side === 'buy' ? { size: 1, price: closes[i], cost: closes[i], time: candles[i].time } : null;
  }
  return trades;
}

// This has to fail when you change the rule. Look whether it now does what you want with these prices, and write that here.
test('trades like this when the price goes up and down', () => {
  const waves = Array.from({ length: 400 }, (_, i) => 100 + 10 * Math.sin(i / 20));
  assert.deepEqual(follow(waves), ['buy 121', 'sell 183', 'buy 246', 'sell 309', 'buy 372']);
});

test('does nothing while the price stands still, with a position or without', () => {
  assert.deepEqual(follow(Array(200).fill(100)), []);
  assert.deepEqual(follow([...Array(100).fill(100), 110, ...Array(18).fill(110)]), ['buy 100']);
});
