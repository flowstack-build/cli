// `flowstack init` copies this file into apps, next to check-routes.ts.

/**
 * Which file and line each part of a bundle comes from. It is a part of the app's Worker, which nobody but Cloudflare reads,
 * and holds names and numbers, but no code.
 */
export interface Places {
  /** The app's own files, then those of packages, which get no line, and then Flowstack's. */
  files: string[];
  /** How many of them are the app's own. */
  own: number;
  /** For every CHUNK lines, where another line of a file begins: rows, columns, files and lines since the last one, as in a source map. */
  chunks: string[];
}

/** Reading a place takes only one chunk, so that naming a line costs the app next to no CPU time. */
const CHUNK = 256;
/** Of a server that a framework built, the lines can take megabytes, and name only lines of the build. Then the names of files must do. */
const MAX_LENGTH = 500_000;
const DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const OURS = "Flowstack's own code";
/** What stands in the code of the log until the bundle is done. */
export const PLACES = 'flowstack:places';

function encode(value: number): string {
  let rest = value < 0 ? -value * 2 + 1 : value * 2;
  let text = '';
  do {
    text += DIGITS[rest % 32 + (rest >= 32 ? 32 : 0)];
    rest = Math.floor(rest / 32);
  } while (rest);
  return text;
}

/** Finds the place of a line and a column, both counted from 1. The Worker has a copy, so this uses nothing from outside. */
export function findPlace({ files, own, chunks }: Places, line: number, column: number): string | undefined {
  const text = chunks[Math.floor((line - 1) / 256)] ?? '';
  let position = 0;
  const next = () => {
    let value = 0;
    for (let shift = 0; ; shift += 5) {
      const digit = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.indexOf(text[position++]!);
      value += (digit & 31) << shift;
      if (digit < 32) return value & 1 ? -(value >> 1) : value >> 1;
    }
  };
  let [row, start, file, source] = [0, 0, 0, 0];
  let found: string | undefined;
  while (position < text.length) {
    const rows = next();
    row += rows;
    start = (rows ? 0 : start) + next();
    file += next();
    source += next();
    if (row > (line - 1) % 256 || row === (line - 1) % 256 && start > column - 1) break;
    found = file < own ? files[file] + ':' + source : files[file];
  }
  return found;
}

/**
 * Names the files and lines of the app in a stack, or in what Cloudflare says about code that does not start, in place of those of the
 * bundle. The deploy API adds run.js or server.js and object.js to it, and fetch.js. The Worker has a copy, so this uses nothing from outside, and gets findPlace.
 */
export function locate(text: string, places: Places, find: typeof findPlace): string {
  return text.replace(/(?<![\w.\/-])(?:(?:file:\/\/\/bundle\/)?worker\.js:(\d+):(\d+)|file:\/\/\/bundle\/(?:run|server|object|fetch)\.js:\d+:\d+)/g,
    (place, line, column) => (line ? find(places, Number(line), Number(column)) : places.files.at(-1)) ?? place);
}

const isPackage = (source: string) => source.split('/').includes('node_modules');

/** A source map has addresses, such as api/%5Bcoin%5D.ts for api/[coin].ts. One that is none is a name already. */
function nameOf(source: string): string {
  try { return decodeURIComponent(source); } catch { return source; }
}

/** Reads the source map of a bundle. `ours` names the code that Flowstack adds, next to that of plugins, whose names have a colon. */
export function readPlaces(map: string, ours: string[], hasLines = true): Places {
  const { sources: addresses, mappings } = JSON.parse(map) as { sources: string[]; mappings: string };
  const sources = addresses.map(nameOf);
  const isOurs = (source: string) => ours.includes(source) || /^[\w-]+:/.test(source);
  const own = sources.filter(source => !isOurs(source) && !isPackage(source));
  const files = [...own, ...sources.filter(source => !isOurs(source) && isPackage(source)), OURS];
  const indexes = sources.map(source => isOurs(source) ? files.length - 1 : files.indexOf(source));
  const ownCount = hasLines ? own.length : 0;

  const chunks: string[] = [];
  let chunk = '';
  // What the last entry of this chunk says, and what is true at the current place.
  let [row, column, file, line] = [0, 0, 0, 0];
  let now: [file: number, line: number] | undefined;
  let isNew = true;
  let position = 0;
  let [source, sourceLine] = [0, 0];
  const digits = new Map([...DIGITS].map((digit, i) => [digit, i]));
  const next = () => {
    let value = 0;
    for (let factor = 1; ; factor *= 32) {
      const digit = digits.get(mappings[position++]!)!;
      value += digit % 32 * factor;
      if (digit < 32) return value % 2 ? -(value - 1) / 2 : value / 2;
    }
  };
  const add = (atRow: number, atColumn: number) => {
    const [nextFile, nextLine] = now!;
    chunk += encode(atRow - row) + encode(atRow === row ? atColumn - column : atColumn) + encode(nextFile - file) + encode(nextLine - line);
    [row, column, file, line] = [atRow, atColumn, nextFile, nextLine];
    isNew = false;
  };
  for (let generated = 0; ; generated++) {
    const inChunk = generated % CHUNK;
    if (inChunk === 0) {
      if (generated) chunks.push(chunk);
      chunk = '';
      [row, column, file, line, isNew] = [0, 0, 0, 0, true];
      if (now) add(0, 0);
    }
    let start = 0;
    while (position < mappings.length && mappings[position] !== ';') {
      if (mappings[position] === ',') { position++; continue; }
      start += next();
      if (position >= mappings.length || /[,;]/.test(mappings[position]!)) continue;
      source += next();
      sourceLine += next();
      next();
      if (position < mappings.length && !/[,;]/.test(mappings[position]!)) next();
      const index = indexes[source]!;
      // Packages get no line, so that it does not take room.
      now = [index, index < ownCount ? sourceLine + 1 : line];
      if (isNew || now[0] !== file || now[1] !== line) add(inChunk, start);
    }
    if (position++ >= mappings.length) break;
  }
  chunks.push(chunk);
  const isLong = chunks.reduce((sum, { length }) => sum + length, 0) > MAX_LENGTH;
  return isLong && hasLines ? readPlaces(map, ours, false) : { files, own: ownCount, chunks };
}

/** A pattern for a text in the code of large bundles, where esbuild breaks long lines also inside of strings, with a backslash. Such a break can come right after the first quote. */
export const breakable = (text: string) => ['', ...text, ''].join('(?:\\\\\\n)?');
/** What stands in the place of a string with such breaks ends in the same line and column, so that the places after it stay right. */
export function breaksOf(text: string): string {
  const [, ...rest] = text.split('\n');
  return rest.length ? '\n'.repeat(rest.length) + ' '.repeat(rest.at(-1)!.length) : '';
}

/** Puts the places into the code of the log. */
export const withPlaces = (code: string, places: Places) => code.replace(new RegExp(`"${breakable(PLACES)}"`), text => JSON.stringify(places) + breaksOf(text));
