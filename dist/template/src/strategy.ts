// Runs code that orders without a click, and remembers what that code owns, also after a reload. So nothing is ordered twice,
// nothing opens after Stop, and it never sells what the trader bought.
import { safeMessage } from './api-wallet';
import { Earnings } from './earnings';
import { HoldingsReader } from './holdings';
import { findOrder, type OrderRequest } from './orders';
import { pause, within } from './pause';
import { IS_PRACTICE, type NewOrder, type Order } from './signing-client';
import { account, desk, onTradingChange, prices } from './trading';

/** The time between two calls of `step`. */
const TURN = 1_000;
/** How long one call of `step` may take. After that, it is given up. */
const LONGEST = 30_000;
/** After this long without an answer, the message names the order. */
const SLOW = 3_000;
/** How long an order that was refused is not tried again. One that only closes is more urgent. */
const REFUSED = 30_000;
const REFUSED_CLOSE = 5_000;
/** How often Stop tries what is refused. The price of a coin that is not on screen can be 10 seconds old, and the last try must know a newer one. */
const TRIES = 3;
/** How long to wait for a check of an order without an answer. */
const CHECK = 15_000;
/** How long the connection may be gone before the trader has to start again. */
const OFFLINE = 60_000;
/** How long the page may show less than the strategy holds before it asks Hyperliquid. A fill can take some seconds to show. */
const LATE = 10_000;
/** An order that nobody can find may still arrive for this long, and one that was there may still show up again. */
const ARRIVES = 60_000;
/** How long one that only closes may have no answer before a second one can go out. The client gives up after 20 seconds. */
const CLOSE_ARRIVES = 30_000;
/** After this long, an order that nobody finds may have filled and been forgotten since. */
const DAY = 86_400_000;
/** How long a stop loss or take profit that followed a new price stays before it follows the next. Hyperliquid limits the orders of an address. */
const MOVES = 30_000;
/** How far from the price an order rests that cannot fill in the same moment as another one. */
const FAR = 0.01;
/** Hyperliquid refuses an order that closes less than this many dollars, unless that is the whole position. */
const SMALLEST = 10;
/** Its own words for that. It can count a part as worth less than this page does. */
const IS_MINIMUM = /must have minimum value/;
const TOO_SMALL = `Hyperliquid closes less than $${SMALLEST} only together with the rest of the position.`;
/** Shown while it runs. */
const RUNNING = 'Do not hold or trade its coins yourself, or it can hold too much or sell yours, also when a price falls just while it moves a stop loss. What it says it earned is wrong then too. If you close this page, its orders and stop losses stay at Hyperliquid and can fill, but nothing follows them until you press Start here again. Press Stop before you clear the data of this site, or it forgets them.';
const CHECK_IT = 'Look at your positions and open orders at Hyperliquid and correct there what is wrong. Then press "I checked it" at that order on this page.';
const MAY_HAVE_FILLED = 'It may have filled, and has no stop loss then.';
const MAY_HAVE_CHANGED = 'What it holds may have changed, and may have no stop loss.';
const STORAGE_KEY = 'strategy';

/** `interrupted`: it does nothing, but its orders and positions may still be there. Start goes on with them, and Stop ends it. */
export type StrategyState = 'stopped' | 'running' | 'stopping' | 'interrupted';

export interface OwnOrder extends NewOrder {
  tag: string;
  clientOrderId: string;
  /** How much of it has filled, for all that is known. That is in `held` already. */
  filled: number;
  sentAt: number;
  isAccepted: boolean;
  /** Whether this stop loss or take profit replaced one for the same size, because its price changed. */
  isMoved?: boolean;
  /** Since when Hyperliquid does not know it any more. It forgets old orders. */
  lostSince?: number;
  /** When it was last looked up while it is in `unproven`. */
  askedAt?: number;
  /** For one that only closes: whether the account had more of the coin than this strategy at any time since. A late one can close that. */
  isShared?: boolean;
  /** What counts for its tag once a part of it has filled. */
  protection?: Protection;
  /** Set on a close at market in place of a stop loss or take profit whose price was already past. */
  ends?: End;
}

/** How a position ended. `closed`: by its own order. `elsewhere`: by the trader or a liquidation. */
export type End = 'stop loss' | 'take profit' | 'closed' | 'elsewhere';

/** Prices at which a tag's position closes, also while this page is closed. */
export interface Protection { stop?: number; target?: number }

/**
 * What `step` works with. It is good for that one call: once the call has ended, takes longer than 30 seconds, or the trader has
 * pressed Stop, nothing that it asks for goes out any more.
 */
export interface Bot extends Pick<Strategy<unknown>, 'ended' | 'held' | 'order' | 'orders' | 'symbols'> {
  /**
   * Places an order, unless `tag` still has one in this coin. So give everything that may have an order of its own a different
   * tag, such as each level of a grid, and close with the tag that bought. Closing at market also cancels its open sell orders.
   * Undefined: nothing was sent. An order that is `onHold` or refused needs nothing: the next `step` tries again.
   * Once a stop loss has filled, its tag opens nothing more until the trader has pressed Stop and Start.
   * Give an order that opens a position its `protection`. Once it fills, that counts for all that the tag holds.
   * With a `leverage`, such an order is not sent if Hyperliquid has another one for the coin.
   */
  place(order: NewOrder, title: string, tag: string, protection?: Protection, leverage?: number): Promise<OrderRequest | undefined>;
  /** Changes the `protection` of what `tag` holds or buys next. It stays until the next change or the end of the position. */
  protect(symbol: string, tag: string, protection: Protection): void;
  /** Cancels one of its orders. What had filled by then is in `held()` afterwards. */
  cancel(own: OwnOrder): Promise<void>;
}

interface Saved<Settings> {
  settings: Settings;
  orders: OwnOrder[];
  /** What its orders bought, by `<symbol> <tag>`. Below 0 for a short position. */
  held: Record<string, number>;
  /** Also by `<symbol> <tag>`. This class keeps the orders for it, whatever `step` does. */
  protection: Record<string, Protection>;
  /** Also by `<symbol> <tag>`. Once something else has closed a position, nothing opens in that coin. */
  ended: Record<string, End>;
  /** Orders that only close, never got an answer and may still arrive. A second one may have gone out since. */
  unproven: OwnOrder[];
}

const isStop = ({ type }: NewOrder) => type === 'stop_market' || type === 'take_profit_market';
const isClose = (order: NewOrder) => order.reduceOnly && !isStop(order);
const rounded = (size: number) => Number(size.toFixed(8));
const checkProtection = (protection: Protection = {}) => {
  for (const [name, price] of Object.entries(protection)) if (price !== undefined && !(price > 0)) throw new Error(`The ${name} price ${price} is not above 0.`);
};
const symbolOf = (key: string) => key.slice(0, key.indexOf(' '));
const tagOf = (key: string) => key.slice(key.indexOf(' ') + 1);
const nameOf = ({ side, amount, symbol, price }: NewOrder) => `${side} ${amount} ${symbol}${price ? ` at ${price}` : ''}`;

const arrivesFor = (own: OwnOrder) => own.reduceOnly ? CLOSE_ARRIVES : ARRIVES;
/** For an order at which the trader has pressed "I checked it". */
const canArrive = (own: OwnOrder) => {
  const left = Math.ceil((arrivesFor(own) - (Date.now() - own.sentAt)) / 1_000);
  return left > 0 ? `Its order to ${nameOf(own)} can still arrive for another ${left} s. Until then it opens nothing in ${own.symbol}.` : '';
};
const waitsFor = (own: OwnOrder) => `Waiting to hear what became of its order to ${nameOf(own)}.${own.reduceOnly || own.isAccepted ? '' : ` ${MAY_HAVE_FILLED}`} If that takes long, look at the sent orders on this page.`;

