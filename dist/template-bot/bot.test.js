// Runs the bot with made-up candles and a rule of its own, in a folder of its own. It passes whatever strategy.js decides, and has to go on passing:
// no candle counts twice or is left out, and every trade costs what a real one would. Kraken's answer and how the money is counted in `saved()` are
// of this example: for other kinds of trades or prices, AGENTS.md says what may change here.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
import { CANDLES, FEE, MARKETS, MINUTES, SLIPPAGE, START_BALANCE } from './strategy.js';

const near = (value, expected) => assert.ok(Math.abs(value - expected) < 1e-6, `${value} is not ${expected}`);
/** When a candle ends, by its number, and its last price. */
const endOf = number => Date.UTC(2026, 0, 1) + number * MINUTES * 60_000;
const closeOf = number => 100 + number % 13;
let ended = 0;
let isDown = false;
/** What Kraken answers: the last 720 candles that have ended, and the one that is still open. It names each by its beginning. */
globalThis.fetch = async () => {
  if (isDown) return new Response('', { status: 503 });
  const candles = Array.from({ length: 721 }, (_, i) => ended - 719 + i).map(number => [endOf(number - 1) / 1_000, ...Array(4).fill(String(number > ended ? 1 : closeOf(number))), '0', '1', 1]);
  return Response.json({ error: [], result: { MARKET: candles, last: candles.at(-2)[0] } });
};
mock.timers.enable({ apis: ['Date'] });
const goTo = number => { ended = number; mock.timers.setTime(endOf(number)); };

process.chdir(mkdtempSync(path.join(tmpdir(), 'bot-test-')));
const { run } = await import('./bot.js');
const { db } = await import('./database.js');
const other = new db.constructor('data.db', { timeout: 0 });

/** The candles that the bot asked about, for each market. */
const seen = Object.fromEntries(MARKETS.map(market => [market, []]));
/** Buys and sells in turn, after every seventh candle. */
const rule = (candles, position, market) => {
  assert.equal(candles.length, CANDLES);
  // Nobody else may write from the moment that the bot has read where it was.
  assert.throws(() => other.exec('BEGIN IMMEDIATE'), /locked/);
  seen[market].push(candles.at(-1).time);
  return candles.at(-1).time / (MINUTES * 60_000) % 7 ? undefined : position ? 'sell' : 'buy';
};

/** What is saved, after a check of every trade and of the play money. */
const saved = () => {
  const [accounts, trades, missed] = ['accounts', 'trades', 'missed'].map(table => db.prepare(`SELECT * FROM ${table}`).all());
  for (const { market, start, cash, position } of accounts) {
    let money = start;
    let held;
    for (const { time, side, size, price, fee, profit } of trades.filter(trade => trade.market === market)) {
      const close = closeOf((time - endOf(0)) / (MINUTES * 60_000));
      near(price, close * (side === 'buy' ? 1 + SLIPPAGE : 1 - SLIPPAGE));
      near(fee, size * price * FEE);
      if (side === 'buy') { near(size * price + fee, money); held = { size, cost: money, time }; money = 0; }
      else { near(size, held.size); money = size * price - fee; near(profit, money - held.cost); held = undefined; }
    }
    near(cash, money);
    assert.deepEqual([JSON.parse(position)?.size, JSON.parse(position)?.time], [held?.size, held?.time]);
  }
  return { accounts, trades, missed };
};
const numbers = (from, to) => Array.from({ length: to - from }, (_, i) => endOf(from + 1 + i));

test('looks at every candle once, also after two runs at once, a rule that fails, a failed run and a long pause', async () => {
  goTo(1_000);
  await Promise.all([run(rule), run(rule)]);
  await run(rule);
  const first = saved();
  const begin = 1_000 - 720 + CANDLES - 1;
  for (const market of MARKETS) assert.deepEqual(seen[market], numbers(begin, 1_000));
  assert.ok(first.trades.length > MARKETS.length);
  assert.ok(first.accounts.every(({ start }) => start === START_BALANCE));

  const next = 1_000 + Math.floor((720 - CANDLES) / 2);
  goTo(next);
  // The rule fails after trades that are not saved yet, and then Kraken does not answer.
  let calls = 0;
  await assert.rejects(run((candles, position) => { if (++calls > next - 1_001) throw new Error('A mistake in the rule'); return position ? 'sell' : 'buy'; }));
  isDown = true;
  await assert.rejects(run(rule));
  assert.deepEqual(saved().accounts.at(-1), first.accounts.at(-1));

  isDown = false;
  await Promise.all([run(rule), run(rule)]);
  assert.deepEqual(saved().missed, []);
  for (const market of MARKETS) assert.deepEqual(seen[market], numbers(begin, next));

  // Kraken has 720 candles by then, and the first of them are only there for the rule.
  goTo(3_000);
  await run(rule);
  assert.deepEqual(saved().missed.map(({ start, end }) => [start, end]), MARKETS.map(() => [endOf(next), endOf(3_000 - 720 + CANDLES - 1)]));
});
