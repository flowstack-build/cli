// Sends orders and cancels, and keeps track of what is known about each one.
import { safeMessage } from './api-wallet';
import type { TradingAccount } from './account';
import { priceDecimals } from './format';
import { describe, describePage, difference, HoldingsReader, isSame, MOMENT } from './holdings';
import type { Market } from './hyperliquid';
import type { Exchange, NewOrder, Order, OrderError, Position } from './signing-client';
import { forgetOrder, rememberOrder, unansweredOrders, type UnansweredOrder } from './unanswered-orders';

/** Longer than the 20 seconds after which the client reports that it could not send an order. */
const ANSWER_TIMEOUT = 25_000;

/**
 * `pending`: sent, no answer yet. `confirmed`: the exchange accepted it, which does not mean filled. `rejected`: nothing happened.
 * `unknown`: no answer in time, so it may or may not have happened. Only the trader decides what to do then.
 * `canceled`: a check found that the exchange canceled it. A part of it may have filled before.
 * `onHold`: not sent, because the page may not show yet what the account holds. `message` says why. Try again later.
 */
export type RequestState = 'pending' | 'confirmed' | 'rejected' | 'unknown' | 'canceled' | 'onHold';

export interface OrderRequest {
  id: number;
  /** The address of the account it was sent for. */
  account: string;
  /** What it is for: one form, one position or one order. */
  purpose: string;
  symbol: string;
  title: string;
  state: RequestState;
  message: string;
  /** Asks the exchange whether an `unknown` order exists. It never sends the order again. */
  check?: () => Promise<void>;
  /** Finds the order at the exchange. Only orders have one, not cancels. */
  clientOrderId?: string;
  /** Sending it twice does no harm, because it can only close. So an answer that never comes keeps nobody from closing. */
  reduceOnly?: boolean;
}

/** The listed markets by coin, with their prices, and whether those are live at this moment. */
export interface Prices { markets: ReadonlyMap<string, Market>; isLive(): boolean }

const isAbove0 = (value = NaN) => value > 0 && Number.isFinite(value);
/** Whether a number has no more than this many decimals. */
const fits = (value: number, decimals: number) => Math.abs(value * 10 ** decimals - Math.round(value * 10 ** decimals)) < 1e-6;
/** True while the request may still change what the account holds, for all that this page knows. */
const isOpen = ({ state, check, reduceOnly }: OrderRequest) => state === 'pending' || (state === 'unknown' && !!check && !reduceOnly);

/** Never create a second one: use `desk` in src/trading.ts. Another desk would not see the orders of this one. */
export class OrderDesk {
  /** Newest first. */
  requests: OrderRequest[] = [];
  private sent = 0;
  /** The last request that got its answer. At first the opening of the page counts: an older page may have just ordered. */
  private lastChange = { at: performance.now(), what: 'The page was opened' };
  private holdings = new HoldingsReader();

  constructor(private account: Pick<TradingAccount, 'status' | 'exchange' | 'address'>, private prices: Prices, private onChange: () => void) {
    this.requests = unansweredOrders().map(order => {
      const message = 'The page was closed before the exchange answered. This order may or may not have been placed. Do not place it again before you have checked.';
      const request: OrderRequest = { ...order, id: ++this.sent, state: 'unknown', message };
      request.check = () => this.lookUp(request, order);
      return request;
    });
  }

  /** True while an order has no clear answer, so that leaving the page would lose sight of it. */
  get hasOpenQuestions() {
    return this.requests.some(isOpen);
  }

  /** True while a second order for the same purpose could be a duplicate of the first. */
  isBusy(purpose: string) {
    return this.requests.some(request => request.purpose === purpose && isOpen(request));
  }

  /**
   * Why what this page and Hyperliquid showed at the moment `asOf` may not be everything yet, or undefined. A request in any
   * coin counts, also a cancel or a trader's click: a strategy may have one maximum over all of them.
   */
  private unsettled(asOf = performance.now()): string | undefined {
    const open = this.requests.find(isOpen);
    if (open) return `"${open.title}" (${open.symbol}) has no clear answer yet.`;
    if (asOf < this.lastChange.at + MOMENT) return `${this.lastChange.what} a moment ago. The next order can go out 2 seconds after that.`;
    if (this.account.exchange?.store.loaded.ordersStale) return 'The trading server is still reading the open orders again.';
  }

  /** The name to order a coin by: 'BTC' trades as 'BTC-PERP'. Undefined until the trading server has sent this market. */
  symbol(coin: string): string | undefined {
    return this.account.exchange?.store.markets.find(({ id }) => isSame(coin, id))?.symbol;
  }

