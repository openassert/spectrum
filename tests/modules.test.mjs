import assert from 'node:assert/strict';
import { test } from 'node:test';

import { project, run } from './support.mjs';

test('modules behave as in Node, also in cycles', async t => {
  const root = project(t, {
    // Pages that refer to each other through one index are common, and need names that appear later.
    'src/index.ts': `export * from './page'; export * from './all'; export * from './login';`,
    'src/all.ts': `export * from './index';`,
    'src/page.ts': `import { Login } from './index'; export class Page { open() { return new Login(); } }`,
    'src/login.ts': `import { Page } from './page'; export class Login extends Page { name = 'login'; }`,
    'src/counter.ts': `export let count = 0; export const increase = () => { count += 1; }; export default count;`,
    'src/waits.ts': `export const ready = await new Promise<string>(resolve => setTimeout(resolve, 20, 'yes'));`,
    'src/left.ts': `import './waits'; import { right } from './right'; export const left = 'left'; export const both = () => left + right;`,
    'src/right.ts': `import './waits'; import { left } from './left'; export const right = 'right'; export const both = () => left + right;`,
    'src/this.ts': `export const self = this; export const strict = (function () { return this === undefined; })();`,
    'node_modules/legacy/index.js': `exports.named = 'n'; exports.self = () => this === undefined;`,
    'node_modules/legacy/folder/index.js': `exports.deep = 'd';`,
    'a.spec.ts': `
      import { test, expect } from '@openassert/spectrum';
      import * as all from './src/all';
      import first, { count, increase } from './src/counter';
      import { ready } from './src/waits';
      import { self, strict } from './src/this';
      import legacy, { named } from 'legacy';
      import { deep } from 'legacy/folder';
      test('cycles', () => {
        expect(Object.keys(all).sort()).toEqual(['Login', 'Page']);
        expect(new all.Page().open().open()).toBeInstanceOf(all.Login);
      });
      test('live bindings', () => { increase(); expect([first, count]).toEqual([0, 1]); });
      test('a copy of their own', () => { increase(); expect(count).toBe(1); });
      test('top-level await', () => expect(ready).toBe('yes'));
      test('strict mode', () => expect([self, strict]).toEqual([undefined, true]));
      test('packages', () => expect([named, legacy.named, deep]).toEqual(['n', 'n', 'd']));
      test('a cycle that is imported from both ends at once', async () => {
        const [left, right] = await Promise.all([import('./src/left'), import('./src/right')]);
        expect([left.both(), right.both()]).toEqual(['leftright', 'leftright']);
      });`
  });
  const { code, output } = await run(root);
  assert.equal(code, 0, output);
});

test('imports that cannot work are explained', async t => {
  const root = project(t, {
    'src/some.ts': `export const some = 1;`,
    'src/throws.ts': `throw new Error('while loading');`,
    'name.spec.ts': `import { other } from './src/some'; import { test } from '@openassert/spectrum'; test('x', () => { other; });`,
    'package.spec.ts': `import 'not-installed'; import { test } from '@openassert/spectrum'; test('x', () => {});`,
    'throws.spec.ts': `import { test } from '@openassert/spectrum';\nimport './src/throws';\ntest('x', () => {});`
  });
  const { code, output } = await run(root);
  assert.equal(code, 1);
  assert.match(output, /name\.spec\.ts could not be loaded\n.*'\.\/src\/some' does not provide an export named 'other'/);
  assert.match(output, /package\.spec\.ts could not be loaded\n.*Cannot find package 'not-installed' imported from .*package\.spec\.ts/);
  assert.match(output, /throws\.spec\.ts could not be loaded\n\s*while loading[^]*src\/throws\.ts:1/);
});

test('imports, names and exports are those of the language', async t => {
  const root = project(t, {
    'package.json': '{ "type": "module" }',
    'src/lib.ts': `
      export const zebra = 1; export const apple = 2; export { zebra as Alpha };
      export const tag = function (this: unknown) { return this === undefined; };
      export default class {}`,
    'src/more.ts': `export * from './lib'; export const middle = 3;`,
    'src/start.ts': `
      declare const require: any, module: any, __dirname: string;
      export let started = false;
      if (typeof require !== 'undefined' && require.main === module) started = true;
      export const kinds = [typeof require, typeof module, typeof __dirname];`,
    'src/late.ts': `export enum Late { Yes = 'yes' }`,
    'a.spec.ts': `
      import { test, expect } from '@openassert/spectrum';
      import Unnamed, * as lib from './src/lib';
      import fs, * as allOfFs from 'node:fs';
      import * as more from './src/more';
      import { tag } from './src/lib';
      import { started, kinds } from './src/start';
      test('default and namespace', () => {
        expect(new Unnamed()).toBeInstanceOf(lib.default);
        expect(fs.readFileSync).toBe(allOfFs.readFileSync);
      });
      test('order', () => {
        expect(Object.keys(lib)).toEqual(['Alpha', 'apple', 'default', 'tag', 'zebra']);
        expect(Object.keys(more)).toEqual(['Alpha', 'apple', 'middle', 'tag', 'zebra']);
      });
      test('names', () => expect(Unnamed.name).toBe('default'));
      test('template tags', () => expect(tag\`x\`).toBe(true));
      test('no names of CommonJS', () => expect([started, ...kinds]).toEqual([false, 'undefined', 'undefined', 'undefined']));
      test('an address with a query', async () => {
        const { Late } = await import('./src/late.ts?again=' + 1);
        expect([Late.Yes, Late === (await import('./src/late')).Late]).toEqual(['yes', true]);
      });
      test('files that may be missing', async () => {
        const path = import.meta.dirname + '/local.ts';
        expect(await import(path).catch(error => error.code)).toBe('ERR_MODULE_NOT_FOUND');
      });`
  });
  const { code, output } = await run(root);
  assert.equal(code, 0, output);
});

test('JavaScript files are what Node takes them for', async t => {
  const files = type => ({
    'package.json': JSON.stringify({ type }),
    'tsconfig.json': '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }',
    'src/value.ts': `export const value: number = 1;`,
    'src/uses.ts': `import { value } from '@/value'; export const uses: number = value + 1;`,
    'src/module.js': `import { value } from './value'; export const twice = value * 2;`,
    'src/waits.js': `globalThis.waited = await Promise.resolve('waited');`,
    'src/common.cjs': `exports.common = require('./data.json').list; exports.main = require.main === module; exports.cached = typeof require.cache;`,
    'src/data.json': `{ "list": [1] }`,
    'src/plain.js': `globalThis.self = typeof this;`,
    'a.spec.ts': `
      import { createRequire } from 'node:module';
      import { test, expect } from '@openassert/spectrum';
      import { twice } from './src/module.js';
      import { common, main, cached } from './src/common.cjs';
      import data from './src/data.json' with { type: 'json' };
      import './src/waits.js';
      import './src/plain.js';
      const { waited, self } = globalThis as any;
      test('modules', () => expect([twice, waited]).toEqual([2, 'waited']));
      test('CommonJS', () => expect([common, main, cached]).toEqual([[1], false, 'object']));
      test('scripts', () => expect(self).toBe('${type === 'module' ? 'undefined' : 'object'}'));
      test('require', () => {
        const require = createRequire(import.meta.url);
        expect([require('./src/data.json'), require('./src/uses.ts').uses]).toEqual([data, 2]);
      });`
  });
  for (const { code, output } of await Promise.all(['module', undefined].map(type => run(project(t, files(type)))))) {
    assert.equal(code, 0, output);
  }
});
