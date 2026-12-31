// Tealstreet's client signs orders in this page and runs the account on Tealstreet's server.
// Never replace it with your own signing or order code.

/**
 * Loads the client, only when someone connects an account: it is over 1 MB.
 * It is not published yet, so this is undefined and the app shows why it cannot trade.
 */
export const loadSigningClient: (() => Promise<CreateSigningClient>) | undefined = undefined;

/** The trading server, where the client's `url` points. */
export const TRADING_SERVER = 'wss://connect-tyo.tealstreet.io/account';

export type CreateSigningClient = (options: {
  url: string;
  /** Called for every connection attempt. */
  getToken(): Promise<string>;
  /** `problem` is why it cannot connect. It keeps trying, but after `tokenRefused` only another token helps. */
  onConnection(connected: boolean, problem?: { reason: 'tokenRefused' | 'unavailable'; message: string }): void;
  onSignIssue(issue: { reason: string }): void;
}) => {
  /** `secret` stays in this page. The other options are sent to the trading server. */
  addAccount(account: { accountName: string; exchangeName: 'hyperliquid'; options: { applicationId: string; key: string; secret: string } }): Promise<{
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
    /** The prices of all markets, replaced whenever one changes. */
    tickers: readonly unknown[];
    orders: Order[];
    positions: Position[];
    balance: { total: number; free: number };
    /** `ordersStale`: the server lost sight of the open orders for a moment and is still reading them again. */
    loaded: { orders: boolean; positions: boolean; balance: boolean; ordersStale?: boolean };
    subscribe(onChange: () => void): () => void;
  };
  /** `initRefused`: the server will not run this account. `classified`: the error belongs to one order, whose call throws it too. */
  on(event: 'error', onError: (message: string, details?: { initRefused?: boolean; classified?: { outcome?: string } }) => void): unknown;
  /** An ID that finds the order again if the answer gets lost. Undefined if one ID cannot cover the order. */
  mintClientOrderId(order: NewOrder): string | undefined;
  /** Resolves when the exchange has accepted the order. A failure is an `OrderError`. */
  placeOrderWithClientOrderId(order: NewOrder & { clientOrderId: string }): Promise<{ orderIds: string[] }>;
  /** `definitive` means that the exchange itself says it has no such order. */
  findOrderByClientOrderId(symbol: string, clientOrderId: string): Promise<{ found: true; order: Order } | { found: false; definitive: boolean }>;
  cancelOrders(orders: Order[]): Promise<unknown>;
}

export interface ExchangeMarket { id: string; symbol: string }

export interface NewOrder {
  symbol: string;
  side: 'buy' | 'sell';
  type: 'market' | 'limit';
  amount: number;
  /** Limit orders only. */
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

/** `rejected` and `notSent` mean that nothing was placed. Anything else, or no outcome, means that it may have been. */
export interface OrderError extends Error { outcome?: 'notSent' | 'rejected' | 'unknown'; venueMessage?: string }
