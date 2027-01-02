const MOMENT = 1_000;
/** In milliseconds. A page that the trader scrolls starts to move sooner than this, and does not stop for longer. */
const STEERING = 250;

let shown = 0;
let lookedAt = performance.now();
/** The time in which this page could react and show what it did. While the device is busy it stands still, so a tap that had to wait still counts as quick. */
function now() {
  const at = performance.now();
  shown += Math.min(at - lookedAt, 200);
  lookedAt = at;
  return shown;
}

interface Place { left: number; right: number; top: number; bottom: number }

/** A key that is held down is one press, not one click after the other. */
const ignoreRepeat = (event: KeyboardEvent) => { if (event.repeat) event.preventDefault(); };

const rest = async (ms: number) => { for (const end = now() + ms; now() < end;) await new Promise(done => setTimeout(done, 100)); };

const works = { open: 0, justEnded: 0 };
/** What became of the last click that started its work, in words for the trader, or undefined if its work ended a while ago. */
export const lastWork = () => works.open ? 'is still being worked on' : works.justEnded ? 'has just been handled' : undefined;

/**
 * Runs the work of a click that orders, unless this button's last click still has work to do: until all of it is over, also
 * with an error, and a second after that. So the second click of a double click never repeats an order. The button must stay
 * the same element: one that is drawn anew knows nothing of the last click. Until then it is `aria-disabled` and looks
 * disabled, also when the page sets `disabled` for reasons of its own. Without `work`, the button only rests for that second.
 */
export async function orderOnce(button: HTMLButtonElement, work?: () => unknown) {
  if (button.ariaDisabled) return;
  button.ariaDisabled = 'true';
  button.addEventListener('keydown', ignoreRepeat);
  if (work) works.open++;
  try {
    await work?.();
  } finally {
    if (work) {
      works.open--;
      works.justEnded++;
      // The answer can move buttons for a second, and then they take no click for another one.
      void rest(2 * MOMENT).then(() => { works.justEnded--; });
    }
    await rest(MOMENT);
    button.ariaDisabled = null;
  }
}

const allSteady: SteadyButtons[] = [];
/** Use this for every scroll by the app's own code. Otherwise a finger that moved just before makes it look like the trader's, and a button that comes under it takes the next tap. */
export function scrollByCode(scroll: () => void) {
  for (const steady of allSteady) steady.look();
  scroll();
  for (const steady of allSteady) steady.look(false);
}

/** Knows where the buttons of a list were during the last second. Rows come and go, which moves other buttons under a finger. */
export class SteadyButtons {
  private looks: { at: number; places: Map<Element, Place> }[] = [];
  private scroll: { top: number; height: number };
  /** How far the trader has scrolled. That moves buttons too, but the trader sees where they go. */
  private scrolled = 0;
  /** When the trader last did something that scrolls, or the page still moved because of it. */
  private steeredAt = -Infinity;

  constructor(private list: HTMLElement) {
    this.scroll = scrollOf(list);
    allSteady.push(this);
    document.addEventListener('pointerdown', event => {
      this.look();
      // It can be on the scroll bar.
      if (!(event.target as Element).closest('button')) this.steeredAt = now();
    }, true);
    for (const input of ['wheel', 'touchmove', 'keydown']) document.addEventListener(input, () => { this.steeredAt = now(); }, { capture: true, passive: true });
  }

  /** Call this ten times a second. */
  look(canBeTrader = true) {
    const { looks, list, scroll } = this;
    const at = now();
    const next = this.scroll = scrollOf(list);
    // The browser also scrolls by itself, for example when a row goes at the end of the page. The trader does not expect that.
    if (!canBeTrader) this.steeredAt = -Infinity;
    if (next.top !== scroll.top && at - this.steeredAt < STEERING) {
      this.steeredAt = at;
      if (next.height === scroll.height) this.scrolled += next.top - scroll.top;
    }
    looks.push({ at, places: new Map([...list.querySelectorAll('button')].map(button => [button, this.placeOf(button)])) });
    while (looks[1] && at - looks[1].at >= MOMENT) looks.shift();
  }

  /** Where an element is, as if the trader had never scrolled. */
  placeOf(element: Element): Place {
    const { left, right, top, bottom } = element.getBoundingClientRect();
    return { left, right, top: top + this.scrolled, bottom: bottom + this.scrolled };
  }

  /** Whether the button was at the spot of this click for the whole last second. A key goes to the button that has the focus, wherever that is. */
  isMeant(button: Element, { detail, clientX: x, clientY }: MouseEvent) {
    this.look();
    const y = clientY + this.scrolled;
    /** How far the click is from a button. On it, that is 0. */
    const distance = ({ left, right, top, bottom }: Place) => Math.hypot(Math.max(left - x, 0, x - right), Math.max(top - y, 0, y - bottom));
    const here = distance(this.placeOf(button));
    return !detail || this.looks.every(({ places }) => places.has(button) && distance(places.get(button)!) <= here + 1);
  }
}

/** On a wide screen `.market` scrolls, on a phone the whole page. */
function scrollOf(list: HTMLElement) {
  const sum = { top: 0, height: 0 };
  for (let element: Element | null = list; element; element = element.parentElement) {
    sum.top += element.scrollTop;
    sum.height += element.scrollHeight;
  }
  return sum;
}
