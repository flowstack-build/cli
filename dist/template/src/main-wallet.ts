// Do not change this file. Only this code may ask the trader's main wallet for anything, and it asks for two signatures: the approval
// of an API wallet, and that of the fee. The main wallet can also send all of the trader's money away, and a question for that would
// look much the same to them. So everything in a message is checked here before the wallet sees it, whoever made it.

import { within } from './pause';

/** What every wallet in a browser offers to a page (EIP-1193). */
export interface WalletProvider {
  request(question: { method: string; params?: unknown[] }): Promise<unknown>;
  on?(event: 'accountsChanged', listener: (accounts: string[]) => void): unknown;
}

/** One question for `eth_signTypedData_v4`, as the signing client makes it. */
export interface ApprovalRequest {
  kind: 'fee' | 'apiWallet';
  typedData: { domain: Record<string, unknown>; types: Record<string, unknown>; primaryType: string; message: Record<string, unknown> };
}

/** The highest fee that the trader is asked for, and Tealstreet's address, where it goes. */
export const MAX_FEE = '0.01%';
const FEE_ADDRESS = '0xea629e1e8534b82f704a818643f2daf38cb7fd4d';
const LONGEST = 31 * 86_400_000;
const NOBODY = `0x${'0'.repeat(40)}`;
const field = (name: string, type: string) => ({ name, type });
const DOMAIN = [field('name', 'string'), field('version', 'string'), field('chainId', 'uint256'), field('verifyingContract', 'address')];
const isSame = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The wallets of this browser: those that announce themselves (EIP-6963), and the one in `window.ethereum` if it does not. */
export function findWallets(): { name: string; provider: WalletProvider }[] {
  const found = new Map<WalletProvider, string>();
  const add = (event: Event) => {
    const { info, provider } = (event as CustomEvent<{ info?: { name?: string }; provider?: WalletProvider }>).detail ?? {};
    if (provider) found.set(provider, String(info?.name ?? 'Wallet').slice(0, 40));
  };
  addEventListener('eip6963:announceProvider', add);
  // They answer while this runs.
  dispatchEvent(new Event('eip6963:requestProvider'));
  removeEventListener('eip6963:announceProvider', add);
  const { ethereum } = window as { ethereum?: WalletProvider };
  if (ethereum && !found.has(ethereum)) found.set(ethereum, found.size ? 'A wallet without a name' : 'Wallet');
  return [...found].map(([provider, name]) => ({ name, provider }));
}

/** Asks the wallet to show the address of the trader's account, and nothing else. */
export async function openAccount(wallet: WalletProvider): Promise<string> {
  const [account] = await wallet.request({ method: 'eth_requestAccounts' }) as string[];
  if (!/^0x[0-9a-f]{40}$/i.test(account ?? '')) throw new Error('It showed no account.');
  return account!.toLowerCase();
}

/** The chain that the wallet is on. The approvals work from any, so nobody has to switch. A wallet says this without asking the trader. */
export async function chainOf(wallet: WalletProvider): Promise<number> {
  const silent = 'Your wallet did not answer within 10 seconds, and was asked to approve nothing. Unlock it or reload this page, and try again.';
  return Number(await within(wallet.request({ method: 'eth_chainId' }), 10_000, silent));
}

const LONGEST_OPEN = 3_600_000;
/** Whether the trader waited so long that an approval has to be made again, by the time of this device. */
export const isTooOld = ({ typedData }: ApprovalRequest) => Math.abs(Number(typedData.message.nonce) - Date.now()) >= LONGEST_OPEN;

/** Asks the wallet for one of the two approvals. `names` are those that the API wallet may get. */
export async function signApproval(wallet: WalletProvider, account: string, request: ApprovalRequest, names: string[]): Promise<string> {
  const question = JSON.stringify(request.typedData);
  if (!isApproval(question, request.kind, account, names)) throw new Error('This page was about to ask your wallet for something other than the two approvals. It did not ask.');
  return String(await wallet.request({ method: 'eth_signTypedData_v4', params: [account, question] }));
}

/** Whether this text is exactly the approval of this kind, with nothing else in it. */
export function isApproval(question: string, kind: string, account: string, names: string[]): boolean {
  const { domain, types, primaryType, message, ...others } = JSON.parse(question) as ApprovalRequest['typedData'];
  const { nonce, ...approval } = message;
  const isMessage = (name: string, fields: [string, string][], values: object) => primaryType === `HyperliquidTransaction:${name}`
    && isSame(types, { EIP712Domain: DOMAIN, [primaryType]: [['hyperliquidChain', 'string'], ...fields, ['nonce', 'uint64']].map(([field_, type]) => field(field_!, type!)) })
    && isSame(approval, { hyperliquidChain: 'Mainnet', ...values });
  const { agentAddress, agentName } = approval;
  const [, name, until] = /^(.+) valid_until (\d{13})$/.exec(String(agentName)) ?? [];
  const isFee = kind === 'fee' && isMessage('ApproveBuilderFee', [['maxFeeRate', 'string'], ['builder', 'address']], { maxFeeRate: MAX_FEE, builder: FEE_ADDRESS });
  const isApiWallet = kind === 'apiWallet' && isMessage('ApproveAgent', [['agentAddress', 'address'], ['agentName', 'string']], { agentAddress, agentName })
    && /^0x[0-9a-f]{40}$/.test(String(agentAddress)) && agentAddress !== account && agentAddress !== NOBODY
    && names.includes(name!) && Number(until) > Date.now() && Number(until) < Date.now() + LONGEST;
  return (isFee || isApiWallet) && isSame(others, {})
    && Number.isSafeInteger(domain.chainId) && Number(domain.chainId) > 0
    && isSame(domain, { name: 'HyperliquidSignTransaction', version: '1', chainId: domain.chainId, verifyingContract: NOBODY })
    && typeof nonce === 'number' && Math.abs(nonce - Date.now()) < LONGEST_OPEN;
}
