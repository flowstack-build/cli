import { build, type BuildFailure, type BuildOptions, type BuildResult, type Metafile, type Plugin } from 'esbuild-wasm';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire, isBuiltin } from 'node:module';
import path from 'node:path';

// What the code of an app and its packages expect from Node, and Cloudflare's runtime does differently.
// `flowstack init` copies this file into apps. Keep it free of dependencies other than Node built-ins and esbuild-wasm.

/**
 * Runs before any code of the app. Each version of an app has caches of its own: their names contain a random key.
 * `own` names a symbol for the cache in which our own code in a server keeps things.
 * `load` is Cloudflare's own fetch, for requests that must stay as they are.
 */
const globals = (keepsCaches: boolean, own?: string) => `
import { AsyncLocalStorage } from 'node:async_hooks';
const plain = globalThis.fetch;
let isStopped = false;
/** The calls and connections of which something has left. */
const sent = new WeakSet();
export const noteSent = way => { sent.add(way); };
/** For an object of node:net that connects once more. */
export const forgetSent = way => { sent.delete(way); };
/** For a server that Cloudflare has replaced: from now on, nothing leaves, whoever sends it. Calls that are on their way go on. */
export const stopSending = () => { isStopped = true; };
/**
 * Each way out asks here before it sends, and gives the call or connection. Returns why nothing may leave any more, or undefined. An app that hears that nothing was sent sends its
 * order again, so this must never say it of a call or connection of which something has left. Nobody here knows whether a new one is a second try, such as of axios-retry, so it speaks only of this one.
 */
export const findRefusal = way => isStopped ? new Error('Cloudflare has replaced this server, and the new one goes on. ' + (sent.has(way)
  ? 'Something of this call or connection was sent before, and only the rest was not, such as a redirect or more data. After an order, first ask the exchange what became of it.'
  : 'This try was not sent. If your code or a package tried it before, that one can have arrived: then first ask the exchange what became of it.')) : undefined;
/** Only after a moment, because many packages try again at once. A server with such a loop would do nothing else, and never end. */
export const failLate = error => new Promise((_, reject) => setTimeout(reject, 100, error));
/** The call that goes on with a redirect. Packages such as axios follow one themselves, with a new request. */
const calls = new AsyncLocalStorage();
/** Runs what a package does with an answer. */
export const withAnswer = (isRedirect, work) => {
  const call = {};
  noteSent(call);
  return calls.run(isRedirect ? call : undefined, work);
};
const currentCall = () => calls.getStore() ?? {};
function send(call, ...values) {
  const refusal = findRefusal(call);
  if (refusal) return failLate(refusal);
  noteSent(call);
  return plain(...values);
}
/** What all calls end up in: fetch(), node:http, and the handshake of the package ws. */
export const load = (...values) => send(currentCall(), ...values);
const all = globalThis.caches;
const own = name => {
  const ask = method => async (...values) => (await all.open(${JSON.stringify(`${randomUUID()} `)} + name))[method](...values);
  return { match: ask('match'), put: ask('put'), delete: ask('delete') };
};
const empty = { match: async () => undefined, put: async () => {}, delete: async () => false };
const caches = ${keepsCaches ? "{ default: own('default'), open: async name => own('named ' + name) }" : '{ default: empty, open: async () => empty }'};
${own ? `globalThis[Symbol.for(${JSON.stringify(own)})] = own('server');\n` : ''}Object.defineProperty(globalThis, 'caches', { value: caches, configurable: true, writable: true });

const isCacheOption = ([name]) => name.startsWith('cache');
function findLifetime({ cacheTtl, cacheTtlByStatus = {} }, status) {
  const isMatch = ([range]) => { const [first, last = first] = range.split('-'); return status >= first && status <= last; };
  return Object.entries(cacheTtlByStatus).find(isMatch)?.[1] ?? cacheTtl;
}
/**
 * Keeps an answer for as long as the options in cf say, or without a time, for as long as the source says.
 * Only a request with the same headers gets it, because one of them can say whose data this is.
 */
async function loadOnce(address, headers, options, ask) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([...headers])));
  const answers = own('fetch ' + btoa(String.fromCharCode(...new Uint8Array(digest))));
  const kept = await answers.match(address).catch(() => undefined);
  if (kept) {
    const answer = new Response(kept.body, kept);
    const lifetime = answer.headers.get('x-flowstack-lifetime');
    answer.headers.delete('x-flowstack-lifetime');
    if (lifetime) answer.headers.set('cache-control', lifetime);
    else if (lifetime === '') answer.headers.delete('cache-control');
    return answer;
  }
  const response = await ask();
  const seconds = findLifetime(options, response.status);
  if (seconds <= 0) return response;
  const copy = new Response(response.clone().body, response);
  if (seconds) {
    copy.headers.set('x-flowstack-lifetime', copy.headers.get('cache-control') ?? '');
    copy.headers.set('cache-control', 'max-age=' + seconds);
  }
  // The cache refuses some answers, such as those with a cookie.
  await answers.put(address, copy).catch(() => {});
  return response;
}
const REDIRECTS = [301, 302, 303, 307, 308];
const MAX_REDIRECTS = 20;
/** Headers that say something about a body, or that only the first server may see, as in Node. */
const OF_BODY = ['content-encoding', 'content-language', 'content-length', 'content-location', 'content-type'];
const OF_ORIGIN = ['authorization', 'cookie', 'host', 'proxy-authorization'];
/** Such a body can be read only once: a stream of the web or of Node, or an async generator. */
const isStreamed = body => body instanceof ReadableStream || typeof body?.[Symbol.asyncIterator] === 'function';
/** The classes at the start, because an app can replace the global ones. */
const KINDS = [ArrayBuffer, Blob, FormData, URLSearchParams];
/** Node sends any other object as text. Cloudflare sends the items of a list one after the other, which it cannot always do again. */
const isText = body => typeof body === 'object' && body !== null && !isStreamed(body) && !ArrayBuffer.isView(body) && !KINDS.some(Kind => body instanceof Kind);
/** The requests whose body is a stream, which cannot be sent again, so nothing keeps it in memory. A request itself does not tell. */
const streamed = new WeakSet();
globalThis.Request = new Proxy(Request, {
  construct(target, values, newTarget) {
    const body = values[1]?.body;
    if (isText(body)) values[1] = Object.create(values[1], { body: { value: String(body) } });
    const request = Reflect.construct(target, values, newTarget);
    if (body == null ? streamed.has(values[0]) || streamed.has(values[1]) : isStreamed(body)) streamed.add(request);
    return request;
  },
});
/** A copy of an answer forgets how the original came. */
const markRedirected = response => Object.defineProperties(response, {
  redirected: { value: true, configurable: true },
  clone: { configurable: true, writable: true, value: () => markRedirected(Response.prototype.clone.call(response)) },
});
/**
 * Follows redirects in our own code, as the fetch standard says, so that each answer comes from the server.
 * https://fetch.spec.whatwg.org/#http-redirect-fetch
 */
async function follow(input, options) {
  if (isText(options.body)) options.body = String(options.body);
  const request = input instanceof Request ? input : undefined;
  const mode = options.redirect ?? request?.redirect ?? 'follow';
  if (mode !== 'follow' && mode !== 'error') return load(input, options);
  const headers = options.headers;
  let url = request?.url ?? String(input);
  let method = options.method ?? request?.method ?? 'GET';
  const sendsRequest = request?.body && options.body === undefined;
  let isStream = sendsRequest ? streamed.has(request) : isStreamed(options.body);
  // A copy of the body for redirects that ask for it again. By then, the app may have changed the object that it gave.
  let copy;
  if (mode === 'follow' && !isStream) copy = sendsRequest ? request.clone() : options.body == null ? undefined : new Response(options.body);
  // Cloudflare does not know the value "error".
  options.redirect = 'manual';
  const call = currentCall();
  for (let count = 0; ; count++) {
    const response = await send(call, input, options);
    if (!REDIRECTS.includes(response.status) || !response.headers.has('location')) {
      copy?.body.cancel().catch(() => {});
      return count ? markRedirected(response) : response;
    }
    // Cloudflare lets only a few requests wait for their answers to be read.
    response.body?.cancel().catch(() => {});
    if (mode === 'error') throw new TypeError('fetch failed: unexpected redirect');
    if (count === MAX_REDIRECTS) throw new TypeError('fetch failed: redirect count exceeded');
    const from = new URL(url);
    const to = URL.parse(response.headers.get('location'), from);
    if (!to || !/^https?:$/.test(to.protocol) || to.username || to.password) throw new TypeError('fetch failed: invalid redirect');
    if (response.status !== 303 && isStream) throw new TypeError('fetch failed: a redirect asks for the body again, which was a stream');
    if (to.origin !== from.origin) for (const name of OF_ORIGIN) headers.delete(name);
    const isPost = method.toUpperCase() === 'POST';
    if (response.status === 303 ? !/^(GET|HEAD)$/i.test(method) : response.status < 303 && isPost) {
      method = 'GET';
      options.body = undefined;
      isStream = false;
      copy?.body.cancel().catch(() => {});
      copy = undefined;
      for (const name of OF_BODY) headers.delete(name);
    }
    if (copy) {
      options.body = await copy.arrayBuffer();
      // Bytes do not name their type, as a form does. The headers of a Request already say it.
      const type = !sendsRequest && copy.headers.get('content-type');
      if (type && !headers.has('content-type')) headers.set('content-type', type);
      copy = undefined;
    }
    input = url = to.href;
    options.method = method;
    if (request) {
      // null switches off the signal of the request.
      if (options.signal === undefined) options.signal = request.signal;
      options.cf ??= request.cf;
    }
  }
}
globalThis.fetch = async (input, init) => {
  // A proxy often passes a whole request as the options, which cannot be spread.
  if (init instanceof Request) [input, init] = [new Request(input, init)];
  const request = input instanceof Request ? input : undefined;
  const address = URL.parse(request?.url ?? String(input));
  if (address?.username || address?.password) throw new TypeError('fetch failed: the address contains a user name or password. Send them in the header Authorization.');
  const headers = new Headers(init?.headers ?? request?.headers);
  // As Node does. Some sources answer 403 without it.
  if (!headers.has('user-agent')) headers.set('user-agent', 'node');
  const options = Object.entries(init?.cf ?? request?.cf ?? {});
  const chosen = options.filter(isCacheOption);
  const ask = () => follow(input, { ...init, headers, cache: 'no-store', ...chosen.length && { cf: Object.fromEntries(options.filter(option => !isCacheOption(option))) } });
  const isRead = (init?.method ?? request?.method ?? 'GET').toUpperCase() === 'GET';
  return chosen.length && isRead ? loadOnce(request?.url ?? String(input), headers, Object.fromEntries(chosen), ask) : ask();
};
`;

