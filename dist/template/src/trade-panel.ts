// The trading part of the page: connect an API wallet, place an order, and manage positions and open orders.
import { tradingUnavailable } from './account';
import { ENDED, hasEnded, readApiWallet, rememberApproved, removeApiWallet, removeEverything, safeMessage, saveApiWallet, savedApiWallet, type ApiWallet } from './api-wallet';
import { ConnectWallet } from './connect-wallet';
import { formatPrice, readNumber, shortAddress } from './format';
import { fetchLeverage, fetchSpotOnly, type Leverage, type Market } from './hyperliquid';
import { within } from './pause';
import { notice, RowList, type Row } from './row-list';
import { IS_PRACTICE, isFeeApproved, type NewOrder } from './signing-client';
import { orderOnce } from './steady-clicks';
import { account, desk, onTradingChange } from './trading';
import { onOrderAnswered } from './unanswered-orders';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const endFormat = new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric' });
const SOON = 3 * 86_400_000;
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const ASLEEP = 'This device was asleep. You can trade once prices and positions are up to date again.';
/** Tells this app's other open tabs to disconnect. */
const OTHER_TABS = 'disconnect-trading';
const usd = (value: number) => Number.isFinite(value) ? dollars.format(value) : '-';
/** The client subtracts to get the filled part, which can give 15.600000000000001. */
const withoutRoundingError = (size: number) => Number(size.toPrecision(12));
/** The client moves a coin to the end of its list when it fills. Here every row keeps its place, so that nobody closes the wrong one. */
const byKey = (a: Row, b: Row) => a.key < b.key ? -1 : 1;

function describeLeverage({ coin, maxLeverage }: Market, { value, type }: Leverage) {
  const part = 100 / value;
  // Hyperliquid closes a position when half of the margin at the highest leverage is left.
  const closing = `${Number((part - 50 / maxLeverage).toFixed(1))}%`;
  return `${coin} has ${value}x leverage on this account: an order of $100 holds ${usd(part)} of your balance. ` + (type === 'cross'
    ? `A move of about ${Number(part.toFixed(1))}% against you loses that, and a bigger one takes from the rest. If the order uses your whole balance, Hyperliquid closes it at about ${closing}.`
    : `Hyperliquid closes the position at a move of about ${closing} against you, and then at least half of that is lost.`);
}

export class TradePanel {
  private market?: Market;
  /** The key that connected last, for "Connect again". Gone after a reload, unless the trader had it remembered. */
  private wallet?: ApiWallet;
  private problem = '';
  private isQueued = false;
  private isWaking = false;
  private otherTabs?: BroadcastChannel;
  /** When the ticket last sent an order. */
  private sentAt = -Infinity;
  /** The one of the selected coin. Undefined until Hyperliquid has said it. */
  private leverage?: Leverage;
  /** The account and the coin that it was read for. Another one makes `render` read it. */
  private leverageOf = '';
  /** The last question about it, for an order that comes before the answer. An older one does not count. */
  private leverageReading: Promise<Leverage | undefined> = Promise.resolve(undefined);
  /** Whether the trader still has to approve the fee, as far as this page knows, and what it was read for. */
  private isFeeMissing = false;
  private feeOf = '';
  /** Dollars that the trader has at Hyperliquid, but not where this app can trade with them. */
  private spotOnly = 0;
  private isAvailable = !tradingUnavailable();
  /** The account that the trader's wallet shows, as far as it said. This page goes on with the one that is connected. */
  private walletShows?: string;
  private connectWallet = new ConnectWallet($('connect-wallet'), (_, wallet, isKept) => wallet && this.connectNew(wallet, isKept), shown => this.showWallet(shown));
  private approveFee = new ConnectWallet($('approve-fee-steps'), approved => {
    if (approved === account.address) this.isFeeMissing = false;
    $('approve-fee-steps').hidden = true;
    this.queueRender();
  }, shown => this.showWallet(shown), () => account.address);
  private requests = new RowList($('requests'));
  private positions = new RowList($('positions'));
  private orders = new RowList($('orders'));

