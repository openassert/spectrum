// Who is running right now. Every slot runs one test at a time, and async context tells the slots
// of a process apart.
import { AsyncLocalStorage } from 'node:async_hooks';

import type { Library } from './cucumber.ts';
import type { FixtureStore } from './fixtures.ts';
import type { Instances } from './modules.ts';
import type { FileSuite } from './registry.ts';
import type { RunningTest } from './runner.ts';

export interface Limit { grep: string; max: number }

export interface Config {
  version: string;
  testDir: string;
  testMatch: string[];
  concurrency: number;
  reporter: { name: string; path: string; options: unknown }[];
  timeout: number;
  expectTimeout: number;
  maxResponseSize: number;
  retries: number;
  grep: string | null;
  grepInvert: string | null;
  limits: Limit[];
  exclusive: string | null;
  backoff: { enabled: boolean; statuses: number[] };
  use: Record<string, unknown>;
  outputDir: string;
  forbidOnly: boolean;
  shard: { current: number; total: number } | null;
  /** By spec file, if only some lines of it were asked for. */
  lines: Record<string, { line: number; column: number | null }[] | undefined>;
  /** Only filled in for the global setup. */
  files: string[];
  preload: string[];
  globalSetup: string | null;
  globalTeardown: string | null;
  cucumber: {
    worldParameters: Record<string, unknown>;
    require: string[];
    format: { name: string; /** A file. The terminal if there is none. */ target: string | null; path: string | null }[];
    /** A path if they come from a module. */
    formatOptions: Record<string, any> | string;
  } | null;
}

/** Whether somebody wants to hear about every test. */
export const isFollowed = ({ reporter, cucumber }: Config): boolean => reporter.length > 0 || Boolean(cucumber?.format.length);

/** The equivalent of one worker process: own module copies, own globals, own worker fixtures. */
export interface Slot {
  index: number;
  /** Its own copies of the project's modules. */
  modules: Instances;
  globals: Map<string, unknown>;
  /** Environment variables this slot changed. `undefined` stands for a removed one. */
  environment: Map<string, string | undefined>;
  files: Map<string, Promise<FileSuite>>;
  matchers: Map<string, unknown>;
  workerFixtures: FixtureStore;
  test?: RunningTest;
  /** Step definitions and hooks, for Cucumber features. */
  library: Library;
  /** The World of the scenario that is running. */
  world?: object;
  /** What `BeforeAll` and `AfterAll` hooks have as `this`. */
  runContext?: object;
}

/** One piece of user code: a test body, a hook or a fixture. Ending it cancels its requests. */
export class Scope {
  readonly slot: Slot;
  readonly label: string;
  readonly file?: FileSuite;
  /** Whether a package is being loaded, which happens once for all slots. */
  package = false;
  readonly requests = new Map<symbol, { label: string; startedAt: number; cancel: (reason: Error) => void }>();
  ended = false;

  constructor(slot: Slot, label: string, file?: FileSuite) {
    this.slot = slot;
    this.label = label;
    this.file = file;
  }

  /** What it is waiting for, for messages about timeouts. */
  pending(): string {
    const now = performance.now();
    return [...this.requests.values()].map(({ label, startedAt }) => `\n  waiting ${Math.round(now - startedAt)}ms for ${label}`).join('');
  }

  end(): void {
    this.ended = true;
    for (const { cancel } of [...this.requests.values()]) {
      cancel(new Error(`Request cancelled because the ${this.label} timed out`));
    }
  }
}

const storage = new AsyncLocalStorage<Scope>();

export const currentScope = (): Scope | undefined => storage.getStore();
export const runInScope = <T>(scope: Scope, callback: () => T): T => storage.run(scope, callback);

/** Loads a package, whose state belongs to all slots of the process. */
export function runPackage<T>(load: () => T): T {
  const current = currentScope();
  if (!current) {
    return load();
  }
  const scope = new Scope(current.slot, 'package', current.file);
  scope.package = true;
  return runInScope(scope, load);
}

export function currentTest(caller: string): RunningTest {
  const test = currentScope()?.slot.test;
  if (!test) {
    throw new Error(`${caller} can only be used while a test is running`);
  }
  return test;
}

/**
 * Gives every slot its own view of `process.env`. Code often switches a test to another backend by
 * setting a variable, and concurrent tests must not follow it there.
 */
export function isolateEnvironment(): void {
  const outside = process.env;
  const changes = () => currentScope()?.slot.environment;
  process.env = new Proxy(outside, {
    get(target, name) {
      const own = changes();
      return typeof name === 'string' && own?.has(name) ? own.get(name) : Reflect.get(target, name);
    },
    set(target, name, value) {
      const own = changes();
      if (own && typeof name === 'string') {
        own.set(name, String(value));
        return true;
      }
      return Reflect.set(target, name, value);
    },
    deleteProperty(target, name) {
      const own = changes();
      if (own && typeof name === 'string') {
        own.set(name, undefined);
        return true;
      }
      return Reflect.deleteProperty(target, name);
    },
    has(target, name) {
      const own = changes();
      return typeof name === 'string' && own?.has(name) ? own.get(name) !== undefined : Reflect.has(target, name);
    },
    ownKeys(target) {
      const own = changes();
      const names = Reflect.ownKeys(target).filter(name => !own?.has(name as string));
      return own ? [...names, ...[...own].filter(([, value]) => value !== undefined).map(([name]) => name)] : names;
    },
    getOwnPropertyDescriptor(target, name) {
      const own = changes();
      if (typeof name !== 'string' || !own?.has(name)) {
        return Reflect.getOwnPropertyDescriptor(target, name);
      }
      const value = own.get(name);
      return value === undefined ? undefined : { value, writable: true, enumerable: true, configurable: true };
    },
    defineProperty(target, name, descriptor) {
      const own = changes();
      if (own && typeof name === 'string') {
        own.set(name, String(descriptor.value));
        return true;
      }
      return Reflect.defineProperty(target, name, descriptor);
    }
  });
}

/**
 * Backs names that project code assigns on the global object with per-slot storage. `global.x = 1`
 * in one test is invisible to tests in other slots, as it would be in another process.
 */
export function isolateGlobals(names: string[]): void {
  for (const name of names) {
    const existing = Object.getOwnPropertyDescriptor(globalThis, name);
    if (existing && !existing.configurable) {
      continue;
    }
    let outside: unknown = Reflect.get(globalThis, name);
    Object.defineProperty(globalThis, name, {
      configurable: true,
      enumerable: existing?.enumerable ?? true,
      get: () => {
        const globals = currentScope()?.slot.globals;
        return globals?.has(name) ? globals.get(name) : outside;
      },
      set: value => {
        const globals = currentScope()?.slot.globals;
        if (globals) {
          globals.set(name, value);
        } else {
          outside = value;
        }
      }
    });
  }
}
