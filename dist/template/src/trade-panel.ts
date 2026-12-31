// The trading part of the page: connect an API wallet, place an order, and manage positions and open orders.
import { tradingUnavailable } from './account';
import { readApiWallet, removeApiWallet, safeMessage, saveApiWallet, savedApiWallet, type ApiWallet } from './api-wallet';
import { formatPrice } from './format';
import type { Market } from './hyperliquid';
import { RowList, type Row } from './row-list';
import type { NewOrder } from './signing-client';
import { ignoreMisplacedClicks } from './steady-clicks';
import { account, desk, onTradingChange } from './trading';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
/** Tealstreet's page where a trader's main wallet approves the fee that every new order carries. */
const APPROVE_FEE = 'https://app.tealstreet.io/trade/approve-builder-fee';
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
/** Tells this app's other open tabs to disconnect. */
const OTHER_TABS = 'disconnect-trading';
const usd = (value: number) => Number.isFinite(value) ? dollars.format(value) : '-';
/** The client subtracts to get the filled part, which can give 15.600000000000001. */
const withoutRoundingError = (size: number) => Number(size.toPrecision(12));
/** The client moves a coin to the end of its list when it fills. Here every row keeps its place, so that nobody closes the wrong one. */
const byKey = (a: Row, b: Row) => a.key < b.key ? -1 : 1;

export class TradePanel {
  private market?: Market;
  /** The key that connected last, for "Connect again". Gone after a reload, unless the trader had it remembered. */
  private wallet?: ApiWallet;
  private problem = '';
  private isQueued = false;
  /** When the ticket last sent an order. */
  private sentAt = -Infinity;
  private hideNotice?: ReturnType<typeof setTimeout>;
  private isAvailable = !tradingUnavailable();
  private requests = new RowList($('requests'));
  private positions = new RowList($('positions'));
  private orders = new RowList($('orders'));

  constructor() {
    $('trade-unavailable').textContent = tradingUnavailable() ?? '';
    $('trade-unavailable').hidden = this.isAvailable;
    if (!this.isAvailable) return;
    onTradingChange(problem => {
      if (problem !== undefined) this.problem = problem;
      this.queueRender();
    });
    ignoreMisplacedClicks($('trade'), button => {
      const name = button.getAttribute('aria-label') ?? button.textContent;
      $('ignored-click').textContent = `Nothing happened, because the buttons moved as you clicked. To go ahead, click again: "${name}".`;
      $('ignored-click').hidden = false;
      clearTimeout(this.hideNotice);
      this.hideNotice = setTimeout(() => { $('ignored-click').hidden = true; }, 6_000);
    });

    $('connect').onsubmit = event => {
      event.preventDefault();
      const key = this.input('connect', 'private-key');
      const typed = key.value;
      // Whatever becomes of it, no key stays in the form, least of all a main wallet's.
      key.value = '';
      this.wallet = undefined;
      try {
        const wallet = readApiWallet(this.input('connect', 'account').value, typed);
        const remember = this.input('connect', 'remember').checked;
        if (!remember) removeApiWallet();
        void this.connect(wallet, remember);
      } catch (error) {
        this.problem = safeMessage(error);
        this.queueRender();
      }
    };
    $('connect-saved').onclick = () => this.connectAgain();
    const otherTabs = new BroadcastChannel(OTHER_TABS);
    otherTabs.onmessage = () => this.disconnect(account.status === 'disconnected' ? undefined : 'Disconnected in another tab.');
    $('disconnect').onclick = () => {
      removeApiWallet();
      otherTabs.postMessage('');
      this.disconnect();
    };
    // Only a click on Buy or Sell places an order. Pressing Enter in a field must not.
    $('ticket').onsubmit = event => event.preventDefault();
    $('buy').onclick = () => this.place('buy');
    $('sell').onclick = () => this.place('sell');
    $('ticket').oninput = () => this.queueRender();
    // Leaving now would lose sight of an order that has no answer yet.
    addEventListener('beforeunload', event => { if (desk.hasOpenQuestions) event.preventDefault(); });

    this.connectAgain();
    this.queueRender();
  }

