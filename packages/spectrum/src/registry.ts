// The `test` API: what spec files call while they load, and modifiers they call while they run.
import { createHash } from 'node:crypto';

import { currentScope, currentTest } from './context.ts';
import type { Config } from './context.ts';
import { callerFrame, callStack, originalPosition, projectFrames } from './errors.ts';
import { expect } from './expect.ts';
import { extendPool } from './fixtures.ts';
import type { FixtureDefinitions, FixturePool } from './fixtures.ts';
import { builtinFixtures } from './builtin-fixtures.ts';
import type { Annotation, ModifierKind } from './test-info.ts';
import type { TestType } from './types.ts';

type Callback = (...args: any[]) => unknown;
type HookKind = 'beforeAll' | 'afterAll' | 'beforeEach' | 'afterEach';
type Mode = 'default' | 'parallel' | 'serial';

export interface Details { tag?: string | string[]; annotation?: Annotation | Annotation[] }
export interface Hook { callback: Callback; title: string; layers: Layers }
export interface Modifier { kind: ModifierKind; condition: Callback; description?: string; layers: Layers }

/** Fixture definitions of one `test` object, oldest first. */
type Layers = readonly FixtureDefinitions[];

export interface Place {
  path: string;
  line: number;
  column: number;
  /** Where the spec file called the function in another file that declares the test. Only known if lines were asked for. */
  caller?: Place;
}

const NOWHERE: Place = { path: '', line: 0, column: 0 };

export class Suite {
  readonly title: string;
  readonly parent?: Suite;
  readonly hooks: Record<HookKind, Hook[]> = { beforeAll: [], afterAll: [], beforeEach: [], afterEach: [] };
  readonly overrides: FixtureDefinitions[] = [];
  readonly modifiers: Modifier[] = [];
  readonly annotations: Annotation[] = [];
  place: Place = NOWHERE;
  readonly tags: string[] = [];
  mode?: Mode;
  timeout?: number;
  retries?: number;
  only = false;
  skipped = false;

  constructor(title: string, parent?: Suite) {
    this.title = title;
    this.parent = parent;
  }

  /** From the file down to this suite. */
  get chain(): Suite[] {
    return this.parent ? [...this.parent.chain, this] : [this];
  }
}

export interface Test {
  ordinal: number;
  title: string;
  callback: Callback;
  suite: Suite;
  layers: Layers;
  tags: string[];
  annotations: Annotation[];
  only: boolean;
  skipped: boolean;
  expectFailure: boolean;
  place: Place;
}

/** One loaded copy of a spec file. */
export class FileSuite extends Suite {
  readonly path: string;
  readonly tests: Test[] = [];
  readonly wantLines: boolean;
  /** The only lines whose tests should run. */
  readonly lines?: Config['lines'][string];
  current: Suite = this;
  loaded = false;

  constructor(path: string, wantLines: boolean, lines?: Config['lines'][string]) {
    super('');
    this.path = path;
    this.wantLines = wantLines;
    this.lines = lines;
  }
}

function loadingFile(caller: string): FileSuite {
  const file = currentScope()?.file;
  if (!file || file.loaded) {
    throw new Error(currentScope()?.slot.test
      ? `${caller} cannot be called inside a test`
      : `${caller} can only be called while a spec file loads. Run the file with \`spectrum\`.`);
  }
  return file;
}

function callerPlace(file: FileSuite, below: Function): Place {
  if (!file.wantLines) {
    return NOWHERE;
  }
  const frame = callerFrame(below);
  const place = (frame && originalPosition(frame.url, frame.line, frame.column)) ?? NOWHERE;
  if (!file.lines || place.path === file.path) {
    return place;
  }
  return { ...place, caller: projectFrames(callStack(below)).find(({ path }) => path === file.path) };
}

const list = <T>(value: T | T[] | undefined): T[] => (value === undefined ? [] : Array.isArray(value) ? value : [value]);

