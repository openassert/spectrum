// What step definitions import: the API of `@cucumber/cucumber`. Formatters use the real package, see `formatters.ts`.
import type { Readable } from 'node:stream';

import { currentScope } from './context.ts';
import { callerFrame } from './errors.ts';
import type { ReportedError } from './errors.ts';

export const Status = {
  UNKNOWN: 'UNKNOWN', PASSED: 'PASSED', SKIPPED: 'SKIPPED', PENDING: 'PENDING', UNDEFINED: 'UNDEFINED', AMBIGUOUS: 'AMBIGUOUS', FAILED: 'FAILED'
} as const;
export type Status = typeof Status[keyof typeof Status];

export interface StepResult {
  status: Status;
  duration: { seconds: number; nanos: number };
  /** The error with its stack. */
  message?: string;
  exception?: { type: string; message?: string; stackTrace?: string };
}

/** A hook that ran once for a slot. */
export interface RunHookRecord { hook: string; worker: number; startedAt: number; finishedAt: number; result: StepResult }

export interface PickleStep {
  id: string;
  text: string;
  type: 'Unknown' | 'Context' | 'Action' | 'Outcome';
  /** `argumentIndex` tells which one is first, if there are both. */
  argument?: { dataTable?: PickleTable; docString?: { argumentIndex?: number; content: string; mediaType?: string } };
  astNodeIds: string[];
}
export interface PickleTable { argumentIndex?: number; rows: { cells: { value: string }[] }[] }

/** A scenario as it runs. */
export interface Pickle {
  id: string;
  uri: string;
  name: string;
  language: string;
  location: { line: number; column: number };
  tags: { name: string; astNodeId: string }[];
  steps: PickleStep[];
  astNodeIds: string[];
}

export interface ITestCaseHookParameter {
  pickle: Pickle;
  /** The parsed feature file, as described by `@cucumber/messages`. */
  gherkinDocument: any;
  testCaseStartedId: string;
  /** Only in `After` hooks. */
  result?: StepResult;
  error?: any;
  willBeRetried?: boolean;
}

export interface ITestStepHookParameter {
  pickle: Pickle;
  gherkinDocument: any;
  testCaseStartedId: string;
  testStepId: string;
  pickleStep: PickleStep;
  /** Only in `AfterStep` hooks. */
  result?: StepResult;
  error?: any;
}

type Attach = {
  (data: string, options?: string | AttachOptions): void;
  (data: Buffer, options: string | AttachOptions): void;
  (data: Readable, options: string | AttachOptions): Promise<void>;
  (data: Readable, options: string | AttachOptions, callback: () => void): void;
};
export interface AttachOptions { mediaType?: string; fileName?: string }

export interface IWorldOptions<Parameters = any> {
  attach: Attach;
  log: (text: string) => void;
  link: (...urls: string[]) => void;
  parameters: Parameters;
}
export interface IWorld<Parameters = any> extends IWorldOptions<Parameters> { [key: string]: any }

export class World<Parameters = any> implements IWorld<Parameters> {
  readonly attach: Attach;
  readonly log: (text: string) => void;
  readonly link: (...urls: string[]) => void;
  readonly parameters: Parameters;
  [key: string]: any;

  constructor({ attach, log, link, parameters }: IWorldOptions<Parameters>) {
    this.attach = attach;
    this.log = log;
    this.link = link;
    this.parameters = parameters;
  }
}

/** The table below a step. */
export class DataTable {
  private readonly table: string[][];

  constructor(source: string[][] | PickleTable) {
    this.table = Array.isArray(source) ? source : source.rows.map(({ cells }) => cells.map(({ value }) => value));
  }

  raw(): string[][] {
    return [...this.table];
  }

  /** Without the first row. */
  rows(): string[][] {
    return this.table.slice(1);
  }

  /** One object per row. The first row has the names. */
  hashes(): Record<string, string>[] {
    const [names = [], ...rows] = this.table;
    return rows.map(row => Object.fromEntries(names.map((name, index) => [name, row[index]])));
  }

  /** The second column by the first one. */
  rowsHash(): Record<string, string> {
    if (this.table.some(row => row.length !== 2)) {
      throw new Error('rowsHash() needs a table with exactly two columns');
    }
    return Object.fromEntries(this.table);
  }

  transpose(): DataTable {
    return new DataTable(this.table[0].map((_, column) => this.table.map(row => row[column])));
  }
}

