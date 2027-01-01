// Orders that were sent but have no clear answer, kept in this browser so that a reload does not lose sight of them.
// Nothing here is secret.
const STORAGE_KEY = 'unanswered-orders';
/**
 * How long an order without an answer may still arrive after the trader has checked it. Hyperliquid itself would take it for two days.
 * But nothing sends it a second time, and the client gives up after 20 seconds.
 */
export const ARRIVES = 60_000;

export interface UnansweredOrder {
  /** Finds the order again at the exchange. */
  clientOrderId: string;
  account: string;
  symbol: string;
  reduceOnly: boolean;
  purpose: string;
  title: string;
  /** When the trader pressed "I checked it". The order stays here for `ARRIVES` after that. */
  checkedAt?: number;
}

/** How long a checked order still counts. A clock that was set to another time since then must not hold anybody up. */
const timeLeft = ({ checkedAt = -Infinity }: UnansweredOrder) => {
  const left = checkedAt + ARRIVES - Date.now();
  return left <= ARRIVES ? left : 0;
};

function stored(): UnansweredOrder[] {
  // Whatever is stored there, also something that is not a list, must never stop the page.
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]').filter((order?: UnansweredOrder) => order?.clientOrderId); } catch { return []; }
}

export const unansweredOrders = () => stored().filter(({ checkedAt }) => !checkedAt);

export function rememberOrder(order: UnansweredOrder) { save([...stored(), order]); }

/** There is an answer. */
export function forgetOrder(clientOrderId: string) { save(stored().filter(order => order.clientOrderId !== clientOrderId)); }

/** There is none, and the trader has looked. */
export function checkOrder(clientOrderId: string) { save(stored().map(order => order.clientOrderId === clientOrderId ? { ...order, checkedAt: Date.now() } : order)); }

/** For how many milliseconds a checked order of this account may still arrive in this coin. Not above 0 if there is none. */
export const mayArriveFor = (account: string, symbol: string) => Math.max(0, ...stored().filter(order => order.account === account && order.symbol === symbol).map(timeLeft));

/** Calls back when another tab of this app has the answer to an order, or its trader has checked it. */
export function onOrderAnswered(listener: () => void) {
  addEventListener('storage', ({ key }) => { if (key === STORAGE_KEY) listener(); });
}

function save(orders: UnansweredOrder[]) {
  // If storage is blocked, the browser's question before leaving the page is all there is.
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(orders.filter(order => !order.checkedAt || timeLeft(order) > 0))); } catch { /* See above. */ }
}
