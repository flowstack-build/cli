// Connects one Hyperliquid account for trading, and reports whether it is usable.
import { ENDED, hasEnded, MAIN_WALLET_KEY, safeMessage, type ApiWallet } from './api-wallet';
import { fetchRole } from './hyperliquid';
import { pause } from './pause';
import { IS_PRACTICE, loadSigningClient, TRADING_SERVER, type CreateSigningClient, type Exchange } from './signing-client';
import { getTradeToken, isAtOwnDomain, orders, refuseTradeToken } from './trade-token';

const CONNECT_TIMEOUT = 30_000;
/** This page looks at the clock every second, so a longer gap means that the device slept. */
const SLEPT_AFTER = 10_000;
/** After a shorter gap the connection goes on, but the client still has the prices from before. */
const PAUSED_AFTER = 3_000;
/** The trading server sends prices about every second. The client itself notices a dead connection only after half a minute. */
const SILENT_AFTER = 10_000;

/** `waking`: the device slept, and everything is read again. The store of `exchange` is empty until then. */
export type AccountStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'waking';

/** Why nobody can trade on this page, or undefined if they can. */
export function tradingUnavailable(): string | undefined {
  if (!IS_PRACTICE && !location.hostname.endsWith('.flowstack.build') && !isAtOwnDomain()) return 'Trading only works at the app\'s flowstack.build address. Push a branch and open its preview.';
}

/** Never create a second one: use `account` in src/trading.ts. */
export class TradingAccount {
  /** Set while connected, reconnecting or waking. The data in its store may be old: check `isUpToDate`. After a sleep it is another object. */
  exchange?: Exchange;
  /** Whether the server has sent all positions and open orders on this connection, and none of its messages is missing. */
  isUpToDate = false;
  /** True after an order or cancel that could not get out, until the next one is answered. Orders have a connection of their own. */
  cannotSend = false;
  /** The address of the account that `exchange` trades. */
  address?: string;
  /** Whether the last `connect` failed because Hyperliquid does not know this key as an API wallet of this account. */
  isKeyRefused = false;
  /** When the API wallet stops working, if this page made it. */
  get validUntil(): number | undefined { return this.wallet?.validUntil; }
  private lastStatus: AccountStatus = 'disconnected';
  private wallet?: ApiWallet;
  private client?: ReturnType<CreateSigningClient>;
  private attempt = 0;
  private lookedAt = Date.now();
  /** The version of the client's prices at the end of the last gap. */
  private oldPrices?: number;
  private heard = { version: NaN, at: 0 };

  /** `onChange` runs after every change to the status, orders, positions or balance. `problem` is a reason to show, or empty once it is over. */
  constructor(private onChange: (problem?: string) => void) { setInterval(() => this.checkAwake(), 1_000); }

  /** Read it right before an order: the first click after a sleep can come before any timer. */
  get status(): AccountStatus {
    this.checkAwake();
    return this.lastStatus;
  }

  /** Whether the client has no new price yet since a gap. It would make the limit of a market order from the old one. */
  get hasOldPrices(): boolean {
    this.checkAwake();
    return !!this.exchange && this.exchange.store.getTickersVersion() === this.oldPrices;
  }

  /** Whether nothing has come from the trading server for 10 seconds, so that positions and orders on this page may be old. */
  get isSilent(): boolean { return !!this.exchange && performance.now() - this.heard.at > SILENT_AFTER; }

  /**
   * After a sleep the old connection can stay open and silent for half a minute, with old positions and an old price for market
   * orders. So this starts a new one, and until that has everything the account is `waking`.
   */
  checkAwake() {
    if (this.wallet && hasEnded(this.wallet)) this.disconnect(ENDED);
    const gap = Math.abs(Date.now() - this.lookedAt);
    this.lookedAt = Date.now();
    const version = this.exchange?.store.getTickersVersion() ?? NaN;
    if (!Object.is(version, this.heard.version)) this.heard = { version, at: performance.now() };
    // After a sleep there is a new client, without old prices.
    if (gap > PAUSED_AFTER) this.oldPrices = gap > SLEPT_AFTER ? undefined : this.exchange?.store.getTickersVersion();
    if (gap <= SLEPT_AFTER || !this.wallet) return;
    if (!this.exchange) return this.disconnect('This device was asleep before the account had opened. Nothing was traded. Connect again.');
    this.attempt++;
    this.client?.close();
    this.isUpToDate = this.cannotSend = false;
    this.setStatus('waking');
    void this.open(this.wallet, true);
  }

  /** Resolves with whether the account is now connected. If not, `onChange` got the reason. */
  async connect(wallet: ApiWallet): Promise<boolean> {
    this.disconnect();
    this.wallet = wallet;
    this.setStatus('connecting');
    return this.open(wallet);
  }

