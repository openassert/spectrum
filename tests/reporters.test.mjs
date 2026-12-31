import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, symlinkSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { project, run } from './support.mjs';

const bench = fileURLToPath(new URL('../bench/', import.meta.url));

/** Writes down everything a reporter can see, without what differs from run to run. */
const recorder = `
  import { appendFileSync } from 'node:fs';
  import { basename } from 'node:path';
  import type { FullConfig, FullResult, Reporter, Suite, TestCase, TestError, TestResult, TestStep } from '@playwright/test/reporter';
  import { label } from './label';
  const plain = (text = '') => text.replace(/\\x1b\\[[0-9;]*m/g, '');
  const place = (location?: { file: string; line: number; column: number }) => location && [basename(location.file), location.line];
  const failure = (error?: TestError) => error && { message: plain(error.message).split('\\n')[0], at: place(error.location), inStack: plain(error.stack).includes('a.spec.ts:' + error.location?.line), value: error.value };
  const steps = (list: TestStep[]): unknown[] => list.flatMap(step => step.category === 'test.step'
    ? [{ title: step.title, path: step.titlePath().filter(title => ['outer', 'inner', 'bad'].includes(title)), error: plain(step.error?.message).split('\\n')[0], steps: steps(step.steps) }] : steps(step.steps));
  export default class Recorder implements Reporter {
    private readonly file: string;
    constructor(options: { file: string }) { this.file = options.file; }
    private write(event: string, data: object) { appendFileSync(this.file, JSON.stringify({ event, label, ...data }) + '\\n'); }
    onBegin(config: FullConfig, suite: Suite) {
      const tree = (node: Suite): unknown => ({ type: node.type, title: node.title, at: place(node.location), path: node.titlePath(), project: node.project()?.name,
        children: node.entries().map(entry => entry.type === 'test' ? { test: entry.title, at: place(entry.location), tags: entry.tags, annotations: entry.annotations.map(({ type, description }) => ({ type, description })), retries: entry.retries, timeout: entry.timeout, expected: entry.expectedStatus } : tree(entry)) });
      this.write('begin', { count: suite.allTests().length, ids: new Set(suite.allTests().map(({ id }) => id)).size, tree: tree(suite), workers: config.workers, root: basename(config.rootDir),
        projects: config.projects.map(({ name, retries, timeout, outputDir }) => ({ name, retries, timeout, outputDir: basename(outputDir) })) });
    }
    onTestBegin(test: TestCase, result: TestResult) { this.write('testBegin', { path: test.titlePath(), retry: result.retry, started: result.startTime instanceof Date }); }
    onStepEnd(test: TestCase, _: TestResult, step: TestStep) { if (step.category === 'test.step') this.write('step', { test: test.title, title: step.title }); }
    onTestEnd(test: TestCase, result: TestResult) {
      this.write('testEnd', { path: test.titlePath(), status: result.status, retry: result.retry, outcome: test.outcome(), ok: test.ok(), expected: test.expectedStatus, results: test.results.length,
        annotations: result.annotations.map(({ type, description }) => ({ type, description })), same: test.annotations.length === result.annotations.length, error: failure(result.error), errors: result.errors.map(failure),
        attachments: result.attachments.filter(({ name }) => name !== 'error-context').map(({ name, contentType, body }) => ({ name, contentType, body: body?.toString() })), stdout: result.stdout.join(''), steps: steps(result.steps) });
    }
    async onEnd(result: FullResult) { await new Promise(resolve => setTimeout(resolve, 50)); this.write('end', { status: result.status, started: result.startTime instanceof Date }); }
    async onExit() { this.write('exit', {}); }
    printsToStdio() { return false; }
  }`;

const spec = `import { test, expect } from '@playwright/test';

test('passes', { tag: '@smoke', annotation: { type: 'issue', description: '7' } }, async ({}, info) => {
  info.annotations.push({ type: 'runtime', description: 'added' });
  console.log('printed');
  await info.attach('note', { body: 'text', contentType: 'text/plain' });
  await test.step('outer', () => test.step('inner', () => {}));
});
test('fails', () => { expect(1).toBe(2); });
test('recovers @flaky', ({}, info) => { if (info.retry === 0) throw new TypeError('once'); });
test('throws a string', () => { throw 'text'; });
test('soft', async () => {
  expect.soft(1).toBe(2);
  expect.soft('a').toBe('b');
  await test.step('bad', () => { throw new Error('in a step'); }).catch(() => {});
});
test.skip('declared skip', () => {});
test('skips itself', () => { test.skip(true, 'reason'); });
test('known failure', () => { test.fail(); throw new Error('known'); });
test.describe('group @tagged', () => {
  test.describe.configure({ timeout: 4000, retries: 0 });
  test.describe('nested', () => {
    test('deep', () => {});
  });
  test('sibling', () => {});
});
test.describe.serial('chain', () => {
  test('first', () => { throw new Error('stops the chain'); });
  test('second', () => {});
});
`;

