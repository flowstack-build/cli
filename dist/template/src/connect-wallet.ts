// The steps from "Connect wallet" to an approved API wallet. Each question of the main wallet comes after a sentence that says what it allows.
import { isLastApproved, readApiWallet, safeMessage, type ApiWallet } from './api-wallet';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { shortAddress } from './format';
import { chainOf, findWallets, isTooOld, MAX_FEE, openAccount, signApproval, type ApprovalRequest, type WalletProvider } from './main-wallet';
import { loadApprovals, type ApprovalError, type NamedApiWallet, type PreparedApprovals } from './signing-client';
import { orderOnce, scrollByCode } from './steady-clicks';
import { appOfToken, isAtOwnDomain } from './trade-token';

export const DAYS = 30;
/** What a trader connects, what each side sees, and how to take it back. */
export const ABOUT = 'https://flowstack.build/docs/trading-account';
/** What MetaMask said at both signatures on 1 January 2027. Never tell a trader to ignore it. */
const WARNING = 'Your wallet may warn you now. MetaMask, for example, can call this a "High-risk approval" from an "unverified site". Confirm only if you trust the maker of this app, and if the wallet shows';
const WHERE = ', in MetaMask under "Message".';
const ABOUT_WARNING: [label: string, address: string] = ['If your wallet shows a warning', `${ABOUT}#if-your-wallet-shows-a-warning`];
const DEPOSIT = 'https://app.hyperliquid.xyz/trade';
/** Where a trader sees their API wallets and can remove them. */
const API_WALLETS = 'https://app.hyperliquid.xyz/API';
/** After something was sent, a page cannot know that nothing counts. */
const UNSURE = 'What you signed before may count already. Starting again finds out.';
/** What the client says when it has sent nothing. */
const NOT_SENT = ['signatureMissing', 'unreadableSignature', 'wrongSigner'];
type Choice = [label: string, run: () => unknown];
interface Step { problem?: string; text: string[]; buttons?: Choice[]; links?: [label: string, address: string][]; hasVisitOnly?: boolean }

/** The start of a name that is too long, and letters that only the whole name gives. No app has a space in its name, so none is called like this. */
function shorten(name: string, length: number, letters: number): string {
  const hash = BigInt(`0x${bytesToHex(keccak_256(utf8ToBytes(name)))}`).toString(36).slice(-letters);
  return name.length <= length ? name : `${name.slice(0, length - letters - 1).replace(/-+$/, '')} ${hash}`;
}

/**
 * How this app is called in Hyperliquid's list of API wallets, in at most 16 characters. Two apps never share a name: connecting one
 * would end the key of the other. All previews of an app share one of their own, so that trying one does not disconnect the app.
 * Only for an address at Flowstack. Use nameHere() for this page.
 */
export function apiWalletName(hostname: string): string {
  const [app, branch] = hostname.split('.')[0]!.split('--');
  return branch === undefined ? shorten(app!, 16, 6) : `${shorten(app!, 8, 5)} preview`;
}

/**
 * The same name at a domain of the app's owner as at its address at Flowstack. Never make one from such a domain: many apps are at "www" or "app", and
 * each would end the keys of the others.
 */
const nameHere = async () => apiWalletName(isAtOwnDomain() ? await appOfToken() : location.hostname);

function reasonOf(error: unknown, isUnsure = false): string {
  const code = (error as { code?: unknown })?.code;
  if (code === 4001) return isUnsure ? `You declined in your wallet. ${UNSURE}` : 'You declined in your wallet, so nothing was approved.';
  if (code === -32002) return 'Your wallet still has an open question from this page. Open the wallet and answer it there.';
  return `That did not work: ${safeMessage(error).replace(/\.?$/, '.')}`;
}

export class ConnectWallet {
  /** The try that is going on. What an older one still brings changes nothing. */
  private current?: object;
  private provider?: WalletProvider;
  /** The account that the trader chose, until something is sent for it. */
  private account?: string;
  private prepared?: PreparedApprovals;
  private signatures: Partial<Record<ApprovalRequest['kind'], string>> = {};
  private names: string[] = [];
  /** How this app is called at Hyperliquid, once the steps got that far. */
  private ownName = '';
  private replaced?: NamedApiWallet;
  /** The account for which something was sent that did not lead to a connection. */
  private sentFor?: string;
  private isVisitOnly = false;
  private readonly heard = new WeakSet<WalletProvider>();
  /** Since the last click here. Then the trader looks at something else, and the page must not jump back. */
  private hasScrolled = false;

