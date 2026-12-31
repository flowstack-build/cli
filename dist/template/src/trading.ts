// The page's one trading account and one order desk. Import them from here, and never create a second:
// each would sign for the same account, and neither would know the other's orders.
import { TradingAccount } from './account';
import type { Market } from './hyperliquid';
import { OrderDesk } from './orders';

/** The prices that every new order is checked against. src/main.ts keeps them current. */
export const prices = { markets: new Map<string, Market>(), isLive: () => false };

const listeners = new Set<(problem?: string) => void>();
const changed = (problem?: string) => listeners.forEach(listener => listener(problem));

/** Calls back after every change to the account, its orders or its requests. `problem` is a reason to show, or empty once it is over. */
export function onTradingChange(listener: (problem?: string) => void) { listeners.add(listener); }

export const account = new TradingAccount(changed);
export const desk = new OrderDesk(account, prices, () => changed());
