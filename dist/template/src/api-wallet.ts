// The trader's Hyperliquid API wallet. Its private key signs orders in this page and must never leave it:
// never send it anywhere, log it, or put it in a message. Show errors through safeMessage().
import { etc, getPublicKey } from '@noble/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3.js';

const STORAGE_KEY = 'hyperliquid-api-wallet';
export const MAIN_WALLET_KEY = 'That is the private key of a main wallet, which can withdraw your money. It was not sent or saved. Never type it into an app: create an API wallet and use its key.';

export interface ApiWallet {
  /** The wallet that holds the money. */
  account: `0x${string}`;
  /** The API wallet's own address, worked out from its key. It can trade for the account but not withdraw. */
  address: `0x${string}`;
  privateKey: string;
  /** When it stops working, in milliseconds, if this page made it. */
  validUntil?: number;
  /** When the trader approved it here. Not every server of Hyperliquid knows it in the first seconds. */
  approvedAt?: number;
}

export const ENDED = 'The time of your approval is over, so this page cannot trade any more. Connect your wallet again. Your positions and orders stay at Hyperliquid.';
/** Some time before Hyperliquid refuses the key, so that no order fails because of it. */
export const hasEnded = ({ validUntil = Infinity }: ApiWallet) => Date.now() > validUntil - 60_000;

/** Every key typed or loaded since the page opened, so that safeMessage() can recognize it. */
const keys = new Set<string>();

/** Checks what the trader typed, and gives the reason if it cannot be right. */
export function readApiWallet(account: string, privateKey: string): ApiWallet {
  const [accountText, key] = [account, privateKey].map(text => text.trim().toLowerCase().replace(/^(?!0x)/, '0x'));
  // Anything shorter would match ordinary words.
  if (/^0x[0-9a-z]{16,}$/.test(key!)) keys.add(key!.slice(2));
  if (!/^0x[0-9a-f]{40}$/.test(accountText!)) throw new Error('The account address must be 0x and 40 characters.');
  if (!/^0x[0-9a-f]{64}$/.test(key!)) throw new Error('The API wallet private key must be 0x and 64 characters.');
  return { account: accountText as `0x${string}`, address: addressOf(key!), privateKey: key! };
}

/** The address that a private key signs for: the end of the hash of its public key. */
function addressOf(privateKey: string): `0x${string}` {
  // The first byte only says how the public key is written.
  const publicKey = getPublicKey(etc.hexToBytes(privateKey.slice(2)), false).slice(1);
  return `0x${etc.bytesToHex(keccak_256(publicKey).slice(-20))}`;
}

/** The wallet saved in this browser, if the trader asked to remember it. */
export function savedApiWallet(): ApiWallet | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null');
    if (!saved) return undefined;
    const { validUntil, approvedAt } = saved as ApiWallet;
    return { ...readApiWallet(saved.account, saved.privateKey), ...(validUntil && { validUntil, approvedAt }) };
  } catch {
    return undefined;
  }
}

export function saveApiWallet(wallet: ApiWallet) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(wallet));
  } catch {
    throw new Error('This browser blocks saving. Untick "Remember" to connect without it.');
  }
}

export function removeApiWallet() {
  try { localStorage.removeItem(STORAGE_KEY); } catch { /* Storage is blocked, so nothing was saved. */ }
}

const LAST_APPROVED = 'hyperliquid-last-api-wallet';
/**
 * Keeps the public address after the key has ended, so that this app knows its own API wallet again under another name. Hyperliquid
 * tells everybody which account it belongs to. So it stays only where the trader lets this browser keep the key too.
 */
export function rememberApproved({ address }: ApiWallet) {
  try { localStorage.setItem(LAST_APPROVED, address); } catch { /* Storage is blocked. Then the trader chooses again. */ }
}
export function isLastApproved({ address }: { address: string }): boolean {
  try { return localStorage.getItem(LAST_APPROVED) === address.toLowerCase(); } catch { return false; }
}

/** When the trader wants nothing to stay in this browser. */
export function removeEverything() {
  removeApiWallet();
  try { localStorage.removeItem(LAST_APPROVED); } catch { /* See above. */ }
}

/** An error's text without the private key, in case a library put it there. */
export function safeMessage(error: unknown): string {
  let text = error instanceof Error ? error.message : String(error);
  for (const key of keys) text = text.replace(new RegExp(key, 'gi'), '[private key]');
  return text;
}
