import { build, type BuildFailure, type Metafile, type Plugin } from 'esbuild-wasm';
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { buildLikeNode, describeMissing, nodeGlobals, nodeModules } from './like-node.ts';
import { blankTexts, findClosing, findStyle, findValue, isNamedResponse, parseFunction, usesResponse, wholeBundle } from './node-routes.ts';
import { findEarlyTimes } from './early-times.ts';
import { missingVariables, readParameter, readProcess, type Missing, type Read } from './read-variables.ts';
import { findPlace, readPlaces, withPlaces, type Places } from './places.ts';
import { REQUEST_LOG } from './request-log.ts';
import { findRoutes, orderExpressApps, workerSource, type Route, type RouteRules } from './route-table.ts';

// `flowstack init` copies this file into apps, so `npm run dev` and `npm run build` refuse and warn like a deploy.
// Keep it free of dependencies other than Node built-ins and esbuild-wasm, which has no install script to approve.

type Inputs = Metafile['inputs'];

/** The name of the routing code in a bundle. */
const ENTRY = 'flowstack-routes.js';
const EXAMPLE = 'export default async function handler(request, env) { return Response.json(data); }';
const EARLY = 'reads the time outside of a function. On Flowstack, such code runs before the first request, when the clock shows 1970, so a time such as "a week ago" is right on your computer and wrong in the app. Read the time inside the function that answers.';
const UNCLEAR = `may answer through a second argument (res), as on Vercel or Express, but in a way that the deploy does not recognize. Such a route fails on every request. Export the (req, res) function itself as the default, or return a Response: ${EXAMPLE}`;

/** The code that keeps what the app logs. A Worker's routing code imports it first. */
export const requestLog: Plugin = {
  name: 'request-log',
  setup(context) {
    context.onResolve({ filter: /^flowstack:log$/ }, () => ({ path: 'log', namespace: 'flowstack-log' }));
    context.onLoad({ filter: /.*/, namespace: 'flowstack-log' }, () => ({ contents: REQUEST_LOG }));
  },
};

/** `module.exports =` below an import, which Vercel's compiler takes as the default export. */
export const withDefaultExport = (code: string) =>
  /^export\b/m.test(code) || code.match(/\bexports\b/g)?.length !== 1 ? code : code.replace(/^module\.exports = /m, 'export default ');

/**
 * Reads the files of an app from Vercel as the compiler there does. No other app has routes with `isMixed` or a style.
 * With a (req, res) route, a `require` that a file makes itself also finds the files of the app.
 */
