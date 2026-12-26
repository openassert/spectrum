// The Node side of the protocol: loads spec files into slots and runs what it is told to run.
import { relative } from 'node:path';
import { pathToFileURL } from 'node:url';

import { connectToParent } from './connection.ts';
import type { Connection } from './connection.ts';
import { isolateChildProcesses } from './child-processes.ts';
import { longestBlock, startClock } from './clock.ts';
import { currentScope, isolateEnvironment, isolateGlobals, runInScope, Scope } from './context.ts';
import type { Config, Slot } from './context.ts';
import { configureErrors, reportError } from './errors.ts';
import type { CompiledModule } from './errors.ts';
import { configureExpect } from './expect.ts';
import { FixtureStore } from './fixtures.ts';
import { startGlobalHost } from './global-host.ts';
import { installHelpers } from './helpers.ts';
import { collect, FileSuite } from './registry.ts';
import { startReporterHost } from './reporter-host.ts';
import { configureRequests, configureResponseSize, requestCount } from './request.ts';
import { stopWorkerFixtures, UnitRunner } from './runner.ts';

interface Manifest { root: string; config: Config; globals: string[] }
interface Load { t: 'load'; run: number | null; file: number; path: string; slot: number }
interface Run { t: 'run'; run: number; path: string; slot: number; tests: number[]; retry: number; serial: boolean }
type Command = Load | Run | { t: 'exit' };

const HEARTBEAT = 500;

export function start(manifest: Manifest, modules: Map<string, CompiledModule>): void {
  configureErrors({ modules, root: manifest.root });
  installHelpers();
  configureExpect(manifest.config.expectTimeout);
  configureResponseSize(manifest.config.maxResponseSize);
  if (process.env.SPECTRUM_ROLE === 'global') {
    startGlobalHost(manifest);
  } else if (process.env.SPECTRUM_ROLE === 'reporters') {
    startReporterHost(manifest);
  } else {
    new Host(manifest).connect();
  }
}

/** Everything a new worker process would start without. */
function freshState(index: number): Omit<Slot, 'index' | 'generation'> {
  return {
    globals: new Map(),
    // The names Playwright uses. Suites read them to tell a worker from the process that lists tests.
    environment: new Map([['TEST_WORKER_INDEX', String(index)], ['TEST_PARALLEL_INDEX', String(index)]]),
    files: new Map(),
    matchers: new Map(),
    workerFixtures: new FixtureStore()
  };
}

class Host {
  private readonly manifest: Manifest;
  private readonly config: Config;
  private readonly slots: Slot[];
  private connection!: Connection;
  private preloaded?: Promise<void>;

  constructor(manifest: Manifest) {
    this.manifest = manifest;
    this.config = manifest.config;
    this.slots = Array.from({ length: Number(process.env.SPECTRUM_SLOTS) }, (_, position) => {
      const index = Number(process.env.SPECTRUM_FIRST_SLOT) + position;
      return { index, generation: 0, ...freshState(index) };
    });
    isolateGlobals(manifest.globals);
    isolateEnvironment();
    isolateChildProcesses();
    const { backoff } = this.config;
    configureRequests(backoff.enabled ? backoff.statuses : [], () => this.send({ t: 'pushback' }));
  }

  connect(): void {
    this.connection = connectToParent<Command>(command => {
      this.execute(command).catch(error => this.send({ t: 'stray', error: reportError(error) }));
    });
    this.watchProcess();
    startClock();
    setInterval(() => this.send({ t: 'ping' }), HEARTBEAT);
  }

  private send(message: object): void {
    this.connection.send(message);
  }

