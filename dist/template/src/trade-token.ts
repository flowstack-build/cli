// The token that Tealstreet's trading server needs from this app. Free and anonymous: no sign-up.
// The API only issues it to pages on flowstack.build and at a domain that was added to the app in Flowstack's dashboard, so not to localhost.
import { unansweredOrders } from './unanswered-orders';

const API_URL = 'https://api.flowstack.build/v1/trade-tokens';
const STORAGE_KEY = 'flowstack-trade-token';
const RENEW_BEFORE = 3_600_000;
/** A browser reports a refusal by a firewall like a broken connection. So these words must fit both. */
const NO_TOKEN = 'This app could not get a trading pass from Flowstack. If the prices above are moving, your connection is fine and the problem is on our side.';
/** Flowstack refuses a domain that it does not know, and browsers show the page nothing of that either. So whose problem it is, nobody can say here. */
const NO_TOKEN_AT_OWN_DOMAIN = 'This app could not get a trading pass from Flowstack.';
const UNKNOWN_DOMAIN = 'If it stays like this, this domain may not be connected to the app at Flowstack. Then trade at the app\'s flowstack.build address.';

/** Whether an order can have been sent: since this page was opened, or before, if it still has no answer. From then on, no message here says that none was. */
export const orders = { canBeSent: unansweredOrders().length > 0 };
const noOrder = () => !orders.canBeSent && 'No order was sent, and your money is not affected.';

/**
 * Whether this page is at a domain of the app's owner, as far as the page can see. Only Flowstack knows whether the domain belongs to this app.
 * Not for localhost, or a computer in the same network.
 */
export const isAtOwnDomain = () => location.protocol === 'https:' && /\.[a-z][a-z0-9-]+$/.test(location.hostname) && !/\.(?:flowstack\.build|local|localhost|internal|test)$/.test(location.hostname);

/** `expires_at` is in seconds. */
interface TradeToken { token: string; expires_at: number; isRefused?: boolean }
let latest: TradeToken | undefined;

/** A token that still works. Reuses the saved one until its last hour, unless the server refused it. */
export const getTradeToken = () => takeToken(false);

/** With `isNew`, only one that Flowstack gives now. */
async function takeToken(isNew: boolean): Promise<string> {
  // The lock makes tabs take turns, so that they share one user instead of each creating their own.
  return navigator.locks.request(STORAGE_KEY, async () => {
    const saved = read();
    const timeLeft = saved && !saved.isRefused ? saved.expires_at * 1_000 - Date.now() : 0;
    if (!isNew && saved && timeLeft > RENEW_BEFORE) return saved.token;
    try {
      return save(await requestToken(saved?.token));
    } catch (error) {
      if (!isNew && saved && timeLeft > 0) return saved.token;
      throw error;
    }
  });
}

/**
 * The name of this app at Flowstack, such as "my-app". At a domain of its owner, only the token says it: it is for "my-app:<user>". The saved one can be from
 * before the domain went to another app, whose key would then end that of the app before. Flowstack renews none for another app, so this always asks.
 */
export async function appOfToken(): Promise<string> {
  const [, claims = ''] = (await takeToken(true)).split('.');
  let user: unknown;
  try { user = JSON.parse(atob(claims.replaceAll('-', '+').replaceAll('_', '/'))).userId; } catch { /* Not a token as we know it. */ }
  const app = /^([a-z0-9]+(?:-[a-z0-9]+)*):/.exec(String(user))?.[1];
  if (!app) throw new Error(`This page could not find out which app it is at Flowstack.${noOrder() ? ` ${noOrder()}` : ''} Try again in a few minutes.`);
  return app;
}

const noToken = () => (isAtOwnDomain()
  ? [NO_TOKEN_AT_OWN_DOMAIN, noOrder(), 'Try again in a few minutes.', UNKNOWN_DOMAIN]
  : [NO_TOKEN, noOrder(), 'Please try again in a few minutes.']).filter(Boolean).join(' ');

/** Marks a token that the trading server refused, so that no tab uses it again, not even after a reload. */
export function refuseTradeToken(token: string) {
  const saved = read();
  // Another tab may have a newer one already.
  if (saved?.token === token) save({ ...saved, isRefused: true });
}

async function requestToken(previous?: string): Promise<TradeToken> {
  // `renew` keeps the same user. Without it the API creates a new one.
  const response = await fetch(previous ? `${API_URL}?renew=1` : API_URL, {
    method: 'POST',
    headers: previous ? { authorization: `Bearer ${previous}` } : {},
    signal: AbortSignal.timeout(10_000),
  }).catch(() => { throw new Error(noToken()); });
  // Too old to renew, which happens after 30 days away. Start over as a new user.
  if (response.status === 401 && previous) return requestToken();
  const body = await response.json().catch(() => undefined);
  if (!response.ok || !body?.token) throw new Error(body?.message ?? `${noToken()} (HTTP ${response.status})`);
  return { token: body.token, expires_at: body.expires_at };
}

function read(): TradeToken | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null');
    if (typeof saved?.token === 'string' && typeof saved.expires_at === 'number') return saved;
  } catch { /* Storage is blocked or damaged: use the copy in memory. */ }
  return latest;
}

function save(token: TradeToken): string {
  latest = token;
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(token)); } catch { /* It lasts until the page closes. */ }
  return token.token;
}
