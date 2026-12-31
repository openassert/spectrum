// Jest's matchers plus what API tests need: soft and polled assertions, custom messages.
import { expect as jestExpect } from 'expect';
import * as matcherUtils from 'jest-matcher-utils';

import { expectOfBrowser, isOfBrowser } from './browser.ts';
import { currentScope } from './context.ts';
import type { ApiResponse } from './request.ts';
import type { Expect } from './types.ts';

interface Settings { message?: string; soft?: boolean; timeout?: number }
interface PollSettings { message?: string; timeout?: number; intervals?: number[] }
type Matcher = (...args: unknown[]) => unknown;
interface MatcherResult { pass: boolean; message: () => string }
type CustomMatcher = (this: unknown, received: unknown, ...args: unknown[]) => MatcherResult | Promise<MatcherResult>;

const DEFAULT_INTERVALS = [100, 250, 500, 1000];
let defaultTimeout = 5000;

export function configureExpect(timeout: number): void {
  defaultTimeout = timeout;
}

function decorate(error: unknown, message: string | undefined): unknown {
  if (message && error instanceof Error) {
    const stack = error.stack?.replace(error.message, '');
    error.message = `${message}\n\n${error.message}`;
    error.stack = `${error.message}\n${stack ?? ''}`;
  }
  return error;
}

function isPromise(value: unknown): value is Promise<unknown> {
  return typeof (value as Promise<unknown> | undefined)?.then === 'function';
}

/** Applies message and soft handling to the outcome of a matcher, now or when it settles. */
function settle(run: () => unknown, settings: Settings): unknown {
  const handle = (error: unknown) => {
    const decorated = decorate(error, settings.message);
    const test = settings.soft ? currentScope()?.slot.test : undefined;
    if (!test) {
      throw decorated;
    }
    test.fail(decorated);
  };
  try {
    const result = run();
    return isPromise(result) ? result.catch(handle) : result;
  } catch (error) {
    return handle(error);
  }
}

/** The address without what may be secret: credentials and the query. */
function publicAddress(address: string): string {
  const { origin, pathname, search } = new URL(address);
  return `${origin}${pathname}${search ? '?…' : ''}`;
}

const builtinMatchers: Record<string, CustomMatcher> = {
  toBeOK(received) {
    const response = received as ApiResponse;
    return {
      pass: response.ok(),
      message: () => `Expected ${publicAddress(response.url())} ${response.ok() ? 'not ' : ''}to answer with a 2xx status, but got ${response.status()} ${response.statusText()}\n\n${response.preview?.() ?? ''}`
    };
  }
};

const custom = (name: string) => (currentScope()?.slot.matchers.get(name) ?? builtinMatchers[name]) as CustomMatcher | undefined;

function callCustom(matcher: CustomMatcher, received: unknown, args: unknown[], negated: boolean): unknown {
  const context = {
    isNot: negated,
    promise: '',
    utils: matcherUtils,
    equals: (a: unknown, b: unknown) => {
      try {
        jestExpect(a).toEqual(b);
        return true;
      } catch {
        return false;
      }
    }
  };
  const check = (result: MatcherResult) => {
    if (result.pass === negated) {
      throw new Error(result.message());
    }
  };
  const result = matcher.call(context, received, ...args);
  return isPromise(result) ? result.then(check) : check(result as MatcherResult);
}

function matchers(received: unknown, settings: Settings, negated = false): any {
  const assertion = jestExpect(received) as any;
  return new Proxy(negated ? assertion.not : assertion, {
    get(target, name: string) {
      if (name === 'not') {
        return matchers(received, settings, !negated);
      }
      if (name === 'toPass') {
        // As in Playwright, a timeout for all assertions is not meant for this one.
        return (options: PollSettings = {}) => retry(received as () => unknown, { ...settings, timeout: undefined, ...options });
      }
      const matcher = custom(name);
      if (matcher) {
        return (...args: unknown[]) => settle(() => callCustom(matcher, received, args, negated), settings);
      }
      if (isOfBrowser(received) && !(name in target)) {
        const assertion = expectOfBrowser(received, settings.timeout);
        return (...args: unknown[]) => settle(() => (negated ? assertion.not : assertion)[name](...args), settings);
      }
      const value = target[name];
      if (name === 'resolves' || name === 'rejects') {
        return new Proxy(value, {
          get: (promised, inner: string) => (inner === 'not'
            ? new Proxy(promised.not, { get: (not, last: string) => (...args: unknown[]) => settle(() => not[last](...args), settings) })
            : (...args: unknown[]) => settle(() => promised[inner](...args), settings))
        });
      }
      return typeof value === 'function' ? (...args: unknown[]) => settle(() => value(...args), settings) : value;
    }
  });
}

