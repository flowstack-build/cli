// One run of the bot: it goes through all candles that ended since the last run, and saves what it did.
import { alertService, sendAlerts } from './alerts.js';
import { db } from './database.js';
import { CANDLE_TIME, loadCandles } from './kraken.js';
import { CANDLES, decide, FEE, IS_EXAMPLE, MARKETS, RULE, SLIPPAGE, START_BALANCE } from './strategy.js';
import settings from './vercel.json' with { type: 'json' };

/** Only the app at its main address is live, not a preview and not your computer. */
export const isLive = Boolean(process.env.FLOWSTACK_LIVE);

const saveTrade = (market, { time }, side, price, size, fee, profit) => db.prepare(`INSERT INTO trades (market, time, side, price, size, fee, profit, saved, alert_after)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(market, time, side, price, size, fee, profit, Date.now(), alertService && isLive ? 0 : null);

/** All of this is saved together or not at all. So a run can break off anywhere, and the next one goes on from the last saved candle. */
const follow = db.transaction((market, candles, rule) => {
  if (candles.length < CANDLES) throw new Error(`Kraken has only ${candles.length} candles, and the rule needs ${CANDLES}`);
  // When the first candle began that has enough others before it.
  const first = candles[CANDLES - 1].time - CANDLE_TIME;
  // Read here, because another run can have saved something while this one was loading its candles.
  // The live bot starts with the next candle, and any other with the old ones, to have something to show.
  let { start, cash, position, time: last } = db.prepare('SELECT * FROM accounts WHERE market = ?').get(market)
    ?? { start: START_BALANCE, cash: START_BALANCE, position: null, time: isLive ? candles.at(-1).time : first };
  position = JSON.parse(position);
  if (last < first) db.prepare('INSERT INTO missed VALUES (?, ?, ?)').run(market, last, first);

  for (let i = CANDLES - 1; i < candles.length; i++) {
    const candle = candles[i];
    if (candle.time <= last) continue;
    const side = rule(candles.slice(i + 1 - CANDLES, i + 1), position, market);
    if (side === 'buy' && !position) {
      const price = candle.close * (1 + SLIPPAGE);
      const size = cash / (price * (1 + FEE));
      saveTrade(market, candle, side, price, size, size * price * FEE, null);
      position = { size, price, cost: cash, time: candle.time };
      cash = 0;
    } else if (side === 'sell' && position) {
      const price = candle.close * (1 - SLIPPAGE);
      const fee = position.size * price * FEE;
      cash += position.size * price - fee;
      saveTrade(market, candle, side, price, position.size, fee, cash - position.cost);
      position = null;
    }
  }
  const newest = candles.at(-1);
  if (newest.time >= last) db.prepare('INSERT OR REPLACE INTO accounts VALUES (?, ?, ?, ?, ?, ?)').run(market, start, cash, position && JSON.stringify(position), newest.time, newest.close);
});

export async function run(rule = decide) {
  const results = await Promise.allSettled(MARKETS.map(async market => follow.immediate(market, await loadCandles(market), rule)));
  const failed = MARKETS.filter((_, i) => results[i].status === 'rejected');
  for (const market of failed) console.error(`${market}:`, results[MARKETS.indexOf(market)].reason);
  db.prepare('INSERT OR REPLACE INTO last_run VALUES (1, ?, ?)').run(Date.now(), failed.join(', '));
  // The trades are saved by now, and an alert that fails must not stop anything.
  await sendAlerts().catch(error => console.error(error));
  if (failed.length) throw new Error(`The run failed for ${failed.join(', ')}. The next one catches up.`);
}

/** What the page shows, without the markets that were removed. */
export function readState() {
  const accounts = Object.fromEntries(db.prepare('SELECT * FROM accounts').all().map(account => [account.market, { ...account, position: JSON.parse(account.position) }]));
  const ofMarkets = `FROM trades WHERE market IN (${MARKETS.map(() => '?')})`;
  return {
    now: Date.now(), isLive, hasJob: Boolean(settings.crons?.length), rule: RULE, isExample: IS_EXAMPLE, fee: FEE, slippage: SLIPPAGE,
    lastRun: db.prepare('SELECT time, failed FROM last_run').get(),
    accounts: MARKETS.map(market => accounts[market] ?? { market, start: START_BALANCE, cash: START_BALANCE, position: null }),
    trades: db.prepare(`SELECT * ${ofMarkets} ORDER BY time DESC, id DESC LIMIT 100`).all(...MARKETS),
    totals: db.prepare(`SELECT COUNT(*) AS trades, TOTAL(fee) AS fees ${ofMarkets}`).get(...MARKETS),
    missed: db.prepare('SELECT * FROM missed ORDER BY start DESC LIMIT 20').all(),
    alerts: {
      service: alertService,
      ...db.prepare('SELECT COUNT(*) AS waiting, COUNT(CASE WHEN alert_after = 1 THEN 1 END) AS failed FROM trades WHERE alert_after IS NOT NULL AND alert_sent IS NULL').get(),
    },
  };
}
