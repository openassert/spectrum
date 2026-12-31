// Turns thrown values into reports that point at the original TypeScript.
import { SourceMap } from 'node:module';
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspect } from 'node:util';

import { UNNAMED } from './modules.ts';
import type { CompiledModule } from './modules.ts';

interface Origin { map: string; /** What each import is called in the source, if it is not the name that the other module gives it. */ names: Record<string, string>[] }

export interface ReportedError {
  /** The error's class. Empty when something else than an error was thrown. */
  name: string;
  message: string;
  /** The source lines around the error. */
  snippet: string;
  /** Calls with original positions and absolute paths. */
  stack: string;
  /** The project's own frames, for people to read. */
  location: string | null;
  position: { file: string; line: number; column: number } | null;
}

export class SkipError extends Error {}

let modules = new Map<string, CompiledModule>();
let root = '';
let mapFile = '';
let origins: Record<string, Origin> | undefined;
let runtime = { url: '', path: '' };
const maps = new Map<string, SourceMap | null>();

export function configureErrors(options: { modules: Map<string, CompiledModule>; root: string; maps: string }): void {
  ({ modules, root, maps: mapFile } = options);
  const url = new URL('.', import.meta.url);
  runtime = { url: url.href, path: fileURLToPath(url) };
}

/** Read on first use only, since most runs have no failures. */
function originOf(url: string): Origin | undefined {
  const module = modules.get(url);
  origins ??= module && JSON.parse(readFileSync(mapFile, 'utf8')) as Record<string, Origin>;
  return module && origins?.[module.path];
}

function sourceMap(url: string): SourceMap | null {
  let map = maps.get(url);
  if (map === undefined) {
    const json = originOf(url)?.map;
    map = json ? new SourceMap(JSON.parse(json)) : null;
    maps.set(url, map);
  }
  return map;
}

interface Frame { path: string; line: number; column: number }

/** Lines of compiled modules, for those that were asked about. */
const compiled = new Map<string, string[]>();

/**
 * The call of an import is compiled to `(0, module.name)()`, and Node places it at the second bracket instead of the name.
 * Returns how long that name is in the source.
 */
function calleeLength(url: string, line: number, column: number): number {
  let lines = compiled.get(url);
  if (!lines) {
    lines = modules.get(url)?.code.split('\n') ?? [];
    compiled.set(url, lines);
  }
  const callee = /\(0, __vite_ssr_import_(\d+)__\.([\w$]+)\)$/.exec(lines[line - 1]?.slice(0, column - 1) ?? '');
  return callee ? (originOf(url)?.names[Number(callee[1])]?.[callee[2]] ?? callee[2]).length : 0;
}

export function originalPosition(url: string, line: number, column: number): Frame | undefined {
  const module = modules.get(url);
  if (module?.adopted) {
    return { path: module.path, line, column };
  }
  const entry = module && sourceMap(url)?.findEntry(line - 1, column - 1);
  if (!module || !entry || !('originalLine' in entry)) {
    return undefined;
  }
  const back = calleeLength(url, line, column);
  return { path: module.path, line: entry.originalLine + 1, column: entry.originalColumn + 1 - (back <= entry.originalColumn ? back : 0) };
}

/** How the place of a call begins. Some libraries turn the addresses in their errors into paths. */
const START = '(?:file:\\/\\/|\\/|[A-Za-z]:[\\\\/])';
/** Folders may have brackets in their names. What stands before the last ` (` is the name of a function, which may look like a path. */
const FRAME = new RegExp(`(${START}(?:(?! \\(${START}).)*?):(\\d+):(\\d+)`);

const urlOf = (address: string): string => (address.startsWith('file:') ? address : pathToFileURL(address).href);

/** What Node says about an error, with the names from the source. It quotes the compiled code, which numbers its imports. */
export function readable(message: string, error: Error): string {
  if (!message.includes('__vite_ssr_')) {
    return message;
  }
  // Only Node's own errors are sure to come from where they quote.
  const match = error instanceof TypeError || error instanceof ReferenceError ? FRAME.exec(String(error.stack).replace(message, '')) : null;
  const names = match ? originOf(urlOf(match[1]))?.names : undefined;
  return message
    .replace(/\(0 , (__vite_ssr_import_\d+__(?:\.[\w$]+)?)\)/g, '$1')
    .replace(/__vite_ssr_import_(\d+)__(?:\.([\w$]+))?/g, (_, index: string, name?: string) => {
      const { '*': namespace, ...others } = names?.[Number(index)] ?? {};
      return namespace ? [namespace, name].filter(Boolean).join('.') : others[name!] ?? name ?? 'import';
    })
    .replaceAll(UNNAMED, 'default')
    .replaceAll('__vite_ssr_import_meta__', 'import.meta');
}

/** The calls that led to a function of the runner. */
export function callStack(below: Function, depth = 100): string {
  const holder: { stack?: string } = {};
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = depth;
  Error.captureStackTrace(holder, below);
  Error.stackTraceLimit = limit;
  return holder.stack ?? '';
}

