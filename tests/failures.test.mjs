import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { backend, project, run } from './support.mjs';

const head = `import { test, expect } from '@openassert/spectrum';\nimport { appendFileSync } from 'node:fs';\nconst sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));\n`;

test('failures point at the TypeScript source', async t => {
  const root = project(t, {
    'src/helper.ts': `interface Unused { a: string }\n\nexport function check(value: number): void {\n  if (value > 1) {\n    throw new Error('too big', { cause: new Error('root cause') });\n  }\n}\n`,
    'a.spec.ts': `${head}import { check } from './src/helper';\ntest('fails', () => {\n  check(2);\n});\n`
  });
  const { code, test: find } = await run(root);
  assert.equal(code, 1);
  const [error] = find('fails').attempts[0].errors;
  assert.equal(error.message, 'too big\nCause: root cause');
  assert.match(error.snippet, />\s+5 \|\s+throw new Error/);
  assert.match(error.stack, /at check \(\S+helper\.ts:5:\d+\)/);
  assert.match(error.location, /^src\/helper\.ts:5:\d+\n\s+at a\.spec\.ts:6:/);
  assert.equal(find('fails').line, 5);
});

test('errors of libraries that show paths instead of addresses are placed as well', async t => {
  const root = project(t, {
    'my folder/helper.ts': `interface Unused { a: string }\n\nexport function check(): void {\n  const error = new Error('too big');\n  error.stack = error.stack!.replaceAll('file://', '').replaceAll('%20', ' ');\n  throw error;\n}\n`,
    'a.spec.ts': `${head}import { check } from './my folder/helper';\ntest('fails', () => {\n  check();\n});\n`
  });
  const [error] = (await run(root)).test('fails').attempts[0].errors;
  assert.match(error.location, /^my folder\/helper\.ts:4:17\n\s+at a\.spec\.ts:6:/);
  assert.match(error.snippet, />\s+4 \|\s+const error/);
});

test('a timeout names what was pending, still cleans up, and spares others', async t => {
  const url = await backend(t, (request, response) => {
    if (request.url === '/cleanup') {
      response.end('ok');
    }
  });
  const root = project(t, {
    'a.spec.ts': `${head}
      const own = test.extend<{ asset: string }>({ asset: async ({ request }, use) => { await use('a'); await request.delete('${url}/cleanup'); appendFileSync('cleaned', 'x'); } });
      own('hangs', async ({ request, asset }) => { await request.get('${url}/never'); });
      test('neighbour', async () => { await sleep(100); });`
  }, { timeout: 300 });
  const { outcome, test: find, output } = await run(root);
  assert.deepEqual(outcome, { hangs: 'failed', neighbour: 'passed' }, output);
  const [attempt] = find('hangs').attempts;
  assert.equal(attempt.status, 'timedOut');
  assert.match(attempt.errors[0].message, /Test timeout of 300ms exceeded in the test body\n\s+waiting \d+ms for GET .*\/never/);
  assert.equal(attempt.errors.length, 1);
  assert.equal(readFileSync(join(root, 'cleaned'), 'utf8'), 'x');
});

test('retries turn a recovered failure into a flaky test', async t => {
  const root = project(t, {
    'a.spec.ts': `${head}
      test('second try', async ({}, info) => { expect(info.retry).toBe(1); });
      test('never', () => { throw new Error('no'); });
      test.describe.serial('chain', () => {
        test('one', () => { appendFileSync('order', '1'); });
        test('two', ({}, info) => { appendFileSync('order', '2'); if (info.retry === 0) throw new Error('once'); });
        test('three', () => { appendFileSync('order', '3'); });
      });`
  }, { retries: 1 });
  const { outcome, report } = await run(root);
  assert.deepEqual(outcome, {
    'second try': 'flaky', never: 'failed', 'chain › one': 'passed', 'chain › two': 'flaky', 'chain › three': 'passed'
  });
  assert.equal(readFileSync(join(root, 'order'), 'utf8'), '12123');
  assert.equal(report.tests.find(({ titles }) => titles[0] === 'never').attempts.length, 2);
});

