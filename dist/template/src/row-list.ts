import { lastWork, orderOnce, scrollByCode, SteadyButtons } from './steady-clicks';

export interface Row {
  key: string;
  title: string;
  detail: string;
  /** Colors the row through `data-tone`. */
  tone?: string;
  /**
   * A row finds its buttons again by `label`, so give each a different one that never changes, also not a number in it. `run`
   * is what a click does. Return the promise of an order there, so that the button does nothing more until its answer. With
   * `ask`, the trader first has to confirm that text. Name all that `run` would do in it: when it changes, the question goes away.
   */
  actions: { label: string; run: () => unknown; ask?: string; disabled?: boolean }[];
}

const allLists: RowList[] = [];

/**
 * A list with buttons whose text can change many times a second. It keeps its elements, so a click never misses. Rows come and
 * go, so a click counts only on a button that has been at that spot for a second. Any other does nothing, and the trader is told.
 * A row that goes after a click on it leaves its place empty for a while, so the next tap there does not close the next position.
 */
export class RowList {
  private items = new Map<string, HTMLLIElement>();
  private steady: SteadyButtons;
  private clickedAt = new WeakMap<Element, number>();
  /** Until when the place of a row that went stays empty. Each further tap there makes it longer. */
  private empty = new Map<Element, number>();
  /** The question that a row asks right now, and where that row was then. */
  private question?: { ask: string; item: HTMLLIElement; element: HTMLElement; button: HTMLButtonElement; top: number; width: number; at: number };

  constructor(private list: HTMLElement) {
    allLists.push(this);
    this.steady = new SteadyButtons(list);
    setInterval(() => { this.steady.look(); this.checkQuestion(); this.closeGaps(); }, 100);
  }

  show(rows: Row[]) {
    const { question } = this;
    if (question && !rows.some(({ actions }) => actions.some(({ ask, disabled }) => ask === question.ask && !disabled))) this.endQuestion(true);
    this.items = new Map(rows.map(row => [row.key, this.draw(row)]));
    const items: Element[] = [...this.items.values()];
    [...this.list.children].forEach((item, i) => { if (!items.includes(item) && this.staysEmpty(item as HTMLLIElement)) items.splice(i, 0, item); });
    arrange(this.list, items);
  }

  private staysEmpty(item: HTMLLIElement) {
    if (!this.empty.has(item)) {
      // The answer to an order can take most of this time.
      if (!(performance.now() - this.clickedAt.get(item)! < 30_000)) return false;
      const wait = () => { this.empty.set(item, performance.now() + 3_000); };
      wait();
      item.onpointerdown = wait;
      item.style.minHeight = `${item.offsetHeight}px`;
      item.dataset.tone = '';
      item.replaceChildren(Object.assign(document.createElement('span'), { textContent: 'This row is gone.' }));
    }
    return true;
  }

  private closeGaps() {
    for (const [item, until] of this.empty) if (performance.now() > until) { item.remove(); this.empty.delete(item); }
  }

  /** Leaves the rows where they are until the next `show()`, but nobody can click on them. */
  disable() {
    this.endQuestion();
    for (const button of this.list.querySelectorAll('button')) button.disabled = true;
  }

  private draw(row: Row) {
    const item = this.items.get(row.key) ?? document.createElement('li');
    const [title = document.createElement('strong'), detail = document.createElement('span'), ...buttons] = item.children;
    title.textContent = row.title;
    detail.textContent = row.detail;
    item.dataset.tone = row.tone ?? '';
    arrange(item, [title, detail, ...row.actions.map(({ label, run, ask, disabled = false }) => {
      const old = buttons.findIndex(({ textContent }) => textContent === label);
      const button = old >= 0 ? buttons.splice(old, 1)[0] as HTMLButtonElement : newButton(label);
      const name = `${label}: ${row.title}`;
      button.setAttribute('aria-label', name);
      button.disabled = disabled;
      button.onclick = event => {
        // It still has work to do from the last click.
        if (button.ariaDisabled) return;
        const isMeant = this.steady.isMeant(button, event);
        if (!isMeant) {
          ignored(name);
          return;
        }
        notice('');
        this.clickedAt.set(item, performance.now());
        if (ask) this.ask(ask, run, item, button);
        else void orderOnce(button, run);
      };
      return button;
    }), ...buttons.filter(other => other === this.question?.element)]);
    return item;
  }

