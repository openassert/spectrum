import assert from 'node:assert/strict';
import { test } from 'node:test';

import { project, run } from './support.mjs';

const sleep = `const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));`;

test('state that specs usually share stays separate between concurrent tests', { concurrency: true }, async t => {
  const root = project(t, {
    // A singleton, a mutable static and a global, reached through another project module.
    'src/context.ts': `
      export class Context {
        private static instance: Context;
        static cookies: string[] = [];
        current = '';
        static get(): Context { return Context.instance ??= new Context(); }
      }
      export let counter = { value: 0 };`,
    'src/client.ts': `
      import { Context } from './context';
      export const client = { set: (id: string) => { Context.get().current = id; Context.cookies = [id]; }, get: () => [Context.get().current, ...Context.cookies] };`,
    'a.spec.ts': `
      import { test, expect } from '@openassert/spectrum';
      import { client } from './src/client';
      declare global { var assets: { forms: string[] }; }
      ${sleep}
      let id: string;
      test.beforeEach(async () => { id = test.info().title; global.assets = { forms: [] }; client.set(id); await sleep(Math.random() * 20); });
      for (let index = 0; index < 300; index += 1) {
        test('test ' + index, async () => {
          const own = 'test ' + index;
          global.assets.forms.push(own);
          await sleep(Math.random() * 20);
          expect(id).toBe(own);
          expect(global.assets.forms).toEqual([own]);
          expect(client.get()).toEqual([own, own]);
        });
      }`
  }, { concurrency: 100, processes: 2 });
  const { code, report, output } = await run(root);
  assert.equal(code, 0, output);
  assert.equal(report.totals.passed, 300);
  assert.equal(report.stats.peakConcurrency, 100);
});

test('modules listed as shared exist once per process', async t => {
  const root = project(t, {
    'src/shared.ts': `export const seen = new Set<string>();`,
    'src/own.ts': `export const seen = new Set<string>();`,
    'a.spec.ts': `
      import { test, expect } from '@openassert/spectrum';
      import { seen as shared } from './src/shared';
      import { seen as own } from './src/own';
      for (const name of ['a', 'b', 'c', 'd']) {
        test(name, async () => {
          shared.add(name); own.add(name);
          await expect.poll(() => shared.size).toBe(4);
          expect(own.size).toBe(1);
        });
      }`
  }, { concurrency: 4, shared: ['src/shared.ts'] });
  const { code, output } = await run(root);
  assert.equal(code, 0, output);
});

test('every test has its own environment variables', async t => {
  const root = project(t, {
    'a.spec.ts': `
      import { execFileSync } from 'node:child_process';
      import { test, expect } from '@openassert/spectrum';
      ${sleep}
      for (let index = 0; index < 40; index += 1) {
        test('test ' + index, async () => {
          expect(process.env.TARGET).toBe('default');
          expect('REMOVED' in process.env).toBe(true);
          expect(process.env.TEST_WORKER_INDEX).toBeDefined();
          process.env.TARGET = 'backend-' + index;
          delete process.env.REMOVED;
          await sleep(Math.random() * 30);
          expect({ ...process.env }).toMatchObject({ TARGET: 'backend-' + index });
          expect(Object.keys(process.env)).not.toContain('REMOVED');
          expect(process.env.REMOVED).toBeUndefined();
          if (index < 3) {
            expect(execFileSync(process.execPath, ['-p', 'process.env.TARGET'], { encoding: 'utf8' })).toBe('backend-' + index + '\\n');
          }
          process.env.TARGET = 'default';
          process.env.REMOVED = 'x';
        });
      }`
  }, { concurrency: 20 });
  const { code, output } = await run(root, [], { env: { TARGET: 'default', REMOVED: 'x' } });
  assert.equal(code, 0, output);
});

test('programs started by a test see its environment', async t => {
  const root = project(t, {
    'print.cjs': `console.log(process.env.TARGET); if (process.send) process.send(process.env.TARGET);`,
    'a.spec.ts': `
      import childProcess, { exec, execFile, execFileSync, execSync, fork, spawn, spawnSync } from 'node:child_process';
      import { promisify } from 'node:util';
      import { test, expect } from '@openassert/spectrum';
      const node = process.execPath;
      const line = 'node print.cjs';
      const text = (child: any) => new Promise(resolve => child.stdout.on('data', (data: Buffer) => resolve(data.toString().trim())));
      for (const own of ['one', 'two', 'three']) {
        test(own, async () => {
          process.env.TARGET = own;
          expect(execFileSync(node, ['print.cjs'], { encoding: 'utf8' }).trim()).toBe(own);
          expect(execFileSync(node, ['print.cjs']).toString().trim()).toBe(own);
          expect(execSync(line).toString().trim()).toBe(own);
          expect(spawnSync(node, ['print.cjs']).stdout.toString().trim()).toBe(own);
          expect(await text(spawn(node, ['print.cjs']))).toBe(own);
          expect(await text(childProcess.spawn(node, ['print.cjs'], { cwd: '.' }))).toBe(own);
          expect((await promisify(exec)(line)).stdout.trim()).toBe(own);
          expect((await promisify(execFile)(node, ['print.cjs'])).stdout.trim()).toBe(own);
          expect(await new Promise(resolve => exec(line, (_, out) => resolve(out.trim())))).toBe(own);
          expect(await new Promise(resolve => execFile(node, ['print.cjs'], (_, out) => resolve(out.trim())))).toBe(own);
          expect(await new Promise(resolve => fork('print.cjs', { silent: true }).on('message', resolve))).toBe(own);
          expect(execFileSync(node, ['print.cjs'], { env: { ...process.env, TARGET: 'given' } }).toString().trim()).toBe('given');
        });
      }`
  });
  const { code, output } = await run(root, [], { env: { TARGET: 'default' } });
  assert.equal(code, 0, output);
});