export const readAsVercel = (directory: string, routes: Route[]): Plugin => ({
  name: 'read-as-vercel',
  setup(context) {
    context.onLoad({ filter: /\.[jt]s$/ }, async ({ path: file }) => {
      // Packages and the output of a build stay as they are.
      if (/(?:^|\/)(?:node_modules|dist|build|\.[^/]+)\//.test(path.relative(directory, file).split(path.sep).join('/'))) return;
      const code = await readFile(file, 'utf8');
      let contents = routes.some(route => route.isMixed && path.join(directory, 'api', route.file) === file) ? withDefaultExport(code) : code;
      if (routes.some(({ style }) => style)) contents = contents.replace(/^const require = createRequire\(import\.meta\.url\);?$/m, '');
      return contents === code ? undefined : { contents, loader: file.endsWith('.ts') ? 'ts' : 'js' };
    });
  },
});

/** The files without a default export, if that is the only reason why a build failed. */
function findWithoutDefault(error: unknown): string[] | undefined {
  const files = ((error as BuildFailure).errors ?? []).map(({ text }) => text.match(/^No matching export in "(.+)" for import "default"/)?.[1]);
  return files.length && !files.includes(undefined) ? files as string[] : undefined;
}

/** Splits a bundle at the comments that esbuild writes above the code of each file. */
export function splitBundle(bundle: string, files: string[]): Map<string, string> {
  const sections = new Map<string, string>();
  let current = '';
  for (const line of bundle.split('\n')) {
    const file = line.match(/^\s*\/\/ (.+)$/)?.[1];
    if (file && files.includes(file)) current = file;
    sections.set(current, `${sections.get(current) ?? ''}${line}\n`);
  }
  return sections;
}

/** Settings that only Vercel reads. An app made for Flowstack can have a vercel.json too, for its rewrites and jobs. */
const VERCEL_SETTINGS = /"(?:builds|buildCommand|framework|functions|installCommand|outputDirectory|regions)"\s*:/;

/** Whether the app was written for Vercel, and which routes ask for its Edge runtime, where a function gets (request, context). */
async function findVercelSigns(directory: string, routes: Route[]): Promise<{ isFromVercel: boolean; edge: string[] }> {
  const read = (file: string) => readFile(path.join(directory, file), 'utf8').catch(() => '');
  const sources = await Promise.all(routes.map(({ file }) => read(`api/${file}`)));
  return {
    isFromVercel: VERCEL_SETTINGS.test(await read('vercel.json')) || /"(?:@vercel\/node|vercel)"\s*:/.test(await read('package.json')) || sources.some(source => /["']@vercel\/node["']/.test(source)),
    edge: routes.filter((_, i) => /\bruntime\b\s*[:=]\s*["'`](?:experimental-)?edge/.test(sources[i]!)).map(({ file }) => `api/${file}`),
  };
}

/** The files of the app that a file loads, with itself. */
function findOwnFiles(file: string, inputs: Inputs, found = new Set<string>()): Set<string> {
  if (!inputs[file] || found.has(file) || file.split('/').includes('node_modules')) return found;
  found.add(file);
  for (const { path: next } of inputs[file].imports) findOwnFiles(next, inputs, found);
  return found;
}

/** The fetch function of an object, which a plain Cloudflare Worker exports. */
const findFetch = (code: string) =>
  code.startsWith('{') ? code.slice(0, findClosing(code, 0)).match(/[{,\n]\s*(?:async )?fetch(?:: )?((?:async |function\b|\()[^]*)/)?.[1] : undefined;

/** Finds out how each route must run. Returns warnings, and the variables that nothing sets. */
function checkBundle(bundle: string, routes: Route[], files: Inputs, signs: Awaited<ReturnType<typeof findVercelSigns>>, variables?: string[]): { routes: Route[]; warnings: string[]; missing?: Missing } {
  const warnings: string[] = [];
  const inputs = Object.keys(files);
  const own = inputs.filter(file => !file.split('/').includes('node_modules'));
  const sections = splitBundle(bundle, inputs);
  const has = (name: string) => inputs.some(input => `/${input}`.includes(`/node_modules/${name}/`));
  const hasExpress = has('express');
  const scope = wholeBundle(blankTexts(bundle), { express: hasExpress, proxy: has('http-proxy-middleware') });
  const handlers = [...sections.get(ENTRY)!.matchAll(/, handler(?:: ([\w$.]+))?(?: \}|\()/g)].map(match => match[1] ?? 'handler');
  const methods = [...sections.get(ENTRY)!.matchAll(/, handler: byMethod\(\{ __proto__: null, ([^}]*) \}\)/g)].map(match => match[1]!.split(', ').map(each => each.split(': ').at(-1)!));
  const unclear = new Set<string>();
  const misplaced: string[] = [];
  const reads: [file: string, read: Read][] = [];
  const addReads = (file: string, found: Read[]) => { for (const read of found) reads.push([file, read]); };
  const recognized = routes.map((route, i) => {
    const file = `api/${route.file}`;
    const value = route.methods ? undefined : findValue(scope, handlers[i]!);
    // Such functions always get the variables as their second parameter.
    for (const text of route.methods ? methods.shift()!.map(name => findValue(scope, name)?.code) : [value && findFetch(value.code)]) {
      const handling = text && parseFunction(text);
      if (handling) addReads(file, readParameter(handling));
    }
    const style = value && findStyle(value);
    if (style === 'node' || style === 'express') return { ...route, style };
    if (style === 'unclear' || hasExpress && value && /^(?:\(0, )?[\w$.]+\)?\(/.test(value.code)) unclear.add(file);
    const code = value && parseFunction(value.code);
    if (code) {
      const name = code.parameters[1] ?? '';
      if (name && new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$&')}\\.waitUntil\\(`).test(code.body)) misplaced.push(file);
      if (isNamedResponse(name) && new RegExp(`(?<![\\w$.])${name}(?![\\w$:])`).test(code.body)) unclear.add(file);
      addReads(file, readParameter(code));
    } else {
      // The function that makes the handler is often in another file.
      const maker = findValue(scope, value?.code.match(/^(?:\(0, )?([\w$.]+)\)?\(/)?.[1] ?? '');
      const section = blankTexts(sections.get(file) ?? '') + (maker ? parseFunction(maker.code)?.body ?? '' : '');
      const [, name] = section.match(/,\s*(res|response)\b[^()]*\)\s*(?:=>|\{)/) ?? [];
      if (name && usesResponse(section, name)) unclear.add(file);
    }
    return route;
  });
  // On Vercel, a default function always gets (req, res). So does one here that needs res, unless the app's code behind it makes a Response.
  const isFromVercel = signs.isFromVercel || recognized.some(({ style }) => style);
  const makesResponse = (file: string) => /(?<![\w$.])(?:new Response\(|Response\.(?:json|redirect)\()/.test(blankTexts(sections.get(file) ?? ''));
  const checked = recognized.map((route): Route => {
    const file = `api/${route.file}`;
    if (!isFromVercel || !unclear.has(file) || signs.edge.includes(file) || misplaced.includes(file) || reads.some(([reader]) => reader === file) || [...findOwnFiles(file, files)].some(makesResponse)) return route;
    unclear.delete(file);
    return { ...route, style: 'node' };
  });
  if (unclear.size) warnings.push(`${[...unclear].join(', ')}: ${UNCLEAR}`);
  if (misplaced.length) warnings.push(`${misplaced.join(', ')}: calls waitUntil() on the second parameter, as in Vercel's Edge runtime. Here the second one has the variables, so this fails. Use the third: export default function handler(request, env, ctx) { ctx.waitUntil(work); }`);
  if (!variables) return { routes: orderExpressApps(checked), warnings };

  for (const file of own) addReads(file, readProcess(blankTexts(sections.get(file) ?? ''), scope.code));
  return { routes: orderExpressApps(checked), warnings, missing: missingVariables(reads, variables) };
}

/** Only .ts and .js files become routes, so a script with another ending is easily a route that is missing. */
async function findOtherScripts(api: string, bundled: string[]): Promise<string[]> {
  const warnings: string[] = [];
  for (const entry of await readdir(api, { withFileTypes: true, recursive: true })) {
    const file = path.relative(path.dirname(api), path.join(entry.parentPath, entry.name)).split(path.sep).join('/');
    if (!entry.isFile() || !/\.(?:[mc][jt]s|[jt]sx)$/.test(file) || /\.d\.[mc]ts$|\.(?:test|spec)\.|\/node_modules\/|\/\./.test(file)) continue;
    if (!bundled.includes(file)) warnings.push(`${file} gets no URL, because only .ts and .js files in api/ are routes. If it is a route, rename it.`);
  }
  return warnings;
}

/** Settings with which esbuild also says where the code comes from. The name is only a name, but one that no file of the app has. */
export const WITH_MAP = { outfile: 'flowstack-worker.js', sourcemap: 'external', sourcesContent: false } as const;

export interface Bundle { code: string; map: string; places: Places; inputs: Inputs; warnings?: string[] }

/** Reads what a build with these settings gave. */
export function readBundle({ outputFiles, metafile }: { outputFiles?: { path: string; text: string }[]; metafile?: Metafile }, entry: string): Bundle {
  const read = (isMap: boolean) => outputFiles!.find(({ path: file }) => file.endsWith('.map') === isMap)!.text;
  const map = read(true);
  return { code: read(false), map, places: readPlaces(map, [entry]), inputs: metafile!.inputs };
}

export const bundle = async (directory: string, routes: Route[], rules?: RouteRules, plugins: Plugin[] = []): Promise<Bundle> => {
  const { result, missing } = await buildLikeNode({
    stdin: { contents: `import 'flowstack:globals';\n${workerSource(routes, './api/', false, undefined, rules)}`, resolveDir: directory, sourcefile: ENTRY },
    bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022',
    conditions: ['workerd', 'worker', 'browser'],
    external: ['cloudflare:*', 'node:*'],
    // Many Express apps build the path of a folder while they load. Reading files there still fails.
    define: { 'process.env.NODE_ENV': '"production"', __dirname: '"/bundle"', __filename: '"/bundle/worker.js"' },
    plugins: [requestLog, nodeGlobals(true), ...plugins, readAsVercel(directory, routes), nodeModules],
    logLevel: 'silent', metafile: true, absWorkingDir: directory, ...WITH_MAP,
  });
  return { ...readBundle(result, ENTRY), warnings: missing.length ? [describeMissing(missing)] : [] };
};

/** Bundles the routes. A file without a default export can still export GET, POST and so on, or only help other routes. */
async function bundleFiles(directory: string, routes: Route[], rules?: RouteRules, plugins?: Plugin[]): Promise<{ routes: Route[]; result: Bundle }> {
  try { return { routes, result: await bundle(directory, routes, rules, plugins) }; } catch (error) {
    const files = findWithoutDefault(error);
    if (!files) throw error;
    const mixed = await Promise.all(routes.map(async route => {
      if (route.isMixed || !files.includes(`api/${route.file}`)) return route;
      const code = await readFile(path.join(directory, 'api', route.file), 'utf8');
      return withDefaultExport(code) === code ? route : { ...route, isMixed: true };
    }));
    if (mixed.some((route, i) => route !== routes[i])) return bundleFiles(directory, mixed, rules, plugins);
    const { metafile, outputFiles } = await build({ entryPoints: files, bundle: false, write: false, metafile: true, format: 'esm', outdir: 'unused', logLevel: 'silent', absWorkingDir: directory });
    const names = new Map(Object.values(metafile.outputs).map(({ entryPoint, exports }) => [entryPoint, exports]));
    const typesOnly = Object.values(metafile.outputs).flatMap(({ entryPoint }, i) => outputFiles[i]!.contents.length ? [] : entryPoint!);
    const kept = routes.map(route => {
      const methods = names.get(`api/${route.file}`)?.filter(name => /^(?:GET|HEAD|OPTIONS|POST|PUT|PATCH|DELETE)$/.test(name));
      return methods ? { ...route, methods } : route;
    }).filter(({ methods }) => methods?.length !== 0);
    const result = await bundle(directory, kept, rules, plugins);
    // Vercel ignores names that start with an underscore.
    const unused = files.filter(file => !kept.some(route => file === `api/${route.file}`) && !typesOnly.includes(file)
      && !Object.hasOwn(result.inputs, file) && !/\/_|\.(?:test|spec)\.[jt]s$/.test(file));
    if (unused.length) throw new Error(`${unused.join(', ')} ${unused.length > 1 ? 'have' : 'has'} no default export. Each file in api/ is a route and needs one, which gets the requests of every method: ${EXAMPLE} Read the method from request.method. Files that are not routes belong outside api/.`);
    return { routes: kept, result };
  }
}

/**
 * Bundles api/ into the code of one Worker, or null without routes and rewrites to a host, and throws when a route cannot work.
 * Without `variables`, the names that the workflow sets are unknown, and no warning mentions them.
 */
export async function checkRoutes(directory: string, variables?: string[], rules?: RouteRules, plugins?: Plugin[]): Promise<{ code: string | null; places?: Places; routes: Route[]; warnings: string[]; missing?: Missing }> {
  const api = path.join(directory, 'api');
  const stats = await lstat(api).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
  const finish = ({ code, places }: Bundle) => ({ code: withPlaces(code, places), places });
  const withoutRoutes = rules?.rewritesToHost ? finish(await bundle(directory, [], rules, plugins)) : { code: null };
  if (!stats) return { ...withoutRoutes, routes: [], warnings: [] };
  if (stats.isSymbolicLink()) throw new Error('The api/ directory must be a regular directory, not a symlink.');
  const files = await findRoutes(api);
  const found = files.length ? await bundleFiles(directory, files, rules, plugins) : undefined;
  if (!found?.routes.length) return { ...withoutRoutes, routes: [], warnings: await findOtherScripts(api, []) };
  const checked = checkBundle(found.result.code, found.routes, found.result.inputs, await findVercelSigns(directory, found.routes), variables);
  const isFromVercel = checked.routes.some(({ style }) => style);
  // Vercel gives no address to a name that starts with an underscore.
  const routes = isFromVercel ? checked.routes.filter(({ file }) => !/(?:^|\/)_/.test(file)) : checked.routes;
  for (const { file } of routes) {
    if (/\bexport const config\b[^;]*?\bregions\s*:/.test(await readFile(path.join(api, file), 'utf8'))) checked.warnings.push(`api/${file}: regions in config has no effect, because every route runs in Tokyo.`);
  }
  // An app without (req, res) routes keeps the Worker that has no code for them.
  const result = isFromVercel ? await bundle(directory, routes, rules, plugins) : found.result;
  const helpers = Object.keys(result.inputs);
  const dropped = checked.routes.map(({ file }) => `api/${file}`).filter((file, i) => !routes.includes(checked.routes[i]!) && !helpers.includes(file));
  if (dropped.length) checked.warnings.push(`${dropped.join(', ')}: gets no address, because a name in the path starts with an underscore, as on Vercel. If it is a route, rename it.`);
  const early = findEarlyTimes(result.code).map(({ line, column }) => findPlace(result.places, line, column)).filter(place => /:\d+$/.test(place ?? ''));
  if (early.length) checked.warnings.push(`${[...new Set(early)].join(', ')}: ${EARLY}`);
  return { ...finish(result), routes, missing: checked.missing, warnings: [...checked.warnings, ...result.warnings ?? [], ...await findOtherScripts(api, Object.keys(found.result.inputs))] };
}
