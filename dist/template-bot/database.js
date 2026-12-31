// What the bot remembers. Everything else is gone when the server ends, soon after each run that nobody watches.
import Database from 'better-sqlite3';

// With another file name, the bot starts again from nothing.
export const db = new Database('data.db');
db.exec(`
  -- One row for each market: its play money at the start and now, its position as JSON, and the last candle that the bot looked at. The time of a
  -- candle is always its end, so that the order stays right when candles get longer or shorter.
  CREATE TABLE IF NOT EXISTS accounts (market TEXT PRIMARY KEY, start REAL, cash REAL, position TEXT, time INTEGER, close REAL);
  -- UNIQUE: a candle can never trade twice. alert_after: when its alert may be sent, 1 if the last try failed, or NULL if nobody wants one.
  CREATE TABLE IF NOT EXISTS trades (id INTEGER PRIMARY KEY, market TEXT, time INTEGER, side TEXT, price REAL, size REAL, fee REAL,
    profit REAL, saved INTEGER, alert_after INTEGER, alert_sent INTEGER, UNIQUE (market, time));
  -- Times that Kraken no longer had when the bot came back.
  CREATE TABLE IF NOT EXISTS missed (market TEXT, start INTEGER, end INTEGER);
  -- One row: when the last run ended, and the markets for which it failed.
  CREATE TABLE IF NOT EXISTS last_run (id INTEGER PRIMARY KEY CHECK (id = 1), time INTEGER, failed TEXT);
`);