/** Whether the page has the account's positions and orders. After a sleep `isUpToDate` is true a moment before `exchange` is the new one, and the old one is empty. */
const isRead = () => account.status === 'connected' && account.isUpToDate;
const isSilent = () => account.status === 'connected' && account.isSilent;
/** Why nothing can start right now, although the trader has connected an account. */
const notReady = () => account.status === 'connecting' ? 'this page is still connecting your account'
  : account.status === 'reconnecting' || account.status === 'waking' ? 'the connection to the trading server is lost, and this page is reconnecting' : undefined;

/** How an order goes out. Without a `signal`, until Stop. */
type How = { signal?: AbortSignal; leverage?: number } & Pick<OwnOrder, 'protection' | 'ends'>;

export class Strategy<Settings> {
  state: StrategyState = 'stopped';
  /** What it does right now, in words to show next to its buttons. */
  message = '';
  private address?: string;
  private saved?: Saved<Settings>;
  private stopping = new AbortController();
  private earnings?: Earnings;
  private holdings = new HoldingsReader();
  private refused = new Map<string, { tries: number; until: number; request: OrderRequest; amount: number }>();
  /** Until when it opens nothing in a coin that the client holds back, for all tags. Each try costs a part of Hyperliquid's limit. */
  private heldBack = new Map<string, { tries: number; until: number }>();
  /** Whether something failed in this turn before it was sent, so that Stop needs another one. */
  private isUnfinished = false;
  /** How often that was for another reason than the connection. Stop does not wait for ever. */
  private failures = 0;
  /** Stops that `guard` is sending, by `<symbol> <tag> <type>`. A second one next to it would close what another tag holds. */
  private sending = new Map<string, Promise<OrderRequest | undefined>>();
  /** What it said last. */
  private spoken = [''];
  /** What it left at Stop: how much of it the account had then and had no stop loss, and the words for it. `rest`: how much is left, once that was less. */
  private remains: { symbol: string; size: number; bare: number; text: string; rest?: number; goneSince?: number; isGone?: boolean }[] = [];
  /** What has no stop loss at Hyperliquid, as far as the page could see that last. */
  private unguarded: string[] = [];
  /** What this turn could not do, and why. */
  private notes = new Set<string>();
  /** Symbols in which this turn opens nothing for `step`, because it does not know enough there. */
  private skipped = new Set<string>();
  /** Symbols in which it does not close either. */
  private frozen = new Set<string>();
  /** What `step` wanted to open in this turn after a stop loss. */
  private over = new Set<string>();
  /** Orders that Stop gave up, because Hyperliquid had forgotten them. */
  private lost: string[] = [];
  /** Coins in which it closed after Stop, because the price was already past a stop loss or take profit. */
  private closed = new Set<string>();
  private offlineSince?: number;
  /** When it last counted a fill. What Hyperliquid said before that does not fit any more. */
  private countedAt = 0;
  /** By symbol: since when the page shows less than this holds, or the last of its orders there filled after that. */
  private shortSince = new Map<string, number>();
  /** By symbol: since when something that it holds has no stop loss at Hyperliquid, although it tried. */
  private bareSince = new Map<string, number>();

  /**
   * `step` runs every second or two while there are live prices. It looks at `held()` and `order()`, and places what is missing.
   * In a coin where it is not known what became of an order, nothing is opened. A text that it returns is shown.
   * `onChange` runs about once a second.
   */
  constructor(private name: string, private step: (settings: Settings, bot: Bot) => Promise<string | void>, private onChange: () => void) {
    onTradingChange(() => { this.look(); if (this.words() !== this.message) this.show(); });
    setInterval(() => {
      if (this.state !== 'interrupted') void this.earnings?.read();
      else if (localStorage.getItem(this.storageKey) === null) this.leave();
      // Also while a turn waits for an answer that never comes.
      this.show();
    }, TURN);
    addEventListener('beforeunload', event => { if (this.isActive()) event.preventDefault(); });
    // Not at once: `onChange` may use the variable that this strategy is about to be in.
    queueMicrotask(() => this.look());
  }

  /** What it runs with. After a reload, these are the ones from before. */
  get settings(): Settings | undefined { return this.saved?.settings; }

  /**
   * What its own orders earned since Start, in dollars after fees but without funding, with what it still holds at the current
   * price. After Stop, what it left counts as still held. Undefined while it is not known, such as when a fill is missing.
   */
  get earned(): number | undefined { return this.state === 'interrupted' ? undefined : this.earnings?.total; }

  /** Its orders without an end: open, or not answered yet. */
  get orders(): readonly OwnOrder[] { return this.saved?.orders ?? []; }

  /** Of all coins in which it holds or held something, or has an order. */
  get symbols() { return [...new Set([...Object.keys(this.saved?.held ?? {}).map(symbolOf), ...this.orders.map(({ symbol }) => symbol)])]; }

  /** The order of a tag, if that has no end yet. Its stop loss and take profit do not count. */
  order(symbol: string, tag: string) { return this.orders.find(own => own.symbol === symbol && own.tag === tag && !isStop(own)); }

  /** What it bought and has not sold, for one tag or for all. Below 0 for a short position. The trader's own trades never count. */
  held(symbol: string, tag?: string): number {
    const keys = tag === undefined ? this.keys(symbol) : [`${symbol} ${tag}`];
    return rounded(keys.reduce((sum, key) => sum + (this.saved?.held[key] ?? 0), 0));
  }

  /**
   * How the last position of a tag ended, also if that was while this page was closed. A stop loss, a take profit or somebody else
   * counts from the first part that it closed. Undefined while the tag holds something and nothing but its own orders has closed a part.
   */
  ended(symbol: string, tag: string): End | undefined {
    const end = this.saved?.ended[`${symbol} ${tag}`];
    return end === 'closed' && this.held(symbol, tag) ? undefined : end;
  }

  /**
   * Only for the trader's click. While it is `interrupted`, it goes on with its old settings, orders and positions, whatever `settings` says.
   * A function that reads them can throw the reason why it cannot start, which is shown then.
   */
  start(settings: Settings | (() => Settings)) {
    if (this.isActive()) return;
    if (IS_PRACTICE) return this.say('Not started: practice is only for buttons. Try this with a small amount on a preview.');
    const { status, address } = account;
    const why = notReady();
    if (why) return this.say(`Not started: ${why}. Press Start again after that.${this.state === 'interrupted' ? ` ${this.left()}` : ''}`);
    if (status !== 'connected' || !address) return this.say('Connect your account first.');
    this.look();
    // Another tab may have ended or begun it since. Old settings count only after the page has said so.
    this.load();
    if (this.state === 'interrupted') { if (!this.saved) this.leave(); }
    else if (this.saved) return this.set('interrupted', `Not started: another tab has started it since. ${this.left()}`);
    try {
      void this.run('running', this.saved ? undefined : settings instanceof Function ? settings() : settings);
    } catch (error) { this.say(`Not started. ${safeMessage(error)}`); }
  }

  /**
   * Nothing that `step` asks for goes out after this. It is `stopped` once its open orders are canceled, and what they had bought
   * by then has its stop loss. Its positions stay, and so do their stops.
   */
  stop() {
    if (this.state === 'interrupted') return void this.run('stopping');
    // A second click must not call off the stops that are still missing.
    if (this.state !== 'running') return;
    this.stopping.abort();
    this.stopping = new AbortController();
    this.sending = new Map();
    this.refused.clear();
    this.heldBack.clear();
    this.failures = 0;
    this.set('stopping', 'Stopping.');
  }