test('a shared module that failed to load gets another chance', async t => {
  const root = project(t, {
    'connection.ts': `import { appendFileSync, readFileSync } from 'node:fs';\nappendFileSync('log', 'x');\nif (readFileSync('log', 'utf8') === 'x') throw new Error('no connection');`,
    'a.spec.ts': `${head}for (const name of ['a', 'b']) test(name, async () => { await import('./connection'); });`
  }, { concurrency: 1, retries: 1, shared: ['connection.ts'] });
  const { code, outcome, output } = await run(root);
  assert.deepEqual([code, outcome], [0, { a: 'flaky', b: 'passed' }], output);
  assert.equal(readFileSync(join(root, 'log'), 'utf8'), 'xx');
});

test('stray errors fail the test that caused them, not its neighbours', async t => {
  const root = project(t, {
    'a.spec.ts': `${head}
      test('stray throw', async () => { setTimeout(() => { throw new Error('from a timer'); }, 10); await sleep(100); });
      test('stray rejection', async () => { Promise.reject(new Error('unhandled')); await sleep(100); });
      test('exit', () => { process.exit(3); });
      test('neighbour', async () => { await sleep(150); });`
  });
  const { outcome, test: find, output } = await run(root);
  assert.deepEqual(outcome, { 'stray throw': 'failed', 'stray rejection': 'failed', exit: 'failed', neighbour: 'passed' }, output);
  assert.match(find('stray throw').attempts[0].errors[0].message, /from a timer/);
});

test('a crashing test is found and the rest of the run survives', async t => {
  const root = project(t, {
    'a.spec.ts': `${head}
      test('crash', async () => { await sleep(30); process.kill(process.pid, 'SIGKILL'); });
      for (let i = 0; i < 20; i += 1) test('ok ' + i, async () => { await sleep(20); });`
  }, { concurrency: 4 });
  const { code, report, outcome, output } = await run(root);
  assert.equal(code, 1, output);
  assert.equal(outcome.crash, 'failed');
  assert.equal(report.totals.passed, 20, output);
  assert.equal(report.stats.crashes, 2);
});

test('an endless loop is stopped', async t => {
  const root = project(t, {
    'a.spec.ts': `${head}
      test('loop', () => { for (;;) { /* never yields */ } });
      test('ok', async () => { await sleep(10); });`
  }, { hangTimeout: 1200 });
  const { outcome, output } = await run(root);
  assert.deepEqual(outcome, { loop: 'failed', ok: 'passed' }, output);
});

test('CPU work of one test does not time out others', async t => {
  const root = project(t, {
    'a.spec.ts': `${head}
      test('busy', async () => { await sleep(50); const end = Date.now() + 900; while (Date.now() < end); });
      test('waits', async () => { await sleep(300); });`
  }, { timeout: 1200 });
  const quick = await run(root);
  assert.deepEqual(quick.outcome, { busy: 'passed', waits: 'passed' }, quick.output);
  const strict = await run(root, ['--timeout', '600']);
  assert.equal(strict.outcome.waits, 'passed', strict.output);
});

test('broken files are reported and nothing runs unnoticed', async t => {
  const syntax = project(t, { 'a.spec.ts': `${head}test('x', () => {`, 'b.spec.ts': `${head}test('y', () => {});` });
  const first = await run(syntax);
  assert.equal(first.code, 2);
  assert.match(first.output, /a\.spec\.ts/);
  const load = project(t, { 'a.spec.ts': `${head}throw new Error('at load');`, 'b.spec.ts': `${head}test('y', () => {});` });
  const second = await run(load);
  assert.equal(second.code, 1);
  assert.match(second.output, /a\.spec\.ts could not be loaded\n\s+at load/);
  assert.deepEqual(second.outcome, { y: 'passed' });
  const listed = await run(load, ['--list']);
  assert.equal(listed.code, 1);
  assert.match(listed.output, /1 tests in 2 files[\s\S]*a\.spec\.ts could not be loaded\n\s+at load/);
  const shared = `${head}import './broken';\ntest('z', () => {});`;
  const together = await run(project(t, { 'broken.ts': `throw new Error('one cause');`, 'a.spec.ts': shared, 'b.spec.ts': shared, 'c.spec.ts': shared }));
  assert.equal(together.report.errors.length, 1);
  assert.match(together.output, /a\.spec\.ts and 2 other files could not be loaded\n\s+one cause/);
  const none = await run(load, ['--grep', 'nothing matches', 'b.spec']);
  assert.equal(none.code, 1);
});

