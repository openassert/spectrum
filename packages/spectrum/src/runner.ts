// Runs one test on one slot: fixtures, hooks, body, cleanup.
import { Deadline } from './clock.ts';
import { runInScope, Scope } from './context.ts';
import type { Config, Slot } from './context.ts';
import { readable, reportError, SkipError } from './errors.ts';
import type { ReportedError } from './errors.ts';
import { FixtureStore, parameterNames } from './fixtures.ts';
import type { Fixture, Invoke } from './fixtures.ts';
import type { StepRecord } from './scenario-runner.ts';
import { annotationsOf, applyModifier, fixturePool, tagsOf, testId, timeoutOf, titlesOf } from './registry.ts';
import type { FileSuite, Hook, Suite, Test } from './registry.ts';
import { TestInfo } from './test-info.ts';
import type { TestStatus } from './test-info.ts';

export interface Step { title: string; startedAt: number; duration: number; error?: string; steps: Step[] }

export interface Attempt {
  status: 'passed' | 'failed' | 'timedOut' | 'skipped';
  ok: boolean;
  /** Milliseconds since the epoch. */
  startedAt: number;
  duration: number;
  errors: ReportedError[];
  output: string;
  steps: Step[];
  annotations: { type: string; description?: string }[];
  attachments: { name: string; contentType: string; path?: string; /** Base64, only sent for reporters. */ body?: string }[];
  expectedStatus?: TestStatus;
  /** Whether another attempt could not end differently. */
  conclusive?: boolean;
  /** Only for formatters. */
  trace?: StepRecord[];
}

const OUTPUT_LIMIT = 256 * 1024;

export class TimeoutError extends Error {
  override name = 'TimeoutError';
}

/** Time for one phase of a test. When it runs out, the user code that is running is cut off. */
class Budget {
  private readonly deadline: Deadline;
  private readonly expiry: Promise<never>;
  private limit: number;
  current?: Scope;
  expired = false;

  constructor(limit: number, what: string) {
    this.limit = limit;
    let expire!: (error: Error) => void;
    this.expiry = new Promise<never>((_, reject) => {
      expire = reject;
    });
    this.expiry.catch(() => {});
    this.deadline = new Deadline(limit, () => {
      this.expired = true;
      expire(new TimeoutError(`${what} timeout of ${this.limit}ms exceeded${this.describe()}`));
      this.current?.end();
    });
  }

  private describe(): string {
    return this.current ? ` in the ${this.current.label}${this.current.pending()}` : '';
  }

  async run<T>(callback: () => Promise<T>): Promise<T> {
    try {
      return await Promise.race([callback(), this.expiry]);
    } finally {
      this.deadline.clear();
    }
  }

  set(limit: number): void {
    this.limit = limit;
    this.deadline.set(limit);
  }

  /** Runs user code in a scope of its own, unless time is already up. */
  invoke(slot: Slot): Invoke {
    return async <T>(label: string, callback: () => T | Promise<T>, fixture?: Fixture) => {
      if (this.expired) {
        throw new TimeoutError('Time is up');
      }
      const scope = new Scope(slot, label);
      const outer = this.current;
      this.current = scope;
      let own: Deadline | undefined;
      try {
        const work = runInScope(scope, async () => callback());
        if (!fixture?.timeout) {
          return await work;
        }
        return await Promise.race([work, new Promise<never>((_, reject) => {
          own = new Deadline(fixture.timeout!, () => {
            reject(new TimeoutError(`Timeout of ${fixture.timeout}ms exceeded in the ${label}`));
            scope.end();
          });
        })]);
      } finally {
        own?.clear();
        this.current = outer;
      }
    };
  }
}

export class RunningTest {
  readonly info: TestInfo;
  output = '';
  readonly steps: Step[] = [];
  private openSteps: Step[] = [];

  constructor(info: TestInfo) {
    this.info = info;
  }

  write(text: string): void {
    if (this.output.length < OUTPUT_LIMIT) {
      this.output += text;
    }
  }

  fail(error: unknown): void {
    this.info.errors.push(reportError(error));
  }

