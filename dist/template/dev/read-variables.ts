// Which variables code reads, and which of them it cannot do without.
// `flowstack init` copies this file into apps. All code here has gone through `blankTexts`, which leaves only code.
import { findClosing, OWN_ADDRESS, type FunctionCode } from './node-routes.ts';

export interface Read {
  name: string;
  /** The names that the code tries first, as in process.env.FIRST || process.env.NAME. */
  earlier: string[];
  /** The code has another value, or only asks whether there is one. */
  isOptional: boolean;
  /** Without the value, the code goes no further there: const url = process.env.URL; if (!url) return. */
  isSkipped?: boolean;
}

const PROCESS = '(?<![\\w$])process\\d*\\??\\.env';
/** Only names in capitals count, except in process.env: other hosts pass { params } or a context to a route. */
const CAPITALS = '[A-Z][A-Z0-9_]*';
const readFrom = (source: string, name = CAPITALS) => `${source}(?:\\??\\.(${name})\\b|(?:\\?\\.)?\\["(${name})"\\])`;
const nameOnly = (name: string) => `(?<![\\w$.])${name.replace(/\$/g, '\\$&')}(?![\\w$])`;

const NOTHING = '(?:""|null\\b|undefined\\b|void 0)';
const LOCAL_HOST = '(?:localhost|127_0_0_1|0_0_0_0)';
/** Something on the builder's own computer. As a web address, these ports mostly stand for the app itself. */
const LOCAL = `"(?!(?:http|ws)s?___${LOCAL_HOST}_(?:3000|4173|5000|5173)(?![0-9]))[a-z][a-z0-9]*___(?:\\w*_)?${LOCAL_HOST}(?![a-zA-Z0-9])`;
/** An empty text is no default: it is mostly there for the type checker, and code goes on with it as if it were a value. */
const DEFAULT = new RegExp(`^ (?:\\?\\?|\\|\\|) (?!""|${LOCAL})`);
/**
 * A text that only shows where a value belongs, such as "your-api-key", "demo-project.firebaseapp.com" or "1:123456789:web:abc". The app
 * loads with it, and each request to the service fails. NASA's "DEMO_KEY" and the "demo" of others are keys that work.
 */
const PLACEHOLDER = /^ (?:\?\?|\|\|) ("_?(?:https?___)?(?:your_\w+|placeholder\w*|(?:dummy|fake)_\w+|demo_(?:api_key|project)\w*|_*(?:change|replace)_?(?:me|this)\w*|xxx+|(?:\d_)?123456789\w*)")/i;
/** Secrets that only the app itself needs to know. It works with any text in their place, also with one that everybody knows. */
export const isOwnSecret = (name: string) => /^(?:SESSION|JWT|COOKIE|AUTH|NEXTAUTH|NEXT_AUTH|BETTER_AUTH|EXPRESS_SESSION|CSRF)_?(?:SECRET|KEY)$|^(?:SESSION|JWT)_SECRET_KEY$|^SECRET_KEY_BASE$/.test(name);
/** Names of the address of the app itself, whose default is mostly that during development, with any port. */
const OWN_PAGE = /^(?:(?:NEXT|PUBLIC|CORS|ALLOWED|FRONTEND|CLIENT|APP|SITE|BASE|ORIGINS?|URLS?)(?:_|$))+$/;
const GETS_VALUE = /^ (?:\?\?|\|\|)?= /;
const IS_NOTHING = new RegExp(`^ ===? ${NOTHING}`);
/** A setting such as MODE === "live", where code has a way to go on for everything else. */
const IS_SETTING = /^ [!=]==? "[^"]/;

/** The start of the condition in if (...) or while (...) around a place, if it is in one directly. */
function findCondition(code: string, place: number): number | undefined {
  let depth = 0;
  for (let i = place - 1; i >= Math.max(0, place - 1_000); i--) {
    if (')]}'.includes(code[i]!)) depth++;
    else if ('([{'.includes(code[i]!) && depth-- === 0) return code[i] === '(' && /\b(?:if|while) $/.test(code.slice(Math.max(0, i - 8), i)) ? i : undefined;
  }
  return undefined;
}

