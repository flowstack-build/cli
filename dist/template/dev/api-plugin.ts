import { existsSync, statSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { inspect, parseEnv } from 'node:util';
import type { Connect, Plugin, ViteDevServer } from 'vite';
import { checkRoutes, withDefaultExport } from './check-routes.ts';
import { workerSource, type Route } from './route-table.ts';

const ENTRY = 'virtual:api-routes';
const RESOLVED = `\0${ENTRY}`;

async function toRequest(req: Connect.IncomingMessage): Promise<Request> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined && !name.startsWith(':')) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  // Cloudflare names the visitor's address in this header, for every request.
  headers.set('cf-connecting-ip', req.socket.remoteAddress ?? '127.0.0.1');
  const method = req.method ?? 'GET';
  const body = method === 'GET' || method === 'HEAD'
    ? undefined
    : await new Response(Readable.toWeb(req) as ReadableStream).arrayBuffer();
  return new Request(`http://${req.headers.host ?? 'localhost'}${req.originalUrl ?? req.url}`, { method, headers, body });
}

/** A mistake in api/ that its message fully explains. Vite would print a stack from both of these. */
class RouteError extends Error {
  override stack = '';
  [inspect.custom]() { return this.message; }
}

/** The variables in .env, read on every request so that edits work without a restart. */
async function readVariables(root: string) {
  const file = path.join(root, '.env');
  return existsSync(file) ? parseEnv(await readFile(file, 'utf8')) : {};
}

async function listFiles(root: string): Promise<string> {
  const apiDirectory = path.join(root, 'api');
  return existsSync(apiDirectory) ? (await readdir(apiDirectory, { recursive: true })).sort().join('\n') : '';
}

/** The module that routes requests to the files in api/, from the same code as a deploy. */
function routesModule(routes: () => Route[]): Plugin {
  return {
    name: 'api-routes-module',
    enforce: 'pre',
    resolveId: id => id === ENTRY ? RESOLVED : id === 'cloudflare:node' ? path.join(import.meta.dirname, 'cloudflare-node.ts') : undefined,
    load: id => id === RESOLVED ? workerSource(routes(), '/api/', true) : undefined,
    // Vite runs only ES modules, but a deploy also takes module.exports and require.
    transform(code, id) {
      if (!routes().some(({ file }) => path.join(process.cwd(), 'api', file) === id)) return;
      const converted = withDefaultExport(code);
      if (converted !== code) return /\bcreateRequire\b/.test(code) ? converted : `import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(id)});${converted}`;
    },
  };
}

/** Whether Vite serves this address from a file: one in public/, or code in api/ that the page imports. */
function isFile(server: ViteDevServer, { url }: Request): boolean {
  const { pathname } = new URL(url);
  return [server.config.publicDir, server.config.root].some(directory => {
    try { return directory !== '' && statSync(path.join(directory, decodeURIComponent(pathname))).isFile(); } catch { return false; }
  });
}

