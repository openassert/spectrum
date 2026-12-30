// Runs Cucumber scenarios on one slot, with the rules of Cucumber's own runner.
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

import {
  CucumberExpression, CucumberExpressionGenerator, ParameterType, ParameterTypeRegistry, RegularExpression
} from '@cucumber/cucumber-expressions';
import parseTags from '@cucumber/tag-expressions';

import { Deadline } from './clock.ts';
import { runInScope, Scope } from './context.ts';
import type { Config, Slot } from './context.ts';
import { common, DataTable, Status, World } from './cucumber.ts';
import type { AttachOptions, Definition, HookDefinition, Library, Pickle, PickleStep, StepDefinition, StepResult } from './cucumber.ts';
import { originalPosition, place, readableStack, reportError } from './errors.ts';
import type { ReportedError } from './errors.ts';
import { importFile } from './modules.ts';
import { RunningTest, TimeoutError } from './runner.ts';
import type { Attempt } from './runner.ts';
import { TestInfo } from './test-info.ts';

/** What the Rust side sends for each scenario. */
export interface Scenario {
  id: string;
  path: string;
  titles: string[];
  /** The parsed feature file as JSON. Few hooks look at it. */
  document: string;
  pickle: Pickle;
  /** `definitions` holds the file and the key of each definition that matches. */
  steps: { keyword: string; line: number; definitions: [string, string][] }[];
  /** Files with more than steps. */
  always: string[];
  retries: number;
}

export interface Support {
  definitions: { file: number; key: string; source: string; flags?: string }[];
  parameters: [string, string[]][];
  always: number[];
  /** Whether scenarios may only start when a rule of the project allows it. */
  ruled: boolean;
}

const DEFAULT_TIMEOUT = 5000;
/** From harmless to severe. The most severe result of all steps is the result of the scenario. */
const SEVERITY = Object.values(Status);

function load(slot: Slot, path: string): Promise<unknown> {
  const { files } = slot.library;
  let loading = files.get(path);
  if (!loading) {
    loading = runInScope(new Scope(slot, 'step definitions'), () => importFile(path, slot.modules));
    files.set(path, loading);
  }
  return loading;
}

/** Loads all files and lists what they define. */
export async function describeSupport(slot: Slot, files: string[]): Promise<Support> {
  const { library } = slot;
  const support: Support = { definitions: [], parameters: [], always: [], ruled: false };
  for (const [file, path] of files.entries()) {
    const others = library.others + common.others;
    const before = [library, common].map(({ steps }) => steps.length);
    await load(slot, path);
    const added = [library, common].flatMap(({ steps }, index) => steps.slice(before[index]));
    for (const { key, pattern } of added) {
      support.definitions.push(typeof pattern === 'string' ? { file, key, source: pattern } : { file, key, source: pattern.source, flags: pattern.flags });
    }
    // A file that defines nothing may still be there for what it does.
    if (library.others + common.others > others || added.length === 0) {
      support.always.push(file);
    }
  }
  // With those that every version of the library brings along.
  support.parameters = [...parameterTypes(library).parameterTypes].map(({ name, regexpStrings }) => [name ?? '', [...regexpStrings]]);
  support.ruled = Boolean(library.parallelRule ?? common.parallelRule);
  return support;
}

const registries = new WeakMap<Library, ParameterTypeRegistry>();

function parameterTypes(library: Library): ParameterTypeRegistry {
  let registry = registries.get(library);
  if (!registry) {
    registry = new ParameterTypeRegistry();
    for (const { name, regexp, transformer, useForSnippets = true, preferForRegexpMatch = false } of [...common.parameterTypes, ...library.parameterTypes]) {
      registry.defineParameterType(new ParameterType(name, regexp as RegExp, null, transformer as any, useForSnippets, preferForRegexpMatch));
    }
    registries.set(library, registry);
  }
  return registry;
}

const tagExpressions = new Map<string, ReturnType<typeof parseTags>>();

function applies({ tags }: HookDefinition, pickle: Pickle): boolean {
  if (!tags) {
    return true;
  }
  let expression = tagExpressions.get(tags);
  if (!expression) {
    expression = parseTags(tags);
    tagExpressions.set(tags, expression);
  }
  return expression.evaluate(pickle.tags.map(({ name }) => name));
}

