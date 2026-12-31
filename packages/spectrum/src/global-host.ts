// Runs the project's global setup and teardown. A hook file either exports a function, or it is a
// plain script that does its work while it loads and is done when nothing is left to wait for.

import { startClock } from './clock.ts';
import { connectToParent, ignoreSignals } from './connection.ts';
import type { Config } from './context.ts';
import { reportError } from './errors.ts';
import type { ReportedError } from './errors.ts';
import { importFile } from './modules.ts';

/** What a global setup or teardown function receives. */
export interface GlobalConfig {
  rootDir: string;
  use: Record<string, unknown>;
  /** Which tests were asked for, so that a setup can prepare only what they need. */
  grep: RegExp | undefined;
  grepInvert: RegExp | undefined;
  /** Absolute paths of all spec files that were found, or of those that the command line names. */
  files: string[];
  /** The one implicit project, for hooks that were written for Playwright. */
  projects: { name: string; use: Record<string, unknown> }[];
  /**
   * Holds spec files back until a promise resolves, while all other tests already run. Files are
   * paths or patterns relative to the root. Call it before the setup function returns.
   */
  defer(files: string | string[], until: Promise<unknown>): void;
}

type Hook = (config: GlobalConfig) => unknown;
interface Command { t: 'setup' | 'teardown' }

const EXIT = new Error('process.exit() was called');

export function startGlobalHost({ root, config }: { root: string; config: Config }): void {
  const { globalSetup, globalTeardown, use, grep, grepInvert, files } = config;
  const connection = connectToParent<Command>(command => {
    void (command.t === 'setup' ? setUp() : tearDown());
  });
  const deferred: { id: number; files: string[]; until: Promise<unknown> }[] = [];
  const argument: GlobalConfig = {
    rootDir: root,
    use,
    grep: grep ? new RegExp(grep) : undefined,
    grepInvert: grepInvert ? new RegExp(grepInvert) : undefined,
    files,
    projects: [{ name: '', use }],
    defer(files, until) {
      if (!running) {
        throw new Error('defer() must be called before the global setup returns');
      }
      // The files report a rejection. It must not count as unhandled before they get to it.
      until.catch(() => {});
      deferred.push({ id: deferred.length, files: [files].flat(), until });
    }
  };
  /** Errors that happened while no hook was running, for example in a server the setup started. */
  const strays: ReportedError[] = [];
  let running: PromiseWithResolvers<void> | undefined;
  let cleanUp: unknown;

  const caught = (error: unknown) => {
    if (error === EXIT) {
      return;
    }
    if (running) {
      running.reject(error);
    } else {
      strays.push(reportError(error));
    }
  };
  process.on('uncaughtException', caught);
  process.on('unhandledRejection', caught);
  // Scripts often end like this. The process still has to run the teardown, so only the hook ends.
  process.exit = ((code: number = Number(process.exitCode ?? 0)) => {
    if (Number(code) === 0) {
      running?.resolve();
    } else {
      running?.reject(new Error(`process.exit(${code}) was called`));
    }
    throw EXIT;
  }) as typeof process.exit;
  // The parent decides when to stop, so that hooks can finish.
  ignoreSignals();
  startClock();

  /** Waits for a hook. Our own socket does not count as work that is left to wait for. */
  async function perform(work: () => Promise<{ script: boolean }>): Promise<ReportedError[]> {
    running = Promise.withResolvers<void>();
    process.exitCode = undefined;
    const idle = Promise.withResolvers<void>();
    let pending = true;
    const onIdle = () => {
      connection.socket.ref();
      if (pending) {
        idle.reject(new Error('It waits for something that can never happen, such as a promise that nobody resolves'));
      } else {
        idle.resolve();
      }
    };
    process.once('beforeExit', onIdle);
    connection.socket.unref();
    try {
      const finished = work().then(({ script }) => {
        pending = false;
        return script ? idle.promise : undefined;
      });
      await Promise.race([finished, running.promise, idle.promise]);
      if (process.exitCode) {
        throw new Error(`process.exitCode was set to ${process.exitCode}`);
      }
      return [];
    } catch (error) {
      return [reportError(error)];
    } finally {
      process.off('beforeExit', onIdle);
      connection.socket.ref();
      process.exitCode = undefined;
      running = undefined;
    }
  }

  async function runFile(path: string, onResult: (result: unknown) => void): Promise<{ script: boolean }> {
    process.argv[1] = path;
    const { default: hook } = await importFile(path) as { default?: unknown };
    if (typeof hook !== 'function') {
      return { script: true };
    }
    onResult(await (hook as Hook)(argument));
    return { script: false };
  }

  async function setUp(): Promise<void> {
    const before = { ...process.env };
    const errors = globalSetup ? await perform(() => runFile(globalSetup, result => {
      cleanUp = result;
    })) : [];
    const names = new Set([...Object.keys(before), ...Object.keys(process.env)]);
    const environment = Object.fromEntries([...names]
      .filter(name => before[name] !== process.env[name])
      .map(name => [name, process.env[name] ?? null]));
    connection.send({ t: 'finished', errors, environment, deferred: deferred.map(({ id, files }) => ({ id, files })) });
    for (const { id, until } of deferred) {
      until.then(
        () => connection.send({ t: 'ready', id }),
        error => connection.send({ t: 'ready', id, error: reportError(error) })
      );
    }
  }

  async function tearDown(): Promise<void> {
    // Work that is still going on may create things that the teardown has to clean up.
    await Promise.allSettled(deferred.map(({ until }) => until));
    const errors = strays.splice(0);
    if (typeof cleanUp === 'function') {
      errors.push(...await perform(async () => {
        await (cleanUp as () => unknown)();
        return { script: false };
      }));
    }
    if (globalTeardown) {
      errors.push(...await perform(() => runFile(globalTeardown, () => {})));
    }
    connection.send({ t: 'finished', errors });
  }
}