  constructor() {
    $('trade-unavailable').textContent = tradingUnavailable() ?? '';
    $('trade-unavailable').hidden = this.isAvailable;
    if (!this.isAvailable) return;
    onTradingChange(problem => {
      if (problem !== undefined) this.problem = problem;
      const wasWaking = this.isWaking;
      this.isWaking = account.status === 'waking';
      if (this.isWaking && !wasWaking) notice(ASLEEP, false);
      this.queueRender();
    });

    $('connect').onsubmit = event => {
      event.preventDefault();
      const key = this.input('connect', 'private-key');
      this.wallet = undefined;
      try {
        const wallet = readApiWallet(this.input('connect', 'account').value, key.value);
        const remember = this.input('connect', 'remember').checked;
        if (!remember) removeEverything();
        void this.connect(wallet, remember);
      } catch (error) {
        key.value = '';
        this.problem = safeMessage(error);
        this.queueRender();
      }
    };
    $('connect-saved').onclick = () => this.connectAgain();
    this.otherTabs = new BroadcastChannel(OTHER_TABS);
    this.otherTabs.onmessage = () => this.disconnect(account.status === 'disconnected' ? undefined : 'Disconnected in another tab.');
    $('disconnect').onclick = () => {
      removeEverything();
      this.otherTabs?.postMessage('');
      this.disconnect();
    };
    // Only a click on Buy or Sell places an order. Pressing Enter in a field must not.
    $('ticket').onsubmit = event => event.preventDefault();
    $('buy').onclick = () => this.place('buy');
    $('sell').onclick = () => this.place('sell');
    $('approve-fee').onclick = () => {
      $('approve-fee-steps').hidden = false;
      this.approveFee.start();
    };
    const lower = $<HTMLButtonElement>('set-1x');
    lower.onclick = () => orderOnce(lower, () => this.lowerLeverage());
    // The trader may have changed it at Hyperliquid meanwhile.
    document.addEventListener('visibilitychange', () => {
      // Only if something was missing: each question counts toward Hyperliquid's limit.
      if (this.isFeeMissing || this.spotOnly) this.feeOf = '';
      this.readLeverageAgain();
    });
    $('ticket').oninput = () => this.queueRender();
    // Leaving now would lose sight of an order that has no answer yet.
    addEventListener('beforeunload', event => { if (desk.hasOpenQuestions) event.preventDefault(); });

    onOrderAnswered(() => desk.dropAnswered());

    this.connectWallet.start();
    this.connectAgain();
    this.queueRender();
  }

  /** Call this when the selected market or its price changes, or when prices stop. Without a market, for example a delisted one, nobody can order. */
  showMarket(market?: Market) {
    // A size meant for one coin must not end up in an order for another.
    if (market?.coin !== this.market?.coin) {
      for (const name of ['size', 'price']) this.input('ticket', name).value = '';
      [this.leverageOf, this.leverageReading] = ['', Promise.resolve(undefined)];
      if (market) {
        $('buy').textContent = `Buy ${market.coin}`;
        $('sell').textContent = `Sell ${market.coin}`;
        $('size-label').textContent = `Size in ${market.coin}, from $10, in steps of ${Number(`1e-${market.sizeDecimals}`)}`;
      }
    }
    this.market = market;
    this.queueRender();
  }

  private showWallet(address: string) {
    this.walletShows = address;
    this.queueRender();
  }

  private input(form: string, name: string) {
    return $<HTMLFormElement>(form).elements.namedItem(name) as HTMLInputElement;
  }

  private connectAgain() {
    const wallet = this.wallet ?? savedApiWallet();
    if (wallet && hasEnded(wallet)) this.forget(ENDED);
    else if (wallet) void this.connect(wallet, false);
  }

  /** Takes a key away that does not work any more. */
  private forget(problem: string) {
    removeApiWallet();
    this.disconnect(problem);
  }

  /** An API wallet that this page has just made. It is kept first, because nobody else has its key. */
  private async connectNew(wallet: ApiWallet, isKept: boolean) {
    this.wallet = wallet;
    removeEverything();
    let problem = '';
    try {
      if (isKept) {
        saveApiWallet(wallet);
        rememberApproved(wallet);
      }
    } catch {
      problem = 'This browser blocks saving, so the connection lasts only until you close or reload this page.';
    }
    // The one that they use has just been replaced.
    this.otherTabs?.postMessage('');
    await this.connect(wallet, false);
    this.connectWallet.start();
    if (problem && !this.problem) this.problem = problem;
    this.queueRender();
  }

  private disconnect(problem?: string) {
    $<HTMLFormElement>('connect').reset();
    this.wallet = undefined;
    this.problem = '';
    this.connectWallet.start();
    account.disconnect(problem);
  }

  private async connect(wallet: ApiWallet, remember: boolean) {
    this.problem = '';
    const isConnected = await account.connect(wallet);
    // After a connection problem it stays for another try, with "Remove key" below. Then nobody could check yet whose key it is.
    if (isConnected || account.isKeyRefused) this.input('connect', 'private-key').value = '';
    if (!isConnected) {
      if (account.isKeyRefused && wallet.validUntil) removeApiWallet();
      if (account.isKeyRefused) this.wallet = undefined;
      return;
    }
    this.wallet = wallet;
    this.connectWallet.hearWallets();
    try {
      if (remember) saveApiWallet(wallet);
    } catch (error) {
      this.problem = safeMessage(error);
    }
    this.queueRender();
  }