/**
 * Cloudflare's client in node:http has no sockets, so it never says that it has one, and packages wait for that before they
 * send a request or set headers and timeouts. It also leaves out response.req and rawHeaders, and joins cookies to one text.
 */
const HTTP_CLIENT = `
import { EventEmitter } from 'node:events';
import { ClientRequest } from 'node:http';
import { withAnswer } from 'flowstack:globals';
const { emit, on, setHeader } = ClientRequest.prototype;
const waiting = new WeakSet();
class Socket extends EventEmitter {
  connecting = false; destroyed = false; readable = true; writable = true;
  setTimeout() { return this; } setKeepAlive() { return this; } setNoDelay() { return this; }
  ref() { return this; } unref() { return this; } destroy() { return this; }
}
ClientRequest.prototype.on = ClientRequest.prototype.addListener = function (name, listener) {
  if (name === 'socket' && !waiting.has(this)) {
    waiting.add(this);
    queueMicrotask(() => { if (!this.destroyed) this.emit('socket', new Socket()); });
  }
  return on.call(this, name, listener);
};
// With a list, writing the body fails.
ClientRequest.prototype.setHeader = function (name, value) {
  return setHeader.call(this, name, Array.isArray(value) && value.length === 1 ? value[0] : value);
};
ClientRequest.prototype.emit = function (name, ...values) {
  // Clients decide by the code whether to try again.
  if (name === 'error' && /^Network connection lost/.test(values[0]?.message)) values[0].code ??= 'ECONNRESET';
  if (name === 'response') {
    const [response] = values;
    response.req ??= this;
    const cookies = response.headers['set-cookie'];
    // A date in a cookie has a comma too, but no name and "=" after it.
    if (cookies) response.headers['set-cookie'] = [cookies].flat().flatMap(text => text.split(/, *(?=[^;,=\\s]+=)/));
    if (!response.rawHeaders.length) response.rawHeaders = Object.entries(response.headers).flatMap(([header, value]) => [value].flat().flatMap(text => [header, text]));
    return withAnswer(response.statusCode >= 300 && response.statusCode < 400 && Boolean(response.headers.location), () => emit.call(this, name, ...values));
  }
  return emit.call(this, name, ...values);
};
`;

