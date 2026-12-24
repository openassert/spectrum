// Fixture definitions, overrides and lifetimes.
import type { TestInfo } from './test-info.ts';

export type FixtureScope = 'test' | 'worker';

export interface FixtureOptions { scope?: FixtureScope; auto?: boolean; option?: boolean; timeout?: number }

export type FixtureDefinitions = Record<string, unknown>;

export interface Fixture {
  name: string;
  value: unknown;
  scope: FixtureScope;
  auto: boolean;
  option: boolean;
  timeout?: number;
  needs: string[];
  /** The definition this one overrides. A fixture that asks for its own name receives it. */
  base?: Fixture;
}

export type FixturePool = Map<string, Fixture>;

const OPTION_KEYS = new Set(['scope', 'auto', 'option', 'timeout', 'title', 'box']);

function isTuple(value: unknown): value is [unknown, FixtureOptions] {
  return Array.isArray(value) && value.length === 2 && typeof value[1] === 'object' && value[1] !== null
    && !Array.isArray(value[1]) && Object.keys(value[1]).length > 0
    && Object.keys(value[1]).every(key => OPTION_KEYS.has(key));
}

/** Adds definitions on top of a pool without changing it. */
export function extendPool(pool: FixturePool, definitions: FixtureDefinitions, onlyOptions = false): FixturePool {
  const next = new Map(pool);
  for (const [name, definition] of Object.entries(definitions)) {
    const base = pool.get(name);
    if (onlyOptions && !base?.option) {
      continue;
    }
    const [value, options] = isTuple(definition) ? definition : [definition, {} as FixtureOptions];
    if (base && options.scope && options.scope !== base.scope) {
      throw new Error(`Fixture "${name}" is ${base.scope}-scoped and cannot be redefined as ${options.scope}-scoped`);
    }
    if (value === undefined && base?.option) {
      // `use({ option: undefined })` goes back to the declared default.
      let original = base;
      while (original.base) {
        original = original.base;
      }
      next.set(name, original);
      continue;
    }
    next.set(name, {
      name,
      value,
      scope: options.scope ?? base?.scope ?? 'test',
      auto: options.auto ?? base?.auto ?? false,
      option: options.option ?? base?.option ?? false,
      timeout: options.timeout ?? base?.timeout,
      needs: typeof value === 'function' ? parameterNames(value) : [],
      base
    });
  }
  return next;
}

const parsed = new WeakMap<object, string[]>();

/** Names destructured by a function's first parameter: `async ({ a, b: renamed }, use) => …` */
export function parameterNames(callback: Function): string[] {
  let names = parsed.get(callback);
  if (!names) {
    names = parseParameterNames(callback.toString());
    parsed.set(callback, names);
  }
  return names;
}

