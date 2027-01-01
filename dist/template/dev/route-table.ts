import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { METHOD_ROUTES, NODE_ROUTES } from './node-routes.ts';
import { PROBE } from './request-log.ts';

// `flowstack init` copies this file into apps so local dev routes exactly like a deploy.
// Keep it free of dependencies other than Node built-ins.
export interface Route {
  file: string; pattern: string; params: string[]; segments: string[];
  /** The default export is a (req, res) function or an Express app. checkRoutes finds this out. */
  style?: 'node' | 'express';
  /** The file has no default export, but exports such as GET and POST. */
  methods?: string[];
  /** The file has both import and module.exports. */
  isMixed?: boolean;
  /** The pattern of the file's own address, if the route also takes the addresses below it. */
  own?: string;
  /** The code that answers, for a route that is not a file in api/, and the methods that it takes. */
  call?: string; only?: string[];
}

/** The rewrites and headers of the app's old host, as code for the Worker. `npm run dev` has none. */
export interface RouteRules {
  source: string;
  /** The app needs a Worker for its rules, also without a route. */
  rewritesToHost: boolean;
}

/**
 * One form for all ways to escape an address, so that routes and rules always mean the same one. What would change the
 * meaning of the address stays escaped, such as a slash. The Worker has a copy, so this uses nothing from outside.
 */
export function onePath(pathname: string): string {
  return pathname.split('/').map(part => {
    try { return encodeURIComponent(decodeURIComponent(part)).replace(/%(?:24|26|2B|2C|3A|3B|3D|40)/g, found => decodeURIComponent(found)); } catch { return part; }
  }).join('/');
}

async function discover(directory: string, prefix = ''): Promise<Route[]> {
  const routes: Route[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const relative = path.posix.join(prefix, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`API route ${relative} is a symlink; use regular .ts/.js files in api/.`);
    if (entry.isDirectory()) routes.push(...await discover(path.join(directory, entry.name), relative));
    else if (entry.isFile() && /\.(ts|js)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      const segments = relative.replace(/\.(ts|js)$/, '').split('/');
      if (segments.at(-1) === 'index') segments.pop();
      const params: string[] = [];
      const patterns = segments.map(segment => {
        const parameter = segment.match(/^\[([A-Za-z_][A-Za-z0-9_]*)\]$/);
        if (parameter) {
          if (params.includes(parameter[1])) throw new Error(`Repeated parameter in api/${relative}. Use unique [name] segments.`);
          params.push(parameter[1]);
          return '([^/]+)';
        }
        if (/[\[\]]/.test(segment)) throw new Error(`Unsupported route api/${relative}. Use whole [name] segments; catch-all routes are not supported.`);
        return onePath(encodeURIComponent(segment)).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      });
      routes.push({ file: relative, pattern: `^/api${patterns.length ? '/' + patterns.join('/') : ''}/?$`, params, segments });
    }
  }
  return routes;
}

export async function findRoutes(apiDirectory: string): Promise<Route[]> {
  const routes = await discover(apiDirectory);
  // Compare each segment: literal routes take precedence over dynamic siblings.
  routes.sort((a, b) => {
    for (let i = 0; i < Math.min(a.segments.length, b.segments.length); i++) {
      if (a.segments[i] === b.segments[i]) continue;
      const dynamicA = a.segments[i].startsWith('[');
      const dynamicB = b.segments[i].startsWith('[');
      if (dynamicA !== dynamicB) return dynamicA ? 1 : -1;
      if (!dynamicA) return a.segments[i].localeCompare(b.segments[i]);
    }
    return a.segments.length - b.segments.length || a.file.localeCompare(b.file);
  });
  const seen = new Set<string>();
  for (const route of routes) {
    if (seen.has(route.pattern)) throw new Error(`Conflicting API route api/${route.file}. Each URL pattern must have exactly one handler.`);
    seen.add(route.pattern);
  }
  return routes;
}