/** The code above, for a bundle that starts with `import 'flowstack:globals'`. */
export const nodeGlobals = (keepsCaches: boolean, environment?: Record<string, string>, own?: string): Plugin => ({
  name: 'node-globals',
  setup(context) {
    context.onResolve({ filter: /^flowstack:(?:globals|http-client)$/ }, ({ path: name }) => ({ path: name, namespace: 'node-globals' }));
    context.onLoad({ filter: /:globals$/, namespace: 'node-globals' }, () => ({ contents: `${globals(keepsCaches, own)}${environment ? `Object.assign(process.env, ${JSON.stringify(environment)});` : ''}` }));
    context.onLoad({ filter: /:http-client$/, namespace: 'node-globals' }, () => ({ contents: HTTP_CLIENT }));
  },
});

/** Packages whose version for browsers lacks what servers call, such as Buffers, streams and databases, and whose version for Node works on Workers. */
export const FOR_NODE = 'axios|cross-fetch|engine\\.io-parser|form-data|iconv-lite|knex|mongoose|node-fetch|stripe|typeorm';
const isInPackage = (directory: string, names: string) => new RegExp(`[\\\\/]node_modules[\\\\/](?:${names})[\\\\/]`).test(`${directory}/`);

/** Gives packages the modules of Node, which Workers have, but only as imports of their "node:" names. */
export const nodeModules: Plugin = {
  name: 'node-modules',
  setup(context) {
    // The logger morgan writes code for its format while it runs, which Workers refuse.
    context.onLoad({ filter: /[\\/]morgan[\\/]index\.js$/ }, async ({ path: file }) => ({
      contents: (await readFile(file, 'utf8')).replace("new Function('tokens, req, res', js)", "(tokens, req, res) => format.replace(/:([-\\w]{2,})(?:\\[([^\\]]+)\\])?/g, (_, name, arg) => tokens[name](req, res, arg) || '-')"),
    }));
    // Node itself never looks at the files that a package lists for browsers.
    context.onResolve({ filter: new RegExp(`^(?:${FOR_NODE})$|^\\.\\.?/`) }, ({ path: file, resolveDir }) => {
      if (file.startsWith('.') && !isInPackage(resolveDir, FOR_NODE)) return undefined;
      try { return { path: createRequire(path.join(resolveDir, 'importer.js')).resolve(file) }; } catch { return undefined; }
    });
    // Some packages add "?module", as Vercel wants it. The upload takes the text out again, because Workers need WebAssembly in files of its own.
    context.onResolve({ filter: /\.wasm\?module$/ }, ({ path: file, kind, resolveDir }) => context.resolve(file.slice(0, -'?module'.length), { kind, resolveDir }));
    context.onLoad({ filter: /\.wasm$/ }, async ({ path: file }) => ({ contents: `export default new WebAssembly.Module(${JSON.stringify(await readFile(file, 'base64'))});` }));
    // Only Node can run undici. Without it, ccxt uses fetch().
    context.onResolve({ filter: /^undici$/ }, ({ resolveDir }) => isInPackage(resolveDir, 'ccxt') ? { path: 'undici', namespace: 'missing' } : undefined);
    // Packages name others that only some apps need, such as Knex the clients of all databases, and Node looks for one only when it is used.
    context.onResolve({ filter: /^[^.\\/]/ }, async ({ path: file, kind, pluginData, resolveDir, ...options }) => {
      if (pluginData || kind !== 'require-call' || !isInPackage(resolveDir, '[^\\\\/]+') || isBuiltin(file)) return undefined;
      const found = await context.resolve(file, { ...options, kind, resolveDir, pluginData: 'optional' });
      if (found.errors.length) return { path: file, namespace: 'missing' };
      if (!isInPackage(resolveDir, FOR_NODE)) return undefined;
      // Knex switches the clients of databases off for browsers. What this gives is on, and has only its name if it is not installed.
      return path.isAbsolute(found.path) ? found : { path: file, namespace: 'missing' };
    });
    context.onLoad({ filter: /.*/, namespace: 'missing' }, ({ path: file }) => ({
      contents: file === 'undici' ? 'throw new Error("undici does not run on Workers.");' : `throw Object.assign(new Error(${JSON.stringify(`Cannot find module '${file}'`)}), { code: 'MODULE_NOT_FOUND' });`,
    }));
    context.onResolve({ filter: /.*/ }, async ({ path: file, pluginData, namespace, ...options }) => {
      if (pluginData === 'checked' || !isBuiltin(file)) return undefined;
      const name = file.startsWith('node:') ? file : `node:${file}`;
      if (namespace === 'node-module') return { path: name, external: true };
      // As in Node, an npm package of the same name does not count, such as "buffer". Only "buffer/" means the package.
      // But a package can name another file or package to use in browsers, and the app one in its tsconfig.json.
      const found = name === file ? undefined : await context.resolve(file, { ...options, namespace, pluginData: 'checked' });
      // The bare name comes back for a module that a package switches off for browsers.
      if (found && !found.errors.length && found.path !== file && !isInPackage(found.path, file.split('/')[0]!)) return undefined;
      const isClient = /^node:https?$/.test(name) && isInPackage(options.resolveDir, '[^\\\\/]+');
      return options.kind === 'require-call' || isClient ? { path: name, namespace: 'node-module' } : { path: name, external: true };
    });
    context.onLoad({ filter: /.*/, namespace: 'node-module' }, ({ path: name }) => ({
      contents: `${/^node:https?$/.test(name) ? "import 'flowstack:http-client'; " : ''}import module_ from ${JSON.stringify(name)}; module.exports = module_;`,
    }));
  },
};