type Code = (this: any, ...args: any[]) => any;
export interface IDefineStepOptions { timeout?: number; wrapperOptions?: any }
export interface HookOptions { name?: string; tags?: string; timeout?: number; wrapperOptions?: any; on?: HookTarget }
export const HookTarget = { WORKER: 'WORKER', COORDINATOR: 'COORDINATOR' } as const;
export type HookTarget = typeof HookTarget[keyof typeof HookTarget];
export interface IParameterTypeDefinition<T> {
  name: string;
  regexp: RegExp | string | readonly (RegExp | string)[];
  transformer?: (this: any, ...match: string[]) => T | Promise<T>;
  useForSnippets?: boolean;
  preferForRegexpMatch?: boolean;
}

/** Decides whether a scenario may start beside those that are running. */
export type ParallelRule = (candidate: Pickle, running: Pickle[]) => boolean;

type Frame = ReturnType<typeof callerFrame>;
export interface Definition { code: Code; timeout?: number; wrapperOptions?: any; frame: Frame; /** Grows with every definition of the process. */ order: number }
export interface StepDefinition extends Definition { pattern: string | RegExp; key: string; expression?: unknown }
export interface HookDefinition extends Definition { /** The same in every slot. */ id: string; name?: string; tags?: string }
export interface ParameterTypeDefinition extends IParameterTypeDefinition<any> { frame: Frame; order: number }

let definitions = 0;

/** What one slot knows about steps and hooks. */
export class Library {
  /** In the order in which they were defined. */
  readonly steps: StepDefinition[] = [];
  readonly stepsByKey = new Map<string, StepDefinition[]>();
  readonly before: HookDefinition[] = [];
  readonly after: HookDefinition[] = [];
  readonly beforeStep: HookDefinition[] = [];
  readonly afterStep: HookDefinition[] = [];
  readonly beforeAll: HookDefinition[] = [];
  readonly afterAll: HookDefinition[] = [];
  readonly parameterTypes: ParameterTypeDefinition[] = [];
  World?: new (options: IWorldOptions) => object;
  defaultTimeout?: number;
  wrapper?: (code: Code, options?: any) => Code;
  private readonly wrapped = new Map<Definition, Code>();
  parallelRule?: ParallelRule;
  /** Whether to note where each step is defined, for messages. */
  places = true;
  /** How often something else than a step was defined. */
  others = 0;
  /** Imports by path, which run once. */
  readonly files = new Map<string, Promise<unknown>>();
  /** Settles once every scenario of the slot can run. */
  ready?: Promise<void>;
  /** What was printed and what went wrong meanwhile, until a scenario takes it over. */
  prepared?: { output: string; errors: ReportedError[] };
  /** Whether a scenario has told how preparing the slot ended. */
  told = false;
  /** `BeforeAll` and `AfterAll` hooks that ran, until formatters are told. */
  readonly runHooks: RunHookRecord[] = [];

  /** What to call for a step or hook. The project may set a wrapper before or after it defines them. */
  codeOf(definition: Definition): Code {
    const wrapper = this.wrapper ?? common.wrapper;
    let code = wrapper ? this.wrapped.get(definition) : definition.code;
    if (!code) {
      code = wrapper!(definition.code, definition.wrapperOptions) ?? definition.code;
      if (code !== definition.code) {
        // Arguments are checked against the original function.
        Object.defineProperty(code, 'length', { value: definition.code.length, configurable: true });
      }
      this.wrapped.set(definition, code);
    }
    return code;
  }
}

/** What packages define. They are loaded once per process, so it counts for all slots. */
export const common = new Library();

function library(): Library {
  const scope = currentScope();
  return scope && !scope.package ? scope.slot.library : common;
}

/** Everything but steps, which can be loaded when a scenario needs them. */
function setUp(): Library {
  const target = library();
  target.others += 1;
  return target;
}

function checkCode(name: string, code: unknown, timeout: unknown): asserts code is Code {
  if (typeof code !== 'function') {
    throw new TypeError(`${name} needs a function as its last argument`);
  }
  if (timeout !== undefined && timeout !== null && typeof timeout !== 'number') {
    throw new TypeError(`The timeout of ${name} has to be a number of milliseconds`);
  }
}

export interface DefineStep {
  <WorldType = any>(pattern: string | RegExp, code: (this: WorldType, ...args: any[]) => any): void;
  <WorldType = any>(pattern: string | RegExp, options: IDefineStepOptions, code: (this: WorldType, ...args: any[]) => any): void;
}

