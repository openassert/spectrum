import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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

test('CommonJS files load what they load in Node', async t => {
  const files = {
    'package.json': '{}',
    'node_modules/data/package.json': '{ "name": "data", "version": "1.2.3" }',
    'node_modules/native/package.json': '{ "type": "module", "exports": "./index.js" }',
    'node_modules/native/index.js': `import { readFileSync } from 'node:fs'; export const native = typeof readFileSync; export default 'own';`,
    'src/start.js': `#!/usr/bin/env node\nexports.started = 'with a first line for the shell';`,
    'src/util.mjs': `#!/usr/bin/env node\nimport { native } from 'native'; import data from './data.json' with { type: 'json' }; import { sep } from 'node:path';
      import * as common from './names.cjs'; import { value } from './conf.ts';
      export let count = 0; export const increase = () => { count += 1; }; export const all = [native, data.own, typeof sep, common.name, value];`,
    'src/conf.ts': `import * as util from './util.mjs'; export const value: number = 1; export const later = () => util.count; export default { conf: true };`,
    'src/data.json': '{ "own": 7 }',
    'src/names.cjs': `exports.name = 'n';`,
    'src/default.mjs': `class Real {} export { Real as 'module.exports' };`,
    'src/waits.mjs': `export const ready = await Promise.resolve(1);`,
    'src/plugins/registry.cjs': `exports.plugins = [];`,
    'src/plugins/b.cjs': `require('./registry.cjs').plugins.push(__filename.slice(-5));`,
    'src/plugins/a.cjs': `require('./registry.cjs').plugins.push(__filename.slice(-5));`,
    'src/child.cjs': `exports.parent = module.parent && module.parent.filename.slice(-10); exports.started = !module.parent; exports.loaded = module.loaded; exports.module = module;`,
    'src/result.cjs': `
      const { join } = require('node:path');
      const { readdirSync } = require('node:fs');
      const util = require('./util.mjs');
      const conf = require('./conf.ts');
      util.increase();
      const child = require('./child.cjs');
      for (const name of readdirSync(join(__dirname, 'plugins'))) require(join(__dirname, 'plugins', name));
      const attempt = load => { try { return load(); } catch (error) { return error.code; } };
      const file = join(__dirname, 'data.json');
      require(file).own = 8;
      const changed = require('./data.json').own;
      delete require.cache[file];
      exports.now = {
        util: [util.count, conf.later(), util.all, 'default' in util, '__esModule' in util],
        conf: [conf.value, conf.default, conf.__esModule, require('./conf') === undefined, conf === require('./conf.ts')].filter((_, index) => index !== 3),
        real: typeof require('./default.mjs'),
        waits: attempt(() => require('./waits.mjs')),
        missing: attempt(() => require('./nowhere.cjs')),
        shell: require('./start.js').started,
        plugins: require('./plugins/registry.cjs').plugins,
        json: [changed, require('./data.json').own],
        child: [child.parent, child.started, child.loaded, child.module.loaded, child.module.exports === child, child.module.id === child.module.filename, child.module.children, child.module.path === __dirname],
        children: [...new Set(module.children.flatMap(({ id }) => id ?? []).map(id => id.split(/[\\\\/]/).pop()))].sort(),
        paths: module.paths[0] === join(__dirname, 'node_modules') && module.paths.length > 1,
        require: [module.require('./names.cjs').name, module.require('./names.cjs') === require('./names.cjs'), Object.keys(require).sort()],
        cached: Object.keys(require.cache).filter(name => name.startsWith(__dirname) && /cjs$/.test(name)).map(name => name.split(/[\\\\/]/).pop()).sort(),
        constructor: module instanceof require('node:module')
      };
      exports.later = async () => {
        const all = await Promise.all([import('./util.mjs'), import('./names.cjs'), import('data/package.json', { with: { type: 'json' } }), import('native'), import('./waits.mjs'), import(join(__dirname, 'conf.ts'))]);
        return [all[0].count, all[1].default.name, all[1].name, all[2].default.version, all[3].native, all[4].ready, all[5].value, all[0].increase === util.increase, all[5].default === conf.default];
      };`.replace("require('./conf') === undefined, ", '0, '),
    'print.cjs': `const { now, later } = require('./src/result.cjs'); later().then(later => console.log(JSON.stringify({ now, later })));`,
    'a.spec.ts': `
      import { writeFileSync } from 'node:fs';
      import { test, expect } from '@openassert/spectrum';
      import { now, later } from './src/result.cjs';
      import { plugins } from './src/plugins/registry.cjs';
      import { started } from './src/child.cjs';
      import meta from 'data/package.json' with { type: 'json' };
      test('writes', async () => { writeFileSync('result.json', JSON.stringify({ now, later: await later() })); });
      test('one copy', () => expect(plugins).toEqual(['a.cjs', 'b.cjs']));
      test('nobody starts twice', () => expect(started).toBe(false));
      test('JSON of a package', () => expect(meta.version).toBe('1.2.3'));`
  };
  // The compiler only sees what a computed path leads to if it is told.
  for (const include of [[], ['src/plugins/*']]) {
    const root = project(t, files, { concurrency: 2, include });
    const expected = JSON.parse(execFileSync(process.execPath, ['--no-warnings', 'print.cjs'], { cwd: root, encoding: 'utf8' }));
    const { code, output } = await run(root);
    assert.equal(code, 0, output);
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'result.json'), 'utf8')), expected);
  }
});