interface Missing { name: string; importer: string; /** Its package asks for it with import(), and so perhaps never. */ isLate: boolean }

/** Leaves out what packages import and nobody installed, and notes it. */
const withoutMissing = (missing: Missing[]): Plugin => ({
  name: 'without-missing',
  setup(context) {
    context.onResolve({ filter: /^[^.\\/]/ }, async ({ path: file, kind, pluginData, resolveDir, ...options }) => {
      if (pluginData || !['import-statement', 'dynamic-import'].includes(kind) || !isInPackage(resolveDir, '[^\\\\/]+') || isBuiltin(file) || /^[a-z]+:/.test(file)) return undefined;
      const { errors } = await context.resolve(file, { ...options, kind, resolveDir, pluginData: 'optional' });
      if (!errors.length) return undefined;
      // An await outside of any function runs at once.
      const isLate = kind === 'dynamic-import' && !new RegExp(`^(?:(?:export\\s+)?(?:const|let|var)\\s[^=\\n]*=\\s*)?(?:\\(\\s*)?await\\s+import\\(\\s*["'\`]${file.replace(/[^\w/@-]/g, '.')}["'\`]`, 'm').test(await readFile(options.importer, 'utf8'));
      missing.push({ name: file, importer: options.importer, isLate });
      return { path: file, namespace: 'missing' };
    });
  },
});