  /** Call this when the selected market or its price changes, or when prices stop. Without a market, for example a delisted one, nobody can order. */
  showMarket(market?: Market) {
    // A size meant for one coin must not end up in an order for another.
    if (market?.coin !== this.market?.coin) for (const name of ['size', 'price']) this.input('ticket', name).value = '';
    this.market = market;
    this.queueRender();
  }

  private input(form: string, name: string) {
    return $<HTMLFormElement>(form).elements.namedItem(name) as HTMLInputElement;
  }

  private connectAgain() {
    const wallet = this.wallet ?? savedApiWallet();
    if (wallet) void this.connect(wallet, false);
  }

  private disconnect(problem?: string) {
    $<HTMLFormElement>('connect').reset();
    this.wallet = undefined;
    this.problem = '';
    account.disconnect(problem);
  }

  private async connect(wallet: ApiWallet, remember: boolean) {
    this.problem = '';
    $<HTMLAnchorElement>('approve-fee').href = `${APPROVE_FEE}?wallet=${wallet.account}`;
    const isConnected = await account.connect(wallet);
    if (!isConnected) return;
    this.wallet = wallet;
    try {
      if (remember) saveApiWallet(wallet);
    } catch (error) {
      this.problem = safeMessage(error);
    }
    this.queueRender();
  }

  private place(side: NewOrder['side']) {
    const { type, size, price, reduceOnly } = this.readTicket();
    // The second click of a double click. The first one has sent the order and cleared the size.
    if (!size && performance.now() - this.sentAt < 1_000) return;
    const coin = this.market?.coin ?? '';
    const symbol = desk.symbol(coin);
    // Checked again here, because a click can come before the buttons are drawn as disabled, for example the second of a double click.
    if (account.status !== 'connected' || desk.isBusy('ticket') || desk.blocked(coin) || !symbol) return this.queueRender();
    const order: NewOrder = { symbol, side, type, amount: size, reduceOnly, ...(type === 'limit' ? { price } : {}) };
    this.problem = desk.problemWith(order) ?? '';
    this.queueRender();
    if (this.problem) return;
    void desk.place(order, `${side === 'buy' ? 'Buy' : 'Sell'} ${size} ${coin} ${type === 'limit' ? `at ${price}` : 'at market'}`, { isClick: true });
    this.sentAt = performance.now();
    // So that a second click cannot repeat the order.
    this.input('ticket', 'size').value = '';
  }

  private readTicket() {
    const data = new FormData($<HTMLFormElement>('ticket'));
    return {
      type: data.get('type') as NewOrder['type'],
      size: Number(data.get('size')),
      price: Number(data.get('price')),
      reduceOnly: data.has('reduce-only'),
    };
  }

  /** The trading server can send many updates a second. Draw them once per frame. */
  private queueRender() {
    if (this.isQueued || !this.isAvailable) return;
    this.isQueued = true;
    requestAnimationFrame(() => {
      this.isQueued = false;
      this.render();
    });
  }