function placeOf({ frame }: Definition): string {
  const original = frame && originalPosition(frame.url, frame.line, frame.column);
  return original ? place(original) : '';
}

const named = (kind: string, hook: HookDefinition) => `${kind} hook${hook.name ? ` "${hook.name}"` : ''}`;

interface Outcome { result: StepResult; error?: unknown; reported?: ReportedError[] }

/** The test of a scenario. An error that belongs to no promise ends the step that caused it. */
class RunningScenario extends RunningTest {
  interrupt?: (error: unknown) => void;

  override fail(error: unknown): void {
    if (this.interrupt) {
      this.interrupt(error);
    } else {
      super.fail(error);
    }
  }
}

/** Calls code of the project the way Cucumber does: it may be synchronous, return a promise or take a callback. */
async function call(slot: Slot, label: string, { code, timeout }: Definition, receiver: object, args: unknown[]): Promise<unknown> {
  const { library, test } = slot;
  const limit = timeout ?? library.defaultTimeout ?? common.defaultTimeout ?? DEFAULT_TIMEOUT;
  const scope = new Scope(slot, label);
  const takesCallback = code.length === args.length + 1;
  let deadline: Deadline | undefined;
  try {
    return await new Promise((done, fail) => {
      const failed = (error: unknown) => fail(error ?? new Error('A promise was rejected without a reason'));
      if (test instanceof RunningScenario) {
        test.interrupt = failed;
      }
      deadline = new Deadline(Math.max(limit, 0), () => {
        const what = takesCallback ? 'callback is executed' : 'promise resolves';
        fail(new TimeoutError(`function timed out, ensure the ${what} within ${limit} milliseconds${scope.pending()}`));
        scope.end();
      });
      const callback = (error: unknown, result: unknown) => (error === undefined || error === null ? done(result) : fail(error));
      runInScope(scope, () => {
        try {
          const returned = code.apply(receiver, takesCallback ? [...args, callback] : args);
          const isPromise = typeof returned?.then === 'function';
          if (takesCallback && isPromise) {
            throw new Error('The function takes a callback and returns a promise. It can only do one of them. '
              + 'Remove its last parameter to use the promise.');
          }
          if (!takesCallback) {
            isPromise ? returned.then(done, failed) : done(returned);
          }
        } catch (error) {
          failed(error);
        }
      });
    });
  } finally {
    deadline?.clear();
    if (test instanceof RunningScenario) {
      test.interrupt = undefined;
    }
  }
}

/** Loads hooks and other setup, then runs `BeforeAll` hooks. Happens once per slot. */
function prepare(slot: Slot, always: string[], config: Config): Promise<void> {
  const { library } = slot;
  library.ready ??= (async () => {
    for (const path of always) {
      await load(slot, path);
    }
    const [error] = await runHooksOfRun(slot, 'BeforeAll', [...common.beforeAll, ...library.beforeAll], config);
    if (error !== undefined) {
      throw error;
    }
  })();
  return library.ready;
}

/** Runs all of them, also when one fails. */
async function runHooksOfRun(slot: Slot, kind: string, hooks: HookDefinition[], config: Config): Promise<unknown[]> {
  const errors: unknown[] = [];
  slot.runContext = { parameters: config.cucumber!.worldParameters };
  for (const hook of hooks) {
    try {
      await call(slot, named(kind, hook), hook, slot.runContext, []);
    } catch (error) {
      errors.push(labelled(`${named(kind, hook)} (${placeOf(hook)})`, error));
    }
  }
  slot.runContext = undefined;
  return errors;
}

/** Runs the `AfterAll` hooks of a slot that ran scenarios. */
export async function finishSlot(slot: Slot, config: Config): Promise<unknown[]> {
  const { library } = slot;
  const prepared = await library.ready?.then(() => true, () => true);
  return prepared ? runHooksOfRun(slot, 'AfterAll', [...common.afterAll, ...library.afterAll].reverse(), config) : [];
}

/** Says where an error happened, without changing the error itself. */
function labelled(label: string, error: unknown): ReportedError {
  const reported = reportError(error);
  return { ...reported, message: `${label}\n${reported.message}` };
}