/** Splits `(title, details?, callback)`. */
function titled(args: unknown[]): { title: string; details: Details; callback?: Callback } {
  const [title, second, third] = args as [string, Details | Callback | undefined, Callback | undefined];
  return typeof second === 'function'
    ? { title, details: {}, callback: second }
    : { title, details: second ?? {}, callback: third };
}

interface Marks { only?: boolean; skipped?: ModifierKind; expectFailure?: boolean; mode?: Mode }

function createTest(layers: Layers): TestType<any, any> {
  const declare = (marks: Marks, below: Function, args: unknown[]) => {
    const file = loadingFile('test()');
    const { title, details, callback } = titled(args);
    if (typeof callback !== 'function') {
      throw new Error(`Test "${title}" has no function`);
    }
    const annotations = list(details.annotation);
    if (marks.skipped) {
      annotations.push({ type: marks.skipped });
    }
    file.tests.push({
      ordinal: file.tests.length,
      title,
      callback,
      suite: file.current,
      layers,
      tags: list(details.tag),
      annotations,
      only: marks.only ?? false,
      skipped: Boolean(marks.skipped),
      expectFailure: marks.expectFailure ?? false,
      place: callerPlace(file, below)
    });
  };

  const describe = (marks: Marks, below: Function, args: unknown[]) => {
    const file = loadingFile('test.describe()');
    const { title, details, callback } = typeof args[0] === 'function'
      ? { title: '', details: {} as Details, callback: args[0] as Callback }
      : titled(args);
    const suite = new Suite(title, file.current);
    suite.place = callerPlace(file, below);
    suite.only = marks.only ?? false;
    suite.skipped = Boolean(marks.skipped);
    suite.mode = marks.mode;
    suite.tags.push(...list(details.tag));
    suite.annotations.push(...list(details.annotation));
    file.current = suite;
    try {
      const result = callback?.();
      if (result instanceof Promise) {
        throw new Error(`test.describe("${title}") must not be async. Load data at the top level of the file instead.`);
      }
    } finally {
      file.current = suite.parent!;
    }
  };

  const hook = (kind: HookKind) => (...args: [Callback] | [string, Callback]) => {
    const callback = args.length === 1 ? args[0] : args[1];
    const title = args.length === 1 ? '' : args[0];
    loadingFile(`test.${kind}()`).current.hooks[kind].push({ callback, title, layers });
  };

  /** `test.skip` and friends declare a test, change the current suite, or change the running test. */
  const modifier = (kind: ModifierKind) => function modify(...args: unknown[]): void {
    const running = currentScope()?.slot.test;
    const declares = typeof args[0] === 'string' && (typeof args[1] === 'function' || typeof args[2] === 'function');
    if (declares && !running) {
      declare(kind === 'fail' ? { expectFailure: true } : { skipped: kind === 'slow' ? undefined : kind }, modify, args);
      return;
    }
    const [condition = true, description] = args as [unknown, string | undefined];
    if (running) {
      applyModifier(kind, typeof condition === 'function' ? condition() : condition, description);
      return;
    }
    const suite = loadingFile(`test.${kind}()`).current;
    if (typeof condition === 'function') {
      suite.modifiers.push({ kind, condition: condition as Callback, description, layers });
    } else if (condition) {
      if (kind === 'skip' || kind === 'fixme') {
        suite.skipped = true;
        suite.annotations.push({ type: kind, description });
      } else {
        suite.modifiers.push({ kind, condition: () => true, description, layers });
      }
    }
  };

  const api = function test(...args: unknown[]) {
    declare({}, api, args);
  };
  const only = function testOnly(...args: unknown[]) {
    declare({ only: true }, only, args);
  };
  const describeWith = (marks: Marks) => function describeSuite(...args: unknown[]) {
    describe(marks, describeSuite, args);
  };

  return Object.assign(api, {
    only,
    skip: modifier('skip'),
    fixme: modifier('fixme'),
    fail: modifier('fail'),
    slow: modifier('slow'),
    describe: Object.assign(describeWith({}), {
      only: describeWith({ only: true }),
      skip: describeWith({ skipped: 'skip' }),
      fixme: describeWith({ skipped: 'fixme' }),
      parallel: describeWith({ mode: 'parallel' }),
      serial: Object.assign(describeWith({ mode: 'serial' }), { only: describeWith({ mode: 'serial', only: true }) }),
      configure: (options: { mode?: Mode; timeout?: number; retries?: number }) => {
        Object.assign(loadingFile('test.describe.configure()').current, options);
      }
    }),
    beforeAll: hook('beforeAll'),
    afterAll: hook('afterAll'),
    beforeEach: hook('beforeEach'),
    afterEach: hook('afterEach'),
    use: (overrides: FixtureDefinitions) => {
      loadingFile('test.use()').current.overrides.push(overrides);
    },
    extend: (definitions: FixtureDefinitions) => createTest([...layers, definitions]),
    setTimeout: (timeout: number) => {
      if (currentScope()?.slot.test) {
        currentTest('test.setTimeout()').info.setTimeout(timeout);
      } else {
        loadingFile('test.setTimeout()').current.timeout = timeout;
      }
    },
    info: () => currentTest('test.info()').info,
    step: <T>(title: string, body: () => T | Promise<T>) => currentTest('test.step()').step(title, body),
    expect,
    layers
  }) as unknown as TestType<any, any>;
}

