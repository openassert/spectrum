// The Node side of the protocol: loads spec files into slots and runs what it is told to run.
import { randomUUID } from 'node:crypto';
import { relative } from 'node:path';

import { connectToParent, ignoreSignals } from './connection.ts';
import type { Connection } from './connection.ts';
import { isolateChildProcesses } from './child-processes.ts';
import { longestBlock, startClock } from './clock.ts';
import { configureBrowsers } from './browser.ts';
import { currentScope, isFollowed, isolateEnvironment, isolateGlobals, runInScope, runPackage, Scope } from './context.ts';
import type { Config, Slot } from './context.ts';
import { common, Library } from './cucumber.ts';
import type { Pickle } from './cucumber.ts';
import { configureErrors, reportError } from './errors.ts';
import { configureExpect } from './expect.ts';
import { FixtureStore } from './fixtures.ts';
import { startGlobalHost } from './global-host.ts';
import { installHelpers } from './helpers.ts';
import { configureModules, forgetFailures, importFile } from './modules.ts';
import type { CompiledModule } from './modules.ts';
import { collect, FileSuite } from './registry.ts';
import { startReporterHost } from './reporter-host.ts';
import { configureRequests, configureResponseSize, requestCount } from './request.ts';
import { stopWorkerFixtures, UnitRunner } from './runner.ts';
import type { Scenario } from './scenario-runner.ts';

interface Manifest { root: string; config: Config; globals: string[]; maps: string }
interface Load { t: 'load'; run: number | null; file: number; path: string; slot: number }
interface Run { t: 'run'; run: number; path: string; slot: number; tests: number[]; retry: number; serial: boolean }
interface ListSupport { t: 'support'; files: string[] }
interface Prepare { t: 'prepare'; slot: number; always: string[] }
interface RunScenario { t: 'scenario'; run: number; ordinal: number; slot: number; retry: number; scenario: Scenario }
type Key = [file: number, ordinal: number];
interface Candidate { key: Key; /** Only the first time. */ pickle: Pickle | null }
interface MayStart { t: 'mayStart'; candidates: Candidate[]; running: Candidate[]; room: number }
type Command = Load | Run | ListSupport | Prepare | RunScenario | MayStart | { t: 'exit' };

const HEARTBEAT = 500;

