// The token that Tealstreet's trading server needs from this app. Free and anonymous: no sign-up.
// The API only issues it to pages on flowstack.build, so not to localhost.
const API_URL = 'https://api.flowstack.build/v1/trade-tokens';
const STORAGE_KEY = 'flowstack-trade-token';
const RENEW_BEFORE = 3_600_000;

/** `expires_at` is in seconds. */
interface TradeToken { token: string; expires_at: number; isRefused?: boolean }
let latest: TradeToken | undefined;

/** A token that still works. Reuses the saved one until its last hour, unless the server refused it. */
export async function getTradeToken(): Promise<string> {
  // The lock makes tabs take turns, so that they share one user instead of each creating their own.
  return navigator.locks.request(STORAGE_KEY, async () => {
    const saved = read();
    const timeLeft = saved && !saved.isRefused ? saved.expires_at * 1_000 - Date.now() : 0;
    if (saved && timeLeft > RENEW_BEFORE) return saved.token;
    try {
      return save(await requestToken(saved?.token));
    } catch (error) {
      if (saved && timeLeft > 0) return saved.token;
      throw error;
    }
  });
}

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
  }).catch(() => { throw new Error('Could not reach Flowstack to start trading. Check your connection and retry.'); });
  // Too old to renew, which happens after 30 days away. Start over as a new user.
  if (response.status === 401 && previous) return requestToken();
  const body = await response.json().catch(() => undefined);
  if (!response.ok || !body?.token) throw new Error(body?.message ?? `Flowstack did not give this app a trade token (HTTP ${response.status}).`);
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