function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let quote = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === '\\') {
        index += 1;
      } else if (char === quote) {
        quote = '';
      }
    } else if (char === '"' || char === "'" || char === '`') {
      quote = char;
    } else if ('([{'.includes(char)) {
      depth += 1;
    } else if (')]}'.includes(char)) {
      depth -= 1;
      if (depth < 0) {
        parts.push(text.slice(start, index));
        return parts;
      }
    } else if (char === ',' && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function parseParameterNames(source: string): string[] {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  if (/^\s*(async\s+)?[\w$]+\s*=>/.test(text)) {
    return nameless(text.trim().replace(/^async\s+/, '').split('=>')[0].trim());
  }
  const first = splitTopLevel(text.slice(text.indexOf('(') + 1))[0].trim();
  if (!first.startsWith('{')) {
    return nameless(first);
  }
  return splitTopLevel(first.slice(1)).map(part => part.trim()).filter(Boolean).map(part => {
    if (part.startsWith('...')) {
      throw new Error('Fixtures must be listed by name, so a rest property cannot be used');
    }
    return part.split(/[:=]/)[0].trim().replace(/^['"]|['"]$/g, '');
  });
}

function nameless(parameter: string): string[] {
  if (parameter && !parameter.startsWith('_')) {
    throw new Error(`The first parameter must destructure the fixtures it needs, for example ({ request }), but it is "${parameter}"`);
  }
  return [];
}

interface Instance {
  fixture: Fixture;
  value: unknown;
  inputs: Map<string, unknown>;
  release?: () => Promise<void>;
}

/** How user code is called. The runner supplies scopes, budgets and labels. */
export type Invoke = <T>(label: string, callback: () => T | Promise<T>, fixture?: Fixture) => Promise<T>;

/** Live fixtures of one lifetime: a test, or a slot for worker fixtures. */
export class FixtureStore {
  private readonly instances = new Map<Fixture, Instance>();
  private readonly parent?: FixtureStore;

  constructor(parent?: FixtureStore) {
    this.parent = parent;
  }

  async resolve(names: string[], pool: FixturePool, invoke: Invoke, info: TestInfo): Promise<Record<string, unknown>> {
    const values: Record<string, unknown> = {};
    for (const name of names) {
      const fixture = pool.get(name);
      if (!fixture) {
        throw new Error(`Unknown fixture "${name}"`);
      }
      values[name] = await this.get(fixture, pool, invoke, info, []);
    }
    return values;
  }

  async startAutomatic(pool: FixturePool, invoke: Invoke, info: TestInfo): Promise<void> {
    const automatic = [...pool.values()].filter(fixture => fixture.auto);
    for (const scope of ['worker', 'test'] as const) {
      for (const fixture of automatic.filter(candidate => candidate.scope === scope)) {
        await this.get(fixture, pool, invoke, info, []);
      }
    }
  }

  private async get(fixture: Fixture, pool: FixturePool, invoke: Invoke, info: TestInfo, path: Fixture[]): Promise<unknown> {
    if (fixture.scope === 'worker' && this.parent) {
      return this.parent.get(fixture, pool, invoke, info, path);
    }
    if (path.includes(fixture)) {
      throw new Error(`Fixtures depend on each other: ${[...path, fixture].map(({ name }) => name).join(' → ')}`);
    }
    const inputs = new Map<string, unknown>();
    for (const name of fixture.needs) {
      const needed = name === fixture.name ? fixture.base : pool.get(name);
      if (!needed) {
        throw new Error(`Fixture "${fixture.name}" needs unknown fixture "${name}"`);
      }
      if (fixture.scope === 'worker' && needed.scope === 'test') {
        throw new Error(`Worker fixture "${fixture.name}" cannot use test fixture "${name}"`);
      }
      inputs.set(name, await this.get(needed, pool, invoke, info, [...path, fixture]));
    }

    const existing = this.instances.get(fixture);
    if (existing) {
      if ([...inputs].every(([name, value]) => existing.inputs.get(name) === value)) {
        return existing.value;
      }
      // Only worker fixtures get here: this test overrides an option the live one was built from.
      await this.stopFrom(existing, invoke);
      return this.get(fixture, pool, invoke, info, path);
    }

    const instance: Instance = { fixture, value: fixture.value, inputs };
    if (typeof fixture.value === 'function') {
      await this.start(instance, invoke, info);
    }
    this.instances.set(fixture, instance);
    return instance.value;
  }

  private async start(instance: Instance, invoke: Invoke, info: TestInfo): Promise<void> {
    const { fixture, inputs } = instance;
    const label = `"${fixture.name}" fixture`;
    let finished!: Promise<unknown>;
    let release!: () => void;
    await invoke(`${label} setup`, () => new Promise<void>((ready, fail) => {
      const released = new Promise<void>(resolve => {
        release = resolve;
      });
      let provided = false;
      const use = (value: unknown) => {
        if (provided) {
          throw new Error(`The ${label} called use() more than once`);
        }
        provided = true;
        instance.value = value;
        ready();
        return released;
      };
      finished = (async () => (fixture.value as Function)(Object.fromEntries(inputs), use, info))();
      finished.then(() => {
        if (!provided) {
          fail(new Error(`The ${label} finished without calling use()`));
        }
      }, fail);
    }), fixture);
    // Errors after `use()` belong to teardown, which awaits this promise.
    finished.catch(() => {});
    instance.release = async () => {
      release();
      await finished;
    };
  }

  private async stopFrom(first: Instance, invoke: Invoke): Promise<void> {
    const live = [...this.instances.values()];
    const errors = await this.stop(live.slice(live.indexOf(first)).reverse(), invoke);
    if (errors.length > 0) {
      throw errors[0];
    }
  }

  private async stop(instances: Instance[], invoke: Invoke): Promise<unknown[]> {
    const errors: unknown[] = [];
    for (const instance of instances) {
      this.instances.delete(instance.fixture);
      if (instance.release) {
        try {
          await invoke(`"${instance.fixture.name}" fixture teardown`, instance.release, instance.fixture);
        } catch (error) {
          errors.push(error);
        }
      }
    }
    return errors;
  }

  /** Tears everything down in reverse order. One failure does not keep others from running. */
  stopAll(invoke: Invoke): Promise<unknown[]> {
    return this.stop([...this.instances.values()].reverse(), invoke);
  }
}