/** Repeats until the callback stops throwing. Ends early when its test is over. */
async function until(attempt: () => unknown, options: PollSettings, soft?: boolean): Promise<void> {
  const timeout = options.timeout ?? defaultTimeout;
  const intervals = options.intervals?.length ? options.intervals : DEFAULT_INTERVALS;
  const scope = currentScope();
  const called = new Error();
  const startedAt = performance.now();
  for (let round = 0; ; round += 1) {
    try {
      await attempt();
      return;
    } catch (error) {
      if (scope?.ended) {
        throw error;
      }
      const pause = intervals[Math.min(round, intervals.length - 1)];
      if (timeout > 0 && performance.now() - startedAt + pause > timeout) {
        const failure = new Error(`${error instanceof Error ? error.message : String(error)}\n\nStill failing after ${round + 1} attempts in ${timeout}ms`);
        failure.stack = `${failure.message}\n${called.stack?.split('\n').slice(1).join('\n')}`;
        settle(() => {
          throw failure;
        }, { message: options.message, soft });
        return;
      }
      await new Promise(resolve => setTimeout(resolve, pause));
    }
  }
}

const retry = (callback: () => unknown, settings: Settings & PollSettings) => until(callback, {
  // `toPass` keeps trying until the test itself runs out of time, unless told otherwise.
  ...settings, timeout: settings.timeout ?? 0
}, settings.soft);

function poll(callback: () => unknown, options: PollSettings, soft?: boolean, negated = false): any {
  return new Proxy({}, {
    get(_, name: string) {
      if (name === 'not') {
        return poll(callback, options, soft, !negated);
      }
      return (...args: unknown[]) => until(async () => {
        const received = await callback();
        await matchers(received, {}, negated)[name](...args);
      }, options, soft);
    }
  });
}

const options = (value: string | { message?: string } | undefined) => (typeof value === 'string' ? { message: value } : value ?? {});

function create(base: Settings): Expect {
  const expectation = (received: unknown, message?: string | { message?: string }) => matchers(received, { ...base, ...options(message) });
  const { objectContaining, arrayContaining, arrayOf, stringContaining, stringMatching, closeTo } = jestExpect.not as any;
  return Object.assign(expectation, {
    any: jestExpect.any,
    anything: jestExpect.anything,
    objectContaining: jestExpect.objectContaining,
    arrayContaining: jestExpect.arrayContaining,
    arrayOf: (jestExpect as any).arrayOf,
    stringContaining: jestExpect.stringContaining,
    stringMatching: jestExpect.stringMatching,
    closeTo: jestExpect.closeTo,
    not: { objectContaining, arrayContaining, arrayOf, stringContaining, stringMatching, closeTo },
    soft: (received: unknown, message?: string | { message?: string }) => matchers(received, { ...base, ...options(message), soft: true }),
    poll: (callback: () => unknown, settings?: string | PollSettings) => (
      poll(callback, { timeout: base.timeout, ...options(settings) }, base.soft)
    ),
    configure: (settings: Settings) => create({ ...base, ...settings }),
    extend: (definitions: Record<string, CustomMatcher>) => {
      // Kept per slot: a matcher may close over module state of the slot that defined it.
      const slot = currentScope()?.slot;
      const target = slot ? slot.matchers : undefined;
      for (const [name, matcher] of Object.entries(definitions)) {
        if (target) {
          target.set(name, matcher);
        } else {
          builtinMatchers[name] = matcher;
        }
      }
      return create(base);
    }
  }) as unknown as Expect;
}

export const expect = create({});
