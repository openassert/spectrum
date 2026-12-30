// Types of the public API. They follow Playwright's shapes, so that specs can move without edits.
import type { BuiltinOptions } from './builtin-fixtures.ts';
import type { Details } from './registry.ts';
import type { RequestContext } from './request.ts';
import type { TestInfo } from './test-info.ts';

type Awaitable<T> = T | Promise<T>;
type Body<Args> = (args: Args, info: TestInfo) => Awaitable<unknown>;

export type Use<T> = (value: T) => Promise<void>;
export type FixtureFunction<T, Args> = (args: Args, use: Use<T>, info: TestInfo) => unknown;
type FixtureValue<T, Args> = T | FixtureFunction<T, Args>;
interface Options { auto?: boolean; option?: boolean; timeout?: number; box?: boolean | 'self'; title?: string }

export type Fixtures<T extends {}, W extends {}, Args extends {}, WorkerArgs extends {}> = {
  [K in keyof W]?: FixtureValue<W[K], W & WorkerArgs> | [FixtureValue<W[K], W & WorkerArgs>, Options & { scope: 'worker' }];
} & {
  [K in keyof T]?: FixtureValue<T[K], T & W & Args & WorkerArgs> | [FixtureValue<T[K], T & W & Args & WorkerArgs>, Options & { scope?: 'test' }];
} & {
  [K in keyof Args]?: FixtureValue<Args[K], T & W & Args & WorkerArgs> | [FixtureValue<Args[K], T & W & Args & WorkerArgs>, Options & { scope?: 'test' | 'worker' }];
};

interface Declare<Args> {
  (title: string, body: Body<Args>): void;
  (title: string, details: Details, body: Body<Args>): void;
}

interface Describe {
  (title: string, body: () => void): void;
  (title: string, details: Details, body: () => void): void;
  (body: () => void): void;
}

interface Modifier<Args> extends Declare<Args> {
  (): void;
  (condition: boolean, description?: string): void;
  (condition: (args: Args) => Awaitable<boolean>, description?: string): void;
}

interface Hook<Args> {
  (body: Body<Args>): void;
  (title: string, body: Body<Args>): void;
}

export interface TestType<TestArgs extends {}, WorkerArgs extends {}> extends Declare<TestArgs & WorkerArgs> {
  only: Declare<TestArgs & WorkerArgs>;
  skip: Modifier<TestArgs & WorkerArgs>;
  fixme: Modifier<TestArgs & WorkerArgs>;
  fail: Modifier<TestArgs & WorkerArgs>;
  slow(): void;
  slow(condition: boolean, description?: string): void;
  slow(condition: (args: TestArgs & WorkerArgs) => Awaitable<boolean>, description?: string): void;
  describe: Describe & {
    only: Describe;
    skip: Describe;
    fixme: Describe;
    parallel: Describe;
    serial: Describe & { only: Describe };
    configure(options: { mode?: 'default' | 'parallel' | 'serial'; timeout?: number; retries?: number }): void;
  };
  beforeAll: Hook<TestArgs & WorkerArgs>;
  afterAll: Hook<TestArgs & WorkerArgs>;
  beforeEach: Hook<TestArgs & WorkerArgs>;
  afterEach: Hook<TestArgs & WorkerArgs>;
  use(overrides: Fixtures<{}, {}, TestArgs & WorkerArgs, {}>): void;
  extend<T extends {}, W extends {} = {}>(fixtures: Fixtures<T, W, TestArgs, WorkerArgs>): TestType<TestArgs & T, WorkerArgs & W>;
  setTimeout(timeout: number): void;
  info(): TestInfo;
  step<T>(title: string, body: () => Awaitable<T>): Promise<T>;
  expect: Expect;
}

export type BaseTest = TestType<BuiltinOptions & { request: RequestContext }, {}>;

interface AsymmetricMatchers {
  objectContaining(sample: Record<string, unknown>): any;
  arrayContaining(sample: readonly unknown[]): any;
  arrayOf(sample: unknown): any;
  stringContaining(sample: string): any;
  stringMatching(sample: string | RegExp): any;
  closeTo(sample: number, precision?: number): any;
}

export interface Matchers<R> {
  not: Matchers<R>;
  resolves: Matchers<Promise<void>>;
  rejects: Matchers<Promise<void>>;
  toBe(expected: unknown): R;
  toBeCloseTo(expected: number, digits?: number): R;
  toBeDefined(): R;
  toBeFalsy(): R;
  toBeGreaterThan(expected: number | bigint): R;
  toBeGreaterThanOrEqual(expected: number | bigint): R;
  toBeInstanceOf(expected: Function): R;
  toBeLessThan(expected: number | bigint): R;
  toBeLessThanOrEqual(expected: number | bigint): R;
  toBeNaN(): R;
  toBeNull(): R;
  /** The response has a 2xx status. */
  toBeOK(): R;
  toBeTruthy(): R;
  toBeUndefined(): R;
  toContain(expected: unknown): R;
  toContainEqual(expected: unknown): R;
  toEqual(expected: unknown): R;
  toHaveLength(expected: number): R;
  toHaveProperty(path: string | readonly (string | number)[], value?: unknown): R;
  toMatch(expected: string | RegExp): R;
  toMatchObject(expected: object | readonly unknown[]): R;
  toStrictEqual(expected: unknown): R;
  toThrow(expected?: unknown): R;
  /** Repeats a function until it no longer throws. */
  toPass(options?: { timeout?: number; intervals?: number[] }): Promise<void>;
}

type Message = string | { message?: string };

export interface Expect<Custom = {}> extends AsymmetricMatchers {
  (actual: unknown, message?: Message): Matchers<void> & Custom;
  /** Records a failure and lets the test continue. */
  soft(actual: unknown, message?: Message): Matchers<void> & Custom;
  /** Repeats a function until its result matches. */
  poll(callback: () => unknown, options?: string | { message?: string; timeout?: number; intervals?: number[] }): Matchers<Promise<void>> & Custom;
  configure(options: { message?: string; soft?: boolean; timeout?: number }): Expect<Custom>;
  extend<M extends Record<string, (received: any, ...args: any[]) => any>>(matchers: M): Expect<Custom & {
    [K in keyof M]: M[K] extends (received: any, ...args: infer A) => infer R ? (...args: A) => R extends Promise<any> ? Promise<void> : void : never;
  }>;
  any(type: unknown): any;
  anything(): any;
  not: AsymmetricMatchers;
}