/**
 * The files that a bundle needs for each request. What a package asks for with import() is not among them. The code of the app is, and that of
 * the deploy itself, because these load whole servers, functions and pages this way.
 */
function findLoadedFirst({ inputs, outputs }: Metafile): Set<string> {
  const loaded = new Set<string>();
  const add = (file: string): void => {
    if (loaded.has(file) || !inputs[file]) return;
    loaded.add(file);
    for (const { path: other, kind } of inputs[file].imports) if (kind !== 'dynamic-import' || !/(?:^|[\\/])node_modules[\\/]/.test(file)) add(other);
  };
  for (const { entryPoint } of Object.values(outputs)) if (entryPoint) add(entryPoint);
  return loaded;
}

/**
 * Bundles as always. Only if packages are missing then, tries again without them, as Node runs such code until it asks for them.
 * `missing` names them. A package that is needed at the start, or by the app's own code, still ends the build.
 */
export async function buildLikeNode(options: BuildOptions): Promise<{ result: BuildResult; missing: string[] }> {
  try { return { result: await build(options), missing: [] }; } catch (error) {
    const { errors = [] } = error as Partial<BuildFailure>;
    if (!errors.length || !errors.every(({ text }) => text.startsWith('Could not resolve "'))) throw error;
    const missing: Missing[] = [];
    let result: BuildResult;
    try { result = await build({ ...options, plugins: [withoutMissing(missing), ...options.plugins ?? []] }); } catch { throw error; }
    const loaded = findLoadedFirst(result.metafile!);
    const nameOf = (file: string) => path.relative(options.absWorkingDir!, file).split(path.sep).join('/');
    // A file that the list of files does not have by this name counts too, because nothing is known about it.
    if (missing.some(({ importer, isLate }) => !isLate && loaded.has(nameOf(importer)) || !result.metafile!.inputs[nameOf(importer)])) throw error;
    return { result, missing: [...new Set(missing.map(({ name, importer }) => `${name} (${nameOf(importer).replace(/^.*node_modules\/((?:@[^/]+\/)?[^/]+)\/.*$/, '$1')})`))].sort() };
  }
}

export const describeMissing = (missing: string[]) => `Not installed, so the code that needs it fails: ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ` and ${missing.length - 8} more` : ''}. In brackets is the package that asks for it. If the app uses that part, such as to sign an order, add what is missing to package.json. If not, nothing needs to change.`;
