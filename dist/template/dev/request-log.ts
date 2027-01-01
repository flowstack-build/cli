import { findPlace, locate, PLACES } from './places.ts';

// `flowstack init` copies this file into apps, next to route-table.ts, whose Worker imports the code below as 'flowstack:log'.

/**
 * The action asks for this address after a deploy, to see whether it works. It is never a file or a route, and too long for a rule
 * such as /:page. The Worker answers by itself, before any code of the app runs. So nothing of the app is missing in the log, whoever asks.
 */
export const PROBE = '/.no/such/file/exists';

/**
 * Gives a function that takes out of a text the values of the app's variables and the headers with logins. The Worker has a copy,
 * so this uses nothing from outside. The deploy API uses it too, for errors of code that does not start.
 */
export function hideValues(env: Record<string, unknown>): (text: string) => string {
  const orElse = (work: () => string, other: string) => { try { return work(); } catch { return other; } };
  // The values as they are, and as they look in JSON, an address, a form or a list of lines.
  const secrets = Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === 'string').flatMap(([name, value]) => {
    const parts = [value, ...value.split(/[\r\n]+|\\n/).filter(line => line.length >= 16)];
    // An address of a database, whose password an app can log alone, as a part of its settings.
    const password = orElse(() => new URL(value).password, '');
    parts.push(password, orElse(() => decodeURIComponent(password), ''));
    const forms = parts.filter(part => part.length >= 8).flatMap(part => [part, encodeURIComponent(part), new URLSearchParams([['', part]]).toString().slice(1), JSON.stringify(part).slice(1, -1)]);
    return [...new Set(forms)].map((form): [string, string] => [name, form]);
  });
  // A short one can be a part of a long one, whose rest would stay.
  secrets.sort((a, b) => b[1].length - a[1].length);
  // A name can be the value of another variable, or its own.
  const label = (name: string) => secrets.some(([, secret]) => name.includes(secret)) ? '[hidden]' : '[hidden: ' + name + ']';
  const QUOTED = '(?:\'(?:\\\\.|[^\\\\\'])*\'?|\\\\"(?:(?!\\\\").)*(?:\\\\")?|"(?:\\\\.|[^\\\\"])*"?)';
  // Headers as an object, a list, a Map or JSON shows them, and as they are sent.
  const QUOTED_HEADER = new RegExp('(\\b(?:authorization|cookie)\\\\?["\']?\\s{0,20}(?::|=>|,)\\s{0,20})(\\[\\s{0,20}(?:' + QUOTED + '[,\\s]{0,20})*|' + QUOTED + ')', 'gis');
  const SENT_HEADER = /\b(authorization ?: ?(?:[\w-]{1,20} )?(?=[^\s'"]{16})|cookie ?: ?(?=[^\s'"=;]{1,200}=))[^\r\n'"]+/gi;
  return text => {
    // Between two texts stands the name of what was there, in which nothing is searched.
    let parts = [text];
    for (const [name, secret] of secrets) parts = parts.flatMap((part, i) => i % 2 ? part : part.split(secret).flatMap((rest, j) => j ? [name, rest] : rest));
    return parts.map((part, i) => i % 2 ? label(part) : part).join('').replace(/\b([Bb]earer|Basic) +[\w.~+\/=-]{16,}/g, '$1 [hidden]')
      .replace(QUOTED_HEADER, (_, start: string, value: string) => start + (value[0] === '[' ? '[ ' : '') + "'[hidden]'" + (value[0] === '[' ? ' ' : ''))
      .replace(SENT_HEADER, '$1[hidden]');
  };
}

/**
 * Sends what the app logs during a request to Flowstack, after the answer, so that its builder can read it. The binding `_LOG`
 * can only add to the log of this app. Nothing here may delay or break an answer: every failure ends in a count.
 * It is a module of its own, because it must replace console before the app's files load: loggers keep the functions that they find.
 */
export const REQUEST_LOG = String.raw`import { AsyncLocalStorage } from 'node:async_hooks';
import { formatWithOptions, types } from 'node:util';
const MAX_LINES = 50;
const KEPT_FOR_ERRORS = 10;
const MAX_LINE = 2000;
const MAX_TEXT = 16000;
const MAX_ITEMS = 20;
const MAX_KEYS = 500;
const MORE_TIME = 20000;
// Cloudflare ends a request 30 seconds after its visitor left, whatever it still does.
const TIME_ALONE = 29000;
const LAST_MOMENT = 1000;
export const ANSWER_SECONDS = 100;
const requests = new AsyncLocalStorage();
/** The key of each request, by its log. Not in the log itself, which other modules hold. */
const keys = new WeakMap();
/** The key of the request that runs now. Only the Worker in front knows it too, so it marks what our own code answers. */
export const answerKey = () => keys.get(requests.getStore());
const newLog = request => ({ request, lines: [], count: 0, left: 0, asked: 0 });
// WebSockets and streams log outside of their request, and so do files while they load. The next request sends those lines.
let outside = newLog('Outside of a request');
let unsent = 0;
/** When the log last took an entry. */
let lastTaken = 0;
// What a request could not send, because Cloudflare let it send nothing any more. The next request sends it.
let postponed;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
// Astro logs only the text of an error, with its stack.
const asError = text => text && Object.assign(new Error(text.split('\n', 1)[0]), { name: '', stack: text });

/** The start of large objects and lists. Showing all of a price list can take longer than the answer itself, and then only MAX_LINE is kept. */
function startOf(values) {
  let room = MAX_KEYS;
  const copies = new Map();
  const copy = (value, depth) => {
    if (typeof value === 'string') return value.slice(0, 10000);
    if (depth > 3 || value === null || typeof value !== 'object' || types.isProxy(value)) return value;
    if (copies.has(value)) return copies.get(value);
    const isList = Array.isArray(value);
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== (isList ? Array : Object).prototype) return value;
    const result = isList ? new Array(value.length) : Object.create(prototype);
    copies.set(value, result);
    const keys = isList && value.length > MAX_ITEMS ? Array.from({ length: MAX_ITEMS }, (_, i) => String(i)) : Reflect.ownKeys(value);
    for (const key of keys) {
      if (room <= 0) break;
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (!property?.enumerable) continue;
      room--;
      if ('value' in property) property.value = copy(property.value, depth + 1);
      Object.defineProperty(result, key, property);
    }
    return result;
  };
  return values.slice(0, MAX_ITEMS).map(value => copy(value, 0));
}

const format = values => formatWithOptions({ depth: 3, maxArrayLength: MAX_ITEMS, maxStringLength: 10000, breakLength: 120 }, ...values);
const orElse = (work, other) => { try { return work(); } catch { return other; } };

/** A value can throw while it is shown. The rest of its line stays. */
function show(values) {
  return orElse(() => format(startOf(values)), undefined)
    ?? format(values.slice(0, MAX_ITEMS).map(value => typeof value === 'string' ? value.slice(0, 10000) : orElse(() => format(startOf([value])), '[could not be shown]')));
}

function findError(values) {
  // Without \s, which also matches line breaks: a long run of them would take seconds.
  const isStack = value => typeof value === 'string' && /\n[ \t]+at /.test(value.slice(0, 10000));
  return values.find(value => orElse(() => value instanceof Error, false)) ?? asError(values.find(isStack));
}

function note(level, values) {
  try {
    const log = requests.getStore() ?? outside;
    const isError = level === 'error';
    if (isError) {
      log.hasError = true;
      const error = findError(values);
      // What fails after an error, such as the answer about it, often hides why.
      log.first ??= error;
      log.error = error ?? log.error;
    }
    if (log.isOff) return;
    if (log.count >= (isError ? MAX_LINES : MAX_LINES - KEPT_FOR_ERRORS)) return void log.left++;
    log.count++;
    log.lines.push({ at: Date.now(), level, text: show(values).slice(0, 10000) });
    log.flush?.();
    if (log === outside && outsideEnv?._LOG) outsideTimer ??= setTimeout(sendOutside, 10000);
  } catch { /* A request that has ended. */ }
}

for (const level of ['debug', 'info', 'log', 'warn', 'error']) {
  const print = console[level];
  console[level] = (...values) => {
    note(level, values);
    print.apply(console, values);
  };
}
globalThis.addEventListener?.('unhandledrejection', ({ reason }) => note('error', ['Uncaught (in promise)', reason]));

const hiding = ${hideValues};

const places = "${PLACES}";
const findPlace = ${findPlace};
const locateIn = ${locate};
export const locate = text => typeof places === 'string' ? text : locateIn(text, places, findPlace);

/**
 * Cloudflare limits the requests to other servers that one request may cause. An app that expects some of them to fail
 * would show less without a word. Our own request to the log fails then too, so the lines leave in another way.
 */
const isLimit = error => /^Too many subrequests/.test(error?.message);
function noteLimit(log, calls) {
  if (log.isFull) return;
  log.isFull = true;
  const text = 'This request reached the limit for requests to other servers' + (calls ? ' after ' + calls + ' calls of fetch()' : '') + '. All later ones failed with "Too many subrequests", so data may be missing.'
    + ' Redirects, connections to databases and caches count too. Ask for several items at once, or spread the work over several requests.';
  requests.run(log, () => note('error', [text]));
}
/** Some apps give options that these have from a class or a prototype, which a copy would lose. */
const FETCH_OPTIONS = ['method', 'headers', 'body', 'redirect', 'cache', 'integrity', 'cf', 'encodeResponseBody'];
/** Lets a call of fetch() fail when its request ends, also while the app reads the answer. */
function untilEnd([input, init], { signal }) {
  if (init instanceof Request) [input, init] = [new Request(input, init)];
  const own = init?.signal === undefined ? input instanceof Request ? input.signal : undefined : init.signal;
  const options = { ...init, signal: own ? AbortSignal.any([own, signal]) : signal };
  for (const name of FETCH_OPTIONS) if (init && name in init) options[name] = init[name];
  return [input, options];
}
/** The bodies that came from other servers, and how long they are if that is known. An app can give their headers to another body, so those say nothing. */
const lengths = new WeakMap();
const ask = globalThis.fetch;
globalThis.fetch = async (...values) => {
  const log = requests.getStore();
  const calls = log ? log.asked++ : 0;
  try {
    if (!log?.ending) return await ask(...values);
    const response = await ask(...untilEnd(values, log.ending));
    const length = response.headers.get('content-length');
    if (response.body) lengths.set(response.body, length && !response.headers.has('content-encoding') ? BigInt(length) : undefined);
    return response;
  } catch (error) {
    if (log && isLimit(error)) noteLimit(log, calls);
    throw error;
  }
};

function shorten(text, length) {
  if (text.length <= length) return text;
  return length < 20 ? '' : text.slice(0, length - 6) + ' [cut]';
}

/** Takes the lines out of a log, ready to leave the Worker. */
function takeEntry(log, env, space = MAX_TEXT) {
  const hide = hiding(env);
  const lines = log.lines.splice(0);
  let room = space;
  // Errors first, so that other lines cannot take their room.
  for (const line of [...lines].sort((a, b) => (b.level === 'error') - (a.level === 'error'))) {
    line.text = shorten(hide(locate(line.text)), Math.min(MAX_LINE, room));
    room -= line.text.length;
  }
  const kept = lines.filter(({ text }) => text);
  const entry = { request: hide(log.request).slice(0, 200), status: log.status, lines: kept, left: log.left + lines.length - kept.length };
  log.left = 0;
  // In a server that goes on, a request can start a bot, whose lines count as those of this request for days.
  if (log.goesOn && log.isDone) log.count = 0;
  return entry;
}

async function post(entry, env) {
  const told = unsent;
  const kind = entry.lines.some(({ level }) => level === 'error') ? 'errors' : 'lines';
  const { status } = await env._LOG.fetch('https://log/' + kind, { method: 'POST', body: JSON.stringify({ ...entry, unsent: told }) });
  if (status !== 204) throw new Error('Not kept');
  unsent -= told;
  lastTaken = Date.now();
}

async function send(log, env) {
  // Until its end, a request that may send nothing more keeps its lines, because they can leave with its answer.
  if (!log.lines.length || log.isFull && !log.isDone) return;
  let entry;
  try {
    entry = takeEntry(log, env);
    if (!log.isFull) return await post(entry, env);
  } catch (error) {
    // What a request starts in a server that goes on, such as a bot, logs as a part of it for days.
    if (!isLimit(error)) return void (log.goesOn && entry ? keepForLater(entry) : unsent++);
    noteLimit(log);
    log.lines.unshift(...entry.lines);
    log.left += entry.left;
    if (!log.isDone) return;
    entry = takeEntry(log, env);
  }
  if (postponed) unsent++;
  else postponed = entry;
}

/** Gives the lines to the Worker in front of this one, which sends them. Only that one can set a key, and it takes the header out. */
function sendWithAnswer(response, log, env) {
  const key = keys.get(log);
  if (!key || response.webSocket) return response;
  // Escaped, a character can take nine, and headers have a limit.
  const value = orElse(() => key + ' ' + encodeURIComponent(JSON.stringify({ ...takeEntry(log, env, 6000), unsent: 0 })), '');
  if (!value) return response;
  const answer = new Response(response.body, response);
  answer.headers.set('x-flowstack-log', value);
  return answer;
}

// A server that goes on between requests logs there too. It has nobody else to send it.
const RETRY = 30000;
let outsideEnv;
let outsideTimer;
/** The lines of requests that have not left yet, and what lets those go at once that wait for more lines. */
const leaving = new Set();
const pauses = new Set();
const pauseForMore = ms => new Promise(resolve => {
  const go = () => { pauses.delete(go); resolve(); };
  pauses.add(go);
  wait(ms).then(go);
});
/**
 * For a server that ends: sends all lines of now, and waits until the log has them, for so many ms at most. Not those that come meanwhile, because a bot that logs again and again
 * would otherwise use up all of the time. Once the log has taken none for silentMs, nobody waits for it any more.
 */
export async function sendLastLines(ms, silentMs = ms) {
  const sent = [...leaving];
  for (const go of pauses) go();
  const from = Date.now();
  let isSent = false;
  const all = Promise.all(sent).then(sendOutside).then(() => { isSent = true; });
  for (let left = Math.min(ms, silentMs); !isSent && left > 0; left = Math.min(from + ms, Math.max(from, lastTaken) + silentMs) - Date.now()) await Promise.race([all, wait(left)]);
}
export function logOutside(env) {
  outsideEnv = env;
  outsideTimer = undefined;
}
/**
 * The app has used up its share of this minute, or nobody can reach the log. As in a request, up to MAX_LINES stay for another try, KEPT_FOR_ERRORS of them only for errors,
 * so that the reason is still there after hours of other lines. Of each kind, the oldest stay. The others are counted.
 */
function keepForLater(entry) {
  const lines = [...entry.lines, ...outside.lines].sort((a, b) => a.at - b.at);
  const errorsFirst = [...lines].sort((a, b) => (b.level === 'error') - (a.level === 'error'));
  const kept = new Set(errorsFirst.filter(({ level }, i) => i < (level === 'error' ? MAX_LINES : MAX_LINES - KEPT_FOR_ERRORS)));
  outside.lines = lines.filter(line => kept.has(line));
  outside.count = outside.lines.length;
  outside.left += entry.left + lines.length - outside.lines.length;
  // The log refuses an entry whose lines are all empty. A try without a line would never end the wait for it.
  if (!outside.lines.length) return;
  // Another entry that fails meanwhile must not put off the next try.
  if (outside.isWaiting) return;
  outside.isWaiting = true;
  clearTimeout(outsideTimer);
  outsideTimer = setTimeout(sendOutside, RETRY);
}
export async function sendOutside() {
  clearTimeout(outsideTimer);
  outsideTimer = undefined;
  if (!outsideEnv?._LOG || !outside.lines.length) return;
  const log = outside;
  outside = newLog(log.request);
  let entry;
  try {
    entry = takeEntry(log, outsideEnv);
    await post(entry, outsideEnv);
  } catch {
    if (entry) keepForLater(entry);
    else unsent++;
  }
}

/** The last error that the app logged during this request, and the first one. */
export const lastError = () => requests.getStore()?.error;
export const firstError = () => requests.getStore()?.first;

/** What stands for the request that runs now. It gets a status with its answer. */
export const currentRequest = () => requests.getStore();

/** For a function that loads the app, or a part of it. That can be in the first request, but before any code that its visitor reaches. */
export const whileLoading = load => async () => {
  const request = requests.getStore();
  if (request) request.isLoading = true;
  try { return await load(); } finally { if (request) request.isLoading = false; }
};

/** Like pipeTo(), which takes less time, but never ends for a page that HTMLRewriter changes. */
async function pass(body, writer, signal) {
  let reader;
  let size = 0;
  // Without a buffer of its own, the runtime gives 4 KB at a time. A stream that the app made in JavaScript mostly takes none.
  try { reader = body.getReader({ mode: 'byob' }); size = 65536; } catch { reader = body.getReader(); }
  // A stream that waits for its next part would not learn that its visitor left.
  signal.addEventListener('abort', () => { reader.cancel(signal.reason).catch(() => {}); });
  try {
    for (;;) {
      const { done, value } = await (size ? reader.read(new Uint8Array(size)) : reader.read());
      if (done) return await writer.close();
      await writer.write(value);
    }
  } catch (error) {
    // Either the body failed, or the visitor left.
    reader.cancel(error).catch(() => {});
    writer.abort(error).catch(() => {});
  }
}

/**
 * Tells when the visitor has the whole answer, or no longer wants it. Nothing else does, and the calls of a request must not fail
 * while it still sends a stream.
 */
function follow(response, { method, signal }) {
  // It can use its request for hours, and nothing here tells when it closes.
  if (response.webSocket) return { response, isSocket: true };
  if (!response.body || response.bodyUsed || response.body.locked || method === 'HEAD' || signal.aborted) return { response };
  const length = lengths.get(response.body);
  const { readable, writable } = length === undefined ? new IdentityTransformStream() : new FixedLengthStream(length);
  const sent = lengths.has(response.body) ? response.body.pipeTo(writable, { signal }).catch(() => {}) : pass(response.body, writable.getWriter(), signal);
  return { response: new Response(readable, response), sent };
}

/**
 * Cloudflare ends a request when its visitor has the answer or leaves, and Node does not: an order would be sent but never stored,
 * and a price that loads in the background would stay old.
 */
async function finishWork(log, { signal }, answered) {
  // Cloudflare also ends a request that waits only for others, such as for its turn in a queue of p-limit or ccxt. Nobody would give
  // its turn back then, and all later requests would wait for it. While a timer runs, it goes on. The limit is for requests that really hang.
  const timer = setTimeout(() => log.isDone || log.onSlow?.(ANSWER_SECONDS), ANSWER_SECONDS * 1000);
  const left = new Promise(resolve => signal.addEventListener('abort', resolve));
  const { sent, isSocket } = await Promise.race([answered.catch(() => ({})), left.then(() => ({}))]);
  if (isSocket) {
    clearTimeout(timer);
    return wait(MORE_TIME);
  }
  await Promise.race([sent, left]);
  // What the app gave to waitUntil() has all the time that Cloudflare allows.
  const finished = answered.catch(() => {}).then(() => wait(MORE_TIME - LAST_MOMENT)).then(async () => { while (log.works.size) await Promise.race(log.works); });
  await Promise.race([finished, wait(TIME_ALONE - LAST_MOMENT)]);
  // What still waits for a server when Cloudflare ends the request never settles, and other requests can wait for the same promise,
  // such as that of a price which loads in the background. So it fails now, as after a broken connection.
  log.ending.abort(new TypeError('fetch failed: the server had not answered in full when the time for this request was over.'));
  await wait(LAST_MOMENT);
  clearTimeout(timer);
}

/** Tells the runtime of an app's own server of each request, before anything answers it. */
let noteRequest;
export const noteEachRequest = note => { noteRequest = note; };

/** Whether the deploy API keeps the server on with this. See stay-on.ts, which this file cannot import: apps have a copy of it. Only an app with stay-on gets the question, so for all others it is a visitor's request. */
let staysOn = false;
export const expectQuestions = () => { staysOn = true; };
export const isQuestion = ({ method, headers }, { pathname }) => staysOn && method === 'GET' && pathname === '${PROBE}' && headers.get('user-agent') === 'flowstack-stay-on/1.0';

/** Runs answer(), and keeps what is logged meanwhile and afterwards. The path is logged, but no query, header or body. */
export function withLog(request, { pathname }, env, ctx, answer) {
  noteRequest?.(request);
  const isJob = request.headers.get('user-agent') === 'flowstack-cron/1.0';
  const isKept = isQuestion(request, { pathname });
  const log = newLog(isKept ? 'Keeping the server on' : request.method + ' ' + pathname + (isJob ? ' (scheduled job)' : ''));
  // The app gets a request without it: see withVisitor() in route-table.ts.
  keys.set(log, request.cf?.flowstackLog);
  if (!env?._LOG) return requests.run(Object.assign(log, { isOff: true }), answer);
  const waitUntil = ctx.waitUntil.bind(ctx);
  // An app's own server is one lasting process with a state, which no visitor ends, so its work needs neither more time nor an end.
  log.goesOn = Boolean(ctx.state);
  if (!log.goesOn) log.ending = new AbortController();
  log.works = new Set();
  let finish;
  const finished = new Promise(resolve => { finish = resolve; });
  // Not yet when the calls fail, because the app logs that only then.
  const ending = new Promise(resolve => log.ending?.signal.addEventListener('abort', () => setTimeout(resolve, LAST_MOMENT / 4)));
  let isWaiting = false;
  let pause = 1000;
  // One entry a request, unless it takes long or goes on after its answer.
  log.flush = () => {
    if (isWaiting) return;
    const after = pause;
    const sent = Promise.race([Promise.race([finished, wait(10000)]).then(() => pauseForMore(after)), ending]).then(() => { isWaiting = false; return send(log, env); });
    // Elsewhere, Cloudflare can end a request before its lines have left, and nothing would take them out again.
    if (log.goesOn) leaving.add(sent);
    waitUntil(sent.finally(() => leaving.delete(sent)));
    isWaiting = true;
    pause = 10000;
  };
  const answered = requests.run(log, async () => {
    try {
      // Work after the answer fails without a trace otherwise.
      const later = work => {
        const watched = Promise.resolve(work).catch(error => { console.error(error); throw error; });
        const settled = watched.then(() => {}, () => {}).then(() => { log.works.delete(settled); });
        log.works.add(settled);
        waitUntil(watched);
      };
      Object.defineProperty(ctx, 'waitUntil', { value: later, configurable: true, writable: true });
      if (outside.lines.length && !outside.isWaiting) {
        waitUntil(outsideEnv ? sendOutside() : send(outside, env));
        outside = newLog(outside.request);
      }
      if (postponed) {
        waitUntil(post(postponed, env).catch(() => { unsent++; }));
        postponed = undefined;
      }
    } catch { /* The app's own answer matters more. */ }
    try {
      const response = await answer();
      log.status = response.status;
      if (response.status >= 500 && !log.hasError) note('error', [log.request + ' answered with HTTP ' + response.status + ', and logged no error.']);
      const logged = log.isFull ? sendWithAnswer(response, log, env) : response;
      return log.ending ? follow(logged, request) : { response: logged };
    } finally {
      log.isDone = true;
      finish();
      try { if (log.lines.length) log.flush(); } catch { /* The app's own answer matters more. */ }
    }
  });
  if (log.ending) waitUntil(finishWork(log, request, answered));
  return answered.then(({ response }) => response);
}
`;