  /** Asks in the row itself, where the style hides everything else. "Go back" lies where the button was, so no quick or repeated click there can confirm. */
  private ask(ask: string, run: () => unknown, item: HTMLLIElement, button: HTMLButtonElement) {
    // First, because a question that ends in another row moves this one, and the pointer stays. Later, that would end this question too.
    const pressed = button.getBoundingClientRect();
    for (const list of allLists) list.endQuestion();
    const element = Object.assign(document.createElement('div'), { className: 'question', role: 'group', ariaLabel: ask, tabIndex: -1 });
    const [text, confirm, back] = [document.createElement('span'), newButton('Confirm'), newButton('Go back')];
    // The rows below stay where they are.
    item.style.minHeight = `${item.offsetHeight}px`;
    Object.assign(back.style, { left: `${button.offsetLeft}px`, top: `${button.offsetTop}px`, minWidth: `min(${button.offsetWidth}px, 50%)`, minHeight: `${button.offsetHeight}px` });
    text.textContent = ask;
    element.append(text, confirm, back);
    item.append(element);
    // A long text goes beside "Go back", or below it if that leaves too little room.
    const line = text.getBoundingClientRect(), there = back.getBoundingClientRect();
    if (overlap(line, there)) {
      if (there.left - line.left > 200) Object.assign(text.style, { width: '100%', boxSizing: 'border-box', paddingRight: `${element.getBoundingClientRect().right - there.left + 12}px` });
      else text.style.paddingTop = `${there.bottom - line.top + 12}px`;
    }
    // "Confirm" never lies under "Go back" or where the trader has just pressed: it goes to the other side, or below both.
    const isInTheWay = () => [pressed, back.getBoundingClientRect()].some(place => overlap(confirm.getBoundingClientRect(), place));
    if (isInTheWay()) confirm.style.marginLeft = 'auto';
    if (isInTheWay()) {
      Object.assign(text.style, { width: '100%', boxSizing: 'border-box' });
      Object.assign(confirm.style, { marginLeft: '', marginTop: `${Math.max(0, Math.max(pressed.bottom, there.bottom) - confirm.getBoundingClientRect().top + 12)}px` });
    }
    scrollByCode(() => this.reveal([item, confirm], isInTheWay));
    element.focus({ preventScroll: true });
    this.question = { ask, item, element, button, top: this.steady.placeOf(item).top, width: item.offsetWidth, at: performance.now() };

    // Both do nothing for the first second.
    for (const choice of [confirm, back]) void orderOnce(choice);
    element.onkeydown = ({ key }) => { if (key === 'Escape') this.endQuestion(); };
    back.onclick = () => { if (!back.ariaDisabled) this.endQuestion(); };
    confirm.onclick = () => {
      if (confirm.ariaDisabled || !this.checkQuestion()) return;
      this.clickedAt.set(item, performance.now());
      this.endQuestion(false, run);
    };
  }

  /** The row can have grown past the edge of the screen. Scrolls no further than needed, and not at all if that brings "Confirm" to where the trader has just pressed. */
  private reveal(parts: HTMLElement[], isInTheWay: () => boolean) {
    const before: [Element, number][] = [];
    for (let area: Element | null = this.list; area; area = area.parentElement) before.push([area, area.scrollTop]);
    for (const part of parts) part.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    if (isInTheWay()) for (const [area, top] of before) area.scrollTop = top;
  }

  /** Whether there is a question. It ends when its row has moved or has another width, as on a phone that is turned, or after 10 seconds. */
  private checkQuestion() {
    const { item, top, width, at } = this.question ?? {};
    if (item && (performance.now() - at! > 10_000 || item.offsetWidth !== width || Math.abs(this.steady.placeOf(item).top - top!) > 1)) this.endQuestion(true);
    return !!this.question;
  }

  /** The button does nothing for a second after that, or until `run` is done. */
  private endQuestion(isUnanswered = false, run?: () => unknown) {
    if (!this.question) return;
    const { item, element, button } = this.question;
    this.question = undefined;
    const hadFocus = element.contains(document.activeElement);
    element.remove();
    item.style.minHeight = '';
    if (hadFocus) button.focus({ preventScroll: true });
    if (isUnanswered) notice('Nothing was sent, because that row moved or changed, or the question was open for too long.', false);
    void orderOnce(button, run);
  }
}

function overlap(one: DOMRect, other: DOMRect) {
  return one.left < other.right && other.left < one.right && one.top < other.bottom && other.top < one.bottom;
}

const IGNORED = 'That click did nothing, because the buttons had just moved.';
/** It can be the second click of a double click, on a button that came there meanwhile. So never ask for another one while the first is at work. */
function ignored(name: string) {
  const work = lastWork(), { hidden, textContent } = document.getElementById('ignored-click')!;
  if (!work) notice(`${IGNORED} To go ahead, click again: "${name}".`);
  // What the first click had to say stays.
  else if (hidden || textContent!.startsWith(IGNORED)) notice(`${IGNORED} The one before it ${work}: look at the sent orders.`, true, true);
}

let hideNotice: ReturnType<typeof setTimeout>;
/** Tells the trader over the page why nothing was sent, so that no row moves. An empty text takes the last notice away. */
export function notice(text: string, isClick = true, isCalm = false) {
  // A phone's keyboard would cover it, and also the answer to an order. Without a click, the trader may be typing.
  if (isClick) document.querySelector<HTMLElement>('#ticket input:focus')?.blur();
  const element = document.getElementById('ignored-click')!;
  element.textContent = text;
  element.dataset.tone = isCalm ? 'calm' : '';
  element.hidden = !text;
  clearTimeout(hideNotice);
  hideNotice = setTimeout(() => { element.hidden = true; }, 6_000);
}

const newButton = (label: string) => Object.assign(document.createElement('button'), { type: 'button', textContent: label } as const);

/** Moving an element drops its focus and a press that has not been released, so those in the right place stay there. */
function arrange(parent: Element, children: Element[]) {
  for (const child of [...parent.children]) if (!children.includes(child)) child.remove();
  children.forEach((child, i) => { if (child !== parent.children[i]) parent.insertBefore(child, parent.children[i] ?? null); });
}