  /** Ask this first in every click that sends something: the first one after a sleep comes before the buttons are drawn as disabled. */
  private canTrade(isCancel = false) {
    const { status } = account;
    const canSend = status === 'connected' || (isCancel && status === 'reconnecting');
    // Also takes an old reason away. Who still follows that one closes the next position.
    notice(canSend ? '' : `Nothing was sent. ${this.isWaking ? ASLEEP : 'This page is not connected right now.'}`);
    return canSend;
  }

  private place(side: NewOrder['side']) {
    const { type, size, price, reduceOnly, problem } = this.readTicket();
    // The second click of a double click. The first one has sent the order and cleared the size.
    if (!size && !problem && performance.now() - this.sentAt < 1_000) return;
    // Checked again here, because a click can come before the buttons are drawn as disabled, for example the second of a double click.
    if (!this.canTrade() || desk.isBusy('ticket')) return;
    const coin = this.market?.coin ?? '';
    const order: NewOrder = { symbol: desk.symbol(coin) ?? '', side, type, amount: size, reduceOnly, ...(type === 'limit' ? { price } : {}) };
    const reason = desk.blocked(coin) ?? problem ?? desk.problemWith(order);
    if (reason) return notice(reason);
    this.problem = '';
    void desk.place(order, `${side === 'buy' ? 'Buy' : 'Sell'} ${size} ${coin} ${type === 'limit' ? `at ${price}` : 'at market'}`, { isClick: true, leverage: this.leverageReading });
    this.sentAt = performance.now();
    // So that a second click cannot repeat the order.
    this.input('ticket', 'size').value = '';
  }

  private readLeverage(address: string, market: Market) {
    this.leverage = undefined;
    $('leverage').textContent = `Reading the leverage of ${market.coin} on this account.`;
    const reading = this.leverageReading = fetchLeverage(address, market.coin).catch(() => undefined);
    void reading.then(leverage => {
      if (reading !== this.leverageReading) return;
      this.leverage = leverage;
      $('leverage').textContent = leverage ? describeLeverage(market, leverage)
        : `Hyperliquid did not say which leverage ${market.coin} has on this account. An order can hold more or less of your balance than you expect. This page asks again every 10 seconds.`;
      this.queueRender();
      if (!leverage) setTimeout(() => { if (reading === this.leverageReading) this.readLeverageAgain(); }, 10_000);
    });
  }

  private readLeverageAgain() {
    this.leverageOf = '';
    this.queueRender();
  }

  /** Only for the trader's own click: it also counts for an open position, and wherever else this account trades. */
  private async lowerLeverage() {
    const { address, exchange } = account;
    const [shown, coin] = [this.leverage, this.market?.coin ?? ''];
    const symbol = desk.symbol(coin);
    if (!this.canTrade() || !symbol || !shown) return;
    this.problem = '';
    try {
      const real = await within(fetchLeverage(address!, coin), 5_000, 'Hyperliquid did not confirm the leverage. Press again.');
      if (real.value !== shown.value || real.type !== shown.type) throw new Error('It was another one by now. Look at the new one, and press again if you still want to.');
      // The client would sign its own margin type with it, and switch the coin to that.
      const known = exchange!.store.fetchedLeverage?.[symbol]?.marginType;
      if (known !== real.type) throw new Error('This page is not sure about the margin type, which may have been changed elsewhere. Reload the page, connect, and press again.');
      await within(exchange!.setLeverage(symbol, 1), 10_000, 'No answer in time, so it may still change.');
    } catch (error) {
      this.problem = `The leverage of ${symbol} was not changed, as far as this page knows. ${safeMessage(error)}`;
    }
    this.readLeverageAgain();
  }

