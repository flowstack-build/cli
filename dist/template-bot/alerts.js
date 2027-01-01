// A message for each trade, to Discord or Telegram. Without the values for one of them, the bot sends nothing.
import { db } from './database.js';

// Read each value like this, with the return right behind it: then the deploy knows that the bot can do without it.
function toDiscord(text) {
  const url = process.env.DISCORD_WEBHOOK_URL; if (!url) return;
  return { service: 'Discord', url, body: { content: text } };
}
function toTelegram(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN; if (!token) return;
  const chat = process.env.TELEGRAM_CHAT_ID; if (!chat) return;
  return { service: 'Telegram', url: `https://api.telegram.org/bot${token}/sendMessage`, body: { chat_id: chat, text } };
}
const address = text => toDiscord(text) ?? toTelegram(text);
export const alertService = address('')?.service;

export async function send(text) {
  if (!alertService) throw new Error('Alerts are not set up: see "Messages to the user" in AGENTS.md');
  const { url, body } = address(text);
  // The address is a secret, and an error of fetch can have it in its text.
  const answer = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(5_000) })
    .catch(() => { throw new Error(`Alert not sent: ${alertService} did not answer`); });
  if (!answer.ok) throw new Error(`Alert not sent: ${alertService} answered with HTTP ${answer.status}`);
}

const describe = ({ id, time, side, size, market, price, profit }) => `#${id} ${new Date(time).toISOString().slice(0, 16).replace('T', ' ')} UTC: `
  + `${side === 'buy' ? 'bought' : 'sold'} ${size.toPrecision(4)} ${market} at ${price.toPrecision(6)}${profit === null ? '' : `, result ${profit.toFixed(2)} after fees`}`;

/** Sends what waits, up to ten trades in one message. What could not be sent stays for the next run. */
export async function sendAlerts() {
  if (!alertService) return;
  const now = Date.now();
  // Reserved for half a minute, so that two runs at once do not send the same.
  const trades = db.prepare(`UPDATE trades SET alert_after = ? WHERE id IN
    (SELECT id FROM trades WHERE alert_after <= ? AND alert_sent IS NULL ORDER BY id LIMIT 10) RETURNING *`).all(now + 30_000, now);
  if (!trades.length) return;
  trades.sort((a, b) => a.id - b.id);
  try {
    await send(`Paper trades, play money only\n${trades.map(describe).join('\n')}`);
  } catch (error) {
    // For the page, and so that the next run tries it again.
    for (const { id } of trades) db.prepare('UPDATE trades SET alert_after = 1 WHERE id = ?').run(id);
    throw error;
  }
  for (const { id } of trades) db.prepare('UPDATE trades SET alert_sent = ? WHERE id = ?').run(Date.now(), id);
}
