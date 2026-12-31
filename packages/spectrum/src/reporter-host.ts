// Runs the project's reporters in a process of their own and feeds them what the Rust side sees.
import { relative } from 'node:path';

import { connectToParent, ignoreSignals } from './connection.ts';
import type { Config } from './context.ts';
import type { RunHookRecord } from './cucumber.ts';
import { reportError } from './errors.ts';
import type { ReportedError } from './errors.ts';
import type { Formatters, Overview } from './formatters.ts';
import { importFile } from './modules.ts';
import type {
  FullConfig, FullProject, FullResult, Location, Reporter, Suite, TestCase, TestError, TestResult, TestStep
} from './reporter-types.ts';
import type { Attempt, Step } from './runner.ts';
import type { TestDetail } from './registry.ts';

interface PlannedTest { file: string; title: string; line: number; tags: string[]; retries: number; skip: boolean; detail: TestDetail }
type Command =
  | { t: 'begin'; tests: PlannedTest[]; overview: Overview | null; startedAt: number }
  | { t: 'start'; test: number; retry: number; worker: number; startedAt: number; id?: string }
  | { t: 'result'; test: number; retry: number; attempt: Attempt; retrying: boolean }
  | { t: 'runHooks'; hooks: RunHookRecord[] }
  | { t: 'unreached'; test: number; retry: number }
  | { t: 'error'; error: ReportedError }
  | { t: 'settle' }
  | { t: 'end'; status: FullResult['status']; startedAt: number; duration: number };

/** Milliseconds that formatters have for work that they do not wait for. */
const IDLE_LIMIT = 30_000;

class SuiteNode implements Suite {
  readonly suites: SuiteNode[] = [];
  readonly tests: TestNode[] = [];
  private readonly children: (SuiteNode | TestNode)[] = [];
  readonly type: Suite['type'];
  readonly title: string;
  readonly parent?: SuiteNode;
  readonly location?: Location;
  private readonly fullProject?: FullProject;

  constructor(type: Suite['type'], title: string, parent?: SuiteNode, location?: Location, project = parent?.fullProject) {
    this.type = type;
    this.title = title;
    this.parent = parent;
    this.location = location;
    this.fullProject = project;
    parent?.suites.push(this);
    parent?.children.push(this);
  }

  /** The child suite at this place, created on first use. */
  child(type: Suite['type'], title: string, location: Location): SuiteNode {
    return this.suites.find(suite => suite.title === title && suite.location?.line === location.line
      && suite.location.column === location.column) ?? new SuiteNode(type, title, this, location);
  }

  add(test: TestNode): void {
    this.tests.push(test);
    this.children.push(test);
  }

  entries(): (SuiteNode | TestNode)[] {
    return [...this.children];
  }

  allTests(): TestNode[] {
    return this.children.flatMap(child => (child instanceof SuiteNode ? child.allTests() : [child]));
  }

  project(): FullProject | undefined {
    return this.fullProject;
  }

  titlePath(): string[] {
    return [...this.parent?.titlePath() ?? [], this.title];
  }
}

class TestNode implements TestCase {
  readonly type = 'test' as const;
  readonly repeatEachIndex = 0;
  readonly results: TestResult[] = [];
  readonly id: string;
  readonly title: string;
  readonly location: Location;
  readonly parent: SuiteNode;
  readonly tags: string[];
  readonly retries: number;
  readonly timeout: number;
  readonly skip: boolean;
  annotations: TestCase['annotations'];
  expectedStatus: TestCase['expectedStatus'];

  constructor({ file, title, line, tags, retries, skip, detail }: PlannedTest, parent: SuiteNode) {
    this.id = detail.id;
    this.title = title;
    this.location = { file: detail.path ?? file, line, column: detail.column };
    this.parent = parent;
    this.tags = tags;
    this.retries = retries;
    this.timeout = detail.timeout;
    this.skip = skip;
    this.annotations = detail.annotations;
    this.expectedStatus = skip ? 'skipped' : detail.expectedStatus;
    parent.add(this);
  }