  private readTicket() {
    const data = new FormData($<HTMLFormElement>('ticket'));
    const type = data.get('type') as 'market' | 'limit';
    const ticket = { type, size: NaN, price: NaN, reduceOnly: data.has('reduce-only'), problem: undefined as string | undefined };
    try {
      ticket.size = readNumber(String(data.get('size')));
      if (type === 'limit') ticket.price = readNumber(String(data.get('price')));
    } catch (error) {
      ticket.problem = safeMessage(error);
    }
    return ticket;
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
    const doubts = [account.cannotSend && 'orders may not get through', !account.isUpToDate && 'positions and open orders may be old'].filter(Boolean);
    document.body.dataset.account = status;
    $('account-status').textContent = {
      disconnected: 'Not connected', connecting: 'Connecting', reconnecting: 'Lost connection. Reconnecting', waking: 'This device was asleep. Reconnecting',
      connected: `Connected as ${IS_PRACTICE ? 'a practice account' : shortAddress(account.address ?? '')}${doubts.length ? `, but ${doubts.join(', and ')}` : ''}`,
    }[status];
    $('account-status').dataset.isDoubtful = String(doubts.length > 0);
    $('trade-message').hidden = !this.problem;
    $('trade-message').textContent = this.problem;
    $('use-hyperliquid').hidden = !this.problem || isConnected;
    const left = (isConnected && account.validUntil || Infinity) - Date.now();
    $('account-status').dataset.isEnding = String(left < SOON);
    if (isConnected && account.validUntil && !doubts.length) {
      $('account-status').textContent += `. Your approval ends on ${endFormat.format(account.validUntil)}${left < SOON ? '. After that nobody can order or close here: disconnect and connect again before' : ''}`;
    }
    const isOther = !!exchange && !!this.walletShows && this.walletShows !== account.address;
    $('other-account').hidden = !isOther;
    if (isOther) $('other-account').textContent = `Your wallet now shows ${shortAddress(this.walletShows!)}, but this page still trades for ${shortAddress(account.address!)}. To trade for the other one, press "Disconnect and remove" and connect again.`;
    // Hyperliquid refuses the key from then on.
    if (status === 'disconnected' && this.wallet && hasEnded(this.wallet)) {
      this.wallet = undefined;
      removeApiWallet();
    }
    $('ways').hidden = status !== 'disconnected';
    const hasKey = status === 'disconnected' && !!(this.wallet ?? savedApiWallet());
    $('connect-saved').hidden = !hasKey;
    $('disconnect').hidden = status === 'disconnected' && !hasKey && !this.input('connect', 'private-key').value;
    const label = status === 'disconnected' ? 'Remove key' : 'Disconnect and remove';
    // Safari loses a click when the text of its button is written between press and release.
    if ($('disconnect').textContent !== label) $('disconnect').textContent = label;
    $('ticket').hidden = $('holdings').hidden = !exchange;

    this.requests.show(desk.requests.map(request => ({
      key: String(request.id),
      title: request.title + (exchange && request.account !== account.address ? ` (account ${request.account})` : ''),
      detail: `${{ pending: 'Pending. ', confirmed: 'Confirmed. ', rejected: 'Rejected. ', notSent: '', unknown: 'Unknown. ', canceled: 'Canceled. ', onHold: 'On hold. ' }[request.state]}${request.message}`,
      tone: request.state,
      actions: request.state === 'pending' ? [] : [
        ...(request.state === 'unknown' && request.check ? [{ label: 'Check again', run: request.check }] : []),
        { label: request.state === 'unknown' ? 'I checked it' : 'Dismiss', run: () => desk.dismiss(request) },
      ],
    })));
    if (!exchange) {
      // The next account can have another one.
      [this.leverageOf, this.leverage, this.leverageReading] = ['', undefined, Promise.resolve(undefined)];
      [this.feeOf, this.isFeeMissing, this.spotOnly] = ['', false, 0];
      // Its steps were for the account that is gone.
      if (!$('approve-fee-steps').hidden) {
        $('approve-fee-steps').hidden = true;
        this.approveFee.start();
      }
      $('leverage').textContent = '';
      return;
    }

    const { type, size, price, reduceOnly, problem } = this.readTicket();
    const { store } = exchange;
    const { coin = '' } = this.market ?? {};
    $('limit-price').hidden = type !== 'limit';
    const blocked = desk.blocked(coin);
    const last = desk.requests.find(({ purpose }) => purpose === 'ticket');
    // An order may just have been refused because of another leverage.
    const leverageOf = `${account.address} ${coin} ${last?.state === 'notSent' ? last.id : ''}`;
    if (!isConnected) this.leverageOf = '';
    else if (this.market && leverageOf !== this.leverageOf) {
      this.leverageOf = leverageOf;
      this.readLeverage(account.address!, this.market);
    }
    const feeOf = `${account.address} ${last?.state === 'rejected' ? last.id : ''}`;
    if (isConnected && feeOf !== this.feeOf) {
      this.feeOf = feeOf;
      void fetchSpotOnly(account.address!).then(dollars => {
        if (feeOf !== this.feeOf) return;
        this.spotOnly = dollars;
        this.queueRender();
      }, () => {});
      // Without an answer the ticket stays as it is: Hyperliquid itself says so at the first order.
      void isFeeApproved(account.address!).then(isApproved => {
        if (feeOf !== this.feeOf) return;
        this.isFeeMissing = !isApproved;
        this.queueRender();
      }, () => {});
    }
    $('fee-missing').hidden = !this.isFeeMissing;
    for (const button of [$<HTMLButtonElement>('buy'), $<HTMLButtonElement>('sell'), $<HTMLButtonElement>('set-1x')]) button.disabled = !isConnected || !!blocked || desk.isBusy('ticket');
    $<HTMLButtonElement>('set-1x').disabled ||= !this.leverage || this.leverage.value <= 1;
    const value = size * (type === 'limit' ? price : this.market?.price ?? NaN);
    $('ticket-note').textContent = desk.isBusy('ticket') ? 'The last order has no clear answer yet. See below.'
      : status === 'waking' ? ASLEEP : !isConnected ? 'You can trade once the connection is back.' : blocked ?? problem ?? (value > 0 ? `${size} ${coin} is about ${usd(value)}${!reduceOnly && store.loaded.balance && value > store.balance.total ? `, more than your whole balance of ${usd(store.balance.total)}, so you would trade with borrowed money` : ''}. ${IS_PRACTICE ? 'Not a real order.' : 'This is a real order.'}`
        : last ? `${last.title}. ${last.message}` : IS_PRACTICE ? 'This places no real orders.' : 'This places real orders.');
    if (status === 'waking') {
      // The old rows stay in place until the new ones are there, so that nothing moves.
      this.positions.disable();
      this.orders.disable();
      return;
    }
    $('balance').textContent = store.loaded.balance ? `Balance ${usd(store.balance.total)}, ${usd(store.balance.free)} free` : 'Loading balance';
    const isOnSpot = store.loaded.balance && this.spotOnly >= 1 && this.spotOnly > store.balance.total;
    $('spot-only').hidden = !isOnSpot;
    if (isOnSpot) $('spot-amount').textContent = usd(this.spotOnly);

    const positions = store.positions.filter(({ contracts }) => contracts > 0);
    this.showEmpty('positions-message', store.loaded.positions, positions.length, 'positions');
    this.positions.show(positions.map(({ ...position }): Row => ({
      key: `${position.symbol} ${position.side}`,
      title: `${position.symbol} ${position.side} ${position.contracts}`,
      detail: `Entry ${this.price(position.entryPrice)}, ${position.unrealizedPnl < 0 ? 'loss' : position.unrealizedPnl >= 0 ? 'profit' : 'profit or loss'} ${usd(Math.abs(position.unrealizedPnl))}`
        + (position.liquidationPrice ? `, liquidation at ${this.price(position.liquidationPrice)}` : ''),
      tone: position.unrealizedPnl < 0 ? 'down' : position.unrealizedPnl >= 0 ? 'up' : '',
      actions: [{
        label: 'Close at market',
        ask: `Close ${position.symbol} ${position.side} ${position.contracts} at market?`,
        disabled: !isConnected || desk.isBusy(`close ${position.symbol}`),
        run: () => this.canTrade() && desk.close(position),
      }],
    })).sort(byKey));

    // An order that is still being created is only this page's guess. The exchange has not confirmed it.
    const orders = store.orders.filter(({ status }) => status !== 'creating');
    this.showEmpty('orders-message', store.loaded.orders, orders.length, 'open orders');
    this.orders.show(orders.map((order): Row => {
      // Hyperliquid lists a stop for the whole position with the size 0.
      const title = `${order.side === 'buy' ? 'Buy' : 'Sell'} ${order.amount || 'whole position'} ${order.symbol} at ${this.price(order.price)}`;
      return {
        key: `${order.symbol} ${order.id}`,
        title,
        detail: `${order.type}, ${withoutRoundingError(order.filled)} filled${order.reduceOnly ? ', reduce only' : ''}`,
        actions: [{
          label: 'Cancel',
          // Without its stop loss, a position is not protected any more.
          ask: order.type === 'limit' ? undefined : `Cancel this ${order.type.startsWith('take_profit') ? 'take profit' : 'stop'}? ${title}`,
          disabled: desk.isBusy(`cancel ${order.id}`),
          run: () => this.canTrade(true) && desk.cancel(order),
        }],
      };
    }).sort(byKey));
  }

  private price(price: number) { return formatPrice(price, 0); }

  private showEmpty(id: string, isLoaded: boolean, count: number, name: string) {
    $(id).hidden = isLoaded && count > 0;
    $(id).textContent = isLoaded ? `No ${name}.` : `Loading ${name}`;
  }
}
