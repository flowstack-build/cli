// Tealstreet's client signs orders in this page and runs the account on Tealstreet's server.
// Never replace it with your own signing or order code.
import type { ApprovalRequest } from './main-wallet';

/** `npm run dev` puts dev/practice.ts in place of this file, where this is true. A build never has that one. */
export const IS_PRACTICE: boolean = false;

/** Loads the client, only when someone connects an account: it is over 1 MB. */
export async function loadSigningClient(): Promise<CreateSigningClient> {
  const [{ createCosignedClient }, { hyperliquid }] = await Promise.all([
    import('@tealstreet/cosigned-client'),
    import('@tealstreet/cosigned-client/hyperliquid'),
  ]);
  return options => createCosignedClient({ ...options, venues: [hyperliquid] });
}

/** What the client makes for the trader's main wallet to sign: only what is not approved yet. `submit` sends it, and waits until it counts. */
export interface PreparedApprovals {
  readonly requests: readonly ApprovalRequest[];
  submit(signatures: { fee?: string; apiWallet?: string }): Promise<{ options?: { secret: string }; validUntil?: number }>;
}
/** `code` is one of those in the client's README, such as `noDeposit`. */
export interface ApprovalError extends Error { code?: string; apiWallets?: NamedApiWallet[] }
export interface NamedApiWallet { name: string; address: string }

/** Loads the function that makes a new API wallet and the messages for it. */
export async function loadApprovals(): Promise<(options: { account: string; chainId: number; apiWallet?: { name: string; validUntil: number; replaces?: NamedApiWallet } }) => Promise<PreparedApprovals>> {
  return (await import('@tealstreet/cosigned-client/hyperliquid')).prepareHyperliquidApprovals;
}

/** Whether an account has approved the fee that every order of this app carries. */
export async function isFeeApproved(account: string): Promise<boolean> {
  return (await (await import('@tealstreet/cosigned-client/hyperliquid')).readHyperliquidApprovals(account)).feeApproved;
}

/** The trading server, where the client's `url` points. */
export const TRADING_SERVER = 'wss://connect-tyo.tealstreet.io/account';

export type CreateSigningClient = (options: {
  url: string;
  /** Called for every connection attempt, and for a new token shortly before the old one ends. */
  getToken(): Promise<string>;
  /** `problem` is why it cannot connect. It keeps trying, but after `tokenRefused` only another token helps. */
  onConnection(connected: boolean, problem?: { reason: 'tokenRefused' | 'unavailable'; message: string }): void;
  onSignIssue(issue: { reason: string }): void;
}) => {
  /**
   * `secret` and `accountId` stay in this page. The other options are sent to the trading server. With `accountId` the client knows after
   * a reload which account an order without an answer belongs to.
   */
  addAccount(account: {
    accountName: string;
    exchangeName: 'hyperliquid';
    options: { accountId: string; applicationId: string; key: string; secret: string };
    /** Whether `exchange.store` holds all positions and orders as read on this connection. False at once when it drops. */
    onCurrent(current: boolean): void;
  }): Promise<{
    exchange: Exchange;
    /** Resolves once the account's orders and positions are in `exchange.store`. */
    ready: Promise<void>;
  }>;
  close(): void;
};

/** The part of the client's exchange that this app uses. Sizes are in coins. */
export interface Exchange {
  /** Kept up to date by the trading server. Read it again after each `subscribe` call. */
  store: {
    markets: ExchangeMarket[];
    orders: Order[];
    positions: Position[];
    balance: { total: number; free: number };
    loaded: { orders: boolean; positions: boolean; balance: boolean };
    /** What the client last heard. It signs a change of the leverage with this margin type, also when Hyperliquid has another one by now. */
    fetchedLeverage?: Record<string, { marginType?: string } | undefined>;
    /** Another number after every new price. */
    getTickersVersion(): number;
    subscribe(onChange: () => void): () => void;
  };
  /** `initRefused`: the server will not run this account. `classified`: the error belongs to one order, whose call throws it too. */
  on(event: 'error', onError: (message: string, details?: { initRefused?: boolean; classified?: { outcome?: string } }) => void): unknown;
  /** For example that a market order filled only in part: "Only 0.3 of 1 BTC-PERP was filled by your market buy. The rest was cancelled." */
  on(event: 'warning', onWarning: (message: string) => void): unknown;
  off(event: 'warning', onWarning: (message: string) => void): unknown;
  /** An ID that finds the order again if the answer gets lost. Undefined if one ID cannot cover the order. */
  mintClientOrderId(order: NewOrder): string | undefined;
  /** Resolves when the exchange has accepted the order. A failure is an `OrderError`. */
  placeOrderWithClientOrderId(order: NewOrder & { clientOrderId: string }): Promise<{ orderIds: string[] }>;
  /** Not found proves nothing: the order can still be on its way. */
  findOrderByClientOrderId(symbol: string, clientOrderId: string): Promise<{ found: true; order: Order } | { found: false }>;
  cancelOrders(orders: Order[]): Promise<unknown>;
  /** For the whole coin, also for a position that is open. `store` shows the old one for a while. */
  setLeverage(symbol: string, leverage: number): Promise<void>;
}

export interface ExchangeMarket { id: string; symbol: string }

export interface NewOrder {
  symbol: string;
  side: 'buy' | 'sell';
  /** `stop_market` and `take_profit_market` wait at Hyperliquid, and become a market order at `price`. */
  type: 'market' | 'limit' | 'stop_market' | 'take_profit_market';
  amount: number;
  /** For every type but `market`. */
  price?: number;
  /** Can only shrink a position, never open one or turn it around. */
  reduceOnly: boolean;
}

export interface Order {
  id: string;
  symbol: string;
  side: 'buy' | 'sell';
  type: string;
  status: string;
  price: number;
  amount: number;
  filled: number;
  reduceOnly: boolean;
  /** From `mintClientOrderId`. An order that was placed elsewhere may have none. */
  clientOrderId?: string;
}

export interface Position {
  symbol: string;
  side: 'long' | 'short';
  contracts: number;
  entryPrice: number;
  unrealizedPnl: number;
  liquidationPrice: number | null;
}

/**
 * `rejected` and `notSent` mean that nothing was placed. Anything else, or no outcome, means that it may have been.
 * `notSent` with the kind `timeout` or `network` means that the client could not reach the server that passes orders on. With the cause
 * ORDER_FENCED it holds the coin back, because an earlier order there has no answer yet: only orders that are `reduceOnly` and cancels go
 * out until it has read the open orders. It asks for them by itself, also after a reload.
 */
export interface OrderError extends Error { outcome?: 'notSent' | 'rejected' | 'unknown'; kind?: string; causeCode?: string; venueMessage?: string }