test('Ctrl-C lets running tests clean up', { skip: process.platform === 'win32' }, async t => {
  const root = project(t, {
    'a.spec.ts': `${head}
      const own = test.extend<{ asset: void }>({ asset: async ({}, use) => { appendFileSync('started', 'x'); await use(); appendFileSync('cleaned', 'x'); } });
      for (let i = 0; i < 6; i += 1) own('t' + i, async ({ asset }) => { await sleep(400); });`
  }, { concurrency: 2 });
  const { code, report, output } = await run(root, [], {
    onStart: async child => {
      while (!existsSync(join(root, 'started')) && child.exitCode === null) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      // A terminal signals the whole group. The launcher passes SIGTERM on, which must behave the same.
      child.kill('SIGTERM');
    }
  });
  assert.equal(code, 130, output);
  assert.equal(readFileSync(join(root, 'cleaned'), 'utf8'), 'xx');
  assert.equal(report.totals.didNotRun, 4);
});

test('a run can stop at the first test that fails for good', async t => {
  const root = project(t, {
    'a.spec.ts': `${head}
      test('flaky', ({}, info) => { expect(info.retry).toBe(1); });
      test('broken', () => { throw new Error('no'); });
      test('never starts', () => {});`
  }, { concurrency: 1, retries: 1, failFast: true });
  const { code, outcome } = await run(root);
  assert.equal(code, 1);
  assert.deepEqual(outcome, { flaky: 'flaky', broken: 'failed', 'never starts': 'didNotRun' });
});