  /** Why no order can open or grow a position in this coin now, or undefined. Closing and cancelling never depend on it. */
  blocked(coin: string): string | undefined {
    const market = this.prices.markets.get(coin);
    if (!market) return 'This market is not available, so it takes no new orders. You can still close positions and cancel orders.';
    if (!this.prices.isLive()) return 'Prices are paused. New orders are possible once they are live again.';
    // The signing client would use the mark price instead, and a delisted market keeps its last one.
    if (!isAbove0(market.price)) return `${coin} has no price right now. New orders are possible once it has one.`;
    if (!this.symbol(coin)) return `${coin} cannot be traded yet: the trading server has not sent this market.`;
  }

  /** Why an order must not be sent, or undefined. A price on the page can be NaN, and so is what is calculated from it. */
  problemWith({ symbol, type, amount, price, reduceOnly }: NewOrder): string | undefined {
    if (!isAbove0(amount)) return 'Enter a size above 0.';
    if (type === 'limit' && !isAbove0(price)) return 'Enter a limit price above 0.';
    // Nothing else may keep a trader from closing a position.
    if (reduceOnly) return;
    const id = this.account.exchange?.store.markets.find(market => market.symbol === symbol)?.id ?? '';
    const market = [...this.prices.markets.values()].find(({ coin }) => isSame(coin, id));
    const problem = this.blocked(market?.coin ?? '');
    if (problem || !market) return problem;
    // The client would round these, and then the order would not be what was asked for.
    const priceSteps = priceDecimals(price!, market.sizeDecimals);
    if (!fits(amount, market.sizeDecimals)) return `${market.coin} sizes go in steps of ${Number(`1e-${market.sizeDecimals}`)}.`;
    if (type === 'limit' && !fits(price!, priceSteps)) return `${market.coin} prices near ${price} go in steps of ${Number(`1e-${priceSteps}`)}.`;
  }

  /**
   * Sends one order, once, and resolves with the request when it has an answer or the answer is `unknown`.
   * Sends nothing and resolves with undefined while the account is not connected or `isBusy(purpose)`, with a `rejected`
   * request if there is a `problemWith()` the order, and with an `onHold` one unless this page shows the same positions and
   * open orders as Hyperliquid itself, in all coins. `isClick` is only for a trader's own click on a button, which goes out without that.
   */
  async place(order: NewOrder, title: string, { purpose = 'ticket', isClick = false } = {}): Promise<OrderRequest | undefined> {
    const { exchange, address } = this.account;
    const canSend = () => this.account.status === 'connected' && this.account.exchange === exchange && !this.isBusy(purpose);
    if (!exchange || !address || !canSend()) return;
    if (!isClick && !order.reduceOnly && !this.problemWith(order)) {
      const onHold = await this.checkHoldings(exchange, address);
      const reason = onHold();
      if (reason) return { id: ++this.sent, account: address, purpose, symbol: order.symbol, title, state: 'onHold', message: `Not sent: ${reason}` };
      if (!canSend()) return;
    }
    const request = this.add(purpose, order.symbol, title, address);
    let clientOrderId: string;
    try {
      const problem = this.problemWith(order);
      if (problem) throw new Error(problem);
      const id = exchange.mintClientOrderId(order);
      if (!id) throw new Error('The order is too large for one order, or this market is not ready.');
      clientOrderId = id;
    } catch (error) {
      // Not `settle`: nothing was sent, so no other order has to wait for it.
      Object.assign(request, { state: 'rejected', message: `Not sent: ${safeMessage(error)}` });
      this.onChange();
      return request;
    }

    const unanswered = { clientOrderId, account: address, symbol: order.symbol, reduceOnly: order.reduceOnly, purpose, title, sentAt: Date.now() };
    Object.assign(request, { clientOrderId, reduceOnly: order.reduceOnly });
    request.check = () => this.lookUp(request, unanswered);
    rememberOrder(unanswered);
    await this.send(request, async () => {
      await exchange.placeOrderWithClientOrderId({ ...order, clientOrderId });
      return 'Accepted by the exchange.';
    });
    if (request.state === 'unknown') await request.check();
    return request;
  }

  /**
   * Compares what this page shows now, which the caller decided on, with Hyperliquid's answer. The result tells why the order
   * must wait. Call it right before sending: of several orders that waited for the same answer, only the first may go out.
   */
  private async checkHoldings(exchange: Exchange, address: string): Promise<() => string | undefined> {
    const reason = this.unsettled();
    if (reason) return () => reason;
    const listed = new Set([...this.prices.markets.keys()].map(coin => coin.toLowerCase()));
    const symbols = new Map(exchange.store.markets.map(({ id, symbol }) => [id.toLowerCase(), symbol] as const).filter(([id]) => listed.has(id)));
    const shown = describePage(exchange, symbols);
    const answer = await this.holdings.read(address).catch(safeMessage);
    return () => {
      const reason = typeof answer === 'string' ? answer : this.unsettled(answer.asOf);
      const symbol = typeof answer === 'string' ? undefined : difference(shown, describe(answer, symbols)) ?? difference(shown, describePage(exchange, symbols));
      this.holdings.note(!!(reason ?? symbol));
      return reason ?? (symbol && `Waiting until this page shows the same position and open orders in ${symbol} as Hyperliquid. If that takes minutes, open the page again.`);
    };
  }