  /** The report about a test that has its final status. */
  finish(ok: boolean, startedAt: number, duration: number, config: Config): Attempt {
    const { info } = this;
    const saved = ok ? [] : info.saveAttachments();
    const reported = config.reporter.length > 0;
    return {
      status: info.status!,
      ok,
      startedAt,
      duration,
      errors: info.errors,
      output: this.output,
      steps: this.steps,
      annotations: info.annotations,
      attachments: info.attachments.map(({ name, contentType, body }, index) => ({
        name, contentType, path: saved[index]?.path, body: reported ? body.toString('base64') : undefined
      })),
      expectedStatus: info.expectedStatus
    };
  }

  /** Opens a step and returns how to close it. */
  begin(title: string): (error?: unknown) => void {
    const step: Step = { title, startedAt: Date.now(), duration: 0, steps: [] };
    const siblings = this.openSteps.at(-1)?.steps ?? this.steps;
    siblings.push(step);
    this.openSteps.push(step);
    const startedAt = performance.now();
    return (...failure) => {
      if (failure.length > 0) {
        const [error] = failure;
        step.error = error instanceof Error ? `${error.name}: ${readable(error.message, error)}`.split('\n')[0] : String(error);
      }
      step.duration = Math.round(performance.now() - startedAt);
      this.openSteps = this.openSteps.filter(open => open !== step);
    };
  }

  async step<T>(title: string, body: () => T | Promise<T>): Promise<T> {
    const end = this.begin(title);
    try {
      const result = await body();
      end();
      return result;
    } catch (error) {
      end(error);
      throw error;
    }
  }
}

/** Runs the tests of one unit in order and keeps `beforeAll` state between them. */
export class UnitRunner {
  private readonly slot: Slot;
  private readonly file: FileSuite;
  private readonly config: Config;
  private readonly retry: number;
  private readonly outputRoot: string;
  /** Suites whose `beforeAll` hooks ran, with the error if they failed. */
  private readonly entered = new Map<Suite, unknown>();

  constructor(slot: Slot, file: FileSuite, config: Config, retry: number) {
    this.slot = slot;
    this.file = file;
    this.config = config;
    this.retry = retry;
    this.outputRoot = config.outputDir;
  }

  /** `next` is the test that follows in the same unit. Suites without it are left. */
  async run(test: Test, next: Test | undefined): Promise<Attempt> {
    const { slot, config } = this;
    const { chain } = test.suite;
    const pool = fixturePool(test.layers, test.suite, config);
    let budget: Budget | undefined;
    const info = new TestInfo({
      title: test.title,
      id: testId(this.file, test),
      titlePath: [this.file.path, ...titlesOf(test)],
      file: this.file.path,
      line: test.place.line,
      tags: tagsOf(test),
      annotations: annotationsOf(test),
      retry: this.retry,
      slot: slot.index,
      timeout: timeoutOf(test.suite, config),
      outputRoot: this.outputRoot,
      project: { name: '', retries: config.retries, timeout: config.timeout, use: config.use },
      expectedStatus: test.expectFailure ? 'failed' : 'passed',
      onTimeoutChange: timeout => budget?.set(timeout)
    });
    const running = new RunningTest(info);
    slot.test = running;
    const fixtures = new FixtureStore(slot.workerFixtures);
    const reached: Suite[] = [];
    const startedAt = performance.now();
    const startDate = Date.now();
    let status = 'passed' as Attempt['status'];
    const failed = (error: unknown) => {
      if (error instanceof SkipError) {
        status = 'skipped';
        return;
      }
      status = error instanceof TimeoutError && status !== 'failed' ? 'timedOut' : 'failed';
      running.fail(error);
    };

    try {
      for (const suite of chain) {
        await this.enter(suite, info);
      }
      budget = new Budget(info.timeout, 'Test');
      const invoke = budget.invoke(slot);
      await budget.run(async () => {
        for (const suite of chain) {
          for (const { kind, condition, description, layers } of suite.modifiers) {
            const values = await fixtures.resolve(parameterNames(condition), fixturePool(layers, test.suite, config), invoke, info);
            await invoke(`test.${kind}() condition`, async () => applyModifier(kind, await condition(values, info), description));
          }
        }
        await fixtures.startAutomatic(pool, invoke, info);
        for (const suite of chain) {
          reached.push(suite);
          for (const hook of suite.hooks.beforeEach) {
            await this.call('beforeEach', hook, pool, fixtures, invoke, info);
          }
        }
        const values = await fixtures.resolve(parameterNames(test.callback), pool, invoke, info);
        // Not called as a method, which would show up in stack traces.
        const { callback } = test;
        await invoke('test body', () => callback(values, info));
      });
      if (info.errors.length > 0) {
        status = 'failed';
      }
    } catch (error) {
      failed(error);
    }
    info.status = status;
    info.duration = performance.now() - startedAt;

    // Cleanup gets its own time, so a test that ran out of time can still delete what it created.
    budget = new Budget(info.timeout, 'Cleanup');
    const invoke = budget.invoke(slot);
    try {
      await budget.run(async () => {
        for (const suite of reached.reverse()) {
          for (const hook of suite.hooks.afterEach) {
            await this.call('afterEach', hook, pool, fixtures, invoke, info).catch(failed);
          }
        }
        (await fixtures.stopAll(invoke)).forEach(failed);
      });
    } catch (error) {
      failed(error);
    }
    budget = undefined;

    const stays = new Set(next?.suite.chain);
    for (const suite of [...this.entered.keys()].reverse()) {
      if (!stays.has(suite)) {
        await this.leave(suite, info).catch(failed);
      }
    }

    // Soft assertion failures during cleanup count as well.
    if (status === 'passed' && info.errors.length > 0) {
      status = 'failed';
    }
    info.status = status;
    const ok = status === 'skipped' || status === info.expectedStatus;
    if (!ok && info.errors.length === 0) {
      running.fail(new Error('This test was expected to fail, but it passed'));
    }
    slot.test = undefined;
    return running.finish(ok, startDate, performance.now() - startedAt, config);
  }