  /** Nothing that the bot sends or cancels goes out once `signal` is aborted. */
  private botFor(signal: AbortSignal): Bot {
    const { saved } = this;
    const own = this;
    return {
      get orders() { return own.orders; },
      get symbols() { return own.symbols; },
      ended: (...args) => this.ended(...args),
      held: (...args) => this.held(...args),
      order: (...args) => this.order(...args),
      place: async (order, title, tag, protection, leverage) => {
        const { symbol, reduceOnly } = order;
        if (reduceOnly && this.frozen.has(symbol)) return void this.waits(order, title);
        if (!this.frozen.has(symbol) && (reduceOnly || !this.skipped.has(symbol))) return this.send(order, title, tag, { signal, protection, leverage });
      },
      protect: (symbol, tag, protection) => {
        checkProtection(protection);
        if (signal.aborted) return;
        saved!.protection[`${symbol} ${tag}`] = protection;
        for (const own of this.orders) if (own.symbol === symbol && own.tag === tag) delete own.protection;
      },
      cancel: other => this.cancel(other, signal),
    };
  }

  private async send(order: NewOrder, title: string, tag: string, how: How = {}): Promise<OrderRequest | undefined> {
    checkProtection(how.protection);
    const { symbol, side, type, amount, reduceOnly } = order;
    const held = this.held(symbol, tag);
    const own = this.orders.filter(own => own.symbol === symbol && own.tag === tag);
    if (!(reduceOnly && type === 'market') && own.some(own => own.type === type || !isStop(own) && !isStop(order))) return;
    if (reduceOnly && !(amount <= Math.abs(held) + 1e-8 && (side === 'sell') === held > 0)) throw new Error(`"${tag}" holds ${held} ${symbol}, so it cannot ${side} ${amount} to close that.`);
    if (!reduceOnly && held * (side === 'buy' ? 1 : -1) < 0) throw new Error(`"${tag}" holds ${held} ${symbol}. Close that first, with an order that is reduce-only.`);
    // A stop loss that is left of the last position would close the next one.
    if (!reduceOnly && this.orders.some(own => own.symbol === symbol && isStop(own) && !this.held(symbol, own.tag))) return;
    if (reduceOnly && this.isTooSmall(order, title)) return;
    const request = await this.sendNow(order, title, tag, how);
    // What filled meanwhile can have closed it. The next turn decides anew then.
    if (!request && reduceOnly && type === 'market' && this.held(symbol, tag) === held) this.waits(order, title);
    return request;
  }

  private waits({ symbol }: NewOrder, title: string) {
    this.notes.add(`"${title}" waits, because it is not clear what became of the last orders in ${symbol}. It is tried again every second.`);
  }

  /**
   * Places, moves or cancels the stop loss and take profit of a tag, for what it holds now. The new one goes out before the old
   * one is canceled. If the price is already past one of them, it closes the position instead. It waits for those in `unclear`.
   */
  private async guard(symbol: string, tag: string, { stop, target }: Protection, unclear: OwnOrder[]) {
    const held = this.held(symbol, tag);
    const amount = Math.abs(held);
    const side = held > 0 ? 'sell' : 'buy';
    const now = this.price(symbol);
    // One that closes the whole position would also sell what the trader bought since.
    const isTooMuch = (own: OwnOrder, all = this.shown(symbol)) => Math.abs(all) > amount + 1e-8 && (own.amount > amount + 1e-8 || this.isWhole(own));
    const wanted = ([['stop_market', 'stop loss', stop], ['take_profit_market', 'take profit', target]] as const).map(([type, name, price]) => {
      const old = this.orders.filter(own => own.symbol === symbol && own.tag === tag && own.type === type);
      const last = old.at(-1);
      const fits = !!last && price !== undefined && last.side === side && last.amount === amount && !isTooMuch(last);
      const isRight = fits && last.price!.toPrecision(5) === price.toPrecision(5);
      const isUnclear = !!last && unclear.includes(last);
      const isPast = (!isRight || isUnclear) && price !== undefined && ((side === 'sell') === (type === 'stop_market') ? price >= now : price <= now);
      const age = Date.now() - (last?.sentAt ?? 0);
      const stays = isRight || isUnclear || fits && !!last.isMoved && age >= 0 && age < MOVES;
      return { type, name, price, fits, stays, isPast, old };
    });
    const past = wanted.find(({ isPast }) => isPast);
    // The page can still show what the tag has just sold.
    const cancelTooMuch = async (list: OwnOrder[]) => { for (const own of list) if (isTooMuch(own) && isTooMuch(own, await this.readSize(symbol))) await this.cancel(own); };
    if (past) {
      const order = { symbol, side, type: 'market', amount, reduceOnly: true } as const;
      const title = `Close ${symbol}, which is past its ${past.name} at ${past.price}`;
      if (this.isTooSmall(order, title)) return cancelTooMuch(wanted.flatMap(({ old }) => old));
      const request = await this.send(order, title, tag, { ends: past.name });
      if (this.state === 'stopping' && request && request.state !== 'rejected' && request.state !== 'notSent') this.closed.add(symbol);
      return;
    }
    for (const { type, name, price, fits, old } of wanted.filter(({ stays }) => !stays)) {
      let isRefused = false;
      if (price !== undefined) {
        const order = { symbol, side, type, amount, price, reduceOnly: true } as const;
        const title = `${symbol} ${name} at ${price}`;
        isRefused = this.isTooSmall(order, title);
        const { sending } = this;
        const key = `${symbol} ${tag} ${type}`;
        const earlier = sending.get(key);
        if (!earlier && !isRefused) sending.set(key, this.sendNow(order, title, tag).finally(() => sending.delete(key)));
        const request = isRefused ? undefined : await Promise.race([sending.get(key), pause(SLOW).then(() => 'slow' as const)]);
        // The rest goes on meanwhile. A later turn, also after Stop, waits for what comes of it.
        // One that went out is no failure: the client gives up on its answer after 25 seconds, and `desk` sends the next one only then.
        if (request === 'slow' || earlier && !isRefused) { this.isUnfinished ||= desk.isBusy(`${this.name} ${key}`) || ++this.failures < 4; continue; }
        isRefused ||= request?.state === 'rejected';
        if (request?.state !== 'confirmed' && !isRefused) continue;
        const own = this.orders.find(({ clientOrderId }) => clientOrderId === request?.clientOrderId);
        if (own) own.isMoved = fits;
      }
      if (isRefused) await cancelTooMuch(old);
      else for (const own of old) await this.cancel(own);
    }
  }

  /** Whether a tag has no stop loss although `guard` has just tried. For less than Hyperliquid's minimum there can be none, and buying more helps. */
  private lacksStop(symbol: string, key: string, before: number) {
    const isNew = this.saved!.held[key] !== before && !this.bareSince.has(symbol);
    const refused = this.refusedStop(key);
    if (refused?.amount === Math.abs(before) && IS_MINIMUM.test(refused.request.message)) return false;
    return !isNew && Math.abs(before) * Math.min(this.saved!.protection[key]?.stop ?? 0, this.price(symbol) || Infinity) >= SMALLEST && this.bare(symbol, [key]) > 0;
  }

  private refusedStop(key: string) { return this.refused.get(`${this.name} ${key} stop_market ${this.saved!.held[key]! > 0 ? 'sell' : 'buy'}`); }

  /** Opens nothing in a coin while tags there lack their stop loss, and cancels what could still open: at once if that was refused. */
  private async holdBack(symbol: string, tags: string[]) {
    if (!tags.length) return void this.bareSince.delete(symbol);
    if (!this.bareSince.has(symbol)) this.bareSince.set(symbol, performance.now());
    this.skipped.add(symbol);
    const opening = this.orders.filter(own => own.symbol === symbol && !own.reduceOnly);
    const late = this.late(symbol, true);
    this.notes.add(!late ? `It adds nothing to its ${symbol} until Hyperliquid has accepted the stop loss for that. It goes on by itself then.`
      : `It sends no new orders for more ${symbol} until Hyperliquid has a stop loss for what it holds there, and until there is an answer about "${late.title}" or you have pressed "I checked it" at that order on this page.${opening.length ? ' Its open orders there can still fill for up to half a minute.' : ''}`);
    const isRefused = tags.some(key => this.refusedStop(key)?.request.state === 'rejected');
    if (!isRefused && performance.now() - this.bareSince.get(symbol)! < CLOSE_ARRIVES) return;
    await Promise.all(opening.map(own => this.cancel(own).catch(error => { this.notes.add(safeMessage(error)); })));
  }

