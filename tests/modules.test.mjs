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