export function applyModifier(kind: ModifierKind, condition: unknown, description?: string): void {
  currentTest(`test.${kind}()`).info.modify(kind, condition, description);
}

export const test = createTest([builtinFixtures]);

export function mergeTests(...tests: TestType<any, any>[]): TestType<any, any> {
  const layers = tests.flatMap(each => (each as unknown as { layers: Layers }).layers);
  return createTest([...new Set(layers)]);
}

const pools = new WeakMap<Layers, FixturePool>();
const suitePools = new WeakMap<Suite, WeakMap<FixturePool, FixturePool>>();

/** Fixtures visible to a test or hook. Cached, because identity decides which fixtures are reused. */
export function fixturePool(layers: Layers, suite: Suite, config: Config): FixturePool {
  let pool = pools.get(layers);
  if (!pool) {
    pool = layers.reduce<FixturePool>((result, layer) => extendPool(result, layer), new Map());
    pool = extendPool(pool, config.use, true);
    pools.set(layers, pool);
  }
  for (const { overrides, suite: owner } of suite.chain.map(each => ({ overrides: each.overrides, suite: each }))) {
    if (overrides.length > 0) {
      const cache = suitePools.get(owner) ?? new WeakMap<FixturePool, FixturePool>();
      suitePools.set(owner, cache);
      let extended = cache.get(pool);
      if (!extended) {
        extended = overrides.reduce<FixturePool>((result, layer) => extendPool(result, layer), pool);
        cache.set(pool, extended);
      }
      pool = extended;
    }
  }
  return pool;
}

/** What only reporters need. */
export interface TestDetail {
  id: string;
  column: number;
  /** The file that declares the test, if it is not the spec file. */
  path?: string;
  suites: { title: string; path?: string; line: number; column: number }[];
  annotations: Annotation[];
  timeout: number;
  expectedStatus: 'passed' | 'failed';
}

export interface CollectedTest {
  ordinal: number;
  titles: string[];
  tags: string[];
  line: number;
  skip: boolean;
  only: boolean;
  group: number | null;
  serial: boolean;
  limits: number[];
  exclusive: boolean;
  retries: number | null;
  detail: TestDetail;
}

/** The outermost suite whose tests must share a slot, because of its mode or its one-time hooks. */
function groupSuite(suite: Suite): Suite | undefined {
  return suite.chain.find(({ mode, hooks }) => mode === 'serial' || mode === 'default'
    || hooks.beforeAll.length > 0 || hooks.afterAll.length > 0);
}

const last = <T>(values: (T | undefined)[]): T | undefined => values.findLast(value => value !== undefined);

