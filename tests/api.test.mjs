import assert from 'node:assert/strict';
import { test } from 'node:test';

import { lineOf, project, run } from './support.mjs';

test('fixtures, hooks and overrides run in order', async t => {
  const root = project(t, {
    'a.spec.ts': `
      import { test as base, expect } from '@openassert/spectrum';
      const log: string[] = [];
      const test = base.extend<{ user: string; form: string; domain: string; fields: string[]; watch: void }, { pool: string }>({
        domain: ['form', { option: true }],
        fields: [['Header', 'Submit'], { option: true }],
        pool: [async ({}, use) => { log.push('+pool'); await use('pool'); }, { scope: 'worker' }],
        watch: [async ({}, use) => { log.push('+watch'); await use(); log.push('-watch'); }, { auto: true }],
        user: async ({ domain, pool }, use) => { log.push('+user'); await use(pool + '/' + domain); log.push('-user'); },
        form: async ({ user, fields }, use, info) => { log.push('+form'); await use(user + '/' + fields.join('+') + '/' + info.title); log.push('-form'); }
      });
      const special = test.extend({ user: async ({ user }, use) => { await use('<' + user + '>'); } });
      test.describe.configure({ mode: 'serial' });
      test.beforeEach(async ({ user }) => { log.push('before ' + user); });
      test.afterEach(() => { log.push('after'); });
      test('first', async ({ form }) => { log.push('body'); expect(form).toBe('pool/form/Header+Submit/first'); });
      test('order', () => {
        expect(log.slice(0, 10)).toEqual(['+watch', '+pool', '+user', 'before pool/form', '+form', 'body', 'after', '-form', '-user', '-watch']);
        expect(log.filter(entry => entry === '+pool')).toHaveLength(1);
      });
      test.describe('nested', () => {
        test.use({ domain: 'team', fields: ['Email'] });
        test('override', async ({ form }) => { expect(form).toBe('pool/team/Email/override'); });
        special('own definition over base', async ({ user }) => { expect(user).toBe('<pool/team>'); });
      });`
  });
  const { code, output } = await run(root);
  assert.equal(code, 0, output);
});

test('one-time hooks run once around their suite, also with concurrency', async t => {
  const root = project(t, {
    'a.spec.ts': `
      import { test, expect } from '@openassert/spectrum';
      test.describe('suite', () => {
        const log: string[] = [];
        test.beforeAll(() => { log.push('beforeAll'); });
        test.afterAll(() => { console.log('afterAll ' + log.join()); });
        test('one', () => { log.push('one'); });
        test('two', () => { log.push('two'); throw new Error('show output'); });
      });
      test.describe('broken setup', () => {
        test.beforeAll(() => { throw new Error('no setup'); });
        test('three', () => {});
        test('four', () => {});
      });`
  });
  const { outcome, test: find, output } = await run(root);
  assert.deepEqual(outcome, {
    'suite › one': 'passed', 'suite › two': 'failed', 'broken setup › three': 'failed', 'broken setup › four': 'failed'
  }, output);
  assert.match(find('two').attempts[0].output, /afterAll beforeAll,one,two/);
  assert.match(find('four').attempts[0].errors[0].message, /no setup/);
});

test('modifiers, details and selection', async t => {
  const root = project(t, {
    'a.spec.ts': `
      import { test, expect } from '@openassert/spectrum';
      test.skip('declared skip', () => {});
      test('skip inside', () => { test.skip(true, 'why'); throw new Error('unreachable'); });
      test('expected failure', () => { test.fail(); throw new Error('known bug'); });
      test.fail('surprise', () => {});
      test('tagged', { tag: '@smoke', annotation: { type: 'issue', description: '1' } }, async ({}, info) => {
        expect(info.tags).toEqual(['@smoke']);
        await test.step('outer', () => test.step('inner', () => {}));
      });
      test.describe('skipped suite', () => { test.skip(({ baseURL }) => !baseURL, 'needs a url'); test('conditional', () => { throw new Error('unreachable'); }); });
      test.describe('with title @fast', () => { test('titled', () => {}); });`
  });
  const all = await run(root);
  assert.deepEqual(all.outcome, {
    'declared skip': 'skipped', 'skip inside': 'skipped', 'expected failure': 'passed', surprise: 'failed', tagged: 'passed',
    'skipped suite › conditional': 'skipped', 'with title @fast › titled': 'passed'
  }, all.output);
  assert.equal(all.test('tagged').attempts[0].steps[0].steps[0].title, 'inner');
  const selected = await run(root, ['--grep', '^(?!.*@slow)(?=.*(^|\\s)@(smoke|fast)(\\s|$))']);
  assert.deepEqual(Object.keys(selected.outcome), ['tagged', 'with title @fast › titled']);
  const listed = await run(root, ['--list', '--grep-invert', '@']);
  assert.match(listed.output, /5 tests in 1 files/);
});

