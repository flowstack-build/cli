// Connects one Hyperliquid account for trading, and reports whether it is usable.
import { MAIN_WALLET_KEY, safeMessage, type ApiWallet } from './api-wallet';
import { fetchRole } from './hyperliquid';
import { loadSigningClient, TRADING_SERVER, type CreateSigningClient, type Exchange } from './signing-client';
import { getTradeToken, refuseTradeToken } from './trade-token';

const CONNECT_TIMEOUT = 30_000;

export type AccountStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

/** Why nobody can trade on this page, or undefined if they can. */
export function tradingUnavailable(): string | undefined {
  if (!loadSigningClient) return 'Trading is not available yet. Flowstack is waiting for the client that signs orders.';
  if (!location.hostname.endsWith('.flowstack.build')) return 'Trading only works at the app\'s flowstack.build address. Push a branch and open its preview.';
}

/** Never create a second one: use `account` in src/trading.ts. */
export class TradingAccount {
  status: AccountStatus = 'disconnected';
  /** Set while connected or reconnecting. After a reconnect the data in its store may be old: check `status`. */
  exchange?: Exchange;
  /** The address of the account that `exchange` trades. */
  address?: string;
  private client?: ReturnType<CreateSigningClient>;
  private attempt = 0;
  /** The prices in the store at the last reconnect. */
  private oldPrices?: readonly unknown[];

  /** `onChange` runs after every change to the status, orders, positions or balance. `problem` is a reason to show, or empty once it is over. */
  constructor(private onChange: (problem?: string) => void) {}

  /** Resolves with whether the account is now connected. If not, `onChange` got the reason. */
  async connect(wallet: ApiWallet): Promise<boolean> {
    this.disconnect();
    // False once the trader disconnects or connects again, so that an old attempt changes nothing.
    const attempt = this.attempt;
    const isCurrent = () => attempt === this.attempt;
    this.setStatus('connecting');
    let token = '';
    let clientProblem = '';
    try {
      const [createSigningClient, { role, owner }] = await Promise.all([withTimeout(loadSigningClient!(), clientStalled), fetchRole(wallet.address), getTradeToken()]);
      if (!isCurrent()) return false;
      if (role === 'user') throw new Error(MAIN_WALLET_KEY);
      // Orders go to the account behind the key, whatever address was typed.
      if (owner !== wallet.account) {
        throw new Error(owner ? 'This key belongs to an API wallet of a different account. Enter the address of the account that created it.'
          : 'Hyperliquid does not know an API wallet with this key. The key may be wrong or expired, or it may be the key of a main wallet, which you must never type into an app.');
      }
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
          if (this.status === 'connecting') return reason ? this.onChange(clientProblem = reason) : undefined;
          this.oldPrices = connected ? this.exchange?.store.tickers : undefined;
          if (!connected) this.setStatus('reconnecting', `Lost the connection to the trading server. Orders and positions below may be old. ${reason}`.trim());
        },
        onSignIssue: ({ reason }) => {
          if (isCurrent()) this.onChange(reason.endsWith('_slow') ? 'This device is slow to sign. Orders may take longer.' : `This page could not sign a request from the trading server (${reason}).`);
        },
      });
      // This also downloads the client's engine, which is most of its size.
      const { exchange, ready } = await withTimeout(client.addAccount({
        accountName: 'hyperliquid',
        exchangeName: 'hyperliquid',
        options: { key: wallet.address, applicationId: wallet.account, secret: wallet.privateKey },
      }), clientStalled);
      exchange.on('error', (message, details) => {
        if (!isCurrent()) return;
        if (details?.initRefused) this.disconnect(message);
        else if (!details?.classified?.outcome) this.onChange(clientProblem = safeMessage(message));
      });
      await withTimeout(ready, () => new Error(`The trading server did not open the account within 30 seconds. Nothing was traded. ${clientProblem ? `Last error: ${clientProblem}` : 'Try again.'}`));
      if (!isCurrent()) return false;
      this.exchange = exchange;
      this.address = wallet.account;
      exchange.store.subscribe(() => {
        if (!isCurrent()) return;
        if (this.status !== 'reconnecting' || !this.hasNewData()) return this.onChange();
        this.setStatus('connected');
      });
      this.setStatus('connected');
      return true;
    } catch (error) {
      if (!isCurrent()) return false;
      this.disconnect(safeMessage(error));
      return false;
    }
  }

  /**
   * Whether the server has sent the whole account again since the last reconnect. It does that before anything else,
   * and only the server changes prices. Orders also change by what the trader does, and an empty list never changes.
   */
  private hasNewData() {
    const { tickers, loaded } = this.exchange!.store;
    return !!this.oldPrices && tickers !== this.oldPrices && loaded.orders && loaded.positions && loaded.balance;
  }

  disconnect(problem?: string) {
    this.attempt++;
    this.client?.close();
    this.client = this.exchange = this.address = undefined;
    this.setStatus('disconnected', problem && safeMessage(problem));
  }

  private setStatus(status: AccountStatus, problem?: string) {
    this.status = status;
    this.onChange(status === 'connected' ? '' : problem);
  }
}

const clientStalled = () => new Error('The code that signs orders did not load within 30 seconds. Nothing was traded. Check your connection and try again.');

function withTimeout<T>(promise: Promise<T>, reason: () => unknown): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(reason()), CONNECT_TIMEOUT); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
