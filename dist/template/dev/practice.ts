// Practice: made-up money for trying the trading buttons. `npm run dev` loads this file in place of src/signing-client.ts, so that
// nothing on the page can sign an order. It is never part of a build, and does nothing at any address but localhost.
import { fetchMarkets, type Market } from '../src/hyperliquid';
import type * as Real from '../src/signing-client';

export const IS_PRACTICE: boolean = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
export const TRADING_SERVER = 'practice';
/** vite.config.ts stops every build that has this in it, so never change it. */
const MARKER = 'flowstack-practice-never-deploy';
const ACCOUNT = `0x${'0'.repeat(39)}1`;
/** Everybody can know this key. */
const [KEY, ITS_ADDRESS] = [`0x${'1'.repeat(64)}`, '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a'];
const BALANCE = 1_000;
/** The size of each position in dollars, below 0 for a short one. Hyperliquid closes one below $10 only as a whole. */
const START: Record<string, number> = { BTC: 300, ETH: -200, SOL: 6 };
/** What the next orders do. Whoever tries a button chooses it in the bar. */
const FATES = {
  fill: 'fill', refused: 'are refused', partly: 'fill only in part', late: 'fill, and show 4 seconds late',
  lost: 'fill, but the answer gets lost', arriveLate: 'get no answer, and arrive after 30 seconds',
};

const fate = document.createElement('select');
/** What the account really holds. `store`, which the page reads, gets a copy that can be late. */
const positions = new Map<string, { size: number; entry: number }>();
const leverages = new Map<string, number>();
let [orders, markets]: [Real.Order[], Market[]] = [[], []];
let live: ReadonlyMap<string, Market>;
let exchange: Real.Exchange | undefined;

const answerTime = () => new Promise(done => setTimeout(done, 300));
const failure = (outcome: string, message: string) => Object.assign(new Error(message), { outcome, venueMessage: message });
const symbolOf = (coin: string) => `${coin.toUpperCase()}-PERP`;
const marketOf = (symbol: string) => markets.find(({ coin }) => symbolOf(coin) === symbol)!;
const priceOf = ({ coin, price }: Market) => live.get(coin)?.price || price;
const sizeOf = ({ coin }: Market) => positions.get(coin)?.size ?? 0;
const leverageOf = ({ coin, maxLeverage }: Market) => leverages.get(coin) ?? Math.min(10, maxLeverage);
const held = () => markets.filter(sizeOf);

export const isFeeApproved: typeof Real.isFeeApproved = async () => true;
export const loadApprovals: typeof Real.loadApprovals = async () => { throw new Error('Practice has no wallets. Try this on a preview.'); };
export const loadSigningClient: typeof Real.loadSigningClient = async () => {
  if (!IS_PRACTICE) throw new Error('Practice runs only on localhost.');
  return () => ({
    async addAccount({ onCurrent }) {
      // Not at the top: that file needs this one first.
      live = (await import('../src/trading')).prices.markets;
      if (!exchange) markets = await fetchMarkets().catch(() => { throw new Error('Practice did not start. Reload the page.'); });
      exchange ??= makeExchange();
      onCurrent(true);
      return { exchange, ready: Promise.resolve() };
    },
    close() {},
  });
};

/** What is left of an order. One that only closes never fills more than there is. */
const leftOf = ({ symbol, side, amount, filled, reduceOnly }: Real.Order) =>
  Math.min(amount - filled, reduceOnly ? Math.max(0, sizeOf(marketOf(symbol)) * (side === 'buy' ? -1 : 1)) : Infinity);

/** Fills an order at the price on the page: half of what is left if the bar says so. Only a limit order then stays open with its rest. */
function fill(order: Real.Order) {
  const market = marketOf(order.symbol), before = sizeOf(market), price = priceOf(market), isPartly = fate.value === 'partly';
  const rounded = (size: number) => Number(size.toFixed(market.sizeDecimals)), size = rounded(leftOf(order) / (isPartly ? 2 : 1));
  const change = order.side === 'buy' ? size : -size, after = rounded(before + change), entry = positions.get(market.coin)?.entry ?? price;
  positions.set(market.coin, { size: after, entry: before * change >= 0 ? (before * entry + change * price) / (before + change) : before * after < 0 ? price : entry });
  order.filled = rounded(order.filled + size);
  if (order.type === 'market' || !isPartly) order.status = order.filled < order.amount ? 'canceled' : 'closed';
  // As at Hyperliquid, an order that can only close goes with its position.
  for (const other of orders) if (other.status === 'open' && !leftOf(other)) other.status = 'canceled';
  orders = orders.filter(({ status }) => status === 'open');
}

