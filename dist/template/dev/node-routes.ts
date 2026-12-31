// Routes written as (req, res) for Node, Vercel or Express: how to recognize one, and the code that runs it.
// `flowstack init` copies this file into apps. Keep it free of imports.

/** Without this, the runtime compresses once more what the app has already compressed. */
export const AS_ENCODED = `const asEncoded = response => response.headers.has('content-encoding')
  ? new Response(response.body, { status: response.status, statusText: response.statusText, headers: response.headers, encodeBody: 'manual' }) : response;
`;

/** Express apps stop a stream with req.on('close'), which Cloudflare's server never calls. Node ends the request like this, too. */
export const END_REQUEST = `const endRequest = (req, res, signal) => {
  const leave = () => req.destroy();
  signal?.addEventListener('abort', leave);
  // The signal can live longer than the request, and would keep all that the request knows.
  res.once('close', () => { signal?.removeEventListener('abort', leave); if (res.writableFinished) req.resume(); else req.destroy(); });
};
`;

/**
 * Runs such a route on the HTTP server that is part of Cloudflare's runtime, and adds what Vercel adds to req and res.
 * A new server for each request takes far less than a millisecond, and keeps requests apart.
 */
export const NODE_ROUTES = `import { createServer } from 'node:http';
import { parse as parseForm } from 'node:querystring';
import { httpServerHandler } from 'cloudflare:node';
${AS_ENCODED}${END_REQUEST}const bodyReaders = {
  __proto__: null,
  'application/json': bytes => bytes.length ? JSON.parse(bytes) : {},
  'application/x-www-form-urlencoded': bytes => parseForm(String(bytes)),
  'application/octet-stream': bytes => bytes,
  'text/plain': String,
};
function parseCookies(header = '') {
  const cookies = {};
  for (const [, name, quoted, plain] of header.matchAll(/([^=;\\s]+)\\s*=\\s*(?:"([^"]*)"|([^;]*))/g)) {
    const value = quoted ?? plain.trim();
    if (Object.hasOwn(cookies, name)) continue;
    try { cookies[name] = decodeURIComponent(value); } catch { cookies[name] = value; }
  }
  return cookies;
}
function addHelpers(req, res, params, readBody) {
  const { searchParams } = new URL(req.url, 'http://localhost');
  const query = [...new Set(searchParams.keys())].map(name => [name, searchParams.getAll(name)]);
  req.query = { ...Object.fromEntries(query.map(([name, values]) => [name, values.length > 1 ? values : values[0]])), ...params };
  req.cookies = parseCookies(req.headers.cookie);
  // Read only when it is used, because a route may catch the error of invalid JSON.
  const setBody = value => Object.defineProperty(req, 'body', { value, configurable: true, enumerable: true, writable: true }).body;
  Object.defineProperty(req, 'body', { get: () => setBody(readBody()), set: setBody, configurable: true, enumerable: true });
  const defaultType = type => { if (!res.getHeader('content-type')) res.setHeader('content-type', type); };
  res.status = code => { res.statusCode = code; return res; };
  res.json = value => { defaultType('application/json; charset=utf-8'); return res.send(JSON.stringify(value)); };
  res.send = body => {
    if (Buffer.isBuffer(body)) defaultType('application/octet-stream');
    else if (body !== null && ['object', 'number', 'boolean'].includes(typeof body)) return res.json(body);
    else if (typeof body === 'string') {
      defaultType('text/html');
      const type = String(res.getHeader('content-type'));
      if (!/;\\s*charset=/i.test(type)) res.setHeader('content-type', type + '; charset=utf-8');
    }
    res.end(body);
    return res;
  };
  res.redirect = (status, url) => {
    if (url === undefined) [status, url] = [307, status];
    if (typeof url !== 'string') throw new TypeError('res.redirect() needs an address, as in res.redirect("/login") or res.redirect(302, "/login").');
    res.writeHead(status, { Location: url }).end();
    return res;
  };
}
const nodeRoute = (load, isExpress = false) => async (request, env, ctx) => {
  const { default: handler } = await load();
  // What a function of the app made can also be a server of its own.
  if (typeof handler?.fetch === 'function') return handler.fetch(request, env, ctx);
  const type = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  const readBody = isExpress ? undefined : bodyReaders[type];
  const bytes = readBody && Buffer.from(await request.arrayBuffer());
  const { promise: ended, resolve: end, reject: fail } = Promise.withResolvers();
  let timer;
  const server = createServer((req, res) => {
    endRequest(req, res, request.signal);
    const run = async () => {
      if (!isExpress) addHelpers(req, res, request.params, () => readBody?.(bytes));
      const result = await handler(req, res);
      if (result instanceof Response && !res.headersSent) return end(result);
      // It may still answer later, from a callback.
      if (!res.writableEnded) timer = setTimeout(fail, 30_000, new Error('The route ended 30 seconds ago without an answer. Every path through it must call res.json(), res.send() or res.end().'));
    };
    // Work after the answer, such as a log entry, may finish.
    ctx.waitUntil(run().catch(error => {
      if (!res.headersSent) return fail(error);
      // The visitor already has the first answer, or its beginning.
      console.error(error);
      if (!res.writableEnded) res.destroy(error);
    }));
  });
  try {
    // The body is given again, so that the route can also read req as a stream.
    const answer = httpServerHandler(server).fetch(bytes && request.body ? new Request(request, { body: bytes }) : request, env, ctx);
    return await Promise.race([answer.then(asEncoded), ended]);
  } finally {
    clearTimeout(timer);
    server.close();
  }
};
`;