test('test info can skip, and knows tags from titles', async t => {
  const root = project(t, {
    'a.spec.ts': `
      import { test, expect } from '@openassert/spectrum';
      test('info skip', ({}, info) => { info.skip(false); info.skip(true, 'why'); throw new Error('unreachable'); });
      test('info fail', ({}, info) => { info.fail(); throw new Error('known'); });
      test('info slow', ({}, info) => { const { timeout } = info; info.slow(); expect(info.timeout).toBe(timeout * 3); });
      test.describe('group, tags:@glued @spaced', { tag: '@declared' }, () => {
        test('tags', ({}, info) => {
          expect(info.tags).toEqual(['@declared', '@glued', '@spaced']);
          expect(info.project).toMatchObject({ retries: 0 });
        });
      });`
  });
  const { code, outcome, output } = await run(root);
  assert.equal(code, 0, output);
  assert.equal(outcome['info skip'], 'skipped');
  // A tag counts for --grep as it is written, so an anchored pattern does not find a glued one.
  assert.match((await run(root, ['--list', '-g', '(^|\\s)@glued(\\s|$)'])).output, /^0 tests/m);
  assert.match((await run(root, ['--list', '-g', '(^|\\s)@declared(\\s|$)'])).output, /^1 tests/m);
});

test('the summary names tests that kept the run open', async t => {
  const root = project(t, {
    'a.spec.ts': `
      import { test } from '@openassert/spectrum';
      const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
      test('very long', () => sleep(3600));
      for (let index = 0; index < 20; index += 1) test('short ' + index, () => sleep(50));`
  }, { concurrency: 10 });
  const { output } = await run(root);
  assert.match(output, /Fewer than half of the slots were busy for the last 3\.\ds, which were spent on:\n\s+3\.6s a\.spec\.ts › very long/);
});

test('assertions', async t => {
  const root = project(t, {
    'a.spec.ts': `
      import { test, expect as base } from '@openassert/spectrum';
      const expect = base.extend({ toBeEven(received: number) { return { pass: received % 2 === 0, message: () => received + ' is odd' }; } });
      test('matchers', async () => {
        expect({ a: 1, b: [1, 2] }).toMatchObject({ a: expect.any(Number), b: expect.arrayContaining([2]) });
        expect({ a: 1 }).not.toHaveProperty('b');
        expect({ a: 'x' }).toEqual(expect.objectContaining({ a: expect.stringMatching(/x/) }));
        expect({ a: 'x' }).toEqual(expect.not.objectContaining({ b: 1 }));
        await expect(Promise.resolve(3)).resolves.toBe(3);
        await expect(Promise.reject(new Error('no'))).rejects.toThrow('no');
        await expect(Promise.resolve(3)).resolves.not.toBe(4);
        expect(4).toBeEven();
        expect(3).not.toBeEven();
      });
      test('polling', async () => {
        let calls = 0;
        await expect.poll(() => ++calls, { intervals: [5] }).toBe(4);
        await expect.poll(async () => ++calls, { intervals: [5] }).not.toBeLessThan(8);
        await expect(() => { if (++calls < 12) throw new Error('early'); }).toPass({ intervals: [5] });
        await expect.configure({ timeout: 1 })(() => { if (++calls < 16) throw new Error('early'); }).toPass({ intervals: [5] });
        expect(calls).toBe(16);
      });
      test('message', () => { expect(1, 'numbers must agree').toBe(2); });
      test('soft', () => { expect.soft(1).toBe(2); expect.soft('a').toBe('b'); console.log('reached the end'); });
      test('poll gives up', async () => { await expect.poll(() => 1, { timeout: 60, intervals: [10], message: 'becomes two' }).toBe(2); });
      test('odd', () => { expect(3).toBeEven(); });`
  });
  const { outcome, test: find, output } = await run(root);
  assert.deepEqual(outcome, {
    matchers: 'passed', polling: 'passed', message: 'failed', soft: 'failed', 'poll gives up': 'failed', odd: 'failed'
  }, output);
  assert.match(find('message').attempts[0].errors[0].message, /^numbers must agree[\s\S]*Expected: 2/);
  assert.equal(find('soft').attempts[0].errors.length, 2);
  assert.match(find('soft').attempts[0].output, /reached the end/);
  assert.match(find('poll gives up').attempts[0].errors[0].message, /becomes two[\s\S]*attempts in 60ms/);
  assert.match(find('poll gives up').attempts[0].errors[0].location, new RegExp(`^a\\.spec\\.ts:${lineOf(root, 'poll gives up')}:`));
  assert.match(find('odd').attempts[0].errors[0].message, /3 is odd/);
});
