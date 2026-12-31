// Rows and messages come and go, which moves the buttons below them. A click that lands where another button was
// a moment ago was meant for that one, such as another order's Cancel. It does nothing, and the trader is told.
const MOMENT = 500;
/** In pixels. Less than the height of a button. */
const SAME_SPOT = 20;

interface Place { button: Element; left: number; right: number; top: number; bottom: number }

/** Watches every button in `area`, also those added later. A second click at the same spot counts after a moment. */
export function ignoreMisplacedClicks(area: HTMLElement, onIgnored: (button: HTMLElement) => void) {
  const looks: { at: number; places: Place[] }[] = [];
  /** The last click that did nothing. */
  let ignored: { button: Element; x: number; y: number; at: number } | undefined;
  let scroll = scrollOf(area);
  /** How far the trader has scrolled. That moves buttons too, but the trader sees where they go. */
  let scrolled = 0;

  const look = () => {
    const at = performance.now();
    const now = scrollOf(area);
    // When the content changes its height, the browser may scroll by itself. That is not the trader's doing.
    if (now.height === scroll.height) scrolled += now.top - scroll.top;
    scroll = now;
    const places = [...area.querySelectorAll('button')].map(button => {
      const { left, right, top, bottom } = button.getBoundingClientRect();
      return { button, left, right, top: top + scrolled, bottom: bottom + scrolled };
    });
    looks.push({ at, places });
    while (looks[1] && at - looks[1].at > MOMENT) looks.shift();
  };

  setInterval(look, 100);
  area.addEventListener('click', event => {
    look();
    const button = (event.target as Element).closest('button');
    // A key press has no `detail`. It goes to the button that has the focus, wherever that is.
    if (!button || !event.detail) return;
    const [x, y] = [event.clientX, event.clientY + scrolled];
    const wasAnother = looks.some(({ places }) => places.some(place => place.button !== button
      && place.left <= x && x < place.right && place.top <= y && y < place.bottom));
    const at = performance.now();
    const isRepeated = ignored?.button === button && Math.hypot(x - ignored.x, y - ignored.y) < SAME_SPOT && at - ignored.at < 10 * MOMENT;
    // The trader was told and clicks there again, so this is the button they mean, even if the rows still move.
    if (!wasAnother || (isRepeated && at - ignored!.at >= MOMENT)) return void (ignored = undefined);
    if (!isRepeated) ignored = { button, x, y, at };
    event.preventDefault();
    event.stopPropagation();
    onIgnored(button);
  }, true);
}

/** On a wide screen `.market` scrolls, on a phone the whole page. */
function scrollOf(area: HTMLElement) {
  const sum = { top: 0, height: 0 };
  for (let element: Element | null = area; element; element = element.parentElement) {
    sum.top += element.scrollTop;
    sum.height += element.scrollHeight;
  }
  return sum;
}
