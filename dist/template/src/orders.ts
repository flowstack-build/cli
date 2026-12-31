// Sends orders and cancels, and keeps track of what is known about each one.
import { safeMessage } from './api-wallet';
import type { TradingAccount } from './account';
import { priceDecimals } from './format';
import { describe, describePage, difference, HoldingsReader, isSame, MOMENT } from './holdings';
import { fetchLeverage, type Leverage, type Market } from './hyperliquid';
import { within } from './pause';
import type { Exchange, NewOrder, Order, OrderError, Position } from './signing-client';
import { forgetOrder, rememberOrder, unansweredOrders, type UnansweredOrder } from './unanswered-orders';

/** Longer than the 20 seconds after which the client reports that it could not send an order. */
const ANSWER_TIMEOUT = 25_000;
/** How long `place` waits for the check of an order without an answer. The check goes on after that, and its result still counts. */
const CHECK_TIMEOUT = 5_000;
/** How long the question what became of an order may take. */
const LOOKUP_TIMEOUT = 10_000;
/** How many finished requests stay on the page. A strategy makes hundreds in an hour. */
const KEPT = 20;
/** All that an order can say here. The client ignores other fields without a word: a market order with a `triggerPrice` sells at once. */
const FIELDS = ['symbol', 'side', 'type', 'amount', 'price', 'reduceOnly'];
const TYPES = ['market', 'limit', 'stop_market', 'take_profit_market'];

/**
 * `pending`: sent, no answer yet. `confirmed`: the exchange accepted it, which does not mean filled. `rejected`: nothing happened.
 * `notSent`: it did not leave this page. `message` says why.
 * `unknown`: no answer in time, so it may or may not have happened. Only the trader decides what to do then.
 * `canceled`: a check found that the exchange canceled it. A part of it may have filled before.
 * `onHold`: not sent, because the page may not show yet what the account holds. `message` says why. Try again later.
 */
export type RequestState = 'pending' | 'confirmed' | 'rejected' | 'notSent' | 'unknown' | 'canceled' | 'onHold';

/** Say who wants the order: a trader's own click, or code, whose `signal` calls it off until the moment it is sent. */
export type PlaceOptions = {
  purpose?: string;
  /** What the page shows, or is still reading. An order that opens or grows a position is not sent if Hyperliquid has another one by now. */
  leverage?: number | Promise<Leverage | undefined>;
  /** Runs right before the order is sent, to save its ID. If it throws, nothing is sent. */
  beforeSend?: (clientOrderId: string) => void;
} & ({ isClick: true; signal?: AbortSignal } | { isClick?: false; signal: AbortSignal });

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
  /** It can only close, so an answer that never comes keeps nobody from closing again. Of a part of a position, that can close more than was meant. */
  reduceOnly?: boolean;
  /** `notSent`, because the client waits for what became of an earlier order in this coin. It can go out soon. */
  isHeldBack?: boolean;
}

/** The listed markets by coin, with their prices, and whether those are live at this moment. */
export interface Prices { markets: ReadonlyMap<string, Market>; isLive(): boolean }

const isAbove0 = (value = NaN) => value > 0 && Number.isFinite(value);
/** Whether a number has no more than this many decimals. */
const fits = (value: number, decimals: number) => Math.abs(value * 10 ** decimals - Math.round(value * 10 ** decimals)) < 1e-6;
/** Hyperliquid takes sizes and prices only in steps. Orders that open a position are refused instead, by `problemWith`. */
const rounded = (order: NewOrder, market?: Market): NewOrder => !market ? order : {
  ...order,
  amount: Number(order.amount.toFixed(market.sizeDecimals)),
  ...(order.price && { price: Number(order.price.toFixed(priceDecimals(order.price, market.sizeDecimals))) }),
};
/** Why there is no answer. The client's "nothing was sent" is about its last message, which can be the question after the order. */
const reasonOf = (error: unknown) => safeMessage(error).replace(/[;,.]? nothing was sent\b/i, '');
/** True while the request may still change what the account holds, for all that this page knows. */
const isOpen = ({ state, check, reduceOnly }: OrderRequest) => state === 'pending' || (state === 'unknown' && !!check && !reduceOnly);