  /** `isAgain`: this account was open before, so its key is right, and it may wait for a connection as long as it takes. */
  private async open(wallet: ApiWallet, isAgain = false): Promise<boolean> {
    // False once the trader disconnects or connects again, so that an old attempt changes nothing.
    const attempt = this.attempt;
    const isCurrent = () => attempt === this.attempt;
    let token = '';
    let clientProblem = '';
    try {
      const [createSigningClient] = await Promise.all([withTimeout(loadSigningClient(), clientStalled), isAgain || checkKey(wallet), isAgain || getTradeToken()]);
      if (!isCurrent()) return false;
      const client = this.client = createSigningClient({
        url: TRADING_SERVER,
        getToken: async () => {
          if (!isCurrent()) throw new Error('Disconnected.');
          return token = await getTradeToken();
        },
        onConnection: (connected, problem) => {
          const isRefused = problem?.reason === 'tokenRefused';
          if (isRefused) refuseTradeToken(token);
          if (!isCurrent()) return;
          const reason = problem ? safeMessage(problem.message) : '';
          // The next connection gets a new token.
          if (isRefused) return this.disconnect(`${reason}. Connect again to retry.`);
          if (this.lastStatus === 'connecting') return reason ? this.onChange(clientProblem = reason) : undefined;
          if (!connected) this.setStatus(this.lastStatus === 'waking' ? 'waking' : 'reconnecting', `Lost the connection to the trading server. Orders and positions below may be old. ${reason}`.trim());
        },
        onSignIssue: ({ reason }) => {
          if (isCurrent()) this.onChange(reason.endsWith('_slow') ? 'This device is slow to sign. Orders may take longer.' : `This page could not sign a request from the trading server (${reason}).`);
        },
      });
      // This also downloads the client's engine, which is most of its size.
      const { exchange, ready } = await withTimeout(client.addAccount({
        accountName: 'hyperliquid',
        exchangeName: 'hyperliquid',
        options: { accountId: wallet.account, key: wallet.address, applicationId: wallet.account, secret: wallet.privateKey },
        onCurrent: current => {
          if (!isCurrent()) return;
          this.isUpToDate = current;
          if (current && this.lastStatus === 'reconnecting') this.setStatus('connected');
          else this.onChange();
        },
      }), clientStalled);
      exchange.on('error', (message, details) => {
        if (!isCurrent()) return;
        if (details?.initRefused) this.disconnect(message);
        else if (!details?.classified?.outcome) this.onChange(clientProblem = safeMessage(message));
      });
      if (isAgain) await ready;
      else await withTimeout(ready, () => new Error(`The trading server did not open the account within 30 seconds. Nothing was traded. ${clientProblem ? `Last error: ${clientProblem}` : 'Try again.'}`));
      if (!isCurrent()) return false;
      this.exchange = exchange;
      // From here on, the trader can place orders.
      orders.canBeSent = true;
      this.address = wallet.account;
      exchange.store.subscribe(() => { if (isCurrent()) this.onChange(); });
      this.setStatus('connected');
      return true;
    } catch (error) {
      if (!isCurrent()) return false;
      this.disconnect(safeMessage(error));
      this.isKeyRefused = error instanceof KeyRefused;
      return false;
    }
  }

  disconnect(problem?: string) {
    this.attempt++;
    this.client?.close();
    this.client = this.exchange = this.address = this.wallet = undefined;
    this.isUpToDate = this.cannotSend = this.isKeyRefused = false;
    this.setStatus('disconnected', problem && safeMessage(problem));
  }

  private setStatus(status: AccountStatus, problem?: string) {
    this.lastStatus = status;
    this.onChange(status === 'connected' ? '' : problem);
  }
}

class KeyRefused extends Error {}

/** Throws unless Hyperliquid knows the key as an API wallet of this account. */
async function checkKey({ account, address, validUntil, approvedAt = -Infinity }: ApiWallet) {
  const ask = () => fetchRole(address);
  let { role, owner } = await ask();
  const isNew = Math.abs(Date.now() - approvedAt) < NEW_FOR;
  for (let i = 0; i < 10 && isNew && owner !== account; i++) {
    await pause(1_000);
    ({ role, owner } = await ask());
  }
  // Not a KeyRefused, which would delete the only copy of a key that may work in a moment.
  if (isNew && owner !== account) throw new Error('Hyperliquid does not show your new approval yet. This page has kept the key: press "Connect again" in a minute.');
  if (validUntil && owner !== account) throw new KeyRefused('The approval of this page does not count any more: you connected this app on another device, or removed or replaced it at Hyperliquid. Connect your wallet again.');
  if (role === 'user') throw new KeyRefused(MAIN_WALLET_KEY);
  if (owner && account === address) throw new KeyRefused('That is the address of the API wallet itself. Enter the address of your main account, which created it.');
  // Orders go to the account behind the key, whatever address was typed.
  if (owner !== account) {
    throw new KeyRefused(owner ? 'This key belongs to an API wallet of a different account. Enter the address of the account that created it.'
      : 'Hyperliquid does not know an API wallet with this key. The key may be wrong or expired, or it may be the key of a main wallet, which you must never type into an app.');
  }
}

/** So long after the approval, an answer without the key does not mean that somebody removed it. */
const NEW_FOR = 120_000;

const clientStalled = () => new Error('The code that signs orders did not load within 30 seconds. Nothing was traded. Try again: what has loaded so far is kept.');

function withTimeout<T>(promise: Promise<T>, reason: () => unknown): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(reason()), CONNECT_TIMEOUT); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
