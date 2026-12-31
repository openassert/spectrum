// Runs Cucumber's formatters and those written for it. They come from the project's own installation
// of Cucumber, and learn about the run from the same messages that Cucumber sends them.
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createWriteStream, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { arch, platform, release } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import type { Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { Config } from './context.ts';
import { Status } from './cucumber.ts';
import type { Definition, HookList, Pickle, PickleStep, RunHookRecord, StepResult } from './cucumber.ts';
import { locate, reportError } from './errors.ts';
import type { ReportedError } from './errors.ts';
import { importFile } from './modules.ts';
import type { Attempt } from './runner.ts';
import { applies, expressionOf, registryOf, testStepId } from './scenario-runner.ts';
import type { SupportDetails } from './scenario-runner.ts';

/** What the Rust side sends before the first scenario. */
export interface Overview {
  support: SupportDetails;
  /** Positions of steps that need a parameter type which nobody defined, and its name. */
  leftOut: [position: number, type: string][];
  features: { path: string; source: string; document: string; pickles: Pickle[] }[];
  /** In the order of the tests. `definitions` are positions in the list of all steps. */
  scenarios: { pickle: string; definitions: number[][] }[];
}

type Envelope = Record<string, unknown>;
interface Plugin {
  type: 'formatter';
  optionsKey?: string;
  formatter(context: object): unknown;
}
type Implementation = Plugin | (new (options: object) => { finished(): Promise<void> });
interface Format { name: string; target: string | null; implementation: Implementation }
interface Formatter { name: string; receive(envelope: Envelope): void; finish(): unknown }

type Outcome = Pick<Attempt, 'ok' | 'startedAt' | 'duration' | 'errors' | 'trace'>;

interface Case {
  id: string;
  /** `message` is for steps that match more than one definition. */
  steps: { id: string; undefined?: PickleStep; message?: string }[];
  /** How often it was started. */
  attempts: number;
  /** The attempt that is running. */
  open?: string;
  /** Why the last attempt failed, if another one was announced. */
  retrying?: ReportedError[];
}

const CUCUMBER = '@cucumber/cucumber';
const HOOK_TYPES: Partial<Record<HookList, string>> = {
  before: 'BEFORE_TEST_CASE', after: 'AFTER_TEST_CASE', beforeAll: 'BEFORE_TEST_RUN', afterAll: 'AFTER_TEST_RUN'
};
const KEYWORDS: Record<PickleStep['type'], string> = { Unknown: 'Precondition', Context: 'Precondition', Action: 'Event', Outcome: 'Outcome' };
const HARMLESS: string[] = [Status.PASSED, Status.SKIPPED];
const NOTHING = { seconds: 0, nanos: 0 };

const timestamp = (milliseconds: number) => ({ seconds: Math.floor(milliseconds / 1000), nanos: Math.floor(milliseconds % 1000) * 1e6 });

/** Compiled modules may have their export wrapped more than once. */
function findImplementation(exported: any, depth = 3): Implementation | undefined {
  if (typeof exported === 'function' || exported?.type === 'formatter') {
    return exported;
  }
  return depth > 1 && exported ? findImplementation(exported.default, depth - 1) : undefined;
}

/** Looking up a line needs the source map of its file, so it only happens for places that somebody reads. */
function sourceOf(frame: Definition['frame'], root: string): { uri: string; readonly line: number } {
  let line: number | undefined;
  return {
    uri: frame ? relative(root, fileURLToPath(frame.url)).replaceAll('\\', '/') : '',
    get line() {
      return line ??= frame ? locate(frame) : 0;
    }
  };
}

const referenceTo = (source: ReturnType<typeof sourceOf>) => ({ uri: source.uri, get location() { return { line: source.line }; } });

/** What formatters expect Cucumber to know about the project's steps and hooks. */
function supportLibrary({ steps, hooks, parameterTypes }: SupportDetails, leftOut: Overview['leftOut'], root: string) {
  const registry = registryOf(parameterTypes.map(({ regexps, ...rest }) => ({ ...rest, name: rest.name!, regexp: regexps })));
  const hooksIn = (list: HookList) => hooks.filter(hook => hook.list === list).map(({ id, name, tags, frame, order }) => (
    Object.assign(sourceOf(frame, root), {
      id, name, order, tagExpression: tags, options: { name, tags }, appliesToTestCase: (pickle: Pickle) => applies({ tags }, pickle)
    })
  ));
  const definitions = steps.map(({ source, flags, frame, order, code = '' }, position) => {
    const pattern = flags === undefined ? source : new RegExp(source, flags);
    let expression: ReturnType<typeof expressionOf> | undefined;
    const body = { toString: () => code };
    const definition = Object.assign(sourceOf(frame, root), { id: `step-${position}`, pattern, order, options: {}, code: body, unwrappedCode: body });
    // There may be thousands, and few of them are used.
    return Object.defineProperty(definition, 'expression', { enumerable: true, get: () => (expression ??= expressionOf(pattern, registry)) }) as
      typeof definition & { readonly expression: ReturnType<typeof expressionOf> };
  });
  const unknown = new Map(leftOut);
  return {
    /** By their position. */
    definitions,
    stepDefinitions: definitions.filter((_, position) => !unknown.has(position)),
    beforeTestCaseHookDefinitions: hooksIn('before'),
    afterTestCaseHookDefinitions: hooksIn('after'),
    beforeTestStepHookDefinitions: hooksIn('beforeStep'),
    afterTestStepHookDefinitions: hooksIn('afterStep'),
    beforeTestRunHookDefinitions: hooksIn('beforeAll'),
    afterTestRunHookDefinitions: hooksIn('afterAll'),
    parameterTypeRegistry: registry,
    undefinedParameterTypes: leftOut.map(([position, name]) => ({ name, expression: steps[position].source })),
    originalCoordinates: { requireModules: [], requirePaths: [], importPaths: [], loaders: [] },
    defaultTimeout: 5000,
    World: undefined as unknown
  };
}

type Library = ReturnType<typeof supportLibrary>;
type Group = { start?: number; value?: string; children?: readonly Group[] };

const copyGroup = ({ start, value, children }: Group): Group => ({ start, value, children: children?.map(copyGroup) });

export class Formatters {
  private readonly root: string;
  private readonly config: Config;
  private readonly complain: (error: unknown) => void;
  /** What Cucumber exports. */
  private cucumber: any;
  private fromCucumber!: NodeJS.Require;
  private options: Record<string, any> = {};
  private formats: Format[] = [];
  private formatters: Formatter[] = [];
  /** Those that have not finished. */
  private readonly busy = new Set<string>();
  private readonly collected = new EventEmitter();
  private readonly runId = randomUUID();
  private cases: Case[] = [];
  private suggest?: (step: PickleStep) => string[];
  private readonly problems = new Map<string, ReportedError>();

  constructor(root: string, config: Config, complain: (error: unknown) => void) {
    this.root = root;
    this.config = config;
    this.complain = complain;
  }

  /** Finds Cucumber. From then on, project code in this process may define steps and hooks, which are never used. */
  prepare(): void {
    const nodes = createRequire(join(this.root, 'package.json'));
    try {
      this.fromCucumber = createRequire(nodes.resolve(CUCUMBER));
    } catch {
      throw new Error(`Formatters belong to the package ${CUCUMBER}. Install it in this project.`);
    }
    this.cucumber = nodes(CUCUMBER);
    this.cucumber.supportCodeLibraryBuilder?.reset(this.root, randomUUID, { requireModules: [], requirePaths: [], importPaths: [], loaders: [] });
  }

  /** Loads the code. The formatters themselves start once all scenarios are known. */
  async load(): Promise<void> {
    const { format, formatOptions } = this.config.cucumber!;
    this.options = typeof formatOptions === 'string' ? await this.importOptions(formatOptions) : formatOptions;
    if (this.options.colorsEnabled !== undefined) {
      process.env.FORCE_COLOR ??= this.options.colorsEnabled ? '1' : '0';
    }
    // Like Cucumber, only one for each file, and the one for the terminal first.
    const targets = new Map([['', undefined], ...format.map(each => [each.target ?? '', each] as const)]);
    for (const each of [...targets.values()].filter(each => each !== undefined)) {
      this.formats.push({ name: each.name, target: each.target, implementation: await this.find(each.name, each.target, each.path) });
    }
  }

  private async importOptions(path: string): Promise<Record<string, any>> {
    const { default: options } = await importFile(path) as { default?: any };
    if (typeof options !== 'object' || options === null) {
      throw new Error(`${relative(this.root, path)} has to export the format options as its default`);
    }
    return options;
  }

  private async find(name: string, target: string | null, path: string | null): Promise<Implementation> {
    const { default: own } = this.fromCucumber(`${CUCUMBER}/lib/formatter/builtin/index`) as { default: Record<string, Implementation | string> };
    const known = own[name === 'progress-bar' && (target || !process.stdout.isTTY) ? 'progress' : name];
    if (known && typeof known !== 'string') {
      return known;
    }
    if (!known && !path) {
      throw new Error(`There is no formatter ${name}. It is neither a file, nor an installed package, nor one of Cucumber's own: ${Object.keys(own).join(', ')}`);
    }
    try {
      const implementation = findImplementation(known ? await import(pathToFileURL(this.fromCucumber.resolve(known)).href) : await importFile(path!));
      if (!implementation) {
        throw new Error('It exports neither a class nor a formatter plugin');
      }
      return implementation;
    } catch (error) {
      throw Object.assign(new Error(`The formatter ${name} could not be loaded\n${reportError(error).message}`), { stack: (error as Error)?.stack });
    }
  }

  private failed(name: string, error: unknown): void {
    this.complain(error);
    if (!this.problems.has(name)) {
      const reported = reportError(error);
      this.problems.set(name, { ...reported, message: `The formatter ${name} failed, so what it wrote may not be complete\n${reported.message}` });
    }
  }

  private emit(envelope: Envelope): void {
    this.collected.emit('envelope', envelope);
    for (const { name, receive } of this.formatters) {
      try {
        receive(envelope);
      } catch (error) {
        this.failed(name, error);
      }
    }
  }

  private open(name: string, target: string | null): { stream: Writable; directory?: string; close: () => Promise<void> } {
    if (!target) {
      return { stream: process.stdout, close: async () => {} };
    }
    const path = resolve(this.root, target);
    const directory = dirname(path);
    mkdirSync(directory, { recursive: true });
    const stream = createWriteStream(path);
    const closed = new Promise<void>(done => stream.once('close', done));
    stream.on('error', error => this.failed(name, error));
    return {
      stream, directory,
      close: () => {
        stream.end();
        return closed;
      }
    };
  }

  private async start({ name, target, implementation }: Format, supportCodeLibrary: Library, eventDataCollector: object): Promise<Formatter> {
    const { stream, directory, close } = this.open(name, target);
    const write = stream.write.bind(stream);
    if (typeof implementation === 'function') {
      // Each has its own, so that one that fails does not keep the others from the rest of the messages.
      const eventBroadcaster = new EventEmitter();
      const formatter = await this.cucumber.FormatterBuilder.build(implementation, {
        env: process.env, cwd: this.root, eventBroadcaster, eventDataCollector, log: write, parsedArgvOptions: this.options, stream, cleanup: close, supportCodeLibrary
      });
      return { name, receive: envelope => void eventBroadcaster.emit('envelope', envelope), finish: () => formatter.finished() };
    }
    const handlers: ((envelope: Envelope) => void)[] = [];
    const cleanUp = await implementation.formatter({
      on: (event: string, handler: (envelope: Envelope) => void) => event === 'message' && handlers.push(handler),
      options: implementation.optionsKey ? this.options[implementation.optionsKey] ?? {} : this.options,
      logger: { debug: () => {}, info: console.error, warn: console.error, error: console.error },
      stream, write, directory
    });
    return {
      name,
      receive: envelope => handlers.forEach(handler => handler(envelope)),
      finish: async () => {
        if (typeof cleanUp === 'function') {
          await cleanUp();
        }
        await close();
      }
    };
  }

  async begin(overview: Overview | null, tests: { id: string }[], startedAt: number): Promise<void> {
    try {
      await this.announce(overview, tests, startedAt);
    } catch (error) {
      this.failed(this.formats.map(({ name }) => name).join(', '), error);
    }
  }

  private async announce(overview: Overview | null, tests: { id: string }[], startedAt: number): Promise<void> {
    const { support, leftOut, features, scenarios } = overview
      ?? { support: { steps: [], hooks: [], parameterTypes: [] }, leftOut: [], features: [], scenarios: [] };
    const library = supportLibrary(support, leftOut, this.root);
    const { FormatterBuilder, formatterHelpers } = this.cucumber;
    const collector = new formatterHelpers.EventDataCollector(this.collected);
    for (const format of this.formats) {
      try {
        this.formatters.push(await this.start(format, library, collector));
      } catch (error) {
        this.failed(format.name, error);
      }
    }
    try {
      const builder = await FormatterBuilder.getStepDefinitionSnippetBuilder({
        cwd: this.root, snippetInterface: this.options.snippetInterface, snippetSyntax: this.options.snippetSyntax, supportCodeLibrary: library
      });
      this.suggest = pickleStep => builder.buildMultiple?.({ keywordType: formatterHelpers.KeywordType[KEYWORDS[pickleStep.type]], pickleStep }) ?? [];
    } catch (error) {
      this.failed('snippetSyntax', error);
    }

    this.emit({ meta: this.meta() });
    const pickles = new Map<string, Pickle>();
    for (const { path, source, document, pickles: own } of features) {
      this.emit({ source: { uri: path, data: source, mediaType: 'text/x.cucumber.gherkin+plain' } });
      this.emit({ gherkinDocument: JSON.parse(document) });
      for (const pickle of own) {
        pickles.set(pickle.id, pickle);
        this.emit({ pickle });
      }
    }
    this.describe(support, library);
    this.emit({ testRunStarted: { id: this.runId, timestamp: timestamp(startedAt) } });
    this.cases = scenarios.map(({ pickle, definitions }, index) => this.assemble(tests[index].id, pickles.get(pickle)!, definitions, library));
  }

  private meta(): object {
    const { version } = this.fromCucumber('@cucumber/messages') as { version: string };
    const ci = this.fromCucumber('@cucumber/ci-environment') as { default: (env: NodeJS.ProcessEnv) => object | undefined };
    return {
      protocolVersion: version,
      implementation: { name: 'spectrum', version: this.config.version },
      cpu: { name: arch() },
      os: { name: platform(), version: release() },
      runtime: { name: 'node.js', version: process.versions.node },
      ci: ci.default(process.env)
    };
  }

  /** Steps, hooks and parameter types, in the order in which they were defined. */
  private describe({ hooks, parameterTypes }: SupportDetails, { stepDefinitions, undefinedParameterTypes }: Library): void {
    const messages = [
      ...parameterTypes.map(({ name, regexps, useForSnippets, preferForRegexpMatch, frame, order }) => ({ order, message: {
        parameterType: {
          id: `parameter-type-${order}`, name, regularExpressions: regexps, useForSnippets,
          preferForRegularExpressionMatch: preferForRegexpMatch, sourceReference: referenceTo(sourceOf(frame, this.root))
        }
      } })),
      ...stepDefinitions.map(definition => {
        const { id, pattern, order } = definition;
        const source = typeof pattern === 'string' ? pattern : pattern.flags ? String(pattern) : pattern.source;
        const type = typeof pattern === 'string' ? 'CUCUMBER_EXPRESSION' : 'REGULAR_EXPRESSION';
        return { order, message: { stepDefinition: { id, pattern: { source, type }, sourceReference: referenceTo(definition) } } };
      }),
      ...hooks.filter(({ list }) => HOOK_TYPES[list]).map(({ list, id, name, tags, frame, order }) => ({ order, message: {
        hook: { id, type: HOOK_TYPES[list], name, tagExpression: tags, sourceReference: referenceTo(sourceOf(frame, this.root)) }
      } }))
    ];
    messages.sort((a, b) => a.order - b.order).forEach(({ message }) => this.emit(message));
    undefinedParameterTypes.forEach(undefinedParameterType => this.emit({ undefinedParameterType }));
  }

  /** The steps and hooks that a scenario consists of. */
  private assemble(id: string, pickle: Pickle, definitions: number[][], library: Library): Case {
    const hooks = (list: Library['beforeTestCaseHookDefinitions']) => list.filter(hook => hook.appliesToTestCase(pickle)).map(hook => ({ hookId: hook.id }));
    const steps = pickle.steps.map((step, index) => {
      const found = definitions[index].map(position => library.definitions[position]);
      return {
        pickleStepId: step.id,
        stepDefinitionIds: found.map(definition => definition.id),
        stepMatchArgumentsLists: found.map(({ expression }) => ({
          stepMatchArguments: (expression.match(step.text) ?? []).map(({ group, parameterType }) => ({
            group: copyGroup(group), parameterTypeName: parameterType.name
          }))
        }))
      };
    });
    const before = hooks(library.beforeTestCaseHookDefinitions);
    const testSteps = [...before, ...steps, ...hooks(library.afterTestCaseHookDefinitions.toReversed())]
      .map((step, position) => ({ id: testStepId(id, position), ...step }));
    this.emit({ testCase: { testRunStartedId: this.runId, id, pickleId: pickle.id, testSteps } });
    const own: Case = { id, attempts: 0, steps: testSteps.map(step => ({ id: step.id })) };
    for (const [index, found] of definitions.entries()) {
      const step = own.steps[before.length + index];
      if (found.length === 0) {
        step.undefined = pickle.steps[index];
      } else if (found.length > 1 && Number.parseInt(this.cucumber.version) < 13) {
        // Its formatters fail without a message. Later ones tell from the match itself.
        const places = found.map(position => library.definitions[position]).map(({ pattern, uri, line }) => `  ${pattern} - ${uri}:${line}`);
        step.message = `Multiple step definitions match:\n${places.join('\n')}`;
      }
    }
    return own;
  }

  started(test: number, worker: number | undefined, startedAt: number, id?: string | null): void {
    const own = this.cases[test];
    if (!own) {
      return;
    }
    if (own.open) {
      this.finish(own, { ...withoutSteps('Its process was lost, so it starts again'), startedAt }, true);
    }
    own.retrying = undefined;
    own.open = id ?? randomUUID();
    this.emit({ testCaseStarted: { id: own.open, testCaseId: own.id, attempt: own.attempts, workerId: worker?.toString(), timestamp: timestamp(startedAt) } });
    own.attempts += 1;
  }

  finished(test: number, attempt: Outcome, willBeRetried: boolean): void {
    const own = this.cases[test];
    if (!own) {
      return;
    }
    // Nobody measured the time of a scenario that was lost with its process.
    const outcome = { ...attempt, startedAt: attempt.startedAt || Date.now() };
    if (!own.open) {
      this.started(test, undefined, outcome.startedAt);
    }
    this.finish(own, outcome, willBeRetried);
  }

  /** For scenarios that the run did not get to. */
  skipped(test: number): void {
    this.finished(test, { ok: true, startedAt: Date.now(), duration: 0, errors: [] }, false);
  }

  private finish(own: Case, { ok, startedAt, duration, errors, trace = [] }: Outcome, willBeRetried: boolean): void {
    const testCaseStartedId = own.open!;
    own.open = undefined;
    own.retrying = willBeRetried ? errors : undefined;
    const end = startedAt + duration;
    const last = own.steps.length - 1;
    // Something may fail outside of the steps, such as a `BeforeAll` hook. Formatters only look at steps.
    const outside = !ok && trace.every(({ result }) => HARMLESS.includes(result.status)) ? Math.min(trace.length, last) : undefined;
    for (const [position, step] of own.steps.entries()) {
      const { result, attachments = [], ...times } = trace[position] ?? { startedAt: end, finishedAt: end, result: { status: Status.SKIPPED, duration: NOTHING } };
      const place = { testCaseStartedId, testStepId: step.id };
      this.emit({ testStepStarted: { ...place, timestamp: timestamp(times.startedAt) } });
      for (const { body, base64, mediaType, fileName, at } of attachments) {
        this.emit({ attachment: { ...place, body, contentEncoding: base64 ? 'BASE64' : 'IDENTITY', mediaType, fileName, timestamp: timestamp(at) } });
      }
      if (result.status === Status.UNDEFINED && step.undefined) {
        const snippets = (this.suggest?.(step.undefined) ?? []).map(code => ({ code, language: 'javascript' }));
        this.emit({ suggestion: { id: randomUUID(), pickleStepId: step.undefined.id, snippets } });
      }
      const message = result.status === Status.AMBIGUOUS ? { message: step.message } : {};
      const testStepResult = position === outside ? { ...result, ...failure(errors) } : { ...result, ...message };
      this.emit({ testStepFinished: { ...place, testStepResult, timestamp: timestamp(times.finishedAt) } });
    }
    this.emit({ testCaseFinished: { testCaseStartedId, willBeRetried, timestamp: timestamp(end) } });
  }

  runHooks(hooks: RunHookRecord[]): void {
    for (const { hook: hookId, worker, startedAt, finishedAt, result } of hooks) {
      const id = randomUUID();
      this.emit({ testRunHookStarted: { id, testRunStartedId: this.runId, hookId, workerId: String(worker), timestamp: timestamp(startedAt) } });
      this.emit({ testRunHookFinished: { testRunHookStartedId: id, result, timestamp: timestamp(finishedAt) } });
    }
  }

  async end(success: boolean): Promise<void> {
    // A run may stop before it gets to an attempt, or to the end of one.
    for (const [index, { open, retrying }] of this.cases.entries()) {
      if (open || retrying) {
        const { errors, ...rest } = withoutSteps(open ? 'The run ended before this scenario did' : 'The run ended before this scenario could be tried again');
        this.finished(index, { ...rest, errors: [...errors, ...retrying ?? []] }, false);
      }
    }
    this.emit({ testRunFinished: { testRunStartedId: this.runId, success, timestamp: timestamp(Date.now()) } });
    this.formatters.forEach(({ name }) => this.busy.add(name));
    await Promise.all(this.formatters.map(async ({ name, finish }) => {
      try {
        await finish();
      } catch (error) {
        this.failed(name, error);
      }
      this.busy.delete(name);
    }));
  }

  /** What went wrong with the formatters. Call it once nothing is left to wait for. */
  report(): ReportedError[] {
    for (const name of this.busy) {
      this.failed(name, Object.assign(new Error('It waits for something that can never happen, such as a promise that nobody resolves'), { stack: '' }));
    }
    return [...this.problems.values()];
  }
}

const withoutSteps = (message: string): Outcome => (
  { ok: false, startedAt: Date.now(), duration: 0, errors: [reportError(Object.assign(new Error(message), { stack: '' }))] }
);

function failure(errors: ReportedError[]): Pick<StepResult, 'status' | 'message' | 'exception'> {
  const text = errors.map(({ message, stack }) => (stack ? `${message}\n${stack}` : message)).join('\n\n') || 'It failed without an error';
  const [{ name = 'Error', message = text } = {}] = errors;
  return { status: Status.FAILED, message: text, exception: { type: name || 'Error', message, stackTrace: text } };
}