  /**
   * `onApproved` gets the account, its new API wallet and whether to keep that. `onAccount` gets the account that the wallet shows.
   * With `feeFor`, the steps are only for the fee of that account, and there is no API wallet.
   */
  constructor(
    private root: HTMLElement,
    private onApproved: (account: string, wallet: ApiWallet | undefined, isKept: boolean) => unknown,
    private onAccount: (account: string) => unknown,
    private feeFor?: () => string | undefined,
  ) {
    for (const input of ['wheel', 'touchmove', 'keydown']) document.addEventListener(input, () => { this.hasScrolled = true; }, { capture: true, passive: true });
  }

  start(problem?: string) {
    this.begin();
    this.account = this.prepared = undefined;
    this.show({
      problem,
      text: ['Your wallet first shows this page the address of your account. That allows nothing else, and it costs nothing.'],
      buttons: [['Connect wallet', () => this.find()]],
    });
  }

  private begin() {
    const attempt = this.current = {};
    return () => attempt === this.current;
  }

  private find() {
    const wallets = findWallets();
    if (wallets.length === 1) return this.open(wallets[0]!.provider);
    if (wallets.length) return this.show({ text: ['Which wallet holds your account?'], buttons: wallets.map(({ name, provider }) => [name, () => this.open(provider)]) });
    const isPhone = /iPhone|iPad|Android/.test(navigator.userAgent) || (/Mac/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
    const page = `${location.origin}${location.pathname}`;
    this.show(isPhone ? {
      text: ['This browser has no wallet. Your wallet app has a browser of its own: open this page there, and trade there.'],
      links: [
        ['Open in MetaMask', `https://link.metamask.io/dapp/${page.replace('https://', '')}`],
        ['Open in Phantom', `https://phantom.com/ul/browse/${encodeURIComponent(page)}?ref=${encodeURIComponent(location.origin)}`],
      ],
      buttons: [['Try again', () => this.find()]],
    } : {
      text: ['This browser has no wallet. Add your wallet\'s extension to it, or open this page in the browser of your wallet app.'],
      buttons: [['Try again', () => this.find()]],
    });
  }

  /** Hears when the trader chooses another account in a wallet of this browser. It asks the wallets nothing. */
  hearWallets() { findWallets().forEach(({ provider }) => this.hear(provider)); }

  private hear(provider: WalletProvider) {
    if (this.heard.has(provider)) return;
    this.heard.add(provider);
    provider.on?.('accountsChanged', ([first]) => {
      const account = first?.toLowerCase();
      if (account) this.onAccount(account);
      if (this.provider !== provider || !this.account || account === this.account) return;
      const change = account ? 'Your wallet changed to another account' : 'Your wallet is locked, or does not show this page your account any more';
      this.start(this.isUnsure ? `${change}. Hyperliquid may have taken what you signed for ${shortAddress(this.account)}. Starting again with that account finds out.`
        : `${change}, so nothing was approved. Start again with the right account.`);
    });
  }

  private async open(provider: WalletProvider) {
    const isCurrent = this.begin();
    this.wait('Your wallet asks whether this page may see your account.');
    this.provider = provider;
    this.hear(provider);
    try {
      const account = await openAccount(provider);
      if (!isCurrent()) return;
      this.onAccount(account);
      const wanted = this.feeFor?.();
      if (wanted && wanted !== account) return this.start(`Your wallet shows ${shortAddress(account)}, but this page trades for ${shortAddress(wanted)}. Choose that account in your wallet and try again.`);
      this.account = account;
      void this.prepare();
    } catch (error) {
      if (isCurrent()) this.start(reasonOf(error, this.isUnsure));
    }
  }

  /** `replaces`: the API wallet that the trader gave up, as this page showed it. */
  private async prepare(replaces?: NamedApiWallet) {
    const isCurrent = this.begin();
    const account = this.account!;
    this.wait('Asking Hyperliquid about your account.');
    try {
      const [prepare, chainId, name] = await Promise.all([loadApprovals(), chainOf(this.provider!), this.feeFor ? undefined : nameHere()]);
      if (!isCurrent()) return;
      this.ownName = name ?? '';
      const prepared = await prepare({ account, chainId, ...(name === undefined ? {} : { apiWallet: { name, validUntil: Date.now() + DAYS * 86_400_000, replaces } }) });
      if (!isCurrent()) return;
      [this.prepared, this.signatures, this.names, this.replaced] = [prepared, {}, [...(name === undefined ? [] : [name]), ...(replaces ? [replaces.name] : [])], replaces];
      this.next();
    } catch (error) {
      if (!isCurrent()) return;
      if ((error as ApprovalError).code === 'noDeposit') this.askForMoney();
      else if (!this.askToReplace(error as ApprovalError)) this.start(reasonOf(error));
    }
  }

  /**
   * Returns whether the reason was that this would end the key of another API wallet, and lets the trader decide. With `sent`, the
   * trader has signed already, and somebody took the name or the last place since then. The fee went first.
   */
  private askToReplace({ code, apiWallets = [] }: ApprovalError, sent?: PreparedApprovals): boolean {
    if (code !== 'nameTaken' && code !== 'noFreeApiWallet') return false;
    const named = apiWallets.find(({ name }) => name === this.ownName);
    // When every place was taken, this app took one over, with its name.
    const own = named ?? apiWallets.find(isLastApproved);
    // The chosen one changed, and there is room again. The client's words say that, and a new start needs no choice.
    if (!own && apiWallets.length < 3) return false;
    const problem = sent && `Your API wallets at Hyperliquid changed in the meantime, so this page approved none. ${sent.requests.some(({ kind }) => kind === 'fee') ? 'The fee is approved, and you' : 'You'} only have to sign once more.`;
    if (own) this.show({
      problem,
      text: [
        `${this.shownAccount} already has an API wallet called "${own.name}" at Hyperliquid. ${named ? 'That is how this app is called there, so its key is probably from another device or browser, or from earlier in this one.' : 'This app took it over when you last connected in this browser.'}`,
        'Going on replaces it. The old key stops working at once: another app, bot or device that uses it can neither order nor close any more.',
      ],
      buttons: [['Replace it and go on', () => this.prepare(own)], this.again],
    });
    else this.show({
      problem,
      text: [
        `${this.shownAccount} already has ${apiWallets.length} API wallets with a name. Hyperliquid allows more only to accounts that have traded a lot, so this page replaces one. Choose which.`,
        'Its key stops working at once: the app or bot that uses it can neither order nor close any more. The new one takes over its name in Hyperliquid\'s list.',
      ],
      buttons: [...apiWallets.map((wallet): Choice => [`Replace ${wallet.name}`, () => this.prepare(wallet)]), this.again],
    });
    return true;
  }

  private askForMoney() {
    this.show({
      text: [`${this.shownAccount} has no money at Hyperliquid yet, and Hyperliquid approves nothing before that. Deposit there first, with this same account.`],
      links: [['Deposit at Hyperliquid', DEPOSIT]],
      buttons: [['Check again', () => this.prepare()], this.again],
    });
  }

  private next() {
    const request = this.prepared!.requests.find(({ kind }) => !this.signatures[kind]);
    if (request) this.ask(request);
    else void this.send();
  }

  private ask(request: ApprovalRequest, problem?: string) {
    const { requests } = this.prepared!;
    const place = `${this.shownAccount}${requests.length > 1 ? `, ${requests.indexOf(request) + 1} of ${requests.length}` : ''}: `;
    if (request.kind === 'fee') return this.show({
      problem,
      text: [
        `${place}The fee. Tealstreet runs the service that passes your orders to Hyperliquid and keeps your positions and balance up to date. For this it charges ${MAX_FEE} of what fills: 10 cents for every $1,000, when you open and when you close, on top of Hyperliquid's own fee. This approval allows only the fee, no trading and no withdrawal.`,
        `${WARNING} the rate ${MAX_FEE}${WHERE}`,
        // Nothing is sent before both signatures are there. So who declines while connecting has no key here, and cannot close either.
        `If you decline, this fee is not charged${this.feeFor ? '. You cannot open positions in this app, but you can close them.' : ', and this app cannot trade for you.'}`,
      ],
      links: [['More about the fee', `${ABOUT}#what-the-fee-is-for`], ABOUT_WARNING],
      buttons: [['Approve the fee', () => this.sign(request)], this.again],
    });
    const [name] = String(request.typedData.message.agentName).split(' valid_until ');
    this.show({
      problem,
      text: [
        `${place}Trading. You approve a key that this page has just made, as the API wallet "${name}". For ${DAYS} days it can trade with your whole account, but it cannot withdraw. This app's own code can read it. While you are connected, the page signs what Tealstreet's server asks for without asking you again.`,
        ...(name === this.replaced?.name ? [`This replaces the API wallet that is called "${name}" now. Another app, bot or device that uses it can neither order nor close from then on.`] : []),
        `${WARNING} the name "${name}"${WHERE}`,
        'If you decline, this app cannot trade for you.',
      ],
      links: [['What you connect, and how to take it back', ABOUT], ABOUT_WARNING],
      hasVisitOnly: true,
      buttons: [['Approve trading', () => this.sign(request)], this.again],
    });
  }

  private async sign(request: ApprovalRequest) {
    if (isTooOld(request)) return this.start(`This question was open for more than an hour, and is too old to sign now. Your wallet was not asked. ${this.isUnsure ? UNSURE : 'Nothing was approved. Please start again.'}`);
    const isCurrent = this.begin();
    this.wait('Your wallet asks for your signature. If you see no question, open the wallet.');
    try {
      const signature = await signApproval(this.provider!, this.account!, request, this.names);
      if (!isCurrent()) return;
      this.signatures[request.kind] = signature;
      this.next();
    } catch (error) {
      if (!isCurrent()) return;
      const isAnswer = [4001, -32002].includes((error as { code?: number })?.code!);
      // The question names the network that the wallet was on, and many wallets refuse it on another one.
      this.ask(request, `${reasonOf(error, this.isUnsure)}${isAnswer ? '' : ' If you changed the network in your wallet, start again.'}`);
    }
  }

  private async send() {
    const isCurrent = this.begin();
    const [account, prepared] = [this.account!, this.prepared!];
    // From here on a change in the wallet does not matter any more.
    this.account = undefined;
    this.show({ text: ['Telling Hyperliquid. This takes a few seconds.'] });
    try {
      const { options, validUntil } = await prepared.submit(this.signatures);
      if (!isCurrent()) return;
      this.sentFor = undefined;
      this.show({ text: [] });
      this.onApproved(account, options && { ...readApiWallet(account, options.secret), validUntil, approvedAt: Date.now() }, !this.isVisitOnly);
    } catch (error) {
      if (!isCurrent()) return;
      const { code } = error as ApprovalError;
      this.account = account;
      if (!NOT_SENT.includes(code!)) this.sentFor = account;
      if (code === 'noDeposit') this.askForMoney();
      else if (code === 'unclear') this.show({
        problem: 'Hyperliquid did not say whether it got your approval.',
        text: ['Try again: this page first asks what is approved, and your wallet has nothing to do. If that does not help, start again: then you sign only what is still missing.'],
        buttons: [['Try again', () => this.send()], this.again],
      });
      // The client saw a free place, because it does not count API wallets that have ended. Hyperliquid does for a while.
      else if (code === 'refused' && /too many\b.*\bagents/i.test(safeMessage(error))) this.show({
        problem: reasonOf(error),
        text: ['An API wallet that ended a short time ago can still count. Try again in an hour, or remove one at Hyperliquid.'],
        links: [['Your API wallets at Hyperliquid', API_WALLETS]],
        buttons: [this.again],
      });
      else if (!this.askToReplace(error as ApprovalError, prepared)) this.start(reasonOf(error));
    }
  }

  private get shownAccount() { return `Your account ${shortAddress(this.account ?? '')}`; }
  /** Before the wallet shows an account, it can be the one for which something was sent. */
  private get isUnsure() { return !!this.sentFor && this.sentFor === (this.account ?? this.sentFor); }
  private get again(): Choice { return ['Start again', () => this.start()]; }

  private wait(text: string) { this.show({ text: [text], buttons: [this.again] }); }

  /** New buttons each time, because Safari loses a click on one whose text changes. */
  private show({ problem, text, buttons = [], links = [], hasVisitOnly }: Step) {
    const make = (tag: string, properties: object) => Object.assign(document.createElement(tag), properties);
    const visit = make('label', { className: 'check' });
    const box = document.createElement('input');
    Object.assign(box, { type: 'checkbox', checked: this.isVisitOnly, onchange: () => { this.isVisitOnly = box.checked; } });
    visit.append(box, `Only for this visit. Otherwise, the key stays in this browser for ${DAYS} days, unencrypted.`);
    this.root.replaceChildren(
      ...(problem ? [make('p', { className: 'trade-message', textContent: problem, role: 'alert' })] : []),
      ...text.map(line => make('p', { textContent: line })),
      ...links.map(([label, href]) => make('a', { textContent: label, href, target: '_blank', rel: 'noopener' })),
      ...(hasVisitOnly ? [visit] : []),
      ...buttons.map(([label, run]) => {
        const button = Object.assign(document.createElement('button'), { type: 'button', textContent: label } as const);
        button.onclick = () => {
          this.hasScrolled = false;
          void orderOnce(button, run);
        };
        // It can come under the finger of somebody who taps twice.
        if (label === this.again[0]) void orderOnce(button);
        return button;
      }),
    );
    // On a phone, the buttons of a longer step would be below the screen. Not in the ticket, where it would move Buy and Sell.
    if (this.account && !this.feeFor && !this.hasScrolled) scrollByCode(() => this.root.scrollIntoView({ block: 'nearest' }));
  }
}