/** Why Hyperliquid would refuse this order, mostly in its words. */
function problemWith({ symbol, side, type, amount, price = priceOf(marketOf(symbol)), reduceOnly }: Real.NewOrder): string | undefined {
  const before = sizeOf(marketOf(symbol)), after = Math.abs(before + (side === 'buy' ? amount : -amount));
  if (fate.value === 'refused') return 'Refused, as chosen in the practice bar.';
  if (type !== 'market' && type !== 'limit') return 'Practice has no stop losses and no take profits. Try them on a preview.';
  if (reduceOnly && (side === 'buy' ? before >= 0 : before <= 0)) return 'Reduce only order would increase position.';
  if (amount * price < 10 && !(reduceOnly && amount >= Math.abs(before))) return 'Order must have minimum value of $10.';
  if (!reduceOnly && after > Math.abs(before) && after * price / leverageOf(marketOf(symbol)) > BALANCE) return 'Insufficient margin to place order.';
}

function makeExchange(): Real.Exchange {
  const [listeners, warnings, sent] = [new Set<() => void>(), new Set<(message: string) => void>(), new Map<string, Real.Order>()];
  let [version, showAt] = [0, 0];
  const store: Real.Exchange['store'] = {
    markets: markets.map(({ coin }) => ({ id: coin, symbol: symbolOf(coin) })), orders: [], positions: [], balance: { total: BALANCE, free: BALANCE },
    loaded: { orders: true, positions: true, balance: true }, fetchedLeverage: Object.fromEntries(markets.map(({ coin }) => [symbolOf(coin), { marginType: 'cross' }])),
    getTickersVersion: () => version, subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
  };
  function show() {
    if (performance.now() < showAt) return;
    store.positions = held().map(market => ({ market, ...positions.get(market.coin)! })).map(({ market, size, entry }) => ({
      symbol: symbolOf(market.coin), side: size > 0 ? 'long' : 'short', contracts: Math.abs(size), entryPrice: entry, unrealizedPnl: (priceOf(market) - entry) * size, liquidationPrice: null,
    }));
    store.orders = orders.map(order => ({ ...order }));
    listeners.forEach(listener => listener());
  }
  /** Answers like Hyperliquid after a change: the page may hear of it late, and the answer itself can get lost. */
  function answered<T>(result: T): T {
    if (fate.value === 'late') showAt = performance.now() + 4_000;
    show();
    if (fate.value === 'lost') throw failure('unknown', 'No answer.');
    return result;
  }
  const isAtPrice = ({ symbol, side, price }: Real.Order) => side === 'buy' ? priceOf(marketOf(symbol)) <= price : priceOf(marketOf(symbol)) >= price;
  /** An order reaches the exchange, which refuses it, fills it or lets it wait for its price. */
  function arrive({ clientOrderId, ...wanted }: Real.NewOrder & { clientOrderId: string }) {
    const problem = problemWith(wanted);
    if (problem) throw failure('rejected', problem);
    const order: Real.Order = { price: priceOf(marketOf(wanted.symbol)), ...wanted, id: String(sent.size + 1), status: 'open', filled: 0, clientOrderId };
    sent.set(clientOrderId, order);
    orders = [...orders, order];
    if (isAtPrice(order)) fill(order);
    if (order.type === 'market' && order.filled < order.amount) warnings.forEach(tell => tell(`Only ${order.filled} of ${order.amount} ${order.symbol} was filled by your market ${order.side}. The rest was cancelled.`));
    return { orderIds: [order.id] };
  }

  for (const market of markets) if (market.coin in START) positions.set(market.coin, { size: Number((START[market.coin]! / market.price).toFixed(market.sizeDecimals)), entry: market.price });
  show();
  setInterval(() => {
    version++;
    // While the bar says "in part", the rest of an order stays open, so that there is time to look at it.
    for (const order of orders) if (order.status === 'open' && isAtPrice(order) && !(fate.value === 'partly' && order.filled)) fill(order);
    show();
  }, 1_000);

  return {
    store,
    on: (event: string, listener: (message: string) => void) => { if (event === 'warning') warnings.add(listener); },
    off: (_event, listener) => { warnings.delete(listener); },
    mintClientOrderId: () => crypto.randomUUID(),
    async placeOrderWithClientOrderId(order) {
      await answerTime();
      if (fate.value !== 'arriveLate') return answered(arrive(order));
      // By then, nobody hears why it was refused.
      setTimeout(() => { try { arrive(order); } catch { /* See above. */ } show(); }, 30_000);
      throw failure('unknown', 'No answer.');
    },
    async findOrderByClientOrderId(_symbol, clientOrderId) {
      await answerTime();
      const order = sent.get(clientOrderId);
      return order && fate.value !== 'lost' ? { found: true, order } : { found: false };
    },
    async cancelOrders(wanted) {
      await answerTime();
      if (fate.value === 'refused' || !wanted.every(({ id }) => orders.some(order => order.id === id))) throw failure('rejected', 'Order was never placed, already canceled, or filled.');
      for (const order of orders) if (wanted.some(({ id }) => id === order.id)) order.status = 'canceled';
      orders = orders.filter(({ status }) => status === 'open');
      return answered(undefined);
    },
    async setLeverage(symbol, leverage) { await answerTime(); leverages.set(marketOf(symbol).coin, leverage); },
  };
}