export function start(manifest: Manifest, modules: Map<string, CompiledModule>): void {
  configureModules({ modules, runPackage, requirePackages: Boolean(manifest.config.cucumber?.require.length) });
  configureErrors({ modules, root: manifest.root, maps: manifest.maps });
  installHelpers();
  configureExpect(manifest.config.expectTimeout);
  configureBrowsers({ root: manifest.root, expectTimeout: manifest.config.expectTimeout });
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
function freshState(index: number, config: Config): Omit<Slot, 'index'> {
  return {
    modules: new Map(),
    globals: new Map(),
    // The names Playwright and Cucumber use. Suites read them to tell a worker from the process that lists tests.
    environment: new Map(config.cucumber
      ? [['CUCUMBER_WORKER_ID', String(index)], ['CUCUMBER_TOTAL_WORKERS', String(config.concurrency)], ['CUCUMBER_PARALLEL', 'true']]
      : [['TEST_WORKER_INDEX', String(index)], ['TEST_PARALLEL_INDEX', String(index)]]),
    files: new Map(),
    matchers: new Map(),
    workerFixtures: new FixtureStore(),
    library: new Library(),
    world: undefined
  };
}

/** For a test that could not even start or end. */
const brokenAttempt = (error: unknown) => (
  { status: 'failed', ok: false, startedAt: Date.now(), duration: 0, errors: [reportError(error)] }
);

class Host {
  private readonly manifest: Manifest;
  private readonly config: Config;
  private readonly slots: Slot[];
  private connection!: Connection;
  private preloaded?: Promise<void>;
  /** Has loaded all step definitions. Never runs a scenario, but decides which may start. */
  private coordinator?: Slot;
  private listed?: Promise<void>;
  private readonly pickles = new Map<string, Pickle>();

  constructor(manifest: Manifest) {
    this.manifest = manifest;
    this.config = manifest.config;
    this.slots = Array.from({ length: Number(process.env.SPECTRUM_SLOTS) }, (_, position) => {
      const index = Number(process.env.SPECTRUM_FIRST_SLOT) + position;
      return { index, ...freshState(index, this.config) };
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
    ignoreSignals();
  }

  private async execute(command: Command): Promise<void> {
    if (command.t === 'load') {
      await this.load(command);
    } else if (command.t === 'run') {
      await this.run(command);
    } else if (command.t === 'support') {
      this.listed = this.listSupport(command);
      await this.listed;
    } else if (command.t === 'mayStart') {
      await this.listed;
      this.decide(command);
    } else if (command.t === 'prepare') {
      await this.prepare(command);
    } else if (command.t === 'scenario') {
      await this.runScenario(command);
    } else {
      await this.exit();
    }
  }

  private file(slot: Slot, path: string, wantLines: boolean): Promise<FileSuite> {
    let loading = slot.files.get(path);
    if (!loading) {
      const file = new FileSuite(path, wantLines, this.config.lines[path]);
      const scope = new Scope(slot, 'spec file', file);
      loading = this.preload().then(() => runInScope(scope, async () => {
        await importFile(path, slot.modules);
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
        await importFile(path);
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
      this.send({ t: 'result', run, ordinal: tests[0], attempt: brokenAttempt(error) });
    }
    if (!healthy) {
      await this.reset(slot);
    }
    this.send({ t: 'done', run });
  }

  private async listSupport({ files }: ListSupport): Promise<void> {
    try {
      await this.preload();
      const { describeSupport } = await import('./scenario-runner.ts');
      // On a slot of its own, since scenarios only load the files they need.
      const { index } = this.slots[0];
      const coordinator = { index, ...freshState(index, this.config) };
      coordinator.library.places = this.config.cucumber!.format.length > 0;
      const support = await describeSupport(coordinator, files, this.config);
      this.coordinator = support.ruled ? coordinator : undefined;
      this.send({ t: 'support', support });
    } catch (error) {
      this.send({ t: 'support', error: reportError(error) });
    }
  }

  private decide({ candidates, running, room }: MayStart): void {
    for (const { key, pickle } of [...candidates, ...running]) {
      if (pickle) {
        this.pickles.set(String(key), pickle);
      }
    }
    const started = running.map(({ key }) => this.pickles.get(String(key))!);
    const [allowed, refused]: [Key[], Key[]] = [[], []];
    try {
      const { library } = this.coordinator!;
      const rule = (library.parallelRule ?? common.parallelRule)!;
      runInScope(new Scope(this.coordinator!, 'setParallelCanAssign'), () => {
        for (const { key } of candidates) {
          if (allowed.length === room) {
            break;
          }
          const pickle = this.pickles.get(String(key))!;
          if (rule(pickle, started)) {
            allowed.push(key);
            started.push(pickle);
          } else {
            refused.push(key);
          }
        }
      });
      this.send({ t: 'decided', allowed, refused });
    } catch (error) {
      this.send({ t: 'decided', error: reportError(error) });
    }
  }

  private async prepare({ slot: index, always }: Prepare): Promise<void> {
    const slot = this.slots[index];
    try {
      await this.preload();
      const { prepareSlot } = await import('./scenario-runner.ts');
      await prepareSlot(slot, always, this.config);
      this.reportRunHooks(slot);
    } finally {
      this.send({ t: 'prepared', slot: index });
    }
  }

  /** As in Cucumber's workers, a slot keeps its state after a failure, and with it what `BeforeAll` hooks did. */
  private async runScenario({ run, ordinal, slot: index, retry, scenario }: RunScenario): Promise<void> {
    const slot = this.slots[index];
    let healthy = false;
    try {
      await this.preload();
      const { runScenario } = await import('./scenario-runner.ts');
      const id = randomUUID();
      const { attempt, usable } = await runScenario(slot, this.config, this.manifest.root, scenario, retry, id, () => {
        if (isFollowed(this.config)) {
          this.reportRunHooks(slot);
          this.send({ t: 'started', run, ordinal, worker: slot.index, startedAt: Date.now(), id });
        }
      });
      healthy = usable;
      this.send({ t: 'result', run, ordinal, attempt });
    } catch (error) {
      slot.test = undefined;
      this.send({ t: 'result', run, ordinal, attempt: brokenAttempt(error) });
    }
    if (!healthy) {
      await this.reset(slot);
    }
    this.send({ t: 'done', run });
  }

  private reportRunHooks({ library }: Slot): void {
    const hooks = library.runHooks.splice(0);
    if (hooks.length > 0 && this.config.cucumber!.format.length > 0) {
      this.send({ t: 'runHooks', hooks });
    }
  }

  /** After a failure nothing is known about the state left behind, so the slot starts over. */
  private async reset(slot: Slot): Promise<void> {
    await this.stopFixtures(slot);
    forgetFailures();
    Object.assign(slot, freshState(slot.index, this.config));
  }

  private async stopFixtures(slot: Slot): Promise<void> {
    for (const error of await stopWorkerFixtures(slot, this.config)) {
      this.send({ t: 'stray', error: reportError(error) });
    }
    if (slot.library.ready) {
      const { finishSlot } = await import('./scenario-runner.ts');
      for (const error of await finishSlot(slot, this.config)) {
        this.send({ t: 'stray', error });
      }
      this.reportRunHooks(slot);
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