/** Runs the exports GET, POST and so on of one file. */
export const METHOD_ROUTES = `const byMethod = handlers => (request, env, ctx) => {
  const handler = handlers[request.method] ?? (request.method === 'HEAD' ? handlers.GET : undefined);
  return handler ? handler(request, env, ctx) : new Response(null, { status: 405, headers: { allow: Object.keys(handlers).join(', ') } });
};
`;

const escapeName = (name: string) => name.replace(/[$.]/g, '\\$&');

/** How `blankTexts` starts a text that is an address of the app itself, such as "/api". */
export const OWN_ADDRESS = 'own_address_';

/**
 * Code whose strings, templates, comments and regular expressions have no brackets or line breaks, so that brackets can be matched.
 * The code in a template stays code: `a${b}` becomes "a" + (b) + "".
 * esbuild writes a division with spaces around it, which tells it from a regular expression.
 * No repetition here may contain another one that matches the same text: a bundle has megabytes.
 */
export function blankTexts(code: string, keepsPlaces = false): string {
  const next = /\/\/.*|\/\*[^]*?\*\/|"[^"\\\n]*(?:\\.[^"\\\n]*)*"|'[^'\\\n]*(?:\\.[^'\\\n]*)*'|\/(?![*/ =])(?:[^\\/\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/|[`{}]/g;
  const template = /[^`\\$]*(?:(?:\\[^]?|\$(?!\{))[^`\\$]*)*(?:`|\$\{|$)/y;
  const blank = (text: string) => keepsPlaces ? text.replace(/[^\n]/g, ' ') : text.replace(/\W/g, '_');
  const blankText = (text: string) => `"${/^\.{0,2}\/(?!\/)\S*$/.test(text) ? OWN_ADDRESS : ''}${blank(text)}"`;
  let result = '';
  let position = 0;
  // For each template around the current place, how many brackets are open in its code.
  const open: number[] = [];
  for (let match = next.exec(code); match; match = next.exec(code)) {
    const [token] = match;
    result += code.slice(position, match.index);
    position = next.lastIndex;
    const isEnd = token === '}' && open.at(-1) === 0;
    if (token === '`' || isEnd) {
      template.lastIndex = position;
      const text = template.exec(code)![0];
      const hasCode = text.endsWith('${');
      position = next.lastIndex = template.lastIndex;
      if (isEnd) open.pop();
      if (hasCode) open.push(0);
      if (keepsPlaces) result += `${isEnd ? ')' : ' '}${blank(text.slice(0, hasCode ? -1 : undefined))}${hasCode ? '(' : ''}`;
      else result += `${isEnd ? ') + ' : ''}${blankText(text.slice(0, hasCode ? -2 : -1))}${hasCode ? ' + (' : ''}`;
      continue;
    }
    if (open.length && token === '{') open[open.length - 1]!++;
    if (open.length && token === '}') open[open.length - 1]!--;
    result += /^[{}]$/.test(token) ? token : keepsPlaces ? blank(token) : /^["']/.test(token) ? blankText(token.slice(1, -1)) : blank(token);
  }
  return result + code.slice(position);
}

export interface FunctionCode { parameters: string[]; body: string }

/** Takes a function's code apart, or gives undefined when the code is something else. */
export function parseFunction(code: string): FunctionCode | undefined {
  const start = code.match(/^(?:async )?(?:function\*? ?[\w$]*)?(?=\()/)?.[0].length;
  if (start === undefined) return undefined;
  const parameters = [''];
  let depth = 0;
  let end = start;
  for (; end < code.length; end++) {
    const character = code[end]!;
    if ('([{'.includes(character) && depth++ === 0) continue;
    if (')]}'.includes(character) && --depth === 0) break;
    if (character === ',' && depth === 1) parameters.push('');
    else parameters[parameters.length - 1] += character;
  }
  const rest = code.slice(end + 1);
  if (!/^ (?:=>|\{)/.test(rest)) return undefined;
  // esbuild indents a function's code, so the first bracket at the start of a line closes the function.
  const [line] = rest.split('\n', 1);
  return {
    parameters: parameters.map(text => text.trim().match(/^(?:[A-Za-z_$][\w$]*|\{[^]*\})/)?.[0] ?? ''),
    body: /[([{]$/.test(line!) ? rest.slice(0, rest.search(/\n[)\]}]/)) : line!,
  };
}

/** The packages in the bundle that make a (req, res) function. */
export interface NodePackages { express: boolean; proxy: boolean }
/** Where names are looked up: a whole bundle, or the code of one CommonJS file in it. */
interface Scope { bundle: string; code: string; has: NodePackages }
export interface Value {
  code: string; scope: Scope;
  /** Found through a second file, as in `module.exports = require('./other')`. */
  isPassedOn?: boolean;
}
export const wholeBundle = (bundle: string, has: NodePackages): Scope => ({ bundle, code: bundle, has });

function findExports({ bundle, has }: Scope, file?: string): Value | undefined {
  const code = file && bundle.split(`var ${file} = __commonJS(`)[1]?.split('\n});', 1)[0];
  // esbuild indents such a file's code by 4, and writes module2 if an ES module in the bundle also uses the name module.
  return code ? findValue({ bundle, code: code.replace(/^ {4}/gm, '').replace(/(?<![\w$.])module\d+(?=\.exports\b)/g, 'module'), has }, 'module.exports') : undefined;
}

const isReassigned = ({ code }: Scope, name: string) => [...code.matchAll(new RegExp(`(?<![\\w$.])${escapeName(name)} = `, 'g'))].length > (code.includes(`function ${name}(`) ? 0 : 1);

/** What a name stands for, as code that starts with the value. Follows other names and CommonJS files. */
export function findValue(scope: Scope, name: string): Value | undefined {
  // "import_a.default" comes from "var import_a = __toESM(require_a())".
  if (name.endsWith('.default')) return findExports(scope, scope.bundle.match(new RegExp(`var ${escapeName(name.slice(0, -8))} = __toESM\\(([\\w$]+)\\(`))?.[1]);
  // A file can set module.exports anywhere, but other names count only outside of functions.
  const start = `(?:^|\\n)${name === 'module.exports' ? ' *' : ''}`;
  const code = scope.code.match(new RegExp(`${start}((?:async )?function\\*? ${escapeName(name)}\\([^]*)`))?.[1]
    ?? scope.code.match(new RegExp(`${start}(?:(?:var|let|const) )?${escapeName(name)} = ([^]*)`))?.[1];
  if (!code || isReassigned(scope, name)) return undefined;
  const [, reference, call] = code.match(/^([\w$]+)(\(\))?;/) ?? [];
  if (reference && !call) return reference === name ? undefined : findValue(scope, reference);
  const passedOn = reference ? findExports(scope, reference) : undefined;
  return passedOn ? { ...passedOn, isPassedOn: true } : { code, scope };
}

/** The calls in some code that pass a variable on, and at which position. */
function* findCallsWith(code: string, name: string): Generator<[callee: string, position: number]> {
  for (const { index } of code.matchAll(new RegExp(`(?<=[(,]\\s*)${escapeName(name)}(?=\\s*[,)])`, 'g'))) {
    let depth = 0;
    let position = 0;
    let start = index - 1;
    for (; start >= 0; start--) {
      if (')]}'.includes(code[start]!)) depth++;
      else if ('([{'.includes(code[start]!) && depth-- === 0) break;
      else if (code[start] === ',' && depth === 0) position++;
    }
    const callee = code.slice(0, Math.max(start, 0)).match(/([\w$.]+)\)?$/)?.[1];
    if (code[start] === '(' && callee) yield [callee, position];
  }
}

/** The name alone could also belong to a function of the app. */
const isExpress = (value?: Value) => value?.scope.has.express === true && /^(?:\(0, (?:import_)?express\w*\.default\)|express\d*|require_express\d*\(\))\(\)/.test(value.code);
/** What the package http-proxy-middleware makes is such a function too, but its own code does not show it. */
const isProxy = (value?: Value) => value?.scope.has.proxy === true && /^(?:\(0, )?(?:(?:[\w$]+(?:\(\))?|\(init_\w+\(\), __toCommonJS\([\w$]+\)\))\.)?(?:c|legacyC)reateProxyMiddleware\d*\)?\(/.test(value.code);
const isMadeForNode = (value?: Value) => isExpress(value) || isProxy(value);
/** Whether a parameter has the usual name of Node's response. */
export const isNamedResponse = (name: string) => /^_?res(?:p|ponse)?\d*$/.test(name);

/** What only works with Node's response. A deploy has always refused a route that does this itself. */
const callsResponse = (code: string, name: string) =>
  new RegExp(`(?<![\\w$.])${escapeName(name)}\\s*\\.\\s*(?:(?:status|send|setHeader|writeHead|end|redirect)\\(|json\\((?!\\))|statusCode = )`).test(code);
export const usesResponse = (code: string, name: string) =>
  callsResponse(code, name) || new RegExp(`\\.pipe\\(${escapeName(name)}\\)|\\.emit\\("request", [\\w$]+, ${escapeName(name)}\\)`).test(code);

/** Whether some code gives a parameter another value. */
const isAssigned = (code: string, name: string) =>
  new RegExp(`(?<![\\w$.])${escapeName(name)}(?: (?:\\|\\||&&|\\?\\?)?= |\\b[^;=()]*[\\]}] = )`).test(code);

/** The index of the bracket that closes the one at `start`, or the end of the code. */
export function findClosing(code: string, start: number): number {
  let depth = 0;
  for (let i = start; i < code.length; i++) {
    if ('([{'.includes(code[i]!)) depth++;
    else if (')]}'.includes(code[i]!) && --depth === 0) return i;
  }
  return code.length;
}

/** The expression at the start of some code, or undefined if its end is missing. */
function takeExpression(code: string, ends = ';,)]}'): string | undefined {
  for (let i = 0; i < code.length; i++) {
    if ('([{'.includes(code[i]!)) i = findClosing(code, i);
    else if (ends.includes(code[i]!)) return code.slice(0, i).trim();
    if (i >= code.length) return undefined;
  }
  return code.trim();
}

/** Everything that a function can return, without the functions inside it. */
function findReturns({ body }: FunctionCode): (string | undefined)[] {
  if (/^ => (?!\{)/.test(body)) return [takeExpression(body.slice(4))];
  let own = '';
  let position = body.indexOf('{') + 1;
  for (const { index, 0: text } of body.matchAll(/=> \{|\bfunction\*? ?[\w$]*\(/g)) {
    if (index < position) continue;
    const bracket = text.endsWith('{') ? index + text.length - 1 : body.indexOf('{', findClosing(body, index + text.length - 1));
    if (bracket < 0) break;
    own += body.slice(position, bracket);
    position = findClosing(body, bracket) + 1;
  }
  own += body.slice(position);
  return [...own.matchAll(/(?<![\w$.])return(?![\w$])/g)].map(({ index }) => takeExpression(own.slice(index + 6), ';)]}'));
}

/** An expression with nothing between its brackets. */
function outline(expression: string): string {
  let result = '';
  for (let i = 0; i < expression.length; i++) {
    result += expression[i];
    if ('([{'.includes(expression[i]!)) result += expression[i = findClosing(expression, i)] ?? '';
  }
  return result;
}

/** A function that gets res, and for a wrapper's inner function, the handler that the wrapper got. */
interface Receiver { scope: Scope; code: FunctionCode; position: number; handlers?: Map<string, Value | undefined> }

const findCalled = ({ scope, handlers }: Receiver, name: string) => handlers?.has(name) ? handlers.get(name) : findValue(scope, name);

/** Two files can have functions of the same name, and one function can get res at two positions. */
const isFirstVisit = (visited: Set<string>, name: string, { scope, code, position }: Receiver) =>
  visited.size < visited.add([name, position, scope.code.length, code.body].join(' ')).size;

/** Whether a function, or one that it passes res on to, answers through res. */
function answersThrough(receiver: Receiver, visited = new Set<string>()): boolean {
  const { code: { parameters, body }, position } = receiver;
  const name = parameters[position];
  if (!name || name.startsWith('{')) return false;
  return usesResponse(body, name) || [...findCallsWith(body, name)].some(([callee, index]) => {
    const value = findCalled(receiver, callee);
    const code = value && parseFunction(value.code);
    if (!code) return isMadeForNode(value);
    const next = { scope: value.scope, code, position: index };
    return isFirstVisit(visited, callee, next) && answersThrough(next, visited);
  });
}

/** Whether a function might return a Response. Only then can a route work without res. */
function mayRespond(receiver: Receiver, visited = new Set<string>()): boolean {
  const name = receiver.code.parameters[receiver.position];
  const res = name && !name.startsWith('{') && !isAssigned(receiver.code.body, name) ? escapeName(name) : '(?!)';
  return findReturns(receiver.code).some(expression => {
    if (expression === undefined) return true;
    const shape = outline(expression);
    if (/^(?:void [\w$.() ]*|null|undefined|true|false|\d+|"\w*"(?: \+ \(\) \+ "\w*")*|)$/.test(shape)) return false;
    if (new RegExp(`^(?:await )?${res}(?:\\.(?:status|json|send|end|redirect|setHeader|writeHead|write)\\(\\))*$`).test(shape)) return false;
    if (new RegExp(`^[^?|&,]*\\.pipe\\(${res}\\)$`).test(expression)) return false;
    const callee = /^(?:await )?(?:[\w$.]+|\(\))\(\)$/.test(shape) && expression.match(/^(?:await )?(?:\(0, )?([\w$.]+)/)?.[1];
    if (!callee) return true;
    const value = findCalled(receiver, callee);
    const code = value && parseFunction(value.code);
    if (!code) return !isMadeForNode(value);
    const position = name ? [...findCallsWith(expression, name)].find(([called]) => called === callee)?.[1] : undefined;
    const next = { scope: value.scope, code, position: position ?? -1 };
    return isFirstVisit(visited, callee, next) && mayRespond(next, visited);
  });
}

/** The inner function of a wrapper, for a default export such as `allowCors(handler)`. */
function findWrapped({ code, scope }: Value): Receiver | undefined {
  const call = takeExpression(code);
  const name = call?.match(/^(?:\(0, )?([\w$.]+)\)?\(/)?.[1];
  const wrapper = name && /^(?:[\w$.]+|\(\))\(\)$/.test(outline(call!)) ? findValue(scope, name) : undefined;
  const outer = wrapper && parseFunction(wrapper.code);
  const returns = outer ? findReturns(outer) : [];
  // An arrow function without a block has its whole code after the arrow.
  const inner = outer && (parseFunction(outer.body.match(/^ => ([^]*)/)?.[1] ?? '') ?? (returns.length === 1 ? parseFunction(outer.body.match(/\n  return ([^]*)/)?.[1] ?? '') : undefined));
  if (!inner) return undefined;
  const handlers = new Map<string, Value | undefined>();
  let rest = call!.slice(outline(call!).startsWith('(') ? call!.indexOf(')') + 2 : name!.length + 1);
  for (const parameter of outer.parameters) {
    const argument = takeExpression(rest) ?? '';
    rest = rest.slice(rest.indexOf(argument) + argument.length + 1);
    if (parameter) handlers.set(parameter, isAssigned(outer.body, parameter) ? undefined : parseFunction(argument) ? { code: argument, scope } : /^[\w$.]+$/.test(argument) ? findValue(scope, argument) : undefined);
  }
  return { scope: wrapper!.scope, code: inner, position: 1, handlers };
}

/**
 * How a route must run, given its default export: as (req, res), as an Express app, or like any other route.
 * It counts as (req, res) only if it could never work otherwise: a deploy refused it, or it cannot return a Response.
 */
export function findStyle(route: Value): 'node' | 'express' | 'unclear' | undefined {
  if (isExpress(route)) return 'express';
  if (isProxy(route)) return 'node';
  const code = parseFunction(route.code);
  const receiver = code ? { scope: route.scope, code, position: 1 } : findWrapped(route);
  const name = receiver?.code.parameters[1];
  if (!receiver || !name) return undefined;
  if (code && !route.isPassedOn && !name.startsWith('{') && callsResponse(code.body, name)) return 'node';
  if (!mayRespond(receiver)) return answersThrough(receiver) ? 'node' : undefined;
  // Following every env of a route through its helpers would take long, and says nothing.
  return isNamedResponse(name) && answersThrough(receiver) ? 'unclear' : undefined;
}