/** The client's words name its own function. */
const reworded = (error: unknown) => { throw new Error(safeMessage(error).replace('findOrderByClientOrderId', 'The question about an order that was sent')); };

/** What became of an order. Throws if that stays open: over a dead connection, the client itself would wait for half a minute. */
export const findOrder = (exchange: Exchange, symbol: string, clientOrderId: string) =>
  within(exchange.findOrderByClientOrderId(symbol, clientOrderId).catch(reworded), LOOKUP_TIMEOUT, 'There is no answer yet about an order that was sent. The connection may be gone.');

/** Never create a second one: use `desk` in src/trading.ts. Another desk would not see the orders of this one. */
export class OrderDesk {
  /** Newest first. */
  requests: OrderRequest[] = [];
  private sent = 0;
  /** The last request that got its answer. At first the opening of the page counts: an older page may have just ordered. */
  private lastChange = { at: performance.now(), what: 'The page was opened' };
  private holdings = new HoldingsReader();

  constructor(private account: Pick<TradingAccount, 'status' | 'exchange' | 'address' | 'isUpToDate' | 'cannotSend' | 'hasOldPrices'>, private prices: Prices, private onChange: () => void) {
    this.requests = unansweredOrders().map(order => {
      const message = 'The page was closed before the exchange answered, or another tab still waits for the answer. This order may or may not have been placed. Do not place it again before you have checked.';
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
    if (!this.account.isUpToDate) return 'The trading server is still reading the positions and open orders.';
  }

  /** The name to order a coin by: 'BTC' trades as 'BTC-PERP'. Undefined until the trading server has sent this market. */
  symbol(coin: string): string | undefined {
    return this.account.exchange?.store.markets.find(({ id }) => isSame(coin, id))?.symbol;
  }

  /** The listed market behind a symbol such as 'BTC-PERP'. */
  private market(symbol: string): Market | undefined {
    const id = this.account.exchange?.store.markets.find(market => market.symbol === symbol)?.id ?? '';
    return [...this.prices.markets.values()].find(({ coin }) => isSame(coin, id));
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
  problemWith(order: NewOrder): string | undefined {
    const { symbol, side, type, amount, price, reduceOnly } = order;
    const field = Object.entries(order).find(([name, value]) => value !== undefined && !FIELDS.includes(name))?.[0];
    if (field) return `This app cannot send "${field}". The order would go out without it.`;
    if (!TYPES.includes(type)) return `This app cannot send orders of type "${type}".`;
    if (side !== 'buy' && side !== 'sell') return `An order can only "buy" or "sell", not "${side}".`;
    // Never a guess: a stop that opens a position is rarely meant.
    if (typeof reduceOnly !== 'boolean') return 'An order must say "reduceOnly: true" if it may only close a position, or else "reduceOnly: false".';
    if (type === 'market' && price !== undefined) return 'A market order fills at once, so it cannot have a price.';
    if (!isAbove0(amount)) return 'Enter a size above 0.';
    if (type !== 'market' && !isAbove0(price)) return `Enter a ${type === 'limit' ? 'limit' : 'trigger'} price above 0.`;
    const market = this.market(symbol);
    const sizeProblem = market && `${market.coin} sizes go in steps of ${Number(`1e-${market.sizeDecimals}`)}.`;
    const sent = rounded(order, market);
    // The client reads a stop of size 0 as one for the whole position.
    if (!sent.amount) return sizeProblem;
    if (type === 'stop_market' || type === 'take_profit_market') {
      const now = this.prices.isLive() ? market?.price ?? NaN : NaN;
      const isBelow = (side === 'sell') === (type === 'stop_market');
      if (isBelow ? sent.price! >= now : sent.price! <= now) return `A ${type === 'stop_market' ? 'stop loss' : 'take profit'} that ${side}s needs a trigger ${isBelow ? 'below' : 'above'} the current price of ${now}. That price can be some seconds old: if your trigger is right, try again.`;
    }
    // Nothing else may keep a trader from closing a position. `rounded` makes the steps right.
    if (reduceOnly) return;
    const problem = this.blocked(market?.coin ?? '');
    if (problem || !market) return problem;
    // The client would round these, and then the order would not be what was asked for.
    const priceSteps = priceDecimals(price!, market.sizeDecimals);
    if (!fits(amount, market.sizeDecimals)) return sizeProblem;
    if (type !== 'market' && !fits(price!, priceSteps)) return `${market.coin} prices near ${price} go in steps of ${Number(`1e-${priceSteps}`)}.`;
  }

  /**
   * Sends one order, once, and resolves with the request when it has an answer or the answer is `unknown`, at most 30 seconds later.
   * Sends nothing and resolves with undefined while the account is not connected or `isBusy(purpose)`, with a `notSent`
   * request if there is a `problemWith()` the order, and with an `onHold` one unless this page shows the same positions and
   * open orders as Hyperliquid itself, in all coins. `isClick` is only for a trader's own click on a button, which goes out
   * without that. Any other order needs a `signal`: nothing is sent once it is aborted.
   */
  async place(order: NewOrder, title: string, { purpose = 'ticket', leverage, isClick, signal, beforeSend }: PlaceOptions): Promise<OrderRequest | undefined> {
    const { exchange, address } = this.account;
    const canSend = () => this.account.status === 'connected' && this.account.exchange === exchange && !signal?.aborted && !this.isBusy(purpose);
    if (!exchange || !address || !canSend()) return;
    if (!isClick && !order.reduceOnly && !this.problemWith(order)) {
      const onHold = await this.checkHoldings(exchange, address);
      const reason = onHold();
      if (reason) return { id: ++this.sent, account: address, purpose, symbol: order.symbol, title, state: 'onHold', message: `Not sent: ${reason}` };
      if (!canSend()) return;
    }
    const request = this.add(purpose, order.symbol, title, address);
    let clientOrderId: string;
    const wanted = order;
    try {
      if (leverage !== undefined && !order.reduceOnly && !this.onlyShrinks(order)) await this.checkLeverage(address, order.symbol, leverage, isClick);
      // The next price is usually there within a second.
      for (let i = 0; order.type === 'market' && this.account.hasOldPrices && !signal?.aborted; i++) {
        if (i === 30) throw new Error('The last price is some seconds old. Try again.');
        await new Promise(done => setTimeout(done, 100));
      }
      if (signal?.aborted) throw new Error('It was stopped first.');
      if (this.account.status !== 'connected' || this.account.exchange !== exchange) throw new Error('The connection was lost. Try again.');
      const problem = this.problemWith(order);
      if (problem) throw new Error(problem);
      order = rounded(order, this.market(order.symbol));
      const id = exchange.mintClientOrderId(order);
      if (!id) throw new Error('The order is too large for one order, or this market is not ready.');
      clientOrderId = id;
      beforeSend?.(id);
    } catch (error) {
      // Not `settle`: nothing was sent, so no other order has to wait for it.
      Object.assign(request, { state: 'notSent', message: `Not sent: ${safeMessage(error)}` });
      this.onChange();
      return request;
    }

    const unanswered = { clientOrderId, account: address, symbol: order.symbol, reduceOnly: order.reduceOnly, purpose, title };
    Object.assign(request, { clientOrderId, reduceOnly: order.reduceOnly });
    request.check = () => this.lookUp(request, unanswered);
    rememberOrder(unanswered);
    await this.send(request, async () => {
      const { amount, price, side, symbol } = order;
      let message = 'Accepted by the exchange.';
      if (amount !== wanted.amount || price !== wanted.price) message += ` Rounded to ${amount}${price ? ` at ${price}` : ''}.`;
      // Such as "Only 0.3 of 1 BTC-PERP was filled by your market buy." It comes just before the answer.
      const onWarning = (warning: string) => { if (warning.includes(` ${symbol} `) && warning.includes(` ${side}`)) message += ` ${safeMessage(warning)}`; };
      exchange.on('warning', onWarning);
      try { await exchange.placeOrderWithClientOrderId({ ...order, clientOrderId }); } finally { exchange.off('warning', onWarning); }
      return message;
    });
    if (request.state === 'unknown') await Promise.race([request.check(), new Promise(done => setTimeout(done, CHECK_TIMEOUT))]);
    return request;
  }

  /** Whether an order is no larger than the position that it is against. Whoever wants out must not be stopped by a leverage. */
  private onlyShrinks({ symbol, side, amount }: NewOrder): boolean {
    return !!this.account.exchange?.store.positions.some(held => held.symbol === symbol && (held.side === 'long') === (side === 'sell') && amount <= held.contracts);
  }

  /** Throws if Hyperliquid has another leverage or margin type than the page showed. */
  private async checkLeverage(address: string, symbol: string, leverage: number | Promise<Leverage | undefined>, isClick?: boolean) {
    const question = fetchLeverage(address, this.market(symbol)?.coin ?? '');
    // A click waits only a second, because a late order can get a worse price.
    const inTime = <T>(answer: Promise<T>) => isClick ? within(answer, 1_000, '').catch(() => undefined) : answer;
    const [shown, real] = await Promise.all([typeof leverage === 'number' ? { value: leverage, type: undefined } : inTime(leverage), inTime(question)]);
    // With cross margin, the whole balance is at stake at any leverage. So a missing answer is no reason to miss a trade.
    if (!real && shown?.type === 'cross') return;
    if (!shown || !real) throw new Error('Hyperliquid did not confirm the leverage. Press again.');
    const named = ({ value, type }: { value: number; type?: string }) => `${value}x${shown.type ? ` with ${type} margin` : ''}`;
    if (named(real) !== named(shown)) throw new Error(`Hyperliquid has ${named(real)} for ${symbol}, and this page showed ${named(shown)}. Check the leverage and try again.`);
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

  private async lookUp(request: OrderRequest, { clientOrderId, account, symbol }: UnansweredOrder) {
    let state: RequestState = 'unknown';
    let message = 'The exchange has not shown this order yet. Look at your open orders and positions before you place it again.';
    while (this.account.status === 'waking') await new Promise(done => setTimeout(done, 1_000));
    try {
      // The trader may have reconnected since, or connected another account.
      if (this.account.address !== account || !this.account.exchange) throw new Error(`Connect account ${account} to check it.`);
      const result = await findOrder(this.account.exchange, symbol, clientOrderId);
      if (result.found && result.order.status === 'canceled') [state, message] = ['canceled', 'The exchange canceled this order. If a part of it filled first, it is in your positions.'];
      else if (result.found) [state, message] = ['confirmed', `The exchange has this order. ${result.order.status === 'closed' ? 'Your positions show how much of it filled' : `Its status is ${result.order.status}`}.`];
    } catch (error) {
      message = `The check failed, so this order may or may not exist. ${reasonOf(error)}`;
    }
    if (request.state === 'unknown') this.settle(request, state, message);
  }

  /** Closes a whole position at the market price. */
  close({ symbol, side, contracts }: Position) {
    const order = { symbol, side: side === 'long' ? 'sell' : 'buy', type: 'market', amount: contracts, reduceOnly: true } as const;
    return this.place(order, `Close ${symbol} ${side}`, { purpose: `close ${symbol}`, isClick: true });
  }

  /** Also works while reconnecting: at worst the order is already gone. */
  async cancel(order: Order): Promise<OrderRequest | undefined> {
    const { status, exchange, address } = this.account;
    const purpose = `cancel ${order.id}`;
    if (status === 'waking' || !exchange || !address || this.isBusy(purpose)) return;
    const request = this.add(purpose, order.symbol, `Cancel ${order.side} ${order.symbol}`, address);
    await this.send(request, async () => {
      await exchange.cancelOrders([order]);
      // If all of it had filled first, the client throws, and says so.
      return 'The order is canceled. If a part of it filled first, that is in your positions.';
    });
    return request;
  }

  dismiss(request: OrderRequest) {
    this.requests = this.requests.filter(other => other !== request);
    if (request.clientOrderId) forgetOrder(request.clientOrderId);
    this.onChange();
  }

  /** Call this when another tab got an answer. Its page shows that answer, so the question can go here. */
  dropAnswered() {
    const waiting = new Set(unansweredOrders().map(({ clientOrderId }) => clientOrderId));
    for (const request of this.requests.filter(({ state, clientOrderId }) => state === 'unknown' && clientOrderId && !waiting.has(clientOrderId))) {
      this.lastChange = { at: performance.now(), what: `An order in ${request.symbol} was answered in another tab` };
      this.dismiss(request);
    }
  }

  private add(purpose: string, symbol: string, title: string, account: string) {
    const request: OrderRequest = { id: ++this.sent, account, purpose, symbol, title, state: 'pending', message: 'Waiting for the exchange.' };
    // A finished request gives way to the next one for the same purpose. An order that may still exist never does.
    for (const other of this.requests.filter(other => other.purpose === purpose && !(other.state === 'unknown' && other.check))) this.dismiss(other);
    const old = this.requests.filter(({ state }) => state !== 'pending' && state !== 'unknown').slice(KEPT);
    this.requests = [request, ...this.requests.filter(other => !old.includes(other))];
    this.onChange();
    return request;
  }

  /** Resolves when the answer is there, or when its time is over. An answer that comes later still counts. */
  private async send(request: OrderRequest, run: () => Promise<string>) {
    const unknown = request.check
      ? 'It may or may not have been placed. Do not place it again before you have checked.'
      : 'It may or may not have worked. If the order is still listed, cancel it again.';
    let timer: ReturnType<typeof setTimeout>;
    const noAnswer = new Promise<void>(done => {
      timer = setTimeout(() => {
        // An order without a clear answer is looked up once more when its time is over.
        if (request.state === 'unknown') void request.check?.();
        if (request.state === 'pending') this.settle(request, 'unknown', `No answer from the exchange yet. ${unknown}`);
        done();
      }, ANSWER_TIMEOUT);
    });
    const answer = run().then(message => {
      this.account.cannotSend = false;
      this.settle(request, 'confirmed', message);
    }, (error: OrderError) => {
      const { outcome, kind, causeCode, venueMessage } = error;
      const isOutOfReach = outcome === 'notSent' && (kind === 'timeout' || kind === 'network');
      if (isOutOfReach || outcome === 'rejected') this.account.cannotSend = isOutOfReach;
      // The client writes "N%" into the exchange's words. Its own message has the number, but also the coin's, as " asset=5".
      const words = safeMessage(venueMessage?.includes('N%') ? error : venueMessage || error).replace(/ asset=\d+$/, '');
      const reason = isOutOfReach ? 'The trading server was out of reach. Try again.' : words.replace(/[^.!?]$/, '$&.');
      if (causeCode === 'ORDER_FENCED') {
        request.isHeldBack = true;
        return this.settle(request, 'notSent', `Not sent: This page is still making sure that an earlier order in ${request.symbol} cannot arrive late. New orders there can go out after that: mostly within seconds, or two minutes if the page was closed meanwhile. Closing and stop losses still work. If it takes longer, trade ${request.symbol} at Hyperliquid itself, or reload this page once that order is ten minutes old.`);
      }
      if (outcome === 'rejected') this.settle(request, 'rejected', `Rejected by the exchange: ${reason}`);
      else if (outcome === 'notSent') this.settle(request, 'notSent', `Not sent: ${reason}`);
      // A check may have found the order already.
      else if (request.state !== 'confirmed') this.settle(request, 'unknown', `${reasonOf(venueMessage || error)} ${unknown}`);
    }).then(() => { if (request.state !== 'unknown') clearTimeout(timer); });
    await Promise.race([answer, noAnswer]);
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