test('a reporter sees the same as in Playwright', async t => {
  const files = { 'reports/recorder.ts': recorder, 'reports/label.ts': `export const label: string = 'compiled';`, 'specs/a.spec.ts': spec };
  const read = (root, name) => readFileSync(join(root, name), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  // Order between tests is up to the runner. Within a test and around all of them it is not.
  const byTest = events => Object.groupBy(events.filter(({ event }) => event.startsWith('test') || event === 'step'), ({ path, test: title }) => path?.at(-1) ?? title);
  const around = events => events.filter(({ event }) => !event.startsWith('test') && event !== 'step');

  const ours = project(t, files, {
    testDir: 'specs', concurrency: 1, retries: 1, timeout: 9000, alias: { '@playwright/test': '@openassert/spectrum' }, reporter: [['./reports/recorder.ts', { file: 'ours' }]]
  });
  const { code, output } = await run(ours);
  assert.equal(code, 1, output);

  const theirs = project(t, {
    ...files,
    'playwright.config.ts': `export default { testDir: 'specs', workers: 1, fullyParallel: true, retries: 1, timeout: 9000, reporter: [['./reports/recorder.ts', { file: 'theirs' }]] };`
  });
  mkdirSync(join(theirs, 'node_modules/@playwright'), { recursive: true });
  const cli = createRequire(bench).resolve('@playwright/test/cli');
  symlinkSync(join(cli, '..'), join(theirs, 'node_modules/@playwright/test'), 'junction');
  const { stdout, stderr } = spawnSync(process.execPath, [cli, 'test'], { cwd: theirs, encoding: 'utf8', env: { ...process.env, CI: '', NO_COLOR: '1' } });
  assert.ok(existsSync(join(theirs, 'theirs')), stdout + stderr);

  const [mine, reference] = [read(ours, 'ours'), read(theirs, 'theirs')];
  assert.deepEqual(around(mine), around(reference));
  const [a, b] = [byTest(mine), byTest(reference)];
  assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort());
  for (const title of Object.keys(b)) {
    assert.deepEqual(a[title], b[title], title);
  }
});

const simple = body => `import { appendFileSync, readFileSync, existsSync } from 'node:fs';
  import type { FullResult, Reporter, Suite, TestCase, TestError, TestResult } from '@openassert/spectrum';
  const log = (text: string) => appendFileSync('log', text + '\\n');
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  export default class Mine implements Reporter { ${body} }`;
const logOf = root => (existsSync(join(root, 'log')) ? readFileSync(join(root, 'log'), 'utf8').trim().split('\n') : []);

test('reporters fit in between setup, late files and teardown', async t => {
  const root = project(t, {
    'setup.ts': `import { appendFileSync, writeFileSync } from 'node:fs'; import type { GlobalConfig } from '@openassert/spectrum';
      export default (config: GlobalConfig) => {
        process.env.FROM_SETUP = 'yes'; appendFileSync('log', 'setup\\n');
        config.defer('late.spec.ts', new Promise(resolve => setTimeout(resolve, 300)));
        return () => { appendFileSync('log', 'teardown\\n'); throw new Error('teardown failed'); };
      };`,
    'reporter.ts': simple(`
      constructor() { log('created ' + process.env.FROM_SETUP); }
      onBegin(_: unknown, suite: Suite) { log('begin ' + suite.allTests().length); }
      async onTestEnd(test: TestCase, result: TestResult) { await sleep(200); log('written ' + test.title + ' ' + (result.duration < 200)); }
      onError(error: TestError) { log('error ' + error.message!.split('\\n').join(' | ')); }
      async onEnd({ status }: FullResult) { await sleep(100); log('end ' + status); }`),
    'a.spec.ts': `import { test } from '@openassert/spectrum'; test('early', () => {});`,
    'late.spec.ts': `import { test } from '@openassert/spectrum'; test('late', () => {});`
  }, { globalSetup: 'setup.ts', reporter: ['./reporter.ts'] });
  const { code, output } = await run(root);
  assert.equal(code, 1, output);
  assert.deepEqual(logOf(root), [
    'setup', 'created yes', 'begin 2', 'written early true', 'written late true', 'teardown',
    'error Error: Global teardown failed | teardown failed', 'end failed'
  ]);
});

test('a broken or slow reporter does not disturb the run', async t => {
  const root = project(t, {
    'throws.ts': simple(`onTestEnd() { throw new Error('reporter bug'); } async onEnd() { throw new Error('at the end'); }`),
    'blocks.ts': simple(`onTestBegin() { const end = Date.now() + 40; while (Date.now() < end); } onTestEnd() { log('seen'); }`),
    'node_modules/installed/package.json': '{ "name": "installed", "main": "index.cjs" }',
    'node_modules/installed/index.cjs': `module.exports = class { constructor(options) { this.options = options; } onEnd() { console.log('installed says ' + this.options.word); } };`,
    'a.spec.ts': `import { test } from '@openassert/spectrum';
      for (let index = 0; index < 40; index += 1) test('t' + index, async () => { await new Promise(resolve => setTimeout(resolve, 20)); });`
  }, { reporter: ['./throws.ts', ['installed', { word: 'hello' }], ['./blocks.ts']], concurrency: 10 });
  const { code, output, report } = await run(root, ['--quiet']);
  assert.equal(code, 0, output);
  const times = report.tests.flatMap(({ attempts }) => attempts.map(({ startedAt, duration }) => [startedAt, startedAt + duration]));
  const span = Math.max(...times.map(([, end]) => end)) - Math.min(...times.map(([start]) => start));
  assert.ok(span < 800, `tests took ${span}ms, although reporters blocked for 1600ms`);
  assert.equal(logOf(root).length, 40);
  assert.match(output, /A reporter failed: reporter bug/);
  assert.match(output, /A reporter failed: at the end/);
  assert.match(output, /installed says hello/);
  assert.doesNotMatch(output, /40 passed/, '--quiet leaves the summary to reporters');
});