  /** Whether Hyperliquid would refuse an order that closes only a small part. Then the page says so. */
  private isTooSmall({ symbol, amount, price = this.price(symbol) }: NewOrder, title: string) {
    const isIt = amount * price < SMALLEST && amount < Math.abs(this.shown(symbol)) - 1e-8;
    if (isIt) this.notes.add(`${title}: ${TOO_SMALL}`);
    return isIt;
  }

  /** Without a `signal`, it also cancels after Stop. */
  private async cancel(own: OwnOrder, signal?: AbortSignal) {
    const row = this.row(own) ?? await findOrder(account.exchange!, own.symbol, own.clientOrderId).then(answer => answer.found ? answer.order : undefined);
    if (signal?.aborted) return;
    const isOpen = !!row && row.status !== 'closed' && row.status !== 'canceled';
    // Without an answer, the rest goes on meanwhile.
    const request = isOpen ? await Promise.race([desk.cancel(row), pause(SLOW)]) : undefined;
    // Hyperliquid can take a moment to know that it ended.
    for (let i = 0; i < (isOpen && request?.state !== 'confirmed' ? 1 : 5) && this.orders.includes(own); i++) {
      if (i) await pause(500);
      if ((await this.checkOrders([own], true)).length) return;
    }
  }

  private async sendNow(order: NewOrder, title: string, tag: string, { signal = this.stopping.signal, protection, ends, leverage }: How = {}) {
    const { symbol, side, type, price, reduceOnly } = order;
    const { saved } = this;
    const purpose = `${this.name} ${symbol} ${tag} ${isStop(order) ? type : reduceOnly ? 'close' : 'order'}`;
    if (signal.aborted || !saved) return;
    if (!reduceOnly && this.isOver(symbol, tag)) {
      if (saved.ended[`${symbol} ${tag}`] === 'stop loss') this.over.add(`"${tag}" in ${symbol}`);
      return;
    }
    const last = this.refused.get(`${purpose} ${side}`);
    // Another size can be enough for Hyperliquid's minimum.
    const isEnough = isStop(order) && last?.amount !== order.amount && IS_MINIMUM.test(last?.request.message ?? '');
    if (last && performance.now() < last.until && !isEnough) return last.request;
    if (!reduceOnly && performance.now() < (this.heldBack.get(symbol)?.until ?? 0)) return;
    // A stop loss that may still arrive holds up only another one like it. It is canceled once it turns up.
    const isSame = (own: OwnOrder) => own.tag === tag && own.type === type;
    const late = () => saved.unproven.filter(own => own.symbol === symbol && (isClose(own) || isStop(order) && isSame(own)));
    const count = late().length;
    const tries = late().filter(isSame);
    if (isStop(order) && Date.now() - (tries.at(-1)?.sentAt ?? 0) < Math.min(tries.length, 4) * CLOSE_ARRIVES) return;
    if (reduceOnly && count) {
      const isMore = await this.isMore(symbol, this.held(symbol), await this.readSize(symbol, performance.now()));
      // In this order: what the position shows already is found then. This throws if nobody can say it.
      const answers = await Promise.all(late().map(own => findOrder(account.exchange!, symbol, own.clientOrderId)));
      if (answers.some(({ found }) => found)) return void await this.watch(true);
      if (isMore) for (const own of late()) own.isShared = true;
      // A second one does no harm while there is nothing else that both of them could close.
      if (isMore !== false || late().length !== count || late().some(own => own.isShared)) return;
    }
    // At the same time as what follows, so that a close waits only once.
    const sharing = reduceOnly ? this.isShared(symbol) : undefined;
    // If this browser saves nothing, that is thrown where it is awaited, or by the order itself.
    sharing?.catch(() => {});
    // If another order of the tag fills at the same moment, both can close what the trader holds. So those go first,
    // but not a sell order far above the price while the trader holds nothing: that one must not hold up a close. `cancelExcess` cancels it.
    if (reduceOnly && (type === 'market' || type === 'limit' && !(side === 'sell' ? price! > this.price(symbol) : price! < this.price(symbol)))) {
      const held = this.held(symbol, tag);
      const isAlone = !this.hasMore(symbol);
      const isFar = (own: OwnOrder) => isAlone && isClose(own) && own.isAccepted && (own.side === 'sell' ? own.price! > this.price(symbol) * (1 + FAR) : own.price! < this.price(symbol) * (1 - FAR));
      const others = this.orders.filter(own => own.symbol === symbol && own.tag === tag && !isFar(own));
      // One that has no clear answer throws, and is named by `checkOrders`.
      const clear = (list: OwnOrder[]) => Promise.all(list.map(own => this.cancel(own, signal).catch(() => {})));
      await clear(others.filter(own => !isStop(own)));
      if (this.orders.some(own => others.includes(own) && isClose(own))) return;
      const stops = others.filter(isStop);
      // One of them may have filled, and the page may not show that yet.
      await Promise.all([sharing, Promise.race([Math.abs(this.shown(symbol)) > Math.abs(held) + 1e-8 ? clear(stops) : this.checkOrders(stops, true), pause(SLOW)])]);
      if (this.held(symbol, tag) !== held) return;
    }
    const isShared = await sharing;
    let own: OwnOrder | undefined;
    const beforeSend = (clientOrderId: string) => {
      if (!reduceOnly) this.checkOthers(order, tag);
      const now = this.price(symbol);
      // A limit order that crosses the price fills at the price.
      const at = side === 'buy' ? Math.min(price ?? now, now) : Math.max(price ?? now, now);
      const { stop, target } = reduceOnly ? {} : protection ?? saved.protection[`${symbol} ${tag}`] ?? {};
      const isUnder = (limit = NaN, other = NaN) => side === 'buy' ? limit >= other : limit <= other;
      // It would close at once, and `step` would open it again, over and over.
      if (isUnder(stop, at) || isUnder(at, target)) throw new Error(`${at} is already past its stop loss or take profit.`);
      own = { ...order, tag, clientOrderId, filled: 0, sentAt: Date.now(), isAccepted: false, protection, ends, isShared };
      this.earnings!.add(clientOrderId);
      saved.orders.push(own);
      this.save();
    };
    const slow = setTimeout(() => { if (this.isActive()) this.say(`${this.state === 'stopping' ? 'Stopping. ' : ''}Waiting for the answer to "${title}".${own && !reduceOnly ? ` ${MAY_HAVE_FILLED}` : ''}`); }, SLOW);
    const request = await desk.place(order, title, { purpose, leverage, signal, beforeSend }).finally(() => clearTimeout(slow));
    if (request?.state === 'rejected' || request?.state === 'notSent') {
      saved.orders = saved.orders.filter(other => other !== own);
      if (own) this.earnings?.update(own.clientOrderId, 0, true);
      // What Stop held back is not refused, and a stop loss may follow at once. Without live prices, one more try can be right.
      const now = performance.now();
      let wait = reduceOnly ? REFUSED_CLOSE : REFUSED;
      if (request.isHeldBack) {
        const tries = this.heldBack.get(symbol)?.tries ?? 0;
        wait = Math.min(REFUSED_CLOSE * 2 ** tries, REFUSED);
        this.heldBack.set(symbol, { tries: tries + 1, until: now + wait });
      }
      if (!signal.aborted) this.refused.set(`${purpose} ${side}`, { tries: (last?.tries ?? 0) + Number(prices.isLive()), until: now + wait, request, amount: order.amount });
    } else if (own) {
      this.refused.delete(`${purpose} ${side}`);
      if (!reduceOnly) this.heldBack.delete(symbol);
      if (request?.state === 'confirmed') own.isAccepted = true;
    } else if (request?.state === 'onHold') this.notes.add(`Its next order waits. ${request.message}`);
    else if (!signal.aborted) this.isUnfinished = true;
    return request;
  }