class ScenarioRun {
  private readonly slot: Slot;
  private readonly config: Config;
  private readonly scenario: Scenario;
  private readonly retry: number;
  private readonly running: RunningScenario;
  private readonly results: StepResult[] = [];
  private readonly parameter: { pickle: Pickle; gherkinDocument: any; testCaseStartedId: string };
  private world!: object;
  private error: unknown;
  private timedOut = false;

  constructor(slot: Slot, config: Config, root: string, scenario: Scenario, retry: number) {
    const { pickle, titles, path, document } = scenario;
    this.slot = slot;
    this.config = config;
    this.scenario = scenario;
    this.retry = retry;
    const file = resolve(root, path);
    this.running = new RunningScenario(new TestInfo({
      title: titles.at(-1)!, id: scenario.id, titlePath: [file, ...titles], file, line: pickle.location.line,
      tags: pickle.tags.map(({ name }) => name), annotations: [], retry, slot: slot.index, timeout: 0, outputRoot: config.outputDir,
      project: { name: '', retries: config.retries, timeout: config.timeout, use: config.use },
      expectedStatus: 'passed', onTimeoutChange: () => {}
    }));
    let parsed: unknown;
    this.parameter = {
      pickle,
      get gherkinDocument() {
        return parsed ??= JSON.parse(document);
      },
      testCaseStartedId: randomUUID()
    };
  }

  /** `usable` is false when the slot could not be prepared. */
  async run(): Promise<{ attempt: Attempt; usable: boolean }> {
    const { slot, running, config } = this;
    const { info } = running;
    const startedAt = performance.now();
    const startDate = Date.now();
    let usable = true;
    slot.test = running;
    try {
      await prepare(slot, this.scenario.always, config).catch(error => {
        usable = false;
        throw error;
      });
      await this.runAll();
    } catch (error) {
      this.results.push({ status: Status.FAILED, duration: duration(0) });
      info.errors.push(isReported(error) ? error : reportError(error));
    }
    slot.world = undefined;
    slot.test = undefined;
    const { status } = this.worst();
    if (status === Status.PASSED && info.errors.length > 0) {
      this.results.push({ status: Status.FAILED, duration: duration(0) });
    }
    const failed = status !== Status.PASSED && status !== Status.SKIPPED || info.errors.length > 0;
    info.status = failed ? (this.timedOut ? 'timedOut' : 'failed') : status === Status.SKIPPED ? 'skipped' : 'passed';
    return { attempt: running.finish(!failed, startDate, performance.now() - startedAt, config), usable };
  }

  private async runAll(): Promise<void> {
    const { slot, scenario: { pickle, steps, retries } } = this;
    const { library } = slot;
    const Own = library.World ?? common.World ?? World;
    this.world = new Own({
      attach: this.attach.bind(this) as any,
      log: text => this.running.write(`${text}\n`),
      link: (...urls) => void this.attach(urls.join('\n'), 'text/uri-list'),
      parameters: structuredClone(this.config.cucumber!.worldParameters)
    });
    slot.world = this.world;

    for (const hook of [...common.before, ...library.before].filter(each => applies(each, pickle))) {
      if (this.worst().status === Status.PASSED) {
        this.results.push(await this.runHook('Before', hook, this.parameter));
      }
    }
    for (const [index, step] of steps.entries()) {
      const { result } = await this.runStep(pickle.steps[index], step);
      this.results.push(result);
    }
    for (const hook of [...common.after, ...library.after].reverse().filter(each => applies(each, pickle))) {
      const result = this.worst();
      const willBeRetried = result.status === Status.FAILED && this.retry < retries;
      this.results.push(await this.runHook('After', hook, withDocument(this.parameter, { result, error: this.error, willBeRetried })));
    }
  }

  private worst(results = this.results): StepResult {
    return results.reduce<StepResult>(
      (worst, result) => (SEVERITY.indexOf(result.status) > SEVERITY.indexOf(worst.status) ? result : worst),
      { status: Status.PASSED, duration: duration(0) }
    );
  }

  private async runHook(kind: string, hook: HookDefinition, parameter: object): Promise<StepResult> {
    const end = this.running.begin(named(kind, hook));
    const outcome = await this.attempt(named(kind, hook), hook, async () => [parameter]);
    this.report(`${named(kind, hook)} (${placeOf(hook)})`, outcome);
    outcome.result.status === Status.FAILED ? end(outcome.error) : end();
    return outcome.result;
  }

