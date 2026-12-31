// Orders that were sent but have no clear answer, kept in this browser so that a reload does not lose sight of them.
// Nothing here is secret.
const STORAGE_KEY = 'unanswered-orders';

export interface UnansweredOrder {
  /** Finds the order again at the exchange. */
  clientOrderId: string;
  account: string;
  symbol: string;
  reduceOnly: boolean;
  purpose: string;
  title: string;
}

export function unansweredOrders(): UnansweredOrder[] {
  // Whatever is stored there, also something that is not a list, must never stop the page.
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]').filter((order?: UnansweredOrder) => order?.clientOrderId); } catch { return []; }
}

export function rememberOrder(order: UnansweredOrder) { save([...unansweredOrders(), order]); }

export function forgetOrder(clientOrderId: string) {
  save(unansweredOrders().filter(order => order.clientOrderId !== clientOrderId));
}

/** Calls back when another tab of this app has the answer to an order, or its trader has checked it. */
export function onOrderAnswered(listener: () => void) {
  addEventListener('storage', ({ key }) => { if (key === STORAGE_KEY) listener(); });
}

function save(orders: UnansweredOrder[]) {
  // If storage is blocked, the browser's question before leaving the page is all there is.
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(orders)); } catch { /* See above. */ }
}