export function timeoutOf(suite: Suite, config: Config): number {
  return last(suite.chain.map(({ timeout }) => timeout)) ?? config.timeout;
}

export const titlesOf = ({ suite, title }: Test): string[] => [...suite.chain.map(each => each.title).filter(Boolean), title];

const declaredTags = ({ suite, tags }: Test): string[] => [...suite.chain.flatMap(each => each.tags), ...tags];

export const annotationsOf = ({ suite, annotations }: Test): Annotation[] => (
  [...suite.chain.flatMap(each => each.annotations), ...annotations].map(annotation => ({ ...annotation }))
);

const ids = new WeakMap<FileSuite, string[]>();

/** The same in every run and every slot. Tests that share all titles are numbered. */
export function testId(file: FileSuite, test: Test): string {
  let known = ids.get(file);
  if (!known) {
    const seen = new Map<string, number>();
    known = file.tests.map(each => {
      const key = [file.path, ...titlesOf(each)].join('\0');
      const count = (seen.get(key) ?? 0) + 1;
      seen.set(key, count);
      const id = createHash('sha256').update(key).digest('hex').slice(0, 16);
      return count > 1 ? `${id}-${count}` : id;
    });
    ids.set(file, known);
  }
  return known[test.ordinal];
}

/** Tags from details and from titles. */
export const tagsOf = (test: Test): string[] => [
  ...new Set([...declaredTags(test), ...titlesOf(test).flatMap(title => title.match(/@\S+/g) ?? [])])
];

export function collect(file: FileSuite, relativePath: string, config: Config): CollectedTest[] {
  const elsewhere = ({ path }: Place) => (path && path !== file.path ? path : undefined);
  const only = file.tests.some(test => test.only || test.suite.chain.some(suite => suite.only));
  const include = config.grep ? new RegExp(config.grep) : undefined;
  const exclude = config.grepInvert ? new RegExp(config.grepInvert) : undefined;
  const exclusive = config.exclusive ? new RegExp(config.exclusive) : undefined;
  const limits = config.limits.map(({ grep }) => new RegExp(grep));
  const groups: Suite[] = [];

  return file.tests.map(test => {
    const { chain } = test.suite;
    const titles = titlesOf(test);
    const tags = tagsOf(test);
    const group = groupSuite(test.suite);
    if (group && !groups.includes(group)) {
      groups.push(group);
    }
    // Tags in titles are matched as they are written there. A pattern may depend on what surrounds them.
    const text = [relativePath, ...titles, ...declaredTags(test)].join(' ');
    const collected: CollectedTest = {
      ordinal: test.ordinal,
      titles,
      tags,
      line: test.place.line,
      skip: test.skipped || chain.some(({ skipped }) => skipped),
      only: only && (test.only || chain.some(suite => suite.only)),
      group: group ? groups.indexOf(group) : null,
      serial: chain.some(({ mode }) => mode === 'serial'),
      limits: limits.flatMap((limit, index) => (limit.test(text) ? [index] : [])),
      exclusive: exclusive?.test(text) ?? false,
      retries: last(chain.map(({ retries }) => retries)) ?? null,
      detail: {
        id: testId(file, test),
        column: test.place.column,
        path: elsewhere(test.place),
        suites: chain.filter(({ title }) => title).map(({ title, place }) => ({ title, path: elsewhere(place), line: place.line, column: place.column })),
        annotations: annotationsOf(test),
        timeout: timeoutOf(test.suite, config),
        expectedStatus: test.expectFailure ? 'failed' : 'passed'
      }
    };
    // The line of a group stands for all tests in it, and so does a line that calls a function with tests.
    const places = [test, ...chain].flatMap(({ place }) => [place, place.caller ?? []].flat()).filter(({ path }) => path === file.path);
    const named = !file.lines || places.some(place => file.lines!.some(({ line, column }) => (
      place.line === line && (column === null || place.column === column)
    )));
    return { collected, text, named };
  }).filter(({ text, named }) => named && (include?.test(text) ?? true) && !exclude?.test(text)).map(({ collected }) => collected);
}
