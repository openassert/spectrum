import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { project, run } from './support.mjs';

const head = `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const log = (text: string) => appendFileSync('log', text + ' ');\n`;
const passing = `import { test } from '@openassert/spectrum';\n${head}test('runs', () => { log('test'); });`;
const hooks = { globalSetup: 'setup.ts', globalTeardown: 'teardown.ts' };
const logOf = root => (existsSync(join(root, 'log')) ? readFileSync(join(root, 'log'), 'utf8').trim() : '');

test('functions run around the tests and can keep a server running', async t => {
  const root = project(t, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['lib/*'] } } }),
    'lib/server.ts': `
      import { createServer } from 'node:http';
      export async function serve() {
        const server = createServer((_, response) => response.end('from setup'));
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        return server;
      }`,
    'setup.ts': `${head}
      import type { AddressInfo } from 'node:net';
      import { request, type GlobalConfig } from '@openassert/spectrum';
      import { serve } from '@lib/server';
      export default async function setup(config: GlobalConfig) {
        const server = await serve();
        process.env.SERVER_URL = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
        delete process.env.REMOVED;
        const context = await request.newContext({ baseURL: process.env.SERVER_URL });
        writeFileSync('cases.json', JSON.stringify([await (await context.get('/')).text(), config.projects[0].use.baseURL]));
        console.log('visible to the user');
        log('setup' + config.grep!.source + config.grepInvert);
        return async () => { await sleep(20); server.close(); log('returned'); };
      }`,
    'teardown.ts': `${head} export default () => { log('teardown'); };`,
    'a.spec.ts': `
      import { test, expect } from '@openassert/spectrum';
      ${head}
      for (const name of JSON.parse(readFileSync('cases.json', 'utf8'))) {
        test(name, async ({ request }) => {
          expect(await (await request.get(process.env.SERVER_URL!)).text()).toBe('from setup');
          expect(process.env.REMOVED).toBeUndefined();
          log('test');
        });
      }`
  }, { ...hooks, use: { baseURL: 'http://configured' } });
  const { code, outcome, report, output } = await run(root, ['-g', '.'], { env: { REMOVED: 'x' } });
  assert.equal(code, 0, output);
  assert.deepEqual(outcome, { 'from setup': 'passed', 'http://configured': 'passed' });
  assert.equal(logOf(root), 'setup.undefined test test returned teardown');
  assert.match(output, /visible to the user/);
  assert.ok(report.stats.setupMs > 0);
});

test('plain scripts are waited for, even when nothing is awaited', async t => {
  const root = project(t, {
    'setup.ts': `${head}
      class Setup { async initializer() { await sleep(150); process.env.READY = 'yes'; log('setup:' + process.argv[1].endsWith('setup.ts')); } }
      (async () => { await new Setup().initializer(); })();`,
    'teardown.ts': `${head} sleep(50).then(() => { log('teardown'); process.exit(0); });`,
    'a.spec.ts': `import { test, expect } from '@openassert/spectrum';\n${head}test('runs', () => { expect(process.env.READY).toBe('yes'); log('test'); });`
  }, hooks);
  const { code, output } = await run(root);
  assert.equal(code, 0, output);
  assert.equal(logOf(root), 'setup:true test teardown');
});