/** Whether an app itself says that it needs a value: if (!value) throw, or an answer with an error. */
const refusesWithout = (code: string, condition: number) =>
  /^\) \{?\s*(?:console\.\w+\([^;]*;\s*)*(?:throw\b|return\b[^;]*\b[45]\d\d\b)/.test(code.slice(findClosing(code, condition), findClosing(code, condition) + 1_000));

/** Whether the code has another value here. One that it compares with a placeholder has a way to go on with it. */
function hasDefault(code: string, name: string, after: string): boolean {
  const placeholder = isOwnSecret(name) ? undefined : PLACEHOLDER.exec(after)?.[1];
  return placeholder ? new RegExp(`[=!]==? ${placeholder}`).test(code) : DEFAULT.test(after);
}

/** What comes after String(value || "").trim(), and where that begins, with the names of the calls. A value alone is itself. */
function readText(code: string, start: number, end: number): { from: number; to: number; calls: string[] } {
  let [from, to] = [start, end + (/^ (?:\?\?|\|\|) ""/.exec(code.slice(end, end + 6))?.[0].length ?? 0)];
  const calls: string[] = [];
  for (;;) {
    const call = /^\??\.(\w+)\(/.exec(code.slice(to, to + 100));
    const opening = /(?:(?<![\w$.])String)?\($/.exec(code.slice(Math.max(0, from - 10), from))?.[0];
    if (call) { calls.push(call[1]!); to = findClosing(code, to + call[0].length - 1) + 1; }
    else if (code[to] === ')' && opening && !/[\w$]/.test(opening === '(' ? code[from - 2] ?? '' : '')) { from -= opening.length; to++; }
    else return { from, to, calls };
  }
}

/** The start of ["on", "yes"].includes(value), and of a pattern's test, of which `blankTexts` makes a word. */
const ASKS_WHICH = /(?:\]\.includes|(?<![\w$.])_\w*\.test)\($/;
/** Whether code only looks which of its own words a value is, as in ["on", "yes"].includes(value) or /^on$/.test(value). Not a list that it makes from the value: without an origin or an admin in it, an app can refuse everybody. */
function isChecked(code: string, start: number, end: number): boolean {
  const { from, to, calls } = readText(code, start, end);
  const asks = ASKS_WHICH.exec(code.slice(Math.max(0, from - 200), from))?.[0];
  if (asks ? code[to] !== ')' : !calls.length || !IS_SETTING.test(code.slice(to, to + 20))) return false;
  const condition = findCondition(code, asks?.startsWith(']') ? code.lastIndexOf('[', from) : from - (asks?.length ?? 0));
  return condition === undefined || !refusesWithout(code, condition);
}

/** Whether code works without the value at a place, because it has another one, or only asks whether there is one. */
function isOptionalAt(code: string, start: number, end: number): boolean {
  if (isChecked(code, start, end)) return true;
  const before = code.slice(Math.max(0, start - 100), start);
  const isConverted = /(?<![\w$.])(?:Number|parseInt|parseFloat|String)\($/.test(before);
  const after = code.slice(end, end + 1_000).replace(/^\?\.\w+\([^()]*\)(?:\??\.\w+\([^()]*\))*/, '').replace(isConverted ? /^(?:, \d+)?\)/ : /(?!)/, '');
  if (hasDefault(code, code.slice(start, end).match(/\w+(?="?\]?$)/)?.[0] ?? '', after) || /(?<![\w$.])(?:Boolean\(|typeof |delete )$/.test(before)) return true;
  // Compared or calculated with, the value matters. The > of an arrow function compares nothing.
  if (/(?:[=!]==?|(?<!=)[<>]=?|[-+*/%]) $/.test(before)) return false;
  const isNegative = before.endsWith('!') && !before.endsWith('!!') || IS_NOTHING.test(after) || IS_SETTING.test(after);
  const condition = findCondition(code, start);
  if (isNegative) return condition === undefined || !refusesWithout(code, condition);
  return before.endsWith('!!') || /^ (?:\?|&&) /.test(after) || new RegExp(`^ !==? ${NOTHING}`).test(after) || condition !== undefined && after.startsWith(')');
}

/** A call on a value that may be missing, as in process.env.NAME?.trim(). */
const CHAIN = '(?:\\?\\.\\w+\\([^()]*\\)(?:\\??\\.\\w+\\([^()]*\\))*)?';
/** Extreme code, such as a chain of thousands of conditions, would take minutes. Beyond these limits, no result counts as known to work. */
const MOST_USES = 200;
const REACH = 20_000;

/** The names in the parameters of the functions around a place. */
function findParameters(code: string, place: number): string[] {
  const names: string[] = [];
  const add = (end: number) => {
    let depth = 0;
    let start = end;
    for (; start >= 0; start--) if (code[start] === ')') depth++; else if (code[start] === '(' && --depth === 0) break;
    if (/\b(?:if|for|while|switch|catch|with) ?$/.test(code.slice(Math.max(0, start - 8), start))) return;
    names.push(...[...code.slice(start, end + 1).matchAll(/([\w$]+)(?=\s*(?:[,)}]| = ))/g)].map(match => match[1]!));
  };
  let depth = 0;
  // An arrow function without a block ends with its statement.
  let isSame = true;
  for (let i = place - 1; i >= Math.max(0, place - REACH); i--) {
    if (')]}'.includes(code[i]!)) depth++;
    else if ('([{'.includes(code[i]!) && depth-- === 0) {
      depth = 0;
      isSame = true;
      const before = code.slice(Math.max(0, i - 6), i).match(/\)( (?:=> )?)$/);
      if (code[i] === '{' && before) add(i - before[0].length);
    } else if (!depth && /[;,]/.test(code[i]!)) isSame = false;
    else if (!depth && isSame && code.startsWith(') => ', i - 1)) add(i - 1);
  }
  return names;
}

const PAGE = '(?:(?:window|self|globalThis)\\.)?location\\.';
/** Names that are kept for examples and for networks of one's own, so that nothing answers there. */
const NO_HOST = `(?:${LOCAL_HOST}|10_\\d|192_168_|example_(?:com|net|org)|\\w*?_(?:local|localhost|test|invalid|internal|example)(?:_\\d+)?(?:_|"))`;
/** An address that answers without the value: one of the app itself, or one somewhere else. */
const ADDRESS = new RegExp(`^(?:"${OWN_ADDRESS}|(?:"" \\+ \\()?${PAGE}origin\\b|(?:"" \\+ \\(${PAGE}protocol\\) \\+ "__"|"(?:http|ws)s?___") \\+ \\(${PAGE}host\\)|"(?:http|ws)s?___(?!${NO_HOST})[a-zA-Z0-9])`);
const CONNECTS = /^(?:await )?(?:(?:window|globalThis)\.)?(?:fetch|new (?:URL|Request|WebSocket|EventSource))\(/;

/**
 * Whether an expression is known to give a result without the value: an address that answers, a parameter as in return path, or a
 * request to one of these. Nothing else counts, because a text, an empty list or a part of the page can as well say that something is missing.
 */
function isKnownToWork(code: string, start: number, end: number): boolean {
  const expression = code.slice(start, end).trim();
  const target = expression.replace(CONNECTS, '');
  if (ADDRESS.test(target)) return true;
  const name = target.match(target === expression ? /^(?:"" \+ \()?([A-Za-z_$][\w$]*)(?:\)? \+ |\)?$)/ : /^(?:"" \+ \()?([A-Za-z_$][\w$]*)(?=[,)])/)?.[1];
  return name !== undefined && findParameters(code, start).includes(name);
}

/** Where the code around a place ends: at the bracket that opened before it, at one of `ends` outside of other brackets, or as far as it is read. */
function findEnd(code: string, place: number, ends = ''): number {
  let depth = 0;
  // Of a condition in a branch of another one, the ":" belongs to that one.
  let inner = 0;
  const last = Math.min(code.length, place + REACH);
  for (let i = place; i < last; i++) {
    if (!depth && code.startsWith(' ? ', i)) inner++;
    else if (!depth && ends.includes(code[i]!) && !(code[i] === ':' && inner-- > 0)) return i;
    if ('([{'.includes(code[i]!)) depth++;
    else if (')]}'.includes(code[i]!) && depth-- === 0) return i;
  }
  return last;
}

/** The block or statement at a place, such as after a condition. */
function readBranch(code: string, place: number): Branch {
  const start = place + code.slice(place).search(/\S|$/);
  const isBlock = code[start] === '{';
  const end = findEnd(code, isBlock ? start + 1 : start, isBlock ? '' : ';') + 1;
  return { start, end, text: code.slice(start, end) };
}

interface Branch { start: number; end: number; text: string }

/** Whether all that a branch does is known to work without the value, as in return path. */
function works(code: string, { start, text }: Branch, isElse = false): boolean {
  const [whole, before, result] = text.match(/^(\{?\s*(?:return |[\w$.]+ = )?)([^;]*);?\s*\}?$/) ?? [];
  if (whole === undefined || !isElse && !/\breturn $/.test(before!)) return false;
  return isKnownToWork(code, start + before!.length, start + before!.length + result!.length);
}
const returns = ({ text }: Branch) => /(?:^|[;{}]|\n)\s*return\b[^;]*;\s*\}?$/.test(text);

/**
 * The places that code reaches only with the value, and that has a result known to work without it: after if (!value) return other, in
 * value ? ... : other, and in if (value) ... else other. `value` is the pattern of its text.
 */
function findGuarded(code: string, value: string): [from: number, to: number][] {
  const found: [number, number][] = [];
  const has = new RegExp(`^(?:!!)?${value}${CHAIN}(?: !==? ${NOTHING})?$`);
  const lacks = new RegExp(`^(?:!${value}${CHAIN}|${value}${CHAIN} ===? ${NOTHING})$`);
  const chosen = new RegExp(`^${value}${CHAIN}( [!=]==? ${NOTHING})?(?: && [^?:;{}]*?)? \\? `);
  const uses = [...code.matchAll(new RegExp(value, 'g'))];
  if (uses.length > MOST_USES) return found;
  for (const { 0: use, index } of uses) {
    const opening = findCondition(code, index);
    if (opening === undefined) {
      // As in value === "live" || value === "mock" ? value : "auto", or /^\d+$/.test(value) ? Number(value) : 60, where all other values go the other way.
      const isWord = `${value}${CHAIN} === "[^"]+"`;
      const setting = new RegExp(`^${isWord}(?: \\|\\| ${isWord})* \\? `).exec(code.slice(index, index + 1_000))?.[0];
      const { from, to } = readText(code, index, index + use.length);
      const choice = setting ? index + setting.length : code.startsWith(') ? ', to) && ASKS_WHICH.test(code.slice(Math.max(0, from - 200), from)) ? to + 4 : undefined;
      if (choice !== undefined) found.push([choice, findEnd(code, choice, ':')]);
      const [start, compared] = code.slice(index, index + 1_000).match(chosen) ?? [];
      if (start === undefined) continue;
      const middle = findEnd(code, index + start.length, ':');
      if (code[middle] !== ':') continue;
      const end = findEnd(code, middle + 1, ',;:');
      const isMissing = compared ? !compared.startsWith(' !') : code[index - 1] === '!' && code[index - 2] !== '!';
      const [withValue, without] = isMissing ? [[middle, end], [index + start.length, middle]] as const : [[index + start.length, middle], [middle + 1, end]] as const;
      if (isKnownToWork(code, ...without)) found.push([...withValue]);
      continue;
    }
    const close = findEnd(code, opening + 1);
    if (code[close] !== ')') continue;
    const condition = code.slice(opening + 1, close);
    const isMissing = condition.split(' || ').some(part => lacks.test(part));
    if (!isMissing && !condition.split(' && ').some(part => has.test(part))) continue;
    const branch = readBranch(code, close + 1);
    const otherwise = code.slice(branch.end).match(/^\s*else\b/)?.[0];
    const other = otherwise ? readBranch(code, branch.end + otherwise.length) : undefined;
    if (!isMissing) {
      const goesOn = other ? works(code, other, true) : returns(branch) && works(code, readBranch(code, branch.end));
      if (goesOn) found.push([branch.start, branch.end]);
    } else if (works(code, branch)) found.push([branch.end, findEnd(code, branch.end)]);
    else if (other && works(code, branch, true)) found.push([other.start, other.end]);
  }
  return found;
}

/** Whether every use of a variable of the code works without its value. Other files can use one that is declared outside of functions. */
function isOptionalAs(name: string, code: string, declaredAt: number, bundle = code): boolean {
  const find = (text: string) => [...text.matchAll(new RegExp(`${nameOnly(name)}(?!:)`, 'g'))];
  const uses = find(code).filter(({ index }) => index !== declaredAt);
  const isLocal = /^\s+(?:var|let|const) /.test(code.slice(code.lastIndexOf('\n', declaredAt) + 1, declaredAt));
  if (!isLocal && bundle !== code && find(bundle).length > uses.length + 1) return false;
  if (uses.some(({ index }) => GETS_VALUE.test(code.slice(index + name.length, index + name.length + 5)))) return true;
  const guarded = findGuarded(code, nameOnly(name));
  return uses.length > 0 && uses.every(({ index }) => isOptionalAt(code, index, index + name.length) || guarded.some(([from, to]) => index >= from && index < to));
}

/** The names in a { pattern } without a default, with the names that the code gives them. */
function* readPattern(pattern: string, name: string): Generator<{ key: string; local: string; index: number }> {
  for (const match of pattern.matchAll(new RegExp(`[{,]\\s*(${name})(?:: ([\\w$]+))?\\s*(?=[,}])`, 'g'))) {
    const local = match[2] ?? match[1]!;
    yield { key: match[1]!, local, index: match.index + match[0].lastIndexOf(local) };
  }
}

/** The variables that some code reads from one source, such as process.env. */
function* readSource(code: string, source: string, name: string, bundle?: string): Generator<Read> {
  for (const { 1: pattern, index } of code.matchAll(new RegExp(`(\\{[^{}]*\\}) = ${source}(?=[;,])`, 'g'))) {
    for (const { key, local, index: at } of readPattern(pattern!, name)) yield { name: key, earlier: [], isOptional: isOptionalAs(local, code, index + at, bundle) };
  }
  const read = readFrom(source, name);
  const guards = new Map<string, [from: number, to: number][]>();
  const guardsOf = (key: string) => {
    if (!guards.has(key)) guards.set(key, findGuarded(code, `${source}(?:\\??\\.${key}\\b|(?:\\?\\.)?\\["${key}"\\])`));
    return guards.get(key)!;
  };
  for (const { 0: text, 1: dotted, 2: quoted, index } of code.matchAll(new RegExp(read, 'g'))) {
    const end = index + text.length;
    const before = code.slice(Math.max(0, index - 500), index);
    // Here the code gives it a value.
    if (GETS_VALUE.test(code.slice(end, end + 5))) continue;
    const chain = before.match(new RegExp(`(?:${read} (?:\\?\\?|\\|\\|) )+$`))?.[0] ?? '';
    const earlier = [...chain.matchAll(new RegExp(read, 'g'))].map(match => match[1] ?? match[2]!);
    // As in const key = process.env.KEY, where only what happens to key tells.
    const local = new RegExp(`^${CHAIN}(?: (?:\\?\\?|\\|\\|) "")?[;,]`).test(code.slice(end, end + 200)) ? before.match(/(?:^|\n\s*|, |\b(?:var|let|const) )([\w$]+) = $/) : undefined;
    const key = dotted ?? quoted!;
    const isOwnPage = OWN_PAGE.test(key) && /^ (?:\?\?|\|\|) "https?___/.test(code.slice(end, end + 16));
    const isOptional = isOwnPage || isOptionalAt(code, index, end) || local != null && isOptionalAs(local[1]!, code, index - local[1]!.length - 3, bundle)
      || guardsOf(key).some(([from, to]) => index >= from && index < to);
    const isSkipped = local != null && !chain && code.slice(end, end + 200).match(/^;\s*if \(!([\w$]+)\) return;/)?.[1] === local[1];
    yield { name: key, earlier, isOptional, ...isSkipped && { isSkipped } };
  }
}

/** The variables that the code of a file in a bundle reads from process.env, also under another name. */
export function readProcess(code: string, bundle: string): Read[] {
  const assigned = new Set([...code.matchAll(new RegExp(`${readFrom(PROCESS, '\\w+')} (?:\\?\\?|\\|\\|)?= `, 'g'))].map(match => match[1] ?? match[2]!));
  const names = [
    ...code.matchAll(new RegExp(`\\b(?:var|let|const) ([\\w$]+) = ${PROCESS};`, 'g')),
    ...code.matchAll(/\{[^{}]*\benv(?:: ([\w$]+))?[^{}]*\} = process\d*;/g),
    ...code.matchAll(/\bimport (?:[\w$]+, )?\{[^{}]*\benv(?: as ([\w$]+))?[^{}]*\} from "(?:node_process|cloudflare_workers)"/g),
  ].map(match => match[1] ?? 'env');
  const reads = [...readSource(code, PROCESS, '[A-Za-z_]\\w*', bundle), ...[...new Set(names)].flatMap(name => [...readSource(code, nameOnly(name), CAPITALS, bundle)])];
  return reads.filter(({ name }) => !assigned.has(name));
}

/** In a function for Netlify, both forms read the same variables. */
export const asProcess = (code: string) => code.replace(/\bNetlify\.env\.get\("(\w+)"\)/g, 'process.env["$1"]');

/** What the build of Vite and Astro, and that of Next.js, Create React App and Vue CLI, copies into a page. */
const PUBLIC = [['(?<![\\w$])import\\.meta\\??\\.env', '(?:VITE|PUBLIC)_\\w+'], [PROCESS, '(?:NEXT_PUBLIC|REACT_APP|VUE_APP)_\\w+']] as const;
const OWN_API = /_(?:API|BACKEND|SERVER|BASE|APP)(?:_(?:API|BASE|URL|HOST|ORIGIN|ENDPOINT))*$/;

/** The values that a page takes from its build. It works without a flag, and without the address of an API that is then its own. */
export function readPage(code: string): Read[] {
  // lost-server.ts names a page's address on the builder's computer, and the server that is missing there.
  const page = code.replace(/( (?:\?\?|\|\|) )"(?=(?:http|ws)s?___)/g, '$1"_');
  // An empty address of an API is the app's own.
  const withOwn = page.replace(/( (?:\?\?|\|\||:|return) )""/g, `$1"${OWN_ADDRESS}"`);
  // As in const env = import.meta.env. The other builds replace only the full name, so there such a constant has nothing.
  const [[vite, ofVite]] = PUBLIC;
  const aliases = [...new Set([...page.matchAll(new RegExp(`\\b(?:var|let|const) ([\\w$]+) = ${vite}(?: (?:\\?\\?|\\|\\|) \\{\\s*\\})?;`, 'g'))].map(match => match[1]!))];
  const sources = [...PUBLIC, ...aliases.map(alias => [nameOnly(alias), ofVite] as const)];
  return sources.flatMap(([source, names]) => [...[...readSource(page, source, names)].filter(({ name }) => !OWN_API.test(name)), ...[...readSource(withOwn, source, names)].filter(({ name }) => OWN_API.test(name))]).map(read => {
    const uses = [...code.matchAll(new RegExp(`\\b${read.name}\\b"?\\]?`, 'g'))].map(({ 0: text, index }) => code.slice(index + text.length, index + text.length + 8));
    return { ...read, isOptional: read.isOptional || uses.every(after => /^ [!=]==? "/.test(after)) };
  });
}

/** The variables that a function reads from its second parameter. Helpers that it calls are not followed. */
export function readParameter({ parameters: [, parameter], body }: FunctionCode): Read[] {
  if (!parameter) return [];
  if (!parameter.startsWith('{')) return [...readSource(body, nameOnly(parameter), CAPITALS)];
  return [...readPattern(parameter, CAPITALS)].map(({ key, local }) => ({ name: key, earlier: [], isOptional: isOptionalAs(local, body, -1) }));
}

/** Only for the time zone, the log, statistics or a look at the build. No page or order fails without them, and nobody has to look for a value. */
const NOT_NEEDED = /^(?:TZ|LANG|DEBUG|VERBOSE|ANALYZE|BUNDLE_ANALYZE|(?:\w+_)?LOG_?(?:LEVEL|FORMAT))$|(?:^|_)(?:SENTRY_\w+|GA_(?:MEASUREMENT_|TRACKING_)?ID|TELEMETRY_\w+)$/;

/** What the app's code needs and nothing sets: the names, and a sentence that also has the files. */
export interface Missing {
  names: string[];
  text: string;
  /** Those that only the build has to get, which copies them into the page. */
  forPage?: string[];
  /** The same sentence for some of the names, if another one has the others already. */
  describe?: (names: string[]) => string;
}

/** The command-line tool finds the names by these words. */
export const sayMissing = (who: string, names: string[]) => `${who}: reads ${names.join(', ')} from env or process.env, but nothing sets ${names.length > 1 ? 'them' : 'it'}.`;

/** Names the variables that the app's files need and nothing sets. */
export function missingVariables(reads: [file: string, read: Read][], variables: string[], isOfHost = (name: string) => /^(?:NODE_ENV|ASSETS|FLOWSTACK_LIVE)$/.test(name)): Missing | undefined {
  const missing: [file: string, name: string][] = [];
  for (const [file, { name, earlier, isOptional }] of reads) {
    if (isOptional || NOT_NEEDED.test(name) || [name, ...earlier].some(each => variables.includes(each) || isOfHost(each))) continue;
    missing.push([file, earlier[0] ?? name]);
  }
  if (!missing.length) return undefined;
  const names = [...new Set(missing.map(([, name]) => name))];
  const describe = (some: string[]) => {
    const readers = [...new Set(missing.flatMap(([file, name]) => some.includes(name) ? [file] : []))];
    return `${sayMissing(`${readers.slice(0, 5).join(', ')}${readers.length > 5 ? ` and ${readers.length - 5} more` : ''}`, some)} Values from a .env file or another host are not copied.`;
  };
  return { names, text: describe(names), describe };
}