  titlePath(): string[] {
    return [...this.parent.titlePath(), this.title];
  }

  outcome(): ReturnType<TestCase['outcome']> {
    const results = this.results.filter(({ status }) => status !== 'skipped' && status !== 'interrupted');
    if (results.length === 0) {
      return 'skipped';
    }
    const expected = results.filter(({ status }) => status === this.expectedStatus).length;
    return expected === 0 ? 'unexpected' : expected === results.length ? 'expected' : 'flaky';
  }

  ok(): boolean {
    return this.outcome() !== 'unexpected';
  }
}

function convertError({ name, message, stack, snippet, position }: ReportedError): TestError {
  if (!name) {
    return { value: message.replace(/^Thrown: /, '') };
  }
  const text = message.startsWith(name) ? message : `${name}: ${message}`;
  return { message: text, stack: `${text}\n${stack}`, snippet: snippet || undefined, location: position ?? undefined };
}

function convertStep({ title, startedAt, duration, error, steps }: Step, parent?: TestStep): TestStep {
  const step: TestStep = {
    title,
    category: 'test.step',
    startTime: new Date(startedAt),
    duration,
    error: error === undefined ? undefined : { message: error },
    parent,
    steps: [],
    annotations: [],
    attachments: [],
    titlePath: () => [...parent?.titlePath() ?? [], title]
  };
  step.steps = steps.map(child => convertStep(child, step));
  return step;
}