test('preloaded modules run once per process, and slots start from what they set', async t => {
  const root = project(t, {
    'setup/env.ts': `process.env.LOADED = String(Number(process.env.LOADED ?? 0) + 1); (globalThis as any).ready = true;`,
    'a.spec.ts': `
      import { test, expect } from '@openassert/spectrum';
      if (process.env.LOADED !== '1') throw new Error('not preloaded');
      const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
      for (let index = 0; index < 6; index += 1) {
        test('test ' + index, async () => {
          expect([process.env.LOADED, (globalThis as any).ready]).toEqual(['1', true]);
          process.env.LOADED = 'changed'; (globalThis as any).ready = false;
          await sleep(20);
          process.env.LOADED = '1'; (globalThis as any).ready = true;
        });
      }`
  }, { concurrency: 3, preload: ['setup/env.ts'] });
  const { code, output } = await run(root);
  assert.equal(code, 0, output);
});

test('a failed test leaves no state behind for the next one', async t => {
  const root = project(t, {
    'a.spec.ts': `
      import { test, expect } from '@openassert/spectrum';
      let runs = 0;
      test('dirty', () => { runs += 1; (globalThis as any).leftover = 1; throw new Error('boom'); });
      test('clean', () => { expect(runs).toBe(0); expect((globalThis as any).leftover).toBeUndefined(); });`
  }, { concurrency: 1 });
  const { outcome } = await run(root);
  assert.deepEqual(outcome, { dirty: 'failed', clean: 'passed' });
});

test('TypeScript features and imports of real projects work', async t => {
  const root = project(t, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        baseUrl: '.', paths: { '@lib/*': ['src/lib/*'] }, experimentalDecorators: true, emitDecoratorMetadata: true
      }
    }),
    'src/lib/kind.ts': `export enum Kind { A = 'a', B = 'b' } export interface OnlyType { x: number } export const enum Size { Big = 9 }`,
    'src/lib/index-dir/index.ts': `export default class Thing { constructor(public name: string) {} }`,
    'src/lib/data.json': `{"answer": 42}`,
    'src/lib/old.cjs': `module.exports = { old: true };`,
    'src/lib/lazy.ts': `export const lazy = import.meta.url;`,
    'a.spec.ts': `
      import { expect, test } from '@openassert/spectrum';
      import { Kind, OnlyType, Size } from '@lib/kind';
      import Thing from '@lib/index-dir';
      import data from '@lib/data.json';
      import old from './src/lib/old.cjs';
      import { readFileSync } from 'fs';
      const calls: string[] = [];
      const log = (target: any, key: string, descriptor: PropertyDescriptor) => {
        const original = descriptor.value;
        descriptor.value = function (...args: unknown[]) { calls.push(key); return original.apply(this, args); };
      };
      class Service { @log run(value: string) { return value; } }
      test('all of it', async () => {
        const typed: OnlyType = { x: 1 };
        expect(typed.x).toBe(1);
        expect(Kind.B).toBe('b');
        expect(Size.Big).toBe(9);
        expect(new Thing('n').name).toBe('n');
        expect(data.answer).toBe(42);
        expect(old.old).toBe(true);
        expect(new Service().run('v')).toBe('v');
        expect(calls).toEqual(['run']);
        expect((await import('./src/lib/lazy')).lazy).toContain('lazy.ts');
        expect(readFileSync(new URL(import.meta.url), 'utf8')).toContain('all of it');
      });`
  });
  const { code, output } = await run(root);
  assert.equal(code, 0, output);
});

test('modules imported by a computed path are compiled when they are included', async t => {
  const files = {
    'data/one.data.ts': `export enum Kind { One = 'one' } export const state = { hits: 0 };`,
    'a.spec.ts': `
      import { join } from 'node:path';
      import { test, expect } from '@openassert/spectrum';
      for (const name of ['a', 'b', 'c']) {
        test(name, async () => {
          const { Kind, state } = await import(join(import.meta.dirname, 'data', 'one.data.ts'));
          state.hits += 1;
          expect([Kind.One, state.hits]).toEqual(['one', 1]);
        });
      }`
  };
  const included = await run(project(t, files, { include: ['data/**/*.data.ts'] }));
  assert.equal(included.code, 0, included.output);
  const forgotten = await run(project(t, files));
  assert.equal(forgotten.code, 1);
  assert.match(forgotten.output, /one\.data\.ts is imported by a computed path.*"include"/);
});

test('specs written for another runner work through an alias', async t => {
  const root = project(t, {
    'node_modules/plugin/package.json': '{ "name": "plugin", "type": "module", "exports": "./index.js" }',
    'node_modules/plugin/index.js': `import { test } from '@playwright/test'; export const note = text => test.info().attach('note', { body: text });`,
    'a.spec.ts': `
      import { test as base, expect, request, type APIResponse } from '@playwright/test';
      import { note } from 'plugin';
      const test = base.extend<{ n: number }>({ n: [1, { option: true }] });
      test.use({ n: 2 });
      test('aliased', async ({ n }, info) => { await note('from a package'); expect(info.attachments[0].body.toString()).toBe('from a package'); let response: APIResponse | undefined; expect(n).toBe(2); expect(await request.newContext()).toBeDefined(); });`
  }, { alias: { '@playwright/test': '@openassert/spectrum' } });
  const { code, output } = await run(root);
  assert.equal(code, 0, output);
});