  private async runStep(pickleStep: PickleStep, { keyword, line, definitions }: Scenario['steps'][number]): Promise<Outcome> {
    const { slot, scenario: { path, pickle } } = this;
    const { library } = slot;
    const nothing = (status: Status): Outcome => ({ result: { status, duration: duration(0) } });
    const before = this.worst().status;
    if (before === Status.SKIPPED) {
      return nothing(Status.SKIPPED);
    }
    const title = `${keyword}${pickleStep.text}`;
    const label = `${title} (${path}:${line})`;
    for (const file of new Set(definitions.map(([file]) => file))) {
      await load(slot, file);
    }
    const found = [...new Set(definitions.flatMap(([, key]) => [...library.stepsByKey.get(key) ?? [], ...common.stepsByKey.get(key) ?? []]))];
    if (found.length !== 1) {
      const outcome = nothing(found.length === 0 ? Status.UNDEFINED : Status.AMBIGUOUS);
      outcome.error = new Error(found.length === 0
        ? `This step has no definition. It could start with:\n\n${this.suggest(keyword, pickleStep)}`
        : `More than one definition matches this step:\n${found.map(each => `  ${each.key} (${placeOf(each)})`).join('\n')}`);
      // The place of these errors is the feature, not our own code.
      (outcome.error as Error).stack = '';
      this.report(label, outcome);
      return outcome;
    }
    if (before !== Status.PASSED) {
      return nothing(Status.SKIPPED);
    }

    const end = this.running.begin(title);
    const parameter = withDocument(this.parameter, { pickleStep, testStepId: randomUUID() });
    const outcomes: Outcome[] = [];
    for (const hook of [...common.beforeStep, ...library.beforeStep].filter(each => applies(each, pickle))) {
      outcomes.push(await this.attempt(named('BeforeStep', hook), hook, async () => [parameter]));
    }
    let own: Outcome | undefined;
    if (!outcomes.some(({ result }) => result.status === Status.FAILED)) {
      own = await this.attempt('step', found[0], () => this.argumentsOf(found[0], pickleStep));
      outcomes.push(own);
      this.error = own.error;
    }
    const original = own?.result.message;
    for (const hook of [...common.afterStep, ...library.afterStep].reverse().filter(each => applies(each, pickle))) {
      const after = withDocument(parameter, { result: own?.result, error: own?.error });
      outcomes.push(await this.attempt(named('AfterStep', hook), hook, async () => [after]));
    }
    outcomes.forEach(outcome => this.report(label, outcome, outcome === own ? original : undefined));
    const worst = this.worst(outcomes.map(({ result }) => result));
    const outcome = outcomes.find(({ result }) => result === worst) ?? nothing(Status.PASSED);
    outcome.result.status === Status.FAILED ? end(outcome.error) : end();
    return outcome;
  }

  /** Runs one piece of code and turns whatever happens into a result. */
  private async attempt(label: string, definition: Definition, prepareArguments: () => Promise<unknown[]>): Promise<Outcome> {
    const { slot, running: { info } } = this;
    const startedAt = performance.now();
    const known = info.errors.length;
    let status: Status = Status.PASSED;
    let error: unknown;
    try {
      const args = await runInScope(new Scope(slot, label), prepareArguments);
      const { length } = definition.code;
      const isStep = 'pattern' in definition;
      if (isStep ? length !== args.length && length !== args.length + 1 : length > 2) {
        throw new Error(`The function has ${length} parameters, but it gets ${args.length}${isStep ? ' from the step' : ''}, and one more if it takes a callback`);
      }
      const returned = await call(slot, label, definition, this.world, args);
      status = returned === 'skipped' ? Status.SKIPPED : returned === 'pending' ? Status.PENDING : Status.PASSED;
      if (status === Status.PENDING) {
        error = Object.assign(new Error('This step is pending'), { stack: '' });
      }
    } catch (thrown) {
      status = Status.FAILED;
      error = thrown;
    }
    // Soft assertions do not throw.
    const soft = info.errors.splice(known);
    if (soft.length > 0) {
      status = Status.FAILED;
      error ??= Object.assign(new Error(soft[0].message), { stack: soft[0].stack });
    }
    const result: StepResult = { status, duration: duration(performance.now() - startedAt) };
    if (status === Status.FAILED) {
      result.message = error instanceof Error ? readableStack(error.stack || error.message) : String(error);
    }
    const thrown = soft.length === 0 || (error as Error).message !== soft[0].message;
    return { result, error, reported: error === undefined ? [] : [...soft, ...thrown ? [reportError(error)] : []] };
  }