test('no test runs after a failed setup', async t => {
  const cases = {
    'export default async () => {\n  throw new Error("no database");\n};': /Global setup failed\n\s+no database[\s\S]*at setup\.ts:2:/,
    '(async () => { throw new Error("floating"); })();': /Global setup failed\n\s+floating/,
    'setTimeout(() => process.exit(3), 10);': /Global setup failed\n\s+process\.exit\(3\) was called/,
    'process.exitCode = 4;': /process\.exitCode was set to 4/,
    'export default () => new Promise(() => {});': /waits for something that can never happen/,
    'process.kill(process.pid, "SIGKILL");': /Global setup failed\n\s+Its process stopped \(signal: 9/
  };
  await Promise.all(Object.entries(cases).map(async ([setup, expected]) => {
    const root = project(t, { 'setup.ts': setup, 'teardown.ts': `${head} log('teardown');`, 'a.spec.ts': passing }, hooks);
    const { code, output } = await run(root);
    assert.equal(code, 2, output);
    assert.match(output, expected);
    assert.equal(logOf(root), '', 'neither tests nor the teardown ran');
  }));
});

test('the teardown runs when tests or files fail, and its own failure counts', async t => {
  const setup = `${head} export default () => () => { log('returned'); throw new Error('first'); };`;
  const root = project(t, {
    'setup.ts': setup,
    'teardown.ts': `${head} export default () => { log('teardown'); throw new Error('second'); };`,
    'a.spec.ts': passing
  }, hooks);
  const { code, report, outcome, output } = await run(root);
  assert.equal(code, 1, output);
  assert.deepEqual(outcome, { runs: 'passed' });
  assert.deepEqual(report.errors.map(({ message }) => message.split('\n').slice(0, 2).join(': ')), [
    'Global teardown failed: first', 'Global teardown failed: second'
  ]);
  assert.equal(logOf(root), 'test returned teardown');

  // The run itself stops here, because a process dies while files are loading.
  const broken = project(t, {
    'setup.ts': '', 'teardown.ts': `${head} log('teardown');`, 'a.spec.ts': 'process.kill(process.pid, "SIGKILL");'
  }, hooks);
  const stopped = await run(broken);
  assert.equal(stopped.code, 2, stopped.output);
  assert.equal(logOf(broken), 'teardown');
});

test('files can wait for data while other tests already run', async t => {
  const files = {
    'setup.ts': `${head}
      import type { GlobalConfig } from '@openassert/spectrum';
      export default (config: GlobalConfig) => {
        const prepare = async (name: string, ms: number) => { await sleep(ms); writeFileSync(name + '.json', JSON.stringify([name + ' 1', name + ' 2'])); log(name); };
        config.defer('data/one*.spec.ts', prepare('one', 200));
        config.defer([config.rootDir + '/data/two.spec.ts'], prepare('two', 400));
        config.defer(['data/both.spec.ts'], prepare('three', 300));
        config.defer(['data/b*.spec.ts'], prepare('four', 250));
        config.defer('data/broken.spec.ts', sleep(100).then(() => { throw new Error('no data'); }));
        return () => log('returned');
      };`,
    'a.spec.ts': passing.replace("log('test')", "log('early')"),
    ...Object.fromEntries([['one', 'one'], ['two', 'two'], ['both', 'three'], ['broken', 'one']].map(([file, data]) => [`data/${file}.spec.ts`, `
      import { test } from '@openassert/spectrum'; import { readFileSync } from 'node:fs';
      for (const name of JSON.parse(readFileSync('${data}.json', 'utf8'))) test(name, () => {});`]))
  };
  const root = project(t, files, { globalSetup: 'setup.ts' });
  const { code, outcome, report, output } = await run(root);
  assert.equal(code, 1, output);
  assert.match(logOf(root), /^early one four three two returned$/);
  assert.deepEqual(Object.keys(outcome).sort(), ['one 1', 'one 2', 'runs', 'three 1', 'three 2', 'two 1', 'two 2']);
  assert.equal(report.totals.passed, 7);
  assert.equal(report.errors.length, 1, output);
  assert.match(report.errors[0].message, /^data\/broken\.spec\.ts could not be loaded\nno data/);

  const only = project(t, { ...files, 'data/kill.spec.ts': 'process.kill(process.pid, "SIGKILL");', 'data/broken.spec.ts': '' }, { globalSetup: 'setup.ts' });
  const config = readFileSync(join(only, 'setup.ts'), 'utf8').replace("'data/broken.spec.ts'", "'data/kill.spec.ts'").replace("throw new Error('no data');", '');
  writeFileSync(join(only, 'setup.ts'), config);
  const crashed = await run(only);
  assert.match(crashed.report.errors[0].message, /^data\/kill\.spec\.ts could not be loaded\nIts process was lost/, crashed.output);
  assert.equal(crashed.report.totals.passed, 7);
});

test('listing does not run the setup', async t => {
  const root = project(t, {
    'setup.ts': `${head} log('setup');`,
    'teardown.ts': `${head} log('teardown');`,
    'a.spec.ts': passing,
    'b.spec.ts': `import { readFileSync } from 'node:fs'; readFileSync('made-by-setup.json');`
  }, hooks);
  const { code, output } = await run(root, ['--list']);
  assert.equal(code, 1);
  assert.match(output, /1 tests in 2 files[\s\S]*b\.spec\.ts could not be loaded[\s\S]*--list does not run the global setup/);
  assert.equal(logOf(root), '');
  const missing = await run(root, ['--config', 'other.json']);
  assert.equal(missing.code, 2);
});

test('interrupts still lead to a teardown', { skip: process.platform === 'win32' }, async t => {
  const interruptAfter = (root, word) => ({
    onStart: async child => {
      while (!logOf(root).endsWith(word) && child.exitCode === null) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      child.kill('SIGTERM');
    }
  });
  const files = {
    'setup.ts': `${head} export default async () => { log('begin'); await sleep(300); log('setup'); return () => log('returned'); };`,
    'teardown.ts': `${head} export default () => log('teardown');`,
    'a.spec.ts': `import { test } from '@openassert/spectrum';\n${head}for (const name of ['a', 'b']) test(name, async () => { log(name); await sleep(300); log('done'); });`
  };
  const during = project(t, files, { ...hooks, concurrency: 1 });
  const early = await run(during, [], interruptAfter(during, 'begin'));
  assert.equal(early.code, 130, early.output);
  assert.equal(logOf(during), 'begin setup returned teardown');

  const later = project(t, files, { ...hooks, concurrency: 1 });
  const { code, output } = await run(later, [], interruptAfter(later, ' a'));
  assert.equal(code, 130, output);
  assert.equal(logOf(later), 'begin setup a done returned teardown');
});
