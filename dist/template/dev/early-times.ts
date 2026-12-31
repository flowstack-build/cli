import { blankTexts } from './node-routes.ts';

// `flowstack init` copies this file into apps, next to check-routes.ts.

const TIME = /(?<![\w$.])(?:Date\.now\(\)|new Date\(\))/;
/** After one of these words, brackets are no parameters, so the code behind them runs at once. */
const CONTROL = /(?<![\w$.])(?:if|for|while|switch|with|catch|for await)\s*$/;

/**
 * Finds where a bundle reads the time while it loads, which Cloudflare does before a request and with a clock at 0. Code inside
 * any function is left out, also if the bundle calls it at once, because nothing here can tell when a function runs.
 */
export function findEarlyTimes(bundle: string): { line: number; column: number }[] {
  if (!TIME.test(bundle)) return [];
  const code = blankTexts(bundle, true);
  const found: { line: number; column: number }[] = [];
  // Every open bracket, and every "=>" whose function has none.
  const open: { isFunction: boolean; isArrow?: boolean; isControl?: boolean }[] = [];
  let functions = 0;
  let line = 1;
  let lineStart = 0;
  let last: ReturnType<typeof open.pop>;
  const add = (entry: typeof open[number]) => { open.push(entry); functions += Number(entry.isFunction); };
  const close = () => { last = open.pop(); functions -= Number(last?.isFunction ?? false); };
  const closeArrows = () => { while (open.at(-1)?.isArrow) close(); };
  for (const { 0: token, index } of code.matchAll(/\n|=>(?!\s*\{)|[()[\]{},;]|(?<![\w$.])(?:Date\.now\(\)|new Date\(\))/g)) {
    if (token === '\n') {
      line++;
      lineStart = index + 1;
    } else if (/^\w/.test(token)) {
      if (!functions) found.push({ line, column: index - lineStart + 1 });
    } else if (token === '=>') add({ isFunction: true, isArrow: true });
    else if (token === ',' || token === ';') closeArrows();
    else if ('([{'.includes(token)) {
      const before = code.slice(Math.max(0, index - 200), index).trimEnd();
      // A class counts as a function, because most of its values are set when it is used.
      const isFunction = token === '{' && (before.endsWith('=>') || before.endsWith(')') && !last?.isControl || /(?<![\w$.])class\b[^{}();]*$/.test(before));
      add({ isFunction, isControl: token === '(' && CONTROL.test(before) });
    } else {
      closeArrows();
      close();
    }
  }
  return found;
}