test('errors name imports as the source does', async t => {
  const root = project(t, {
    'lib.ts': `export const some: any = { list: 1 }, more: any = {}; export default some;`,
    'unnamed.ts': `export default () => { throw new Error('unnamed'); };`,
    'a.spec.ts': `${head}
      import def, { some, more as other } from './lib';
      import * as all from './lib';
      import unnamed from './unnamed';
      test('named', () => { some(); });
      test('member', () => { some.missing(); });
      test('renamed', () => { other.missing(); });
      test('default', () => { def.missing(); });
      test('namespace', () => { (all as any).missing(); });
      test('value', () => { for (const each of some.list) each; });
      test('cause', () => { try { def.missing(); } catch (cause) { throw new Error('outer', { cause }); } });
      test('step', () => test.step('inner', () => { def.missing(); }));
      test('quoted', () => { try { all.some.missing(); } catch (error) { throw new Error('Failed: ' + (error as Error).message); } });
      test('unnamed', () => { unnamed(); });`
  });
  const { test: find } = await run(root);
  const [message, stack] = ['message', 'stack'].map(key => name => find(name).attempts[0].errors[0][key]);
  assert.equal(message('named'), 'TypeError: some is not a function');
  assert.equal(message('member'), 'TypeError: some.missing is not a function');
  assert.equal(message('renamed'), 'TypeError: other.missing is not a function');
  assert.equal(message('default'), 'TypeError: def.missing is not a function');
  assert.equal(message('namespace'), 'TypeError: all.missing is not a function');
  assert.match(message('value'), /^TypeError: some\.list is not iterable/);
  assert.equal(message('cause'), 'outer\nCause: def.missing is not a function');
  assert.equal(find('step').attempts[0].steps[0].error, 'TypeError: def.missing is not a function');
  assert.equal(message('quoted'), 'Failed: some.missing is not a function');
  assert.match(stack('unnamed'), /at default \(.*unnamed\.ts:1:/);
});

test('a syntax error is shown with its line', async t => {
  const root = project(t, { 'src/broken.ts': `export const ok = 1;\nexport const text = 'never ends;\nexport const more = 2;`, 'a.spec.ts': `${head}import './src/broken'; test('x', () => {});` });
  const { code, output } = await run(root);
  assert.equal(code, 2);
  assert.match(output, /src\/broken\.ts:2:21\nUnterminated string\n {3,}1 \| export const ok = 1;\n> {3,}2 \| export const text = 'never ends;\n\s+\| {21}\^\n {3,}3 \| /);
  assert.doesNotMatch(output, /Diagnostic/);
});

test('whoever stops a whole group of processes still gets a clean end', { skip: process.platform === 'win32' }, async t => {
  const root = project(t, {
    'a.spec.ts': `${head}
      import { writeFileSync } from 'node:fs';
      // Libraries that start browsers exit like this.
      for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.exit(1));
      const own = test.extend<{}, { account: number }>({ account: [async ({}, use) => { await use(1); writeFileSync('released', ''); }, { scope: 'worker' }] });
      own('running', async ({ account }) => { console.log(account); await new Promise(resolve => setTimeout(resolve, 1500)); });
      own('waiting', async ({ account }) => { console.log(account); });`,
    'teardown.ts': `import { writeFileSync } from 'node:fs'; writeFileSync('torn-down', '');`,
    'reporter.ts': `import { writeFileSync } from 'node:fs'; export default class { onEnd(result: any) { writeFileSync('reported', result.status); } }`
  }, { concurrency: 1, globalTeardown: 'teardown.ts', reporter: ['./reporter.ts'] });
  const { code, outcome, output } = await run(root, [], {
    onStart: async child => {
      await new Promise(resolve => setTimeout(resolve, 900));
      process.kill(-child.pid, 'SIGTERM');
      await new Promise(resolve => setTimeout(resolve, 200));
      process.kill(-child.pid, 'SIGTERM');
    }
  });
  assert.equal(code, 130, output);
  assert.deepEqual(outcome, { running: 'passed', waiting: 'didNotRun' });
  assert.ok(existsSync(join(root, 'released')) && existsSync(join(root, 'torn-down')), output);
  assert.equal(readFileSync(join(root, 'reported'), 'utf8'), 'interrupted');
});

test('a stuck process never holds up the run', async t => {
  // Each scenario brings its whole feature along, so together they are more than what fits into a connection.
  const words = Array.from({ length: 20 }, (_, line) => `    Some words that make line ${line} of this feature longer than it has to be, as people do`).join('\n');
  const root = project(t, {
    'features/a.feature': `Feature: F\n${words}\n  Scenario: stuck\n    Given it never ends\n${Array.from({ length: 300 }, (_, index) => `  Scenario: s${index}\n    Given it works`).join('\n')}`,
    'features/steps.ts': `import { Given } from '@cucumber/cucumber';\nGiven('it never ends', () => { for (;;) {} });\nGiven('it works', () => new Promise(resolve => setTimeout(resolve, 5)));`
  }, { concurrency: 64, hangTimeout: 1500, cucumber: {} });
  const { code, report, output, test: find } = await run(root);
  assert.equal(code, 1, output);
  assert.deepEqual([report.totals.passed, report.totals.failed], [300, 1], output);
  assert.match(find('stuck').attempts.at(-1).errors[0].message, /did not respond for 1\.5s/);
});

test('a second Ctrl-C also ends what the setup, tests and reporters started', { skip: process.platform === 'win32' }, async t => {
  const start = `import { spawn } from 'node:child_process'; import { appendFileSync } from 'node:fs';
    const start = () => appendFileSync('started', spawn('sleep', ['30'], { stdio: 'ignore' }).pid + '\\n');`;
  const specs = {
    'while a test is stuck': `test('stuck', () => { start(); for (;;) {} });`,
    'while fixtures are torn down': `
      const own = test.extend<{}, { asset: number }>({ asset: [async ({}, use) => { await use(1); await sleep(15000); }, { scope: 'worker' }] });
      own('ends', async ({ asset }) => { start(); await sleep(500 * asset); });`
  };
  await Promise.all(Object.entries(specs).map(async ([when, spec]) => {
    const root = project(t, {
      'setup.ts': `${start} export default () => { start(); };`,
      'reporter.ts': `${start} export default class { onBegin() { start(); } }`,
      'a.spec.ts': `${head}${start} ${spec}`
    }, { globalSetup: 'setup.ts', reporter: ['./reporter.ts'] });
    const started = () => (existsSync(join(root, 'started')) ? readFileSync(join(root, 'started'), 'utf8').trim().split('\n').map(Number) : []);
    const runs = pid => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    const { code, output } = await run(root, [], {
      onStart: async child => {
        while (started().length < 3 && child.exitCode === null) {
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        process.kill(-child.pid, 'SIGINT');
        await new Promise(resolve => setTimeout(resolve, 1200));
        process.kill(-child.pid, 'SIGINT');
      }
    });
    await new Promise(resolve => setTimeout(resolve, 100));
    const left = started().filter(runs);
    left.forEach(pid => process.kill(pid, 'SIGKILL'));
    assert.equal(code, 130, output);
    assert.equal(started().length, 3);
    assert.deepEqual(left, [], `nothing stays behind ${when}`);
  }));
});