  /** Attributes output, stray errors and exits to the test that caused them. */
  private watchProcess(): void {
    for (const stream of [process.stdout, process.stderr]) {
      const write = stream.write.bind(stream);
      stream.write = ((chunk: string | Uint8Array, ...rest: any[]) => {
        const test = currentScope()?.slot.test;
        if (!test) {
          return write(chunk, ...rest);
        }
        test.write(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        const callback = rest.find(argument => typeof argument === 'function');
        callback?.();
        return true;
      }) as typeof stream.write;
    }
    const caught = (error: unknown) => {
      const scope = currentScope();
      if (scope?.ended) {
        return;
      }
      if (scope?.slot.test) {
        scope.slot.test.fail(error);
      } else {
        this.send({ t: 'stray', error: reportError(error) });
      }
    };
    process.on('uncaughtException', caught);
    process.on('unhandledRejection', caught);
    const exit = process.exit.bind(process);
    process.exit = ((code?: number) => {
      if (currentScope()) {
        throw new Error(`process.exit(${code ?? ''}) was called. It would stop every test in this process.`);
      }
      exit(code);
    }) as typeof process.exit;
    // The parent decides when to stop, so that running tests can clean up.
    process.on('SIGINT', () => {});
  }

  private async execute(command: Command): Promise<void> {
    if (command.t === 'load') {
      await this.load(command);
    } else if (command.t === 'run') {
      await this.run(command);
    } else {
      await this.exit();
    }
  }

  private file(slot: Slot, path: string, wantLines: boolean): Promise<FileSuite> {
    let loading = slot.files.get(path);
    if (!loading) {
      const file = new FileSuite(path, wantLines);
      const scope = new Scope(slot, 'spec file', file);
      loading = this.preload().then(() => runInScope(scope, async () => {
        await import(`${pathToFileURL(path).href}?spectrum=${slot.index}.${slot.generation}`);
        file.loaded = true;
        return file;
      }));
      slot.files.set(path, loading);
    }
    return loading;
  }

  /** Runs outside of all slots, so every slot starts from the variables and globals that are set here. */
  private preload(): Promise<void> {
    this.preloaded ??= (async () => {
      for (const path of this.config.preload) {
        await import(pathToFileURL(path).href);
      }
    })();
    return this.preloaded;
  }

  private async load({ run, file, path, slot }: Load): Promise<void> {
    try {
      const suite = await this.file(this.slots[slot], path, true);
      this.send({ t: 'loaded', run, file, tests: collect(suite, relative(this.manifest.root, path), this.config) });
    } catch (error) {
      this.send({ t: 'loaded', run, file, tests: [], error: reportError(error) });
    }
  }

  private async run({ run, path, slot: index, tests, retry, serial }: Run): Promise<void> {
    const slot = this.slots[index];
    let healthy = true;
    try {
      const file = await this.file(slot, path, false);
      const runner = new UnitRunner(slot, file, this.config, retry);
      for (const [position, ordinal] of tests.entries()) {
        const test = file.tests[ordinal];
        if (!test) {
          throw new Error('The test disappeared when its file was loaded again. Tests must be the same on every load.');
        }
        if (this.config.reporter.length > 0) {
          this.send({ t: 'started', run, ordinal, worker: slot.index, startedAt: Date.now() });
        }
        const attempt = await runner.run(test, file.tests[tests[position + 1]]);
        healthy &&= attempt.ok;
        this.send({ t: 'result', run, ordinal, attempt });
        if (serial && !attempt.ok) {
          break;
        }
      }
    } catch (error) {
      healthy = false;
      slot.test = undefined;
      const attempt = { status: 'failed', ok: false, startedAt: Date.now(), duration: 0, errors: [reportError(error)] };
      this.send({ t: 'result', run, ordinal: tests[0], attempt });
    }
    if (!healthy) {
      await this.reset(slot);
    }
    this.send({ t: 'done', run });
  }

  /** After a failure nothing is known about the state left behind, so the slot starts over. */
  private async reset(slot: Slot): Promise<void> {
    await this.stopFixtures(slot);
    Object.assign(slot, freshState(slot.index));
    slot.generation += 1;
  }

  private async stopFixtures(slot: Slot): Promise<void> {
    for (const error of await stopWorkerFixtures(slot, this.config)) {
      this.send({ t: 'stray', error: reportError(error) });
    }
  }

  private async exit(): Promise<void> {
    await Promise.all(this.slots.map(slot => this.stopFixtures(slot)));
    const { user, system } = process.cpuUsage();
    const stats = {
      cpuMs: (user + system) / 1000,
      rssMb: process.resourceUsage().maxRSS / 1024,
      maxBlockMs: longestBlock,
      requests: requestCount
    };
    this.send({ t: 'bye', stats });
    this.connection.end();
  }
}