test('reporters can decide the result, and none runs unnoticed when it is broken', async t => {
  const spec = `import { test } from '@openassert/spectrum'; import { appendFileSync } from 'node:fs'; test('runs', () => { appendFileSync('log', 'test\\n'); });`;
  const veto = project(t, { 'reporter.ts': simple(`async onEnd() { return { status: 'failed' as const }; }`), 'a.spec.ts': spec }, { reporter: ['./reporter.ts'] });
  assert.equal((await run(veto)).code, 1);

  const missing = await run(project(t, { 'a.spec.ts': spec }, { reporter: ['./nowhere.ts'] }));
  assert.equal(missing.code, 2);
  assert.match(missing.output, /Reporter \.\/nowhere\.ts is neither a file nor an installed package/);

  const throws = project(t, { 'reporter.ts': simple(`constructor() { throw new Error('no key'); }`), 'a.spec.ts': spec }, { reporter: ['./reporter.ts'] });
  const refused = await run(throws);
  assert.equal(refused.code, 2, refused.output);
  assert.match(refused.output, /Reporter \.\/reporter\.ts could not be loaded\n\s+no key/);
  assert.deepEqual(logOf(throws), [], 'no test ran');

  const dies = project(t, { 'reporter.ts': simple(`onTestEnd() { process.kill(process.pid, 'SIGKILL'); }`), 'a.spec.ts': spec }, { reporter: ['./reporter.ts'] });
  const lost = await run(dies);
  assert.equal(lost.code, 1, lost.output);
  assert.match(lost.output, /The reporters could not finish their work/);
});

test('lost processes, broken files and interrupts reach reporters', async t => {
  const reporter = simple(`
    onTestBegin(test: TestCase, { retry }: TestResult) { log('begin ' + test.title + ' ' + retry); }
    onTestEnd(test: TestCase, { retry, status }: TestResult) { log('end ' + test.title + ' ' + retry + ' ' + status); }
    onError(error: TestError) { log('error ' + error.message!.split('\\n')[0]); }
    onEnd({ status }: FullResult) { log(status); }`);
  const crash = project(t, {
    'reporter.ts': reporter,
    'a.spec.ts': `import { test } from '@openassert/spectrum'; test('crash', async () => { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); });`,
    'b.spec.ts': `throw new Error('broken');`
  }, { reporter: ['./reporter.ts'] });
  await run(crash);
  assert.deepEqual(logOf(crash), ['error Error: b.spec.ts could not be loaded', 'begin crash 0', 'end crash 0 failed', 'failed']);

  const stopped = project(t, {
    'reporter.ts': reporter,
    'a.spec.ts': `import { test } from '@openassert/spectrum'; for (const name of ['a', 'b']) test(name, () => new Promise(resolve => setTimeout(resolve, 400)));`
  }, { reporter: ['./reporter.ts'], concurrency: 1 });
  const { code } = await run(stopped, [], {
    onStart: async child => {
      while (logOf(stopped).length === 0 && child.exitCode === null) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      child.kill('SIGTERM');
    }
  });
  assert.equal(code, 130);
  assert.deepEqual(logOf(stopped), ['begin a 0', 'end a 0 passed', 'interrupted']);
});

test('a run that ends early does not wait for reporters that could not be loaded', async t => {
  const files = { 'a.spec.ts': `import { test } from '@openassert/spectrum';\ntest.only('a', () => {});`, 'broken.ts': `throw new Error('no reporter');` };
  const { code, output } = await run(project(t, files, { reporter: ['./broken.ts'] }), ['--forbid-only']);
  assert.equal(code, 2, output);
  assert.match(output, /`\.only` is not allowed/);
  assert.match(output, /Reporter \.\/broken\.ts could not be loaded\n\s*no reporter/);
  const formats = await run(project(t, {
    'features/a.feature': 'Feature: F\n  Scenario: s\n    Given nothing',
    'features/steps.ts': `import { Given } from '@cucumber/cucumber';\nGiven('nothing', () => {});\nGiven('a {int', () => {});`
  }, { cucumber: { format: ['nyan'] } }));
  assert.equal(formats.code, 2, formats.output);
  assert.match(formats.output, /a `}` is missing/);
});