/** The names that a deploy sets for api/ routes, or nothing when there is no such file to ask. */
async function workflowVariables(root: string): Promise<string[] | undefined> {
  const file = path.join(root, '.github/workflows/flowstack.yml');
  if (!existsSync(file)) return undefined;
  const workflow = (await readFile(file, 'utf8')).replace(/(?:^|\s)#.*/gm, '');
  // Nobody can see from here which names that secret has. The deploy says what it misses.
  if (/\bsecrets\.FLOWSTACK_VALUES\b/.test(workflow)) return undefined;
  const names = [...workflow.matchAll(/\bFLOWSTACK_ENV_(\w+)["']?\s*:/g)].map(([, name]) => name!);
  // A deploy sets this one itself for an app with scheduled jobs.
  const settings = path.join(root, 'vercel.json');
  return existsSync(settings) && /"crons"\s*:/.test(await readFile(settings, 'utf8')) ? [...names, 'CRON_SECRET'] : names;
}

/** Checks api/ with the deploy's own code, so a route that a deploy refuses fails here first. */
async function check(root: string): Promise<{ routes: Route[]; warnings: string[] }> {
  const { missing, ...checked } = await checkRoutes(root, await workflowVariables(root)).catch((error: Error) => {
    // Problems in api/ are plain Errors. File system errors have a code, and bugs have their own type.
    throw error.constructor === Error && !('code' in error) ? new RouteError(error.message) : error;
  });
  return missing ? { ...checked, warnings: [...checked.warnings, missing.text] } : checked;
}

/** Serves api/ in `npm run dev`, and checks it there and in `npm run build`. */
export function apiRoutes(): Plugin[] {
  const root = process.cwd();
  let shared: string[] = [];
  let routes: Route[] = [];

  /** Deployed routes can read their variables from process.env too. Vite reads its own ones there, so it keeps those. */
  function share(variables: Record<string, string | undefined>) {
    for (const name of shared) delete process.env[name];
    shared = Object.keys(variables).filter(name => !/^(?:VITE_|NODE_ENV$)/.test(name));
    for (const name of shared) process.env[name] = variables[name];
  }

  /** Returns nothing for a file that Vite serves, and for an app without routes, where a deploy answers with the page. */
  async function handle(server: ViteDevServer, req: Connect.IncomingMessage): Promise<Response | undefined> {
    if (!routes.length) return;
    // Rebuild the route table on every request so new api/ files work without a restart.
    const { moduleGraph } = server.environments.ssr;
    const entry = moduleGraph.getModuleById(RESOLVED);
    if (entry) moduleGraph.invalidateModule(entry);
    const { default: worker } = await server.ssrLoadModule(ENTRY);
    const files = new Set<Response>();
    const assets = { fetch: async (request: Request) => {
      const response = new Response(null, { status: isFile(server, request) ? 200 : 404 });
      if (response.ok) files.add(response);
      return response;
    } };
    const ctx = { waitUntil: (work: Promise<unknown>) => void work.catch(console.error), passThroughOnException() {} };
    const variables = await readVariables(root);
    share(variables);
    const response = await worker.fetch(await toRequest(req), { ...variables, ASSETS: assets }, ctx);
    return files.has(response) ? undefined : response;
  }

  return [routesModule(() => routes), {
    name: 'api-routes-check',
    apply: 'build',
    // Not buildStart: the bundler wraps errors thrown there and adds a stack.
    configResolved: async ({ logger }) => (await check(root)).warnings.forEach(warning => logger.warn(warning)),
  }, {
    name: 'api-routes-dev',
    apply: 'serve',
    // Vite restarts in the same process when .env changes, and a variable removed there must not stay.
    closeBundle: () => share({}),
    configureServer(server) {
      // Vite runs routes as JavaScript with other lines. With its source maps, Node.js names the lines of the files in every error.
      process.setSourceMapsEnabled(true);
      let checked: Promise<void> | undefined;
      let checkedFiles = '';
      let shown: string[] = [];
      const checkAndWarn = async () => {
        const { warnings, ...found } = await check(root);
        routes = found.routes;
        for (const warning of warnings) if (!shown.includes(warning)) server.config.logger.warn(warning);
        shown = warnings;
      };
      server.watcher.on('all', () => { checked = undefined; });
      server.middlewares.use(async (req, res, next) => {
        if (!/^\/api(\/|\?|$)/.test(req.url ?? '')) return next();
        try {
          // Vite can notice a new file later than the first request for it.
          const files = await listFiles(root);
          if (files !== checkedFiles) checked = undefined;
          checkedFiles = files;
          checked ??= checkAndWarn();
          // A failed check runs again on the next request, because `npm install` can fix it without a change here.
          await checked.catch(error => { checked = undefined; throw error; });
          const response = await handle(server, req);
          if (!response) return next();
          res.statusCode = response.status;
          response.headers.forEach((value, name) => { if (name !== 'set-cookie') res.setHeader(name, value); });
          const cookies = response.headers.getSetCookie();
          if (cookies.length) res.setHeader('set-cookie', cookies);
          res.end(Buffer.from(await response.arrayBuffer()));
        } catch (error) {
          next(error);
        }
      });
    },
  }];
}
