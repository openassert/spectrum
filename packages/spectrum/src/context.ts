// Who is running right now. Every slot runs one test at a time, and async context tells the slots
// of a process apart.
import { AsyncLocalStorage } from 'node:async_hooks';

import type { FixtureStore } from './fixtures.ts';
import type { FileSuite } from './registry.ts';
import type { RunningTest } from './runner.ts';

export interface Limit { grep: string; max: number }

export interface Config {
  timeout: number;
  expectTimeout: number;
  retries: number;
  grep: string | null;
  grepInvert: string | null;
  limits: Limit[];
  exclusive: string | null;
  backoff: { enabled: boolean; statuses: number[] };
  use: Record<string, unknown>;
  outputDir: string;
  globalSetup: string | null;
  globalTeardown: string | null;
}

/** The equivalent of one worker process: own module copies, own globals, own worker fixtures. */
export interface Slot {
  index: number;
  /** Grows whenever the slot starts over with fresh state. */
  generation: number;
  globals: Map<string, unknown>;
  files: Map<string, Promise<FileSuite>>;
  matchers: Map<string, unknown>;
  workerFixtures: FixtureStore;
  test?: RunningTest;
}

/** One piece of user code: a test body, a hook or a fixture. Ending it cancels its requests. */
export class Scope {
  readonly slot: Slot;
  readonly label: string;
  readonly file?: FileSuite;
  readonly requests = new Map<symbol, { label: string; startedAt: number; cancel: (reason: Error) => void }>();
  ended = false;

  constructor(slot: Slot, label: string, file?: FileSuite) {
    this.slot = slot;
    this.label = label;
    this.file = file;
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

export function currentTest(caller: string): RunningTest {
  const test = currentScope()?.slot.test;
  if (!test) {
    throw new Error(`${caller} can only be used while a test is running`);
  }
  return test;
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