/** Where compiled code called a function of the runner. */
export function callerFrame(below: Function): { url: string; line: number; column: number } | undefined {
  const match = FRAME.exec(callStack(below, 1));
  return match ? { url: urlOf(match[1]), line: Number(match[2]), column: Number(match[3]) } : undefined;
}

/** The project's own frames, innermost first. */
export function projectFrames(stack: string): Frame[] {
  const frames: Frame[] = [];
  for (const line of stack.split('\n')) {
    const match = FRAME.exec(line);
    const url = match && urlOf(match[1]);
    if (url && !url.startsWith(runtime.url)) {
      const frame = originalPosition(url, Number(match[2]), Number(match[3]));
      if (frame) {
        frames.push(frame);
      }
    }
  }
  return frames;
}

export const place = ({ path, line, column }: Frame): string => `${relative(root, path)}:${line}:${column}`;

function excerpt({ path, line, column }: Frame): string {
  try {
    const lines = readFileSync(path, 'utf8').split('\n');
    const from = Math.max(0, line - 2);
    return lines.slice(from, line + 1).flatMap((text, index) => {
      const number = from + index + 1;
      const row = `${number === line ? '>' : ' '} ${String(number).padStart(4)} | ${text}`;
      return number === line ? [row, `       | ${' '.repeat(column - 1)}^`] : [row];
    }).join('\n');
  } catch {
    return '';
  }
}

/** A line of a stack, with the position in the original file. */
function originalLine(line: string): string {
  const match = FRAME.exec(line);
  if (!match) {
    return line;
  }
  const url = urlOf(match[1]);
  const { path, line: row, column } = originalPosition(url, Number(match[2]), Number(match[3]))
    ?? { path: fileURLToPath(url), line: match[2], column: match[3] };
  return line.replace(match[0], `${path}:${row}:${column}`).replace(UNNAMED, 'default');
}

const isCall = (line: string): boolean => /^\s*at /.test(line);

/** Calls of the runner and of Node itself. Modules run as generators. */
const isForeign = (line: string): boolean => /\(?node:|^\s*at (\[object Generator\]|Generator)\.next \(<anonymous>\)$/.test(line) || line.includes(runtime.url) || line.includes(runtime.path);

/** An error as text: message, stack with original positions, and what caused it. */
export function describeError(error: Error): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  for (let each: unknown = error; each !== undefined && each !== null && !seen.has(each) && seen.size < 10;) {
    seen.add(each);
    if (!(each instanceof Error)) {
      parts.push(String(each));
      break;
    }
    const { message } = each;
    const lines = String(each.stack || message).replace(message, () => readable(message, each as Error)).split('\n').filter(line => !isCall(line) || !isForeign(line));
    // From where the runner called the project.
    if (/^\s+at new Promise \(<anonymous>\)$/.test(lines.at(-1)!)) {
      lines.pop();
    }
    parts.push(lines.map(line => (isCall(line) ? originalLine(line) : line)).join('\n'));
    each = each.cause;
  }
  return parts.join('\nCaused by: ');
}

/** The calls with original positions, without the runner's and Node's own ones. */
function originalStack(stack: string): string {
  return stack.split('\n').filter(line => isCall(line) && !isForeign(line)).map(originalLine).join('\n');
}

/** The line in the original file, if we compiled it. */
export const locate = ({ url, line, column }: { url: string; line: number; column: number }): number => (
  originalPosition(url, line, column)?.line ?? line
);

export function reportError(thrown: unknown): ReportedError {
  if (!(thrown instanceof Error)) {
    return { name: '', message: `Thrown: ${inspect(thrown)}`, snippet: '', stack: '', location: null, position: null };
  }
  const name = thrown.name && thrown.name !== 'Error' ? `${thrown.name}: ` : '';
  const text = readable(thrown.message, thrown);
  let message = text.startsWith(name) ? text : name + text;
  for (let cause = thrown.cause, depth = 0; cause !== undefined && depth < 5; depth += 1) {
    message += `\nCause: ${cause instanceof Error ? readable(cause.message, cause) : inspect(cause)}`;
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  const raw = String(thrown.stack ?? '');
  const frames = projectFrames(raw);
  const base = { name: thrown.name || 'Error', message, stack: originalStack(raw) };
  if (frames.length === 0) {
    // Where the runner itself creates an error, such as a timeout, tells nothing about the project.
    const trace = raw.includes(runtime.url) ? [] : raw.split('\n').filter(isCall).slice(0, 8);
    return { ...base, snippet: '', stack: base.stack || trace.join('\n'), location: null, position: null };
  }
  const [{ path, line, column }] = frames;
  return {
    ...base,
    snippet: excerpt(frames[0]),
    location: frames.slice(0, 4).map(place).join('\n    at '),
    position: { file: path, line, column }
  };
}