/** What Hyperliquid and our API would say about this account. Undefined for all else, such as prices and other accounts: that is real. */
function answer(url: string, init?: RequestInit): unknown {
  if (url.startsWith('https://api.flowstack.build/')) return { token: 'practice', expires_at: Date.now() / 1_000 + 86_400 };
  if (!url.startsWith('https://api.hyperliquid.xyz/')) return undefined;
  if (url.endsWith('/exchange')) throw new Error('Practice sends nothing to Hyperliquid.');
  const { type, user, coin } = JSON.parse(String(init?.body ?? '{}'));
  if (user === ITS_ADDRESS) return { role: 'agent', data: { user: ACCOUNT } };
  if (user !== ACCOUNT) return undefined;
  switch (type) {
    case 'activeAssetData': return { leverage: { type: 'cross', value: leverageOf(live.get(coin)!) } };
    case 'clearinghouseState': return { time: Date.now(), assetPositions: held().map(market => ({ position: { coin: market.coin, szi: String(sizeOf(market)) } })) };
    case 'frontendOpenOrders': return orders.map(({ symbol, id, amount, filled, reduceOnly }) => ({ coin: marketOf(symbol).coin, oid: Number(id), sz: String(amount - filled), reduceOnly }));
    case 'userAbstraction': return 'unifiedAccount';
    case 'spotClearinghouseState': return { balances: [] };
  }
  console.error(`The practice account has no "${type}". Try this on a preview.`);
  throw new Error('Not in practice.');
}

const BELOW = 'var(--top-bar)';
/** What an element had in `style.top` before. */
const ownTops = new WeakMap<HTMLElement, string>();
/** On a wide screen the market and the list scroll by themselves, and on a phone the page does. */
function isInScrollArea({ parentElement: area }: HTMLElement): boolean {
  return !!area && area !== document.body && (!['visible', 'clip'].includes(getComputedStyle(area).overflowY) || isInScrollArea(area));
}

function start() {
  const { fetch } = window;
  window.fetch = async (input, init) => {
    const found = answer(String(input instanceof Request ? input.url : input), init);
    return found === undefined ? fetch(input, init) : Response.json(found);
  };
  // Each reload starts anew.
  localStorage.setItem('hyperliquid-api-wallet', JSON.stringify({ account: ACCOUNT, privateKey: KEY }));
  localStorage.removeItem('unanswered-orders');

  const title = Object.getOwnPropertyDescriptor(Document.prototype, 'title')!;
  Object.defineProperty(document, 'title', { configurable: true, get: () => title.get!.call(document).replace(/^PRACTICE /, ''), set: text => title.set!.call(document, `PRACTICE ${text}`) });
  document.title += '';
  const [bar, style, label] = ['div', 'style', 'label'].map(tag => document.createElement(tag)) as [HTMLElement, HTMLElement, HTMLElement];
  bar.id = MARKER;
  style.textContent = `html:root { padding-top: var(--top-bar); scroll-padding-top: var(--top-bar); }
    #${MARKER} { position: fixed; inset: 0 0 auto; z-index: 2147483647; display: flex; flex-wrap: wrap; gap: 4px 16px; align-items: center; padding: 6px 16px;
      background: repeating-linear-gradient(135deg, #f5c542 0 14px, #ffd966 14px 28px); color: #000; font: 600 14px/1.45 system-ui, sans-serif; }
    #${MARKER} select { max-width: 100%; background: #fff; color: #000; font: inherit; }
    #ways, #disconnect, #connect-saved, #use-hyperliquid { display: none !important; }
    :is(#balance, #ticket-note):not(:empty)::before, .question > span:first-child::before { content: "PRACTICE "; color: #f5c542; font-weight: 700; }`;
  fate.append(...Object.entries(FATES).map(([value, textContent]) => Object.assign(document.createElement('option'), { value, textContent })));
  fate.value = 'fill';
  label.append('The next orders ', fate);
  bar.append('PRACTICE. Made-up money, no real orders.', label, style);
  // Next to the body and not in it, so that no design of the app moves or hides it.
  document.documentElement.append(bar);
  setInterval(() => {
    document.documentElement.style.setProperty('--top-bar', `${bar.offsetHeight}px`);
    // What the app keeps at the top of the page goes below the bar, but not what stays at the top of an area that scrolls by itself.
    for (const element of document.body.querySelectorAll<HTMLElement>('*')) {
      const { position, top } = getComputedStyle(element), isOurs = element.style.top === BELOW;
      if (top !== '0px' && !isOurs) continue;
      const isAtTop = position === 'fixed' || position === 'sticky' && !isInScrollArea(element);
      if (isAtTop && !isOurs) ownTops.set(element, element.style.top);
      if (isAtTop !== isOurs) element.style.top = isAtTop ? BELOW : ownTops.get(element) ?? '';
    }
  }, 250);
}
if (IS_PRACTICE) start();