/** An Express app in an index file does its own routing, so it gets every address below its folder that no other file takes. */
export function orderExpressApps(routes: Route[]): Route[] {
  const apps = routes.filter(({ style, file }) => style === 'express' && /(?:^|\/)index\.[jt]s$/.test(file));
  return [
    ...routes.filter(route => !apps.includes(route)),
    ...apps.reverse().map(route => ({ ...route, own: route.pattern, pattern: route.pattern.replace('/?$', '(?:/.*)?$') })),
  ];
}

/**
 * Tells the app who asks, in the headers that Vercel sets, whatever the visitor sent. Another hosted app can choose the address
 * that Cloudflare names, so all Workers, also our scheduled jobs, get the one that Cloudflare uses for Workers of other sites.
 */
const VISITOR = `// What other hosts say about the visitor or the address. Nobody sets it here, but packages such as request-ip believe it.
const FORGED = /^(?:forwarded(?:-for)?|(?:.*-)?client-?ip|cf-(?:connecting-ipv6|pseudo-ipv4)|x-forwarded(?:-.*)?|x-(?:original|rewrite)-(?:url|uri|host)|x-appengine-.*|x-vercel-(?:ip-.*|proxied-for)|x-nf-(?:geo|event)|x-country)$/;
function withVisitor(request, url) {
  const headers = new Headers(request.headers);
  const isWorker = headers.has('cf-worker');
  const address = !isWorker && headers.get('cf-connecting-ip') || '2a06:98c0:3600::103';
  const { country, regionCode, city } = !isWorker && request.cf || {};
  const values = {
    'cf-connecting-ip': address, 'x-forwarded-for': address, 'x-real-ip': address, 'x-vercel-forwarded-for': address,
    'x-forwarded-host': url.host, 'x-forwarded-proto': url.protocol.slice(0, -1),
    'x-vercel-ip-country': country, 'x-vercel-ip-country-region': regionCode, 'x-vercel-ip-city': city && encodeURIComponent(city),
  };
  for (const name of [...headers.keys()]) if (FORGED.test(name)) headers.delete(name);
  for (const [name, value] of Object.entries(values)) {
    if (value) headers.set(name, value);
    else headers.delete(name);
  }
  if (!request.cf) return new Request(request, { headers });
  // The key for the log is ours. request-log.ts has kept it, and nothing of the app gets the request from before.
  const { flowstackLog, ...cf } = request.cf;
  return new Request(request, { headers, cf });
}
`;

/**
 * Two answers that a browser would keep for too long. Nuxt marks all of its build folder as immutable, also a 404 for
 * a file that a running deploy is about to bring. And a lifetime for shared caches, which do not exist here, often
 * allows stale answers: a browser then shows the price of the last visit. Vercel does not pass it on either.
 */
const LIFETIME = `function forBrowser(response) {
  const lifetime = response.headers.get('cache-control') ?? '';
  const isMissing = response.status === 404 && lifetime.includes('immutable');
  if (!isMissing && (!lifetime.includes('s-maxage') || /(?:^|[, ])max-age|no-store/.test(lifetime))) return response;
  const changed = new Response(response.body, response);
  changed.headers.set('cache-control', isMissing ? 'no-store' : 'public, max-age=0, must-revalidate');
  return changed;
}
`;

/** Frameworks catch most errors, log them and answer with status 500, often without a body. So this looks at what the server logged. */
const SERVER_ERRORS = `async function askServer(request, env, ctx, hostname) {
  let error;
  let first;
  const response = await attempt("The app's server", hostname, async () => {
    const answer = await server.fetch(request, env, ctx);
    error = lastError();
    first = firstError();
    return answer;
  });
  if (response.status !== 500 || !error) return response;
  // Next.js gives an empty stream, so only reading tells. A page always names its type.
  const isEmpty = !response.headers.has('content-type') && (await response.clone().arrayBuffer()).byteLength === 0;
  if (isEmpty) return crashed("The app's server", error, hostname);
  // The app may have made this page on purpose, so it stays.
  if (!showsErrors(hostname)) return response;
  const answer = new Response(response.body, response);
  // Headers hold one line of ASCII.
  const describe = (each, length) => locate(String(each.stack ?? each)).replace(/\\s+/g, ' ').replace(/[^ -~]/g, '?').slice(0, length);
  answer.headers.set('x-flowstack-error', first && first !== error ? describe(first, 1000) + ' | Then: ' + describe(error, 900) : describe(error, 2000));
  return answer;
}
`;