  /** `original` is the message before hooks saw the result. They may add to it. */
  private report(label: string, { result, error, reported }: Outcome, original?: string): void {
    if (result.status === Status.PASSED || result.status === Status.SKIPPED) {
      return;
    }
    this.timedOut ||= error instanceof TimeoutError;
    const errors = reported ?? [reportError(error)];
    if (original !== undefined && result.message !== undefined && result.message !== original) {
      errors[0].message = result.message.split('\n').filter(line => !/^\s+at /.test(line)).join('\n');
    }
    this.running.info.errors.push(...errors.map(each => ({ ...each, message: `${label}\n${each.message}` })));
  }

  private async argumentsOf(definition: StepDefinition, { text, argument }: PickleStep): Promise<unknown[]> {
    const { pattern } = definition;
    const registry = parameterTypes(this.slot.library);
    const expression = (definition.expression ??= typeof pattern === 'string'
      ? new CucumberExpression(pattern, registry)
      : new RegularExpression(pattern, registry)) as CucumberExpression;
    const args = await Promise.all((expression.match(text) ?? []).map(match => match.getValue(this.world)));
    if (argument?.dataTable) {
      args.push(new DataTable(argument.dataTable));
    } else if (argument?.docString) {
      args.push(argument.docString.content);
    }
    return args;
  }

  private suggest(keyword: string, { text, argument }: PickleStep): string {
    const [expression] = new CucumberExpressionGenerator(() => parameterTypes(this.slot.library).parameterTypes).generateExpressions(text);
    const names = [...expression.parameterNames, ...argument ? [argument.dataTable ? 'table' : 'text'] : []];
    const name = ['Given', 'When', 'Then'].includes(keyword.trim()) ? keyword.trim() : 'Given';
    return `${name}('${expression.source.replace(/['\\]/g, '\\$&')}', async function (${names.join(', ')}) {\n});`;
  }

  private attach(data: unknown, given?: string | AttachOptions, callback?: () => void): void | Promise<void> {
    const { mediaType, fileName } = typeof given === 'string' ? { mediaType: given, fileName: undefined } : given ?? {};
    const add = (body: Buffer, contentType: string) => {
      this.running.info.attachments.push({ name: fileName ?? 'attachment', contentType, body });
    };
    if (typeof data === 'string') {
      const encoded = mediaType?.startsWith('base64:');
      add(Buffer.from(data, encoded ? 'base64' : 'utf8'), mediaType?.replace('base64:', '') ?? 'text/plain');
      return;
    }
    if (!mediaType) {
      throw new Error('Attachments other than text need a media type');
    }
    if (Buffer.isBuffer(data)) {
      add(data, mediaType);
      return;
    }
    if (typeof (data as AsyncIterable<Buffer>)?.[Symbol.asyncIterator] !== 'function') {
      throw new Error('Only text, buffers and readable streams can be attached');
    }
    const collected = (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of data as AsyncIterable<Buffer>) {
        chunks.push(Buffer.from(chunk));
      }
      add(Buffer.concat(chunks), mediaType);
    })();
    if (!callback) {
      return collected;
    }
    collected.then(callback, callback);
  }
}

/** Copies a hook parameter without parsing the document. */
function withDocument<T extends { gherkinDocument: any }, More extends object>(parameter: T, more: More): T & More {
  return Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors(parameter), ...Object.getOwnPropertyDescriptors(more) }) as T & More;
}

const isReported = (error: unknown): error is ReportedError => typeof error === 'object' && error !== null && 'snippet' in error;

function duration(milliseconds: number): StepResult['duration'] {
  const seconds = Math.floor(milliseconds / 1000);
  return { seconds, nanos: Math.round((milliseconds - seconds * 1000) * 1e6) };
}

export function runScenario(slot: Slot, config: Config, root: string, scenario: Scenario, retry: number): Promise<{ attempt: Attempt; usable: boolean }> {
  return new ScenarioRun(slot, config, root, scenario, retry).run();
}