  private async call(
    kind: string, hook: Hook, testPool: ReturnType<typeof fixturePool>, fixtures: FixtureStore, invoke: Invoke, info: TestInfo
  ): Promise<void> {
    const values = await fixtures.resolve(parameterNames(hook.callback), testPool, invoke, info);
    const { callback } = hook;
    await invoke(`${kind} hook${hook.title ? ` "${hook.title}"` : ''}`, () => callback(values, info));
  }

  private async enter(suite: Suite, info: TestInfo): Promise<void> {
    if (this.entered.has(suite)) {
      const error = this.entered.get(suite);
      if (error) {
        throw error;
      }
      return;
    }
    if (suite.hooks.beforeAll.length === 0 && suite.hooks.afterAll.length === 0) {
      return;
    }
    this.entered.set(suite, undefined);
    try {
      await this.once('beforeAll', suite, info);
    } catch (error) {
      this.entered.set(suite, error);
      throw error;
    }
  }

  private async leave(suite: Suite, info: TestInfo): Promise<void> {
    this.entered.delete(suite);
    await this.once('afterAll', suite, info);
  }

  /** One-time hooks have a full timeout each and do not share test fixtures with tests. */
  private async once(kind: 'beforeAll' | 'afterAll', suite: Suite, info: TestInfo): Promise<void> {
    const errors: unknown[] = [];
    for (const hook of suite.hooks[kind]) {
      const budget = new Budget(timeoutOf(suite, this.config), kind);
      const invoke = budget.invoke(this.slot);
      const fixtures = new FixtureStore(this.slot.workerFixtures);
      const pool = fixturePool(hook.layers, suite, this.config);
      await budget.run(async () => {
        try {
          await this.call(kind, hook, pool, fixtures, invoke, info);
        } finally {
          errors.push(...await fixtures.stopAll(invoke));
        }
      }).catch(error => errors.push(error));
      if (errors.length > 0 && kind === 'beforeAll') {
        break;
      }
    }
    if (errors.length > 0) {
      throw errors[0];
    }
  }
}

export async function stopWorkerFixtures(slot: Slot, config: Config): Promise<unknown[]> {
  const budget = new Budget(config.timeout, 'Worker fixture teardown');
  return budget.run(() => slot.workerFixtures.stopAll(budget.invoke(slot))).catch(error => [error]);
}