  private render() {
    const { status, exchange } = account;
    const isConnected = status === 'connected';
    $('trade').dataset.account = status;
    $('account-status').textContent = {
      disconnected: 'Not connected', connecting: 'Connecting', reconnecting: 'Lost connection. Reconnecting',
      connected: exchange?.store.loaded.ordersStale ? 'Connected, but the open orders may be old' : 'Connected',
    }[status];
    $('trade-message').hidden = !this.problem;
    $('trade-message').textContent = this.problem;
    $('use-hyperliquid').hidden = !this.problem || isConnected;
    $('connect').hidden = status !== 'disconnected';
    const hasKey = status === 'disconnected' && !!(this.wallet ?? savedApiWallet());
    $('connect-saved').hidden = !hasKey;
    $('disconnect').hidden = status === 'disconnected' && !hasKey;
    $('disconnect').textContent = status === 'disconnected' ? 'Remove key' : 'Disconnect and remove key';
    $('ticket').hidden = $('holdings').hidden = !exchange;

    this.requests.show(desk.requests.map(request => ({
      key: String(request.id),
      title: request.title + (exchange && request.account !== account.address ? ` (account ${request.account})` : ''),
      detail: `${{ pending: 'Pending', confirmed: 'Confirmed', rejected: 'Rejected', unknown: 'Unknown', canceled: 'Canceled', onHold: 'On hold' }[request.state]}. ${request.message}`,
      tone: request.state,
      actions: request.state === 'pending' ? [] : [
        ...(request.state === 'unknown' && request.check ? [{ label: 'Check again', run: () => void request.check!() }] : []),
        { label: request.state === 'unknown' ? 'I checked it' : 'Dismiss', run: () => desk.dismiss(request) },
      ],
    })));
    if (!exchange) return;

    const { type, size, price } = this.readTicket();
    const { store } = exchange;
    $('limit-price').hidden = type !== 'limit';
    const blocked = desk.blocked(this.market?.coin ?? '');
    const last = desk.requests.find(({ purpose }) => purpose === 'ticket');
    for (const button of $('ticket').querySelectorAll('button')) button.disabled = !isConnected || !!blocked || desk.isBusy('ticket');
    const value = size * (type === 'limit' ? price : this.market?.price ?? NaN);
    $('ticket-note').textContent = desk.isBusy('ticket') ? 'The last order has no clear answer yet. See below.'
      : blocked ?? (value > 0 ? `${size} ${this.market?.coin} is about ${usd(value)}. This is a real order.`
        : last ? `${last.title}. ${last.message}` : 'This places real orders.');
    $('balance').textContent = store.loaded.balance ? `Balance ${usd(store.balance.total)}, ${usd(store.balance.free)} free` : 'Loading balance';

    const positions = store.positions.filter(({ contracts }) => contracts > 0);
    this.showEmpty('positions-message', store.loaded.positions, positions.length, 'positions');
    this.positions.show(positions.map(position => ({
      key: `${position.symbol} ${position.side}`,
      title: `${position.symbol} ${position.side} ${position.contracts}`,
      detail: `Entry ${this.price(position.entryPrice)}, ${position.unrealizedPnl < 0 ? 'loss' : position.unrealizedPnl >= 0 ? 'profit' : 'profit or loss'} ${usd(Math.abs(position.unrealizedPnl))}`
        + (position.liquidationPrice ? `, liquidation at ${this.price(position.liquidationPrice)}` : ''),
      tone: position.unrealizedPnl < 0 ? 'down' : position.unrealizedPnl >= 0 ? 'up' : '',
      actions: [{ label: 'Close at market', disabled: !isConnected || desk.isBusy(`close ${position.symbol}`), run: () => void desk.close(position) }],
    })).sort(byKey));

    // An order that is still being created is only this page's guess. The exchange has not confirmed it.
    const orders = store.orders.filter(({ status }) => status !== 'creating');
    this.showEmpty('orders-message', store.loaded.orders, orders.length, 'open orders');
    this.orders.show(orders.map(order => ({
      key: `${order.symbol} ${order.id}`,
      title: `${order.side === 'buy' ? 'Buy' : 'Sell'} ${order.amount} ${order.symbol}`,
      detail: `${order.type} at ${this.price(order.price)}, ${withoutRoundingError(order.filled)} filled${order.reduceOnly ? ', reduce only' : ''}`,
      actions: [{ label: 'Cancel', disabled: desk.isBusy(`cancel ${order.id}`), run: () => void desk.cancel(order) }],
    })).sort(byKey));
  }

  private price(price: number) { return formatPrice(price, 0); }

  private showEmpty(id: string, isLoaded: boolean, count: number, name: string) {
    $(id).hidden = isLoaded && count > 0;
    $(id).textContent = isLoaded ? `No ${name}.` : `Loading ${name}`;
  }
}