export function startReporterHost({ root, config }: { root: string; config: Config }): void {
  const { testDir, outputDir, use, retries, timeout, testMatch, grep, grepInvert } = config;
  const connection = connectToParent<Command>(command => queue.push(command) && work());
  const queue: Command[] = [];
  const reporters: Reporter[] = [];
  let formatters: Formatters | undefined;
  /** Promises that reporters returned from events which nobody waits for. */
  const pending = new Set<Promise<unknown>>();
  const project: FullProject = {
    name: '',
    testDir,
    outputDir,
    snapshotDir: testDir,
    retries,
    repeatEach: 1,
    timeout,
    testMatch,
    testIgnore: [],
    grep: new RegExp(grep ?? '.*'),
    grepInvert: grepInvert ? new RegExp(grepInvert) : null,
    dependencies: [],
    metadata: {},
    use
  };
  const fullConfig: FullConfig = {
    rootDir: testDir,
    version: config.version,
    workers: config.concurrency,
    fullyParallel: true,
    forbidOnly: config.forbidOnly,
    globalTimeout: 0,
    globalSetup: config.globalSetup,
    globalTeardown: config.globalTeardown,
    maxFailures: 0,
    shard: config.shard,
    webServer: null,
    grep: project.grep,
    grepInvert: project.grepInvert,
    metadata: { actualWorkers: config.concurrency },
    projects: [project],
    reporter: config.reporter.map(({ name, options }) => [name, options])
  };
  const suite = new SuiteNode('root', '');
  const projectSuite = new SuiteNode('project', '', suite, undefined, project);
  let tests: TestNode[] = [];
  const open = new Map<TestNode, TestResult>();
  let loaded = false;
  let broken = false;
  let working = false;
  /** Events of tests that ran before all spec files were loaded. */
  let early: Command[] | undefined = [];

  const complain = (error: unknown) => {
    const { message, stack } = reportError(error);
    console.error(`A reporter failed: ${message}\n${stack}`);
  };
  process.on('uncaughtException', complain);
  process.on('unhandledRejection', complain);
  // The parent decides when to stop, so that reporters can finish.
  ignoreSignals();

  /** One failing reporter neither stops the others nor the run. */
  function emit(call: (reporter: Reporter) => unknown): Promise<unknown>[] {
    return reporters.map(reporter => {
      const result = (async () => call(reporter))().catch(complain);
      pending.add(result);
      void result.finally(() => pending.delete(result));
      return result;
    });
  }

  async function load(): Promise<void> {
    if (config.cucumber?.format.length) {
      const { Formatters } = await import('./formatters.ts');
      formatters = new Formatters(root, config, complain);
      formatters.prepare();
    }
    for (const path of config.preload) {
      await importFile(path);
    }
    for (const { name, path, options } of config.reporter) {
      try {
        let { default: Class } = await importFile(path) as { default?: any };
        Class = Class?.default ?? Class;
        if (typeof Class !== 'function') {
          throw new Error('It has no class as its default export');
        }
        reporters.push(new Class({ ...options as object, configDir: root }) as Reporter);
      } catch (error) {
        const reported = reportError(error);
        throw Object.assign(new Error(`Reporter ${name} could not be loaded\n${reported.message}`), { stack: (error as Error)?.stack });
      }
    }
    await formatters?.load();
  }

  function begin(planned: PlannedTest[]): void {
    fullConfig.metadata.actualWorkers = Math.min(config.concurrency, planned.filter(({ skip }) => !skip).length);
    tests = planned.map(test => {
      const place = { file: test.file, line: 0, column: 0 };
      const file = projectSuite.child('file', relative(testDir, test.file).replaceAll('\\', '/'), place);
      const parent = test.detail.suites.reduce((node, { title, path, line, column }) => (
        node.child('describe', title, { file: path ?? test.file, line, column })
      ), file);
      return new TestNode(test, parent);
    });
    emit(reporter => {
      const internal = reporter as { version?: () => string; onConfigure?: (config: FullConfig) => void };
      if (internal.version?.() === 'v2') {
        internal.onConfigure?.(fullConfig);
        return (reporter as unknown as { onBegin?: (suite: Suite) => unknown }).onBegin?.(suite);
      }
      return reporter.onBegin?.(fullConfig, suite);
    });
    tests.filter(({ skip }) => skip).forEach(test => skipped(test));
  }

  function start(test: TestNode, retry: number, worker: number, startedAt: number): TestResult {
    const result: TestResult = {
      status: 'skipped',
      startTime: new Date(startedAt),
      duration: 0,
      retry,
      workerIndex: worker,
      parallelIndex: worker,
      errors: [],
      annotations: test.annotations,
      attachments: [],
      stdout: [],
      stderr: [],
      steps: []
    };
    // An open result belongs to a process that was lost. The same attempt starts over.
    const lost = open.has(test);
    open.set(test, result);
    if (lost) {
      test.results.pop();
    }
    test.results.push(result);
    if (!lost) {
      emit(reporter => reporter.onTestBegin?.(test, result));
    }
    return result;
  }

  function skipped(test: TestNode, retry = 0): void {
    const result = start(test, retry, -1, Date.now());
    open.delete(test);
    emit(reporter => reporter.onTestEnd?.(test, result));
  }

  function finish(test: TestNode, retry: number, attempt: Attempt): void {
    // Without a start the test was given up together with its process.
    const result = open.get(test) ?? start(test, retry, -1, attempt.startedAt || Date.now());
    open.delete(test);
    Object.assign(result, {
      status: attempt.status,
      duration: Math.round(attempt.duration),
      errors: attempt.errors.map(convertError),
      annotations: attempt.annotations,
      attachments: attempt.attachments.map(({ body, ...rest }) => (body === undefined ? rest : { ...rest, body: Buffer.from(body, 'base64') }))
    });
    [result.error] = result.errors;
    test.annotations = attempt.annotations;
    test.expectedStatus = attempt.expectedStatus ?? test.expectedStatus;
    if (attempt.output) {
      result.stdout.push(attempt.output);
      emit(reporter => reporter.onStdOut?.(attempt.output, test, result));
    }
    const replay = (step: TestStep) => {
      emit(reporter => reporter.onStepBegin?.(test, result, step));
      step.steps.forEach(replay);
      emit(reporter => reporter.onStepEnd?.(test, result, step));
    };
    result.steps = attempt.steps.map(step => convertStep(step));
    result.steps.forEach(replay);
    emit(reporter => reporter.onTestEnd?.(test, result));
  }

  async function settle(): Promise<void> {
    while (pending.size > 0) {
      await Promise.all(pending);
    }
  }

  async function end({ status, startedAt, duration }: Extract<Command, { t: 'end' }>): Promise<FullResult['status']> {
    if (status !== 'interrupted') {
      // For example tests that shared a process with one that kept crashing.
      tests.forEach((test, index) => {
        if (test.results.length === 0) {
          skipped(test);
          formatters?.skipped(index);
        }
      });
    }
    await settle();
    const result: FullResult = { status, startTime: new Date(startedAt), duration };
    for (const reporter of reporters) {
      try {
        const answer = await reporter.onEnd?.({ ...result });
        result.status = answer?.status ?? result.status;
      } catch (error) {
        complain(error);
      }
    }
    await Promise.all(emit(reporter => reporter.onExit?.()));
    return result.status;
  }

  async function execute(command: Command): Promise<void> {
    if (early && command.t !== 'begin') {
      early.push(command);
      return;
    }
    switch (command.t) {
      case 'begin':
        begin(command.tests);
        await formatters?.begin(command.overview, command.tests.map(({ detail }) => detail), command.startedAt);
        queue.unshift(...early ?? []);
        early = undefined;
        break;
      case 'start':
        start(tests[command.test], command.retry, command.worker, command.startedAt);
        formatters?.started(command.test, command.worker, command.startedAt, command.id);
        break;
      case 'result':
        finish(tests[command.test], command.retry, command.attempt);
        formatters?.finished(command.test, command.attempt, command.retrying);
        break;
      case 'runHooks':
        formatters?.runHooks(command.hooks);
        break;
      case 'unreached':
        skipped(tests[command.test], command.retry);
        break;
      case 'error': {
        const error = convertError(command.error);
        emit(reporter => reporter.onError?.(error));
        break;
      }
      case 'settle':
        await settle();
        connection.send({ t: 'finished', to: 'settle', errors: [] });
        break;
      default: {
        let { status } = command;
        let errors: ReportedError[] = [];
        try {
          status = await end(command);
          if (formatters) {
            await untilIdle(formatters.end(status === 'passed'));
            errors = formatters.report();
          }
          await Promise.all([process.stdout, process.stderr].map(stream => new Promise(done => stream.write('', done))));
        } finally {
          connection.send({ t: 'finished', to: 'end', errors, status });
        }
      }
    }
  }

  /** Cucumber's process ends when nothing is left to do, so formatters may leave work behind that they do not wait for. */
  async function untilIdle(work: Promise<void>): Promise<void> {
    const { promise: idle, resolve: finish } = Promise.withResolvers<void>();
    process.once('beforeExit', finish);
    connection.socket.unref();
    // What is left behind may also never end, such as an open connection.
    void work.then(() => setTimeout(finish, IDLE_LIMIT).unref());
    await idle;
    connection.socket.ref();
  }

  /** Reporters see one event after the other, and none before all of them are loaded. */
  async function work(): Promise<void> {
    if (broken) {
      // The parent knows why, but it may still ask before it has read that.
      queue.splice(0).filter(({ t }) => t === 'settle' || t === 'end').forEach(({ t }) => connection.send({ t: 'finished', to: t, errors: [] }));
      return;
    }
    if (working || !loaded) {
      return;
    }
    working = true;
    for (let command = queue.shift(); command; command = queue.shift()) {
      await execute(command).catch(complain);
    }
    working = false;
  }

  load().then(() => {
    loaded = true;
    connection.send({ t: 'finished', to: 'load', errors: [] });
    return work();
  }, error => {
    broken = true;
    connection.send({ t: 'finished', to: 'load', errors: [reportError(error)] });
    return work();
  });
}