/**
 * The Worker that calls the routes. It describes a crash in full on a preview or with `isLocal`, but not in production.
 * With `server`, the module of a framework's own server, that server answers every request that no route takes.
 * With `rules`, an address that no route takes can lead to another one, but never from there to a third.
 * Unless `isLocal`, the bundle needs the module 'flowstack:log', which `requestLog` in check-routes.ts gives.
 */
export function workerSource(routes: Route[], importPrefix: string, isLocal = false, server?: string, rules?: RouteRules): string {
  // Loaded with the first request, because Cloudflare refuses timers and random values in code that runs before one.
  const load = ({ file, style }: Route) => `nodeRoute(whileLoading(() => import(${JSON.stringify(importPrefix + file)}))${style === 'express' ? ', true' : ''})`;
  const imports = routes.map(({ file, methods, style, call }, i) => style || call ? '' : `import ${methods ? `{ ${methods.map(method => `${method} as ${method}${i}`).join(', ')} }` : `handler${i}`} from ${JSON.stringify(importPrefix + file)};`).filter(Boolean).join('\n');
  const handler = (route: Route, i: number) => route.call ?? (route.style ? load(route) : route.methods ? `byMethod({ __proto__: null, ${route.methods.map(method => `${method}: ${method}${i}`).join(', ')} })` : `handler${i}`);
  const adapters = (routes.some(({ style }) => style) ? NODE_ROUTES : '') + (routes.some(({ methods }) => methods) ? METHOD_ROUTES : '');
  const table = routes.map((route, i) => `{ pattern: new RegExp(${JSON.stringify(route.pattern)}), keys: ${JSON.stringify(route.params)}, file: ${JSON.stringify(route.call ? route.file : `api/${route.file}`)}, handler: ${handler(route, i)}${route.only ? `, only: ${JSON.stringify(route.only)}` : ''}${rules && route.own ? `, own: new RegExp(${JSON.stringify(route.own)})` : ''} }`).join(',\n');
  const answerWithFile = routes.every(({ call }) => call) ? `${rules ? '    if (target) url.pathname = target;\n' : ''}    return env.ASSETS.fetch(${rules ? 'target ? new Request(url, request) : ' : ''}request);` : `    if (/^\\/api(\\/|$)/.test(pathname) && !await isFile(url, env.ASSETS)) {
      return failure(404, 'No file in api/ answers ' + url.pathname + '. Check the address for a typing mistake.');
    }
    return env.ASSETS.fetch(request);`;
  const rewrite = `    const found = target ? undefined : findRewrite(onePath(url.pathname), rewrites, url.pathname);
    if (found?.status) return answerWithStatus(url, found, env);
    if (found?.origin) return askHost(request, url, found, env);
    if (found) return answer(found.query.length ? new Request(withQuery(url, found.query), request) : request, env, ctx, found.path);
`;
  // A server has no route table to look in, so it gets the new address.
  // Set as a path, because "//evil.test" from a visitor's address would otherwise become the host.
  const toServer = rules ? `    if (target) url.pathname = target;
    return askServer(target ? new Request(url, request) : request, env, ctx, url.hostname);` : '    return askServer(request, env, ctx, url.hostname);';
  const log = isLocal ? 'const locate = text => text;\nconst whileLoading = load => load;\n' : `import { withLog, firstError, isQuestion, lastError, locate, whileLoading } from 'flowstack:log';\n`;
  const respond = `forBrowser(${rules ? 'withHeaders(url, await answer(withVisitor(request, url), env, ctx))' : 'await answer(withVisitor(request, url), env, ctx)'})`;
  return `${log}${server ? `import server from ${JSON.stringify(server)};\n${SERVER_ERRORS}` : ''}${imports}
${adapters}const routes = [${table}];
const onePath = ${onePath};
const failure = (status, error, stack) => Response.json({ error, stack }, { status, headers: { 'cache-control': 'no-store' } });
// The address of a preview, as appName in the deploy API builds it. Any other one may be a live app.
const showsErrors = hostname => ${isLocal} || /^[^.]+--[^.]+\\.flowstack\\.build$/.test(hostname);
const describe = error => { try { return error instanceof Error ? String(error) : JSON.stringify(error) ?? String(error); } catch { return 'a value that cannot be shown'; } };
function crashed(name, error, hostname) {
  if (showsErrors(hostname)) return failure(500, name + ' crashed: ' + describe(error), typeof error?.stack === 'string' ? locate(error.stack) : undefined);
  return failure(500, name + ' crashed. The reason is not shown here, because anyone can read this. To see it, send this request to a preview of the same code, or run "flowstack logs" in the app\\'s folder.');
}
async function attempt(name, hostname, call) {
  try {
    const response = await call();
    if (response instanceof Response) return response;
    throw new TypeError('It returned ' + (response === null ? 'null' : typeof response) + ' instead of a Response. Return one, such as Response.json(data).');
  } catch (error) {
    console.error(error);
    return crashed(name, error, hostname);
  }
}
// A missing file can be answered with the home page and status 200, so compare with an address
// that is never a file. It is long so that no rule in _redirects, such as /:page, matches it.
async function isFile(url, assets) {
  const [file, missing] = await Promise.all([url, new URL(${JSON.stringify(PROBE)}, url)].map(address => assets.fetch(new Request(address, { method: 'HEAD', redirect: 'manual' }))));
  const tag = file.headers.get('etag');
  return file.status !== 404 && (!tag || tag !== missing.headers.get('etag'));
}
${VISITOR}${LIFETIME}${rules?.source ?? ''}export default { async fetch(request, env, ctx) {
  const url = new URL(request.url);
${isLocal ? '' : `  if (request.method === 'HEAD' && url.pathname === ${JSON.stringify(PROBE)}) return new Response(null, { status: 404 });\n`}  return ${isLocal ? respond : `withLog(request, url, env, ctx, async () => ${respond})`};
} };
async function answer(request, env, ctx${rules ? ', target' : ''}) {
    const url = new URL(request.url);
${server && !isLocal ? `    if (${rules ? '!target && ' : ''}isQuestion(request, url)) return askServer(request, env, ctx, url.hostname);\n` : ''}    const pathname = onePath(${rules ? 'target ?? url.pathname' : 'url.pathname'});
    for (const route of routes) {
      const match = route.pattern.exec(pathname);
      if (!match${routes.some(({ only }) => only) ? ' || route.only && !route.only.includes(request.method)' : ''}) continue;
${rules ? `      // On Vercel, only the address of the file itself comes before the rewrites.
      if (route.own && !target && !route.own.test(pathname) && findRewrite(pathname, rewrites)) continue;
` : ''}      const params = Object.create(null);
      try {
        route.keys.forEach((key, i) => { params[key] = decodeURIComponent(match[i + 1]); });
      } catch { return new Response('Invalid route parameter encoding', { status: 400 }); }
      Object.defineProperty(request, 'params', { value: params, configurable: true });
      return attempt(route.file, url.hostname, () => {
        // Either a function, or the default export of a plain Cloudflare Worker.
        const { handler } = route;
        if (typeof handler !== 'function' && typeof handler?.fetch !== 'function') throw new TypeError('The file needs a default export: export default function handler(request, env) { return new Response("Hello"); }');
        return typeof handler === 'function' ? handler(request, env, ctx) : handler.fetch(request, env, ctx);
      });
    }
${rules ? rewrite : ''}${server ? toServer : answerWithFile}
}`;
}