  private async lookUp(request: OrderRequest, { clientOrderId, account, symbol, sentAt }: UnansweredOrder) {
    let state: RequestState = 'unknown';
    let message = 'The exchange has not shown this order yet. Look at your open orders and positions before you place it again.';
    try {
      // The trader may have reconnected since, or connected another account.
      if (this.account.address !== account || !this.account.exchange) throw new Error(`Connect account ${account} to check it.`);
      const result = await this.account.exchange.findOrderByClientOrderId(symbol, clientOrderId);
      if (result.found && result.order.status === 'canceled') [state, message] = ['canceled', 'The exchange canceled this order. If a part of it filled first, it is in your positions.'];
      else if (result.found) [state, message] = ['confirmed', `The exchange has this order. ${result.order.status === 'closed' ? 'It has filled' : `Its status is ${result.order.status}`}.`];
      // Also when the connection broke while sending, the order can arrive until its time is over.
      else if (result.definitive && Date.now() - sentAt >= ANSWER_TIMEOUT) [state, message] = ['rejected', 'The exchange does not have this order. Nothing was placed.'];
    } catch (error) {
      message = `The check failed, so this order may or may not exist. ${safeMessage(error)}`;
    }
    if (request.state === 'unknown') this.settle(request, state, message);
  }

  /** Closes a whole position at the market price. */
  close({ symbol, side, contracts }: Position) {
    const order = { symbol, side: side === 'long' ? 'sell' : 'buy', type: 'market', amount: contracts, reduceOnly: true } as const;
    return this.place(order, `Close ${symbol} ${side}`, { purpose: `close ${symbol}` });
  }

  /** Also works while reconnecting: at worst the order is already gone. */
  async cancel(order: Order): Promise<OrderRequest | undefined> {
    const { exchange, address } = this.account;
    const purpose = `cancel ${order.id}`;
    if (!exchange || !address || this.isBusy(purpose)) return;
    const request = this.add(purpose, order.symbol, `Cancel ${order.side} ${order.symbol}`, address);
    await this.send(request, async () => {
      await exchange.cancelOrders([order]);
      // The client reports success also when the order filled just before the cancel.
      return 'No longer open. If it filled first, it is in your positions.';
    });
    return request;
  }

  dismiss(request: OrderRequest) {
    this.requests = this.requests.filter(other => other !== request);
    if (request.clientOrderId) forgetOrder(request.clientOrderId);
    this.onChange();
  }

  private add(purpose: string, symbol: string, title: string, account: string) {
    const request: OrderRequest = { id: ++this.sent, account, purpose, symbol, title, state: 'pending', message: 'Waiting for the exchange.' };
    // A finished request gives way to the next one for the same purpose.
    for (const other of this.requests.filter(other => other.purpose === purpose)) this.dismiss(other);
    this.requests = [request, ...this.requests];
    this.onChange();
    return request;
  }

  private async send(request: OrderRequest, run: () => Promise<string>) {
    const unknown = request.check
      ? 'It may or may not have been placed. Do not place it again before you have checked.'
      : 'It may or may not have worked. If the order is still listed, cancel it again.';
    const timer = setTimeout(() => {
      if (request.state === 'pending') this.settle(request, 'unknown', `No answer from the exchange yet. ${unknown}`);
      if (request.state === 'unknown') void request.check?.();
    }, ANSWER_TIMEOUT + 500); // Browsers round their clocks, and `lookUp` must not come too early.
    try {
      this.settle(request, 'confirmed', await run());
    } catch (error) {
      const { outcome, venueMessage } = error as OrderError;
      const reason = safeMessage(venueMessage || error);
      if (outcome === 'rejected') this.settle(request, 'rejected', `Rejected by the exchange: ${reason}`);
      else if (outcome === 'notSent') this.settle(request, 'rejected', `Not sent: ${reason}`);
      // A check may have found the order already.
      else if (request.state !== 'confirmed') this.settle(request, 'unknown', `${reason} ${unknown}`);
    } finally {
      // An order without a clear answer is looked up once more when its time is over.
      if (request.state !== 'unknown') clearTimeout(timer);
    }
  }

  private settle(request: OrderRequest, state: RequestState, message: string) {
    Object.assign(request, { state, message });
    this.lastChange = { at: performance.now(), what: `The last ${request.clientOrderId ? 'order' : 'cancel'} in ${request.symbol} was` };
    if (state !== 'unknown' && request.clientOrderId) forgetOrder(request.clientOrderId);
    // A late answer matters even if the trader has dismissed the request.
    if (state !== 'unknown' && !this.requests.includes(request)) this.requests = [request, ...this.requests];
    this.onChange();
  }
}