export const defineStep: DefineStep = function step(pattern: string | RegExp, ...rest: [Code] | [IDefineStepOptions, Code]): void {
  const [options, code] = rest.length > 1 ? rest as [IDefineStepOptions, Code] : [{}, rest[0] as Code];
  if (typeof pattern !== 'string' && !(pattern instanceof RegExp)) {
    throw new TypeError('A step needs text or a regular expression as its first argument');
  }
  checkCode(`The step \`${pattern}\``, code, options.timeout);
  const target = library();
  const key = String(pattern);
  definitions += 1;
  const definition: StepDefinition = {
    pattern, key, code, timeout: options.timeout, wrapperOptions: options.wrapperOptions, order: definitions, frame: target.places ? callerFrame(step) : undefined
  };
  target.steps.push(definition);
  target.stepsByKey.set(key, [...target.stepsByKey.get(key) ?? [], definition]);
};
export { defineStep as Given, defineStep as When, defineStep as Then };

export type HookList = 'before' | 'after' | 'beforeStep' | 'afterStep' | 'beforeAll' | 'afterAll';

export interface DefineHook<Parameter> {
  <WorldType = any>(code: (this: WorldType, parameter: Parameter, ...rest: any[]) => any): void;
  <WorldType = any>(options: HookOptions | string, code: (this: WorldType, parameter: Parameter, ...rest: any[]) => any): void;
}

function hook<Parameter>(name: string, list: HookList): DefineHook<Parameter> {
  return function define(...args: [Code] | [HookOptions | string, Code]): void {
    const [given, code] = args.length > 1 ? args as [HookOptions | string, Code] : [{}, args[0] as Code];
    const options = typeof given === 'string' ? { tags: given } : given;
    checkCode(`${name}()`, code, options.timeout);
    if (options.on === HookTarget.COORDINATOR) {
      throw new Error(`${name}() runs once in every slot. For something that runs once for the whole run, use globalSetup or globalTeardown instead of \`on\`.`);
    }
    const target = setUp();
    definitions += 1;
    const id = `${target === common ? 'package-' : ''}${list}-${target[list].length}`;
    target[list].push({ ...options, id, code, order: definitions, frame: callerFrame(define) });
  };
}

export const Before = hook<ITestCaseHookParameter>('Before', 'before');
export const After = hook<ITestCaseHookParameter>('After', 'after');
export const BeforeStep = hook<ITestStepHookParameter>('BeforeStep', 'beforeStep');
export const AfterStep = hook<ITestStepHookParameter>('AfterStep', 'afterStep');
/** Runs once in every slot that runs scenarios, like in one of Cucumber's workers. */
export const BeforeAll = hook<never>('BeforeAll', 'beforeAll');
export const AfterAll = hook<never>('AfterAll', 'afterAll');

export function setWorldConstructor(World: new (options: any) => any): void {
  setUp().World = World;
}

/** For steps and hooks without a timeout of their own. Negative means none. */
export function setDefaultTimeout(milliseconds: number): void {
  setUp().defaultTimeout = milliseconds;
}

export function setDefinitionFunctionWrapper(wrapper: (code: any, options?: any) => any): void {
  setUp().wrapper = wrapper;
}

export function defineParameterType<T>(definition: IParameterTypeDefinition<T>): void {
  definitions += 1;
  setUp().parameterTypes.push({ ...definition, order: definitions, frame: callerFrame(defineParameterType) });
}

export function setParallelCanAssign(rule: ParallelRule): void {
  setUp().parallelRule = rule;
}

export const parallelCanAssignHelpers = {
  atMostOnePicklePerTag: (tags: string[]): ParallelRule => {
    const has = (pickle: Pickle, tag: string) => pickle.tags.some(({ name }) => name === tag);
    return (candidate, running) => tags.every(tag => !has(candidate, tag) || !running.some(pickle => has(pickle, tag)));
  }
};

/** Behaves like another object that is looked up on every access. */
function standIn(find: () => object): any {
  const trap = (name: keyof typeof Reflect) => (_: object, ...args: any[]) => {
    const target = find();
    // Getters and setters have to see the object itself.
    const own = name === 'get' ? [args[0], target] : name === 'set' ? [args[0], args[1], target] : args;
    return (Reflect[name] as Code)(target, ...own);
  };
  const names = ['get', 'set', 'has', 'deleteProperty', 'defineProperty', 'getOwnPropertyDescriptor', 'getPrototypeOf', 'ownKeys'] as const;
  return new Proxy({}, Object.fromEntries(names.map(name => [name, trap(name)])));
}

/** The World of the running scenario, for arrow functions. */
export const world: any = standIn(() => {
  const running = currentScope()?.slot.world;
  if (!running) {
    throw new Error('`world` can only be used in steps and in hooks of scenarios and steps');
  }
  return running;
});

/** What `this` is in `BeforeAll` and `AfterAll`, for arrow functions. */
export const context: any = standIn(() => {
  const running = currentScope()?.slot.runContext;
  if (!running) {
    throw new Error('`context` can only be used in `BeforeAll` and `AfterAll` hooks');
  }
  return running;
});