  /** Whether a tag opens nothing more until the trader has pressed Stop and Start. */
  private isOver(symbol: string, tag: string) {
    const { ended } = this.saved!;
    return ended[`${symbol} ${tag}`] === 'stop loss' || this.keys(symbol).some(key => ended[key] === 'elsewhere');
  }

  /** Throws if an order that opens a position would mix with another strategy, or close what the trader holds. */
  private checkOthers({ symbol, side }: NewOrder, tag: string) {
    const isOther = (key: string) => key !== `${symbol} ${tag}` && this.saved!.held[key]! * (side === 'buy' ? 1 : -1) < 0;
    const other = this.keys(symbol).find(isOther)?.slice(symbol.length + 1) ?? this.orders.find(own => own.symbol === symbol && own.tag !== tag && !own.reduceOnly && own.side !== side)?.tag;
    if (other !== undefined) throw new Error(`"${tag}" would ${side} ${symbol} against "${other}", and all tags of a coin must be on one side.`);
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)!;
      if (!key.startsWith(`${STORAGE_KEY} `) || !key.endsWith(` ${this.address}`) || key === this.storageKey) continue;
      const { orders, held }: Saved<unknown> = JSON.parse(localStorage.getItem(key)!);
      const isThere = orders.some(own => own.symbol === symbol) || Object.keys(held).some(key => symbolOf(key) === symbol && held[key]);
      if (isThere) throw new Error(`The strategy "${key.split(' ').slice(1, -1).join(' ')}" already trades ${symbol}, and one position cannot belong to two.`);
    }
    const byHand = this.shown(symbol) - this.held(symbol);
    if (side === 'sell' ? byHand > 1e-8 : byHand < -1e-8) throw new Error(`You hold ${symbol} on the other side, and this would close that.`);
    const late = this.late(symbol);
    if (late) throw new Error(`There is still no answer about "${late.title}". If that arrives late, it can close more than it should. ${CHECK_IT}`);
  }

  /** An order without an answer that could close what is opened in this coin. `isAny`: also while the client still waits for the answer. */
  private late(symbol: string, isAny = false) {
    return desk.requests.find(other => (other.state === 'unknown' || isAny && other.state === 'pending') && other.reduceOnly && (other.symbol === symbol || this.saved!.unproven.some(own => own.isShared && own.clientOrderId === other.clientOrderId)));
  }

  /** What Hyperliquid itself says that the account holds. Below 0 for a short position. */
  private async readSize(symbol: string, since = this.countedAt) {
    return (await this.holdings.read(this.address!, since)).positions.find(({ coin }) => desk.symbol(coin) === symbol)?.size ?? 0;
  }

  /** Whether the account has something in this coin that is not of this strategy. */
  private hasMore(symbol: string, size = this.shown(symbol)) {
    const own = this.held(symbol);
    return Math.abs(size) > 1e-8 && (size * own <= 0 || Math.abs(size) > Math.abs(own) + 1e-8);
  }

  /** The same for a `size` that was read since this held `held`. Undefined while it can be what one of its own orders has just filled. */
  private async isMore(symbol: string, held: number, size: number) {
    if (this.held(symbol) !== held) return;
    if (!this.hasMore(symbol, size)) return false;
    const opening = this.orders.filter(own => own.symbol === symbol && !own.reduceOnly);
    if ((await this.checkOrders(opening, true)).length || this.held(symbol) !== held) return;
    return true;
  }

  /** The same, but the page can be late, so only if Hyperliquid says so too. If that gives no answer, the page counts. While it is not known, the next turn asks again. */
  private async isShared(symbol: string) {
    if (!this.hasMore(symbol)) return false;
    const held = this.held(symbol);
    // Both together take less than `guard` waits for a stop loss, so that this goes out in the same turn.
    const size = await Promise.race([this.readSize(symbol), pause(SLOW * 0.4)]).catch(() => {}) ?? this.shown(symbol);
    return await Promise.race([this.isMore(symbol, held, size), pause(SLOW * 0.4)]) === true;
  }

  /** Throws if this browser saves nothing. */
  private save() { if (this.saved) localStorage.setItem(this.storageKey, JSON.stringify(this.saved)); }

  private get storageKey() { return `${STORAGE_KEY} ${this.name} ${this.address}`; }

  /** How much of what a coin's tags hold has no stop loss at Hyperliquid. */
  private bare(symbol: string, keys = this.keys(symbol)) {
    return rounded(keys.reduce((sum, key) => {
      const stops = this.orders.filter(own => own.type === 'stop_market' && own.isAccepted && !own.lostSince && `${own.symbol} ${own.tag}` === key);
      if (stops.some(own => this.isWhole(own))) return sum;
      return sum + Math.max(0, Math.abs(this.saved!.held[key]!) - stops.reduce((sum, { amount }) => sum + amount, 0));
    }, 0));
  }

  /** Whether a stop closes the whole position, however large that is by then. */
  private isWhole(own: OwnOrder) { return this.row(own)?.amount === 0; }

  private keys(symbol: string) { return Object.keys(this.saved?.held ?? {}).filter(key => symbolOf(key) === symbol); }

  private market(symbol: string) { return [...prices.markets.values()].find(({ coin }) => desk.symbol(coin) === symbol); }

  /** NaN unless it is live. */
  private price(symbol: string) { return prices.isLive() ? this.market(symbol)?.price ?? NaN : NaN; }

  /** What the page shows as the account's position. Below 0 for a short one. */
  private shown(symbol: string) {
    return account.exchange!.store.positions.filter(row => row.symbol === symbol).reduce((sum, { side, contracts }) => sum + (side === 'long' ? contracts : -contracts), 0);
  }

  /** Finds what an earlier page left. Another tab may also run it right now. */
  private look() {
    if (this.isActive() || !account.address || account.address === this.address) return;
    this.address = account.address;
    this.load();
    if (this.saved) this.set('interrupted', `It was running when this page was closed, or it runs in another tab. ${this.left()}`);
    else this.set('stopped', '');
  }

  private load() {
    this.earnings = new Earnings(this.address!, `earned ${this.name} ${this.address}`);
    try { this.saved = JSON.parse(localStorage.getItem(this.storageKey) ?? 'null') ?? undefined; } catch { this.saved = undefined; }
    this.unguarded = [];
  }

  /** There is nothing left to go on with. */
  private leave() {
    this.load();
    this.set('stopped', 'Another tab has ended it, or the data of this site was cleared. If it held anything, that is yours to close now.');
  }

  /** Whether it has anything that needs somebody to look after it. */
  private isAtRisk() { return this.orders.some(own => !isStop(own)) || this.symbols.some(symbol => this.held(symbol)); }

  private left() {
    const open = this.orders.length;
    return `${open ? `${open} of its orders may be open. ` : ''}${this.isAtRisk() ? 'Until you press Start, it does nothing: what its orders have bought since may have no stop loss. ' : ''}Start goes on with what it has and with its old settings, and Stop ends it.`;
  }

  private async run(state: 'running' | 'stopping', settings?: Settings) {
    const before = this.state;
    const goesOn = !!this.saved;
    this.stopping.abort();
    this.stopping = new AbortController();
    this.sending = new Map();
    this.offlineSince = undefined;
    this.shortSince.clear();
    this.bareSince.clear();
    this.refused.clear();
    this.heldBack.clear();
    this.failures = 0;
    this.lost = [];
    this.closed.clear();
    this.set(state, state === 'running' ? 'Starting.' : 'Stopping.');
    try {
      await navigator.locks.request(this.storageKey, { ifAvailable: true }, async lock => {
        if (!lock) return this.set(before, 'It runs in another tab. Stop it there.');
        // Another tab may have gone on with it since this page looked.
        this.load();
        if (!this.saved && this.state === 'stopping') return this.set('stopped', 'Stopped.');
        if (!this.saved && goesOn) return this.leave();
        if (!this.saved) this.earnings!.restart();
        this.saved ??= { settings: settings!, orders: [], held: {}, protection: {}, ended: {}, unproven: [] };
        if (this.state === 'running') this.save();
        while (this.isActive()) {
          try { await this.turn(); } catch (error) { this.say(`${this.state === 'stopping' ? 'Stopping' : 'Running'}. ${safeMessage(error)}`); }
          if (this.isActive()) await pause(TURN);
        }
      });
    } catch (error) { this.set(before, `Not started: ${safeMessage(error)}`); }
  }

  private isActive() { return this.state === 'running' || this.state === 'stopping'; }

  private async turn() {
    for (const set of [this.notes, this.skipped, this.frozen, this.over]) set.clear();
    this.isUnfinished = false;
    const startedAt = performance.now();
    const { status, address, exchange } = account;
    if (address !== this.address || !exchange || status === 'disconnected') return this.interrupt('the account was disconnected');
    if (status === 'waking') return this.interrupt('this device was asleep');
    if (status !== 'connected') {
      this.offlineSince ??= performance.now();
      if (performance.now() - this.offlineSince > OFFLINE) return this.interrupt('the connection was lost');
      return this.say(`Waiting for the connection.${this.state === 'stopping' ? ' Its orders may still be open.' : ''}${this.isAtRisk() ? ` ${MAY_HAVE_CHANGED} It goes on if the connection is back within a minute.` : ''}`);
    }
    this.offlineSince = undefined;
    if (!account.isUpToDate) return this.say('Waiting for the positions and open orders.');
    await this.watch();
    const unclear = await this.checkOrders();
    const isStopping = this.state === 'stopping';
    const before = this.snapshot();
    if (isStopping && !this.isDone(unclear)) this.sayStopping(unclear);
    // Whatever else is unclear, the rest goes on meanwhile: a stop loss that is missing, or one of a closed tag.
    const canceling = isStopping ? this.orders.filter(own => !isStop(own)).map(own => this.cancel(own).catch(error => { this.notes.add(safeMessage(error)); })) : [];
    const short = await this.checkHeld();
    for (const symbol of short) this.frozen.add(symbol);
    if (short.length) this.notes.add(`Waiting until this page shows what it bought in ${short.join(' and ')}.`);
    for (const symbol of this.symbols.filter(symbol => !short.includes(symbol))) {
      // First what protects: the client sends one after the other, so a cancel whose answer is missing would hold that up.
      // An order without an answer may have closed a part of it already.
      const guarded = unclear.some(own => isClose(own) && own.symbol === symbol) ? [] : this.keys(symbol).filter(key => this.saved!.held[key] && this.saved!.protection[key]);
      const before = guarded.map(key => this.saved!.held[key]!);
      for (const run of [...guarded.map(key => () => this.guard(symbol, tagOf(key), this.saved!.protection[key]!, unclear)), () => this.cancelExcess(symbol)]) {
        await run().catch(error => { this.isUnfinished ||= ++this.failures < 4; this.skipped.add(symbol); this.notes.add(`${symbol}: ${safeMessage(error)}`); });
      }
      if (!isStopping) await this.holdBack(symbol, guarded.filter((key, i) => this.lacksStop(symbol, key, before[i]!)));
    }
    for (const own of [...unclear, ...this.saved!.unproven].filter(({ reduceOnly }) => reduceOnly)) {
      const { symbol } = own;
      own.isShared ||= await this.isShared(symbol);
      if (own.isShared && !unclear.includes(own)) this.notes.add(`There is still no answer about its order to ${nameOf(own)}. If that arrives late, it can also close what the account may hold of ${symbol} besides that. So it sends no second one and opens nothing more, and what it holds of ${symbol} may have no stop loss. ${CHECK_IT}`);
    }
    await Promise.all(canceling);
    if (isStopping) return this.finish(unclear, short, before, startedAt);
    for (const own of this.orders.filter(own => this.isLeft(own))) this.notes.add(`Its old order to ${nameOf(own)} is not needed any more, but may still be open. If it fills before it is canceled, it can close other ${own.symbol}.`);
    if (!prices.isLive()) return this.say('Waiting for live prices.');
    if (this.state !== 'running') return;
    const limit = new AbortController();
    const isStopped = new Promise<void>(done => { this.stopping.signal.onabort = () => done(); });
    const step = this.step(this.saved!.settings, this.botFor(AbortSignal.any([limit.signal, this.stopping.signal])));
    const text = await within(Promise.race([step, isStopped]), LONGEST, `A call of its own code had not ended after ${LONGEST / 1_000} seconds, so it was given up. The next one follows.`).finally(() => {
      limit.abort();
      // A call that goes on changes only its old copy.
      if (this.saved) this.saved.settings = structuredClone(this.saved.settings);
      this.save();
    });
    if (this.state !== 'running') return;
    for (const text of this.refusals()) this.notes.add(text);
    const elsewhere = [...new Set(Object.entries(this.saved!.ended).filter(([, end]) => end === 'elsewhere').map(([key]) => symbolOf(key)))];
    if (elsewhere.length) this.notes.add(`It opens nothing more in ${elsewhere.join(', ')}, because something else closed its position there. To change that, stop it and start again.`);
    if (this.over.size) this.notes.add(`It opens nothing more for ${[...this.over].join(', ')} after a stop loss. To change that, stop it and start again.`);
    this.say(['Running.', text].filter(Boolean).join(' '), RUNNING);
  }

  /** What was refused lately, and why. */
  private refusals() {
    const now = performance.now();
    const lately = [...this.refused.values()].filter(({ until }) => now < until);
    return [...new Set(lately.map(({ request }) => request.message))]
      .map(message => `${lately.filter(({ request }) => request.message === message).map(({ request }) => request.title).join(', ')}: ${message}`);
  }

  /** Looks up again, ever more rarely, what never got an answer. `checkOrders` counts what is found. */
  private async watch(isNow = false) {
    const saved = this.saved!;
    await Promise.all(saved.unproven.map(async own => {
      const request = this.requestOf(own);
      const isDue = isNow || Date.now() - (own.askedAt ?? 0) >= (Date.now() - own.sentAt) / 10;
      if (request?.state === 'unknown' && isDue) { own.askedAt = Date.now(); await request.check!(); }
      if (request?.state === 'unknown') return;
      // Without a request, the trader has pressed "I checked it". It may have arrived right before that.
      const isThere = !!request || await findOrder(account.exchange!, own.symbol, own.clientOrderId).then(({ found }) => found, () => undefined);
      if (isThere === undefined || !saved.unproven.includes(own)) return;
      saved.unproven = saved.unproven.filter(other => other !== own);
      if (isThere) saved.orders = [{ ...own, isAccepted: true }, ...saved.orders];
    }));
  }

  private requestOf({ clientOrderId }: OwnOrder) { return desk.requests.find(other => other.clientOrderId === clientOrderId); }

  /** Whether the trader has pressed "I checked it" at an order without an answer. */
  private isDismissed(own: OwnOrder) { return !own.isAccepted && !this.requestOf(own); }

  private row({ clientOrderId }: OwnOrder): Order | undefined {
    return account.exchange?.store.orders.find(order => order.clientOrderId === clientOrderId && order.status !== 'creating');
  }

  /** Whether Hyperliquid has forgotten an order that it had, and not only for a moment. */
  private isLost({ lostSince }: OwnOrder) { return lostSince !== undefined && Date.now() - lostSince >= ARRIVES; }

  /** Reads what became of each order, and returns and names those that are not clear. `asks`: also of those that the page shows as open. */
  private async checkOrders(orders = this.orders, asks = false): Promise<OwnOrder[]> {
    const saved = this.saved!;
    const answers = new Map<OwnOrder, Pick<Order, 'status' | 'filled'> | undefined>();
    const read = async (own: OwnOrder, asks: boolean) => {
      const row = asks ? undefined : this.row(own);
      const answer = row ? { found: true as const, order: row } : await findOrder(account.exchange!, own.symbol, own.clientOrderId);
      answers.set(own, answer.found ? { status: answer.order.status, filled: answer.order.filled } : undefined);
    };
    const unclear: OwnOrder[] = [];
    // One that cannot be read must not keep the others from being counted.
    await Promise.all(orders.map(async own => {
      const request = this.requestOf(own);
      try {
        if (request?.state === 'unknown') await within(request.check!(), CHECK, 'It took too long.');
        await read(own, asks);
      } catch (error) {
        unclear.push(own);
        this.notes.add(`Nobody knows what became of its order to ${nameOf(own)}: ${safeMessage(error)} ${own.reduceOnly ? 'It may have filled.' : MAY_HAVE_FILLED}`);
      }
    }));
    // What an order closed was opened before. So ask again what the opening orders have, and count that first.
    const closing = [...answers].filter(([own, answer]) => own.reduceOnly && answer && answer.filled > own.filled).map(([own]) => own);
    const isBefore = (own: OwnOrder, close: OwnOrder) => !own.reduceOnly && own.symbol === close.symbol && own.side !== close.side;
    for (const own of this.orders.filter(own => closing.some(close => isBefore(own, close)))) await read(own, true).catch(() => { if (!unclear.includes(own)) unclear.push(own); });
    // It was stopped meanwhile, and may run anew.
    if (this.saved !== saved) return [...orders];
    for (const close of closing) {
      for (const [own, answer] of answers) if (isBefore(own, close)) this.count(own, answer?.filled);
      this.count(close, answers.get(close)!.filled);
    }
    const before = saved.orders;
    for (const [own, answer] of answers) {
      this.count(own, answer?.filled);
      const request = this.requestOf(own);
      const age = Date.now() - own.sentAt;
      const isOver = answer?.status === 'closed' || answer?.status === 'canceled';
      this.earnings?.update(own.clientOrderId, own.filled, isOver);
      if (answer) {
        own.isAccepted = true;
        delete own.lostSince;
        if (!isOver) continue;
      // Without an answer, the trader has to say "I checked it" first. One that only closes goes to `unproven`: a position must not wait for that.
      } else if (own.isAccepted || request?.state === 'pending' || request?.state === 'unknown' && !own.reduceOnly || age < arrivesFor(own) || age > DAY) {
        if (own.isAccepted || age > DAY) own.lostSince ??= Date.now();
        unclear.push(own);
        this.notes.add(this.isLost(own) ? `Hyperliquid no longer knows what became of its order to ${nameOf(own)}. Look at your positions and open orders, then press Stop: that gives the order up, and you can start again.`
          : waitsFor(own));
        continue;
      } else if (request?.state === 'unknown') saved.unproven.push(own);
      else if (request) desk.dismiss(request);
      saved.orders = saved.orders.filter(other => other !== own);
      if (own.filled) this.endProtection(`${own.symbol} ${own.tag}`);
    }
    for (const own of unclear) (isClose(own) ? this.frozen : this.skipped).add(own.symbol);
    if (saved.orders !== before) this.save();
    return unclear;
  }

  /** Adds what an order has filled since to what its tag holds. */
  private count(own: OwnOrder, filled = 0) {
    let size = filled - own.filled;
    if (size <= 0) return;
    const { held } = this.saved!;
    const key = `${own.symbol} ${own.tag}`;
    const sign = own.side === 'buy' ? 1 : -1;
    own.filled = filled;
    this.countedAt = performance.now();
    this.shortSince.delete(own.symbol);
    if (!own.reduceOnly) {
      // A new position. After a stop loss, or if somebody else closed the last one, nothing opens until the next Start.
      if (!held[key] && !this.isOver(own.symbol, own.tag)) delete this.saved!.ended[key];
      held[key] = rounded((held[key] ?? 0) + sign * size);
      if (own.protection) this.saved!.protection[key] = own.protection;
      delete own.protection;
    }
    // A stop for the whole position also closes what the other tags have. More than that was the trader's own.
    else for (const other of [key, ...this.keys(own.symbol)]) {
      const part = Math.min(size, Math.max(0, -sign * (held[other] ?? 0)));
      held[other] = rounded((held[other] ?? 0) + sign * part);
      size -= part;
      // Its own tag also if another order had closed that a moment before.
      if (!part && other !== key) continue;
      this.end(other, own.ends ?? (own.type === 'stop_market' ? 'stop loss' : own.type === 'take_profit_market' ? 'take profit' : 'closed'));
      this.endProtection(other);
    }
  }

  private end(key: string, how: End) {
    const { ended } = this.saved!;
    if (how === 'elsewhere' || ended[key] !== 'elsewhere' && ended[key] !== 'stop loss') ended[key] = how;
  }

  /** The next position of a tag does not get the prices of the last one. */
  private endProtection(key: string) {
    const { held, protection, orders } = this.saved!;
    if (!held[key] && !orders.some(own => !own.reduceOnly && `${own.symbol} ${own.tag}` === key)) delete protection[key];
  }

  /** The symbols in which the account does not show what this strategy bought. The page can be late, so less counts only if Hyperliquid says so too. */
  private async checkHeld(): Promise<string[]> {
    const saved = this.saved!;
    /** How much of what it holds is there, if that is less. */
    const missing = (symbols: string[], sizeOf: (symbol: string) => number) => symbols.flatMap(symbol => {
      const own = this.held(symbol);
      const there = Math.max(0, sizeOf(symbol) * Math.sign(own));
      return there < Math.abs(own) - 1e-8 ? [{ symbol, there, sign: Math.sign(own) }] : [];
    });
    const short = missing(this.symbols, symbol => this.shown(symbol)).map(({ symbol }) => symbol);
    for (const symbol of this.shortSince.keys()) if (!short.includes(symbol)) this.shortSince.delete(symbol);
    for (const symbol of short) if (!this.shortSince.has(symbol)) this.shortSince.set(symbol, performance.now());
    const late = short.filter(symbol => performance.now() - this.shortSince.get(symbol)! >= LATE);
    if (!late.length) return short;
    // Its own stop may have filled, and the page may not show that yet.
    if ((await this.checkOrders(this.orders.filter(({ symbol }) => late.includes(symbol)), true)).length || late.some(symbol => !this.shortSince.has(symbol))) return short;
    const real = await this.holdings.read(this.address!).catch(error => { this.notes.add(safeMessage(error)); });
    if (!real) return short;
    for (const { symbol, there, sign } of missing(late, symbol => real.positions.find(({ coin }) => desk.symbol(coin) === symbol)?.size ?? 0)) {
      // `earned` counts it as sold at the price of now.
      if (this.state === 'running' && !(this.price(symbol) > 0)) return short;
      for (const key of this.keys(symbol)) this.end(key, 'elsewhere');
      this.save();
      const open = this.orders.filter(own => own.symbol === symbol && !isStop(own));
      for (const own of open) await this.cancel(own);
      if (open.length) return short;
      await this.earnings?.giveUp(this.market(symbol)?.coin ?? '', this.held(symbol) - there * sign);
      let rest = there;
      for (const key of this.keys(symbol)) {
        const part = Math.min(rest, Math.max(0, saved.held[key]! * sign));
        saved.held[key] = rounded(part * sign);
        rest -= part;
      }
      this.save();
    }
    return short.filter(symbol => !late.includes(symbol));
  }

  /** An order that closes more than is left would later sell what the trader buys. `guard` makes a stop smaller. */
  private async cancelExcess(symbol: string) {
    for (const own of this.orders.filter(own => own.symbol === symbol)) {
      if (!own.reduceOnly) {
        if (this.isOver(symbol, own.tag)) await this.cancel(own);
        continue;
      }
      const left = this.held(symbol, own.tag) * (own.side === 'sell' ? 1 : -1);
      // Of two stops, the older one goes, but only if Hyperliquid still has the newer one.
      const next = this.nextOf(own);
      const isSecond = !!next && !(await this.checkOrders([next], true)).length && this.orders.includes(next);
      if (left <= 0 || isSecond || !isStop(own) && own.amount - own.filled > left + 1e-8) await this.cancel(own);
    }
  }

  /** The stop that replaced this one, for all that its tag holds. */
  private nextOf(own: OwnOrder) {
    const last = this.orders.findLast(other => other.symbol === own.symbol && other.tag === own.tag && other.type === own.type);
    return last && last !== own && isStop(own) && last.amount >= Math.abs(this.held(own.symbol, own.tag)) - 1e-8 ? last : undefined;
  }

  /** Whether this is a stop loss or take profit that its tag does not need any more. */
  private isLeft(own: OwnOrder) { return isStop(own) && (!this.held(own.symbol, own.tag) || !!this.nextOf(own)); }

  /** What it holds and has sent. */
  private snapshot() { return JSON.stringify([this.saved!.held, this.orders.map(({ clientOrderId }) => clientOrderId)]); }

  /** Whether nothing of it is open but the stops of what it holds. */
  private isDone(unclear: readonly OwnOrder[]) { return !unclear.length && !this.orders.some(own => !isStop(own) || this.isLeft(own)); }

  /** Names what is left, and those that nobody knows. */
  private sayStopping(unclear: readonly OwnOrder[] = []) {
    const open = this.orders.filter(own => !isStop(own) || this.isLeft(own) || unclear.includes(own));
    this.say(`Stopping.${open.length ? ` These may still be open: ${open.map(nameOf).join(', ')}.` : ''}${unclear.some(own => !isStop(own) && !this.isDismissed(own)) ? ' One has no clear answer yet: look at the sent orders on this page.' : ''}`);
  }

  /** It only says "Stopped" once nothing of it can fill any more, and after a turn that changed nothing: then each stop is as it should be, or was refused too often. */
  private async finish(unclear: OwnOrder[], short: string[], before: string, startedAt: number) {
    const lost = this.orders.filter(own => this.isLost(own));
    if (lost.length) {
      this.lost.push(...lost.map(nameOf));
      // Not stored: after a reload, Stop has to name them again.
      this.saved!.orders = this.orders.filter(own => !lost.includes(own));
      return;
    }
    if (!this.isDone(unclear)) return this.sayStopping(unclear);
    const slow = setTimeout(() => this.sayStopping(this.orders), SLOW);
    unclear = await this.checkOrders(this.orders, true).finally(() => clearTimeout(slow));
    if (unclear.length) return this.sayStopping(unclear);
    if (short.length) return this.say('Stopping. Its orders are canceled. Waiting until this page shows what it bought.');
    // One that could go out again in this turn and did not is not needed any more.
    const isRepeating = [...this.refused.values()].some(({ tries, until }) => tries < TRIES && until > startedAt);
    if (isRepeating) for (const text of this.refusals()) this.notes.add(text);
    if (!isRead() || isRepeating || this.isUnfinished || this.snapshot() !== before) return this.sayStopping();
    const left = this.symbols.filter(symbol => this.held(symbol)).map(symbol => {
      const bare = this.bare(symbol);
      const size = Math.abs(this.held(symbol));
      const covered = rounded(this.orders.filter(own => own.symbol === symbol && own.type === 'stop_market' && !this.isWhole(own)).reduce((sum, { amount }) => sum + amount, 0));
      const targets = this.orders.filter(own => own.symbol === symbol && own.type === 'take_profit_market').map(({ price }) => price);
      const text = `${size} ${symbol} ${this.held(symbol) > 0 ? 'long' : 'short'}, ${!bare ? covered > size ? `with a stop loss for up to ${covered}` : 'with its stop loss' : bare < size ? `with a stop loss for only ${rounded(size - bare)}` : 'without a stop loss'}${targets.length ? ` and with a take profit at ${targets.join(' and ')}` : ''}`;
      return { symbol, size: this.shown(symbol), bare, text };
    });
    const closed = this.closed.size ? ` In ${[...this.closed].join(' and ')} the price was already past a stop loss or take profit, so it sent an order to close what that was for.` : '';
    const refusals = [...this.refusals(), ...[...this.notes].filter(note => note.endsWith(TOO_SMALL))].map(text => ` ${text}`).join('');
    const late = this.saved!.unproven.map(own => ` There is still no answer about its order to ${nameOf(own)}, which can arrive late. ${CHECK_IT}`).join('');
    // Nothing that is still waiting for an answer goes out after this.
    this.stopping.abort();
    localStorage.removeItem(this.storageKey);
    this.saved = undefined;
    const lostText = this.lost.length ? ` Hyperliquid no longer knows its order to ${this.lost.join(' and to ')}, so check yourself whether you have what that bought or sold.` : '';
    this.set('stopped', `Stopped.${lostText}${closed}${late}`, left, refusals.trim());
  }

  private interrupt(reason: string) {
    this.set('interrupted', `Interrupted, because ${reason}. ${this.left()}`);
  }

  private set(state: StrategyState, message: string, remains: Strategy<Settings>['remains'] = [], end = '') {
    this.state = state;
    this.remains = remains;
    this.notes.clear();
    this.say(message, end);
  }

  private say(message: string, end = '') {
    this.spoken = [message, ...this.notes, end];
    this.show();
  }

  private show() {
    this.message = this.words();
    this.onChange();
  }

  /** What it said last, as far as that is still right. */
  private words() {
    const [first = '', ...notes] = this.spoken;
    if (this.state === 'stopped') {
      if (!first) { const why = notReady(); return why ? `Not ready: ${why}.` : ''; }
      return [first, ...this.remains.length ? this.remaining() : notes].filter(Boolean).join(' ');
    }
    const message = this.isActive() && isSilent() ? `${this.state === 'stopping' ? 'Stopping. ' : ''}Nothing has been heard from the trading server for 10 seconds. ${MAY_HAVE_CHANGED} It goes on once the connection is back.` : first;
    const checked = this.orders.filter(own => this.isDismissed(own));
    const live = notes.map(note => { const own = checked.findLast(own => waitsFor(own) === note); return own ? canArrive(own) : note; });
    if (isRead()) {
      const guarded = Object.entries(this.saved?.protection ?? {}).filter(([key, { stop }]) => stop !== undefined && this.saved!.held[key]).map(([key]) => key);
      const bare = [...new Set(guarded.map(symbolOf))].map(symbol => ({ symbol, size: this.bare(symbol, guarded.filter(key => symbolOf(key) === symbol)) }));
      this.unguarded = bare.filter(({ size }) => size).map(({ symbol, size }) => `${size} ${symbol} of this strategy has no stop loss at Hyperliquid.`);
    }
    // What should have a stop loss and has none comes first, whatever else there is to say.
    return [...this.unguarded, message, ...live].filter(Boolean).join(' ');
  }

  /** What Stop left, as far as the account still has it. That it is gone counts for good only after some time: what the trader buys then is not of this. */
  private remaining() {
    if (isRead()) for (const row of this.remains.filter(({ isGone }) => !isGone)) {
      const size = rounded(this.shown(row.symbol) * Math.sign(row.size));
      if (row.rest !== undefined || size < Math.abs(row.size) - 1e-8) row.rest = size;
      row.goneSince = size > 0 ? undefined : row.goneSince ?? performance.now();
      row.isGone = performance.now() - (row.goneSince ?? Infinity) >= LATE;
    }
    const open = this.remains.filter(({ goneSince }) => goneSince === undefined).map(({ symbol, bare, text, rest }) => rest === undefined ? text
      : `${symbol}, of which this account holds ${rest} by now${bare ? `, up to ${Math.min(rest, bare)} of it without a stop loss` : ''}`);
    return open.length ? [`These positions stay open, and are yours to close now: ${open.join('; ')}.`, ...this.spoken.slice(1)] : ['What it held has been closed since.'];
  }
}