test('modules that CommonJS files need are there in time', async t => {
  const names = Array.from({ length: 12 }, (_, index) => `s${index}`);
  const root = project(t, {
    'node_modules/native/package.json': '{ "type": "module", "exports": "./index.js" }',
    'node_modules/native/index.js': `import './more.js'; export const native = 1;`,
    'node_modules/native/more.js': `export {};`,
    'src/conf.ts': `import { native } from 'native'; export enum Kind { One = 1 } export const conf = Kind.One + native;`,
    'src/uses.cjs': `exports.conf = require('./conf.ts').conf;`,
    'src/waits.ts': `export const later = await new Promise<number>(resolve => setTimeout(resolve, 20, 5));`,
    'src/leads.ts': `import { later } from './waits'; export const leads = later;`,
    'src/impossible.cjs': `require('./leads.ts');`,
    'src/one.ts': `import './two.cjs'; export const one = 1;`,
    'src/two.cjs': `exports.one = require('./one.ts').one;`,
    // All of them load at the same moment. Some have the package on its way while others need it at once.
    ...Object.fromEntries(names.map((name, index) => [`${name}.spec.ts`, `
      import { test, expect } from '@openassert/spectrum';
      ${index % 2 ? `import { native } from 'native'; const conf = native + 1;` : `import { conf } from './src/uses.cjs';`}
      import { Kind } from './src/conf';
      test('${name}', () => expect([conf, Kind.One]).toEqual([2, 1]));`])),
    'z.spec.ts': `
      import { test, expect } from '@openassert/spectrum';
      test('explained', async () => {
        await expect(import('./src/impossible.cjs')).rejects.toThrow(/require\\('\\.\\/leads\\.ts'\\).*src\\/waits\\.ts.*await.*Use \`import/);
        expect((await import('./src/leads')).leads).toBe(5);
        await expect(import('./src/one')).rejects.toThrow(/require\\('\\.\\/one\\.ts'\\).*still loading/);
      });`
  });
  const { code, output, report } = await run(root);
  assert.equal(code, 0, output);
  assert.equal(report.totals.passed, 13);
});

test('packages and `createRequire` get compiled files of the project', async t => {
  const legacy = '{ "compilerOptions": { "experimentalDecorators": true } }';
  const root = project(t, {
    'tsconfig.json': legacy,
    'node_modules/loader/package.json': '{ "type": "module", "exports": "./index.js" }',
    'node_modules/loader/index.js': `import { createRequire } from 'node:module'; export const load = path => import(path); export const loadNow = path => createRequire(import.meta.url)(path);`,
    'node_modules/old-loader/index.js': `exports.load = path => import(path); exports.loadNow = path => require(path);`,
    'src/kinds.ts': `
      export enum Kind { One = 'one' }
      const mark = (target: any) => { target.marked = true; };
      @mark export class Item { static marked: boolean; constructor(readonly kind: Kind) {} }
      export * from './more'; export default Kind;`,
    'src/more.ts': `export namespace More { export const deep = 1; } export let count = 0; export const increase = () => { count += 1; };`,
    'src/waits.ts': `export enum Late { Yes = 'yes' } export * from './more'; await 0; export default 'late';`,
    'src/kinds.cts': `enum Kind { Two = 'two' } export = { Kind, later: () => import('./more') };`,
    'src/fails.ts': `enum Kind { One } throw new Error('broken ' + Kind.One);`,
    'reporter.cjs': `const { writeFileSync } = require('node:fs');
      module.exports = class { async onEnd() { const { Kind } = await import('./src/kinds.ts'); writeFileSync('reported', Kind.One); } };`,
    'a.spec.ts': `
      import nodes, { createRequire } from 'node:module';
      import { join } from 'node:path';
      import { load, loadNow } from 'loader';
      import old from 'old-loader';
      import { test, expect } from '@openassert/spectrum';
      import { count, increase, Kind } from './src/kinds';
      const path = (name: string) => join(import.meta.dirname, 'src', name);
      const check = ({ Kind, Item, More, default: other }: any) => {
        const item = new Item(Kind.One);
        expect([item.kind, Item.marked, More.deep, other.One]).toEqual(['one', true, 1, 'one']);
      };
      test('import', async () => { check(await load(path('kinds.ts'))); expect(await old.load(path('kinds.ts'))).toBe(await load(path('kinds.ts'))); });
      test('require', () => { check(loadNow(path('kinds.ts'))); check(old.loadNow(path('kinds.ts'))); });
      test('waits', async () => { const { Late, More, default: late } = await load(path('waits.ts')); expect([Late.Yes, More.deep, late]).toEqual(['yes', 1, 'late']); });
      test('CommonJS', async () => { const { Kind, later } = old.loadNow(path('kinds.cts')); expect([Kind.Two, (await later()).More.deep]).toEqual(['two', 1]); });
      test('fails', async () => { await expect(load(path('fails.ts'))).rejects.toThrow('broken 0'); });
      test('createRequire', () => {
        const require = createRequire(import.meta.url);
        const own = require('./src/kinds.ts');
        check(own);
        own.increase(); increase();
        expect([count, own.count, own.Kind === Kind]).toEqual([2, 2, true]);
        expect(nodes.createRequire(import.meta.url)('./src/kinds.ts')).toBe(own);
        expect(createRequire(import.meta.dirname + '/')('./src/kinds.cts').Kind.Two).toBe('two');
        expect(require.resolve('./src/kinds.ts')).toBe(path('kinds.ts'));
        expect(typeof require('node:fs').readFileSync).toBe('function');
      });`
  }, { concurrency: 1, include: ['src/*'], reporter: ['./reporter.cjs'] });
  const { code, outcome, output } = await run(root);
  assert.equal(code, 0, output);
  assert.equal(Object.keys(outcome).length, 6);
  assert.equal(readFileSync(join(root, 'reported'), 'utf8'), 'one');
});
