// Runs the same features with Cucumber itself, and compares what formatters get to see.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { project, run } from './support.mjs';

/** Projects bring their own version of Cucumber. Another one than ours can be tested with `CUCUMBER=<folder of the package>`. */
const installed = process.env.CUCUMBER ?? dirname(createRequire(import.meta.url).resolve('@cucumber/cucumber/package.json'));

/** A project that has Cucumber installed, as formatters need it. */
function withCucumber(t, files, config) {
  const root = project(t, files, config);
  mkdirSync(join(root, 'node_modules/@cucumber'), { recursive: true });
  symlinkSync(realpathSync(installed), join(root, 'node_modules/@cucumber/cucumber'), 'junction');
  return root;
}

const read = (root, path) => readFileSync(join(root, path), 'utf8');
const messagesIn = (root, path = 'messages.ndjson') => read(root, path).trim().split('\n').map(line => JSON.parse(line));
const only = (messages, kind) => messages.filter(message => kind in message).map(message => message[kind]);

const STEPS = `
import assert from 'node:assert/strict';
import { After, AfterAll, AfterStep, Before, BeforeAll, BeforeStep, DataTable, Given, Then, When, World, defineParameterType, setWorldConstructor } from '@cucumber/cucumber';
import type { IWorld } from '@cucumber/cucumber';

defineParameterType({ name: 'color', regexp: ['red', /dark (?:red|blue)/], transformer: async (text: string) => text.split(' ').at(-1)!.toUpperCase() });
setWorldConstructor(class extends World { pieces = 0; color = ''; add(count: number) { this.pieces += count; } });
BeforeAll({ name: 'prepare' }, () => {});
BeforeAll(() => {});
AfterAll(() => {});
AfterAll({ name: 'clean' }, () => {});
Before(function (this: IWorld) { this.log('from a hook'); });
Before({ name: 'named', tags: '@outline' }, () => {});
Before('@skipped', () => 'skipped');
Before({ tags: '@hook-fails' }, () => { throw new Error('hook'); });
Before({ name: 'last' }, () => {});
After(() => {});
After({ name: 'after', tags: '@outline or @flaky' }, function (this: IWorld, { result, willBeRetried }) { this.attach(result!.status + ' ' + willBeRetried); });
BeforeStep({ tags: '@flaky' }, function (this: IWorld) { this.log('before a step'); });
AfterStep({ tags: '@flaky' }, ({ result }) => { if (result?.message) result.message += '\\nadded'; });
Given('a basket with {int} apple(s)', function (count: number) { this.add(count); });
When('I add:', function (table: DataTable) { for (const { count } of table.hashes()) this.add(Number(count)); });
When('I write', (text: string) => { assert.match(text, /a/); });
When('I add and say:', function (table: DataTable, text: string) { this.add(Number(table.raw()[0][0])); assert.equal(text, 'hi pear'); });
When('I say and add:', function (text: string, table: DataTable) { this.add(Number(table.raw()[0][0])); assert.equal(text, 'hi'); });
Given('nobody uses this {shape}', () => {});
When(/^I add (\\d+) "([^"]*)"(?: (more|less))?$/, function (count: string, _name: string, _more: string) { this.add(Number(count)); });
Then('it holds {int} pieces', function (count: number) { if (this.pieces !== count) throw new Error(this.pieces + ' is not ' + count); });
Given('the color {color}', function (color: string) { this.color = color; });
Then('the color is {word}', function (color: string) { assert.equal(this.color, color); });
When('I open the {word}', () => {});
When(/^I open the door$/i, () => {});
Given('it is pending', () => 'pending');
Given('it skips', () => 'skipped');
let attempts = 0;
Given('it works from attempt {int}', (attempt: number) => { attempts += 1; if (attempts < attempt) throw new TypeError('attempt ' + attempts); });
Then('it attaches things', async function (this: IWorld) {
  this.attach(Buffer.from('png'), 'image/png');
  this.attach('aGk=', { mediaType: 'base64:text/plain', fileName: 'hi.txt' });
  this.link('https://example.com');
  const { Readable } = await import('node:stream');
  await this.attach(Readable.from([Buffer.from('a'), Buffer.from('b')]), 'text/csv');
});
Given('it throws text', () => { throw 'just text'; });
Given('it fails with a cause', () => { throw new Error('outer', { cause: new RangeError('inner') }); });
Given('nothing', () => {});
`;

/** A step with a table and a text, which older versions cannot read. */
const { version } = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
const BOTH = version.localeCompare('13.3.0', undefined, { numeric: true }) < 0 ? '' : `  Scenario Outline: both arguments
    When I add and say:
      | <n> |
      """
      hi <name>
      """
    And I say and add:
      """
      hi
      """
      | 1 |
    Then it holds 6 pieces
    Examples:
      | n | name |
      | 3 | pear |
`;

const FEATURE = `@all
Feature: Everything
  Words about it

  Background:
    Given a basket with 2 apples

  # a comment
  Scenario: passes
    When I add:
      | name | count |
      | pear | 3     |
    And I write
      """json
      { "a": 1 }
      """
    Then it holds 5 pieces
${BOTH}  Scenario: undefined
    Given I have 3 "red" cars:
      | a |
    Then it holds 2 pieces
  Scenario: ambiguous
    When I open the door
  Scenario: pending
    Given it is pending
    Then it holds 2 pieces
  Scenario: skips
    Given it skips
    Then it holds 2 pieces
  @skipped
  Scenario: skipped by a hook
    Then it holds 2 pieces
  @hook-fails
  Scenario: broken hook
    Then it holds 2 pieces
  @flaky
  Scenario: flaky
    Given it works from attempt 2
    Then it attaches things
  @flaky
  Scenario: undefined steps are not tried again
    Given nobody knows this
  Scenario: throws text
    Given it throws text
  Scenario: with a cause
    Given it fails with a cause
  @other
  Scenario: not selected
    Given nothing
  @outline
  Scenario Outline: adding <count> of "<name>"
    When I add <count> "<name>"
    Then it holds <total> pieces

    @first
    Examples: some
      | name | count | total |
      | fig  | 1     | 3     |
      | kiwi | 5     | 9     |

  Rule: Colors
    Background:
      Given the color dark red
    Example: parameter types
      Then the color is RED
`;

const FILES = { html: 'report.html', junit: 'junit.xml', json: 'report.json', rerun: 'rerun.txt', snippets: 'snippets.txt', usage: 'usage.txt', 'usage-json': 'usage.json', progress: 'progress.txt', 'progress-bar': 'bar.txt', pretty: 'pretty.txt', summary: 'summary.txt' };
const formats = folder => ['message', ...Object.keys(FILES)].map(name => [name, `${folder}/${FILES[name] ?? 'messages.ndjson'}`]);

/** Ids become names in the order of their first use. Times, stacks and the runner's name are left out. */
function comparable(messages) {
  const names = new Map();
  const walk = (value, key = '') => {
    if (typeof value === 'string') {
      if (/^id$|Ids?$/.test(key)) {
        return names.get(value) ?? names.set(value, `id ${names.size}`).get(value);
      }
      return key === 'message' || key === 'stackTrace' ? value.split('\n').filter(line => !/^\s+at /.test(line)).join('\n') : value;
    }
    if (Array.isArray(value)) {
      return value.map(each => walk(each, key));
    }
    const parts = Object.entries(value ?? {}).filter(([name]) => !['timestamp', 'duration', 'workerId'].includes(name)).sort(([a], [b]) => (a < b ? -1 : 1));
    return typeof value === 'object' && value !== null ? Object.fromEntries(parts.map(([name, part]) => [name, walk(part, name)])) : value;
  };
  // Hooks of the run belong to a slot here, so they run once it gets its first scenario. By then, all scenarios are announced.
  const [assembled, rest] = [messages.filter(message => 'testCase' in message), messages.filter(message => !('testCase' in message))];
  const start = rest.findIndex(message => 'testRunStarted' in message) + 1;
  const ordered = [...rest.slice(0, start), ...assembled, ...rest.slice(start)];
  return ordered.filter(message => !('meta' in message)).map(message => walk(message));
}

test('formatters get the same messages as from Cucumber', async t => {
  const config = { import: ['steps.ts'], tags: 'not @other', retryTagFilter: '@flaky' };
  const root = withCucumber(t, {
    'package.json': '{ "type": "module" }',
    'features/a.feature': FEATURE,
    'steps.ts': STEPS,
    'cucumber.json': JSON.stringify({ default: { ...config, retry: 1, format: formats('theirs') } })
  }, { concurrency: 1, retries: 1, cucumber: { ...config, format: formats('ours') } });
  const theirs = new Promise(resolve => {
    spawn(process.execPath, [join(installed, 'bin/cucumber.js')], { cwd: root, env: { ...process.env, NO_COLOR: '1' } }).on('close', resolve);
  });
  const { code, output } = await run(root);
  assert.deepEqual([code, await theirs], [1, 1], output);
  assert.match(output, BOTH ? /4 passed, 8 failed, 1 flaky, 2 skipped/ : /3 passed, 8 failed, 1 flaky, 2 skipped/, 'our own report is still there');

  const [own, expected] = ['ours', 'theirs'].map(folder => comparable(messagesIn(root, `${folder}/messages.ndjson`)));
  assert.ok(expected.length > 200);
  assert.deepEqual(own, expected);
  for (const file of ['rerun.txt', 'snippets.txt']) {
    assert.equal(read(root, `ours/${file}`), read(root, `theirs/${file}`));
  }
  const plain = (folder, file) => read(root, `${folder}/${file}`).replace(/^\s+at .*\n/gm, '').replace(/\d+m \d+\.\d+s|\d+\.\d+/g, '');
  for (const file of ['summary.txt', 'pretty.txt', 'progress.txt', 'bar.txt', 'junit.xml']) {
    assert.equal(plain('ours', file).split('\n').length, plain('theirs', file).split('\n').length, file);
  }
  assert.equal(plain('ours', 'summary.txt'), plain('theirs', 'summary.txt'));
  const usage = folder => JSON.parse(read(root, `${folder}/usage.json`)).map(({ pattern, line, uri, matches }) => ({ pattern, line, uri, matches: matches.length })).sort((a, b) => a.line - b.line);
  assert.deepEqual(usage('ours'), usage('theirs'));
  assert.match(read(root, 'ours/usage.json'), /"code": ".*add/);
  assert.match(read(root, 'ours/report.html'), /<html/);
  assert.equal(only(messagesIn(root, 'ours/messages.ndjson'), 'meta')[0].implementation.name, 'spectrum');
});

test('formatters of the project run, with options from a module', async t => {
  const root = withCucumber(t, {
    'features/a.feature': 'Feature: F\n  @ticket:42\n  Scenario: s\n    Given nothing',
    'steps.ts': `import { Given } from '@cucumber/cucumber';\nGiven('nothing', () => {});`,
    'options.ts': `export default { links: { issue: /@ticket:(\\d+)/ }, plugin: { text: 'own options' } };`,
    'lib/name.ts': `export const name = (tag: string, pattern: RegExp) => pattern.exec(tag)![1];`,
    'class.ts': `import { Formatter, Status, formatterHelpers } from '@cucumber/cucumber';
      import type { IFormatterOptions } from '@cucumber/cucumber';
      import { name } from './lib/name';
      export default class extends Formatter {
        constructor(options: IFormatterOptions) {
          super(options);
          options.eventBroadcaster.on('envelope', ({ testCaseFinished }: any) => {
            if (!testCaseFinished) return;
            const { pickle, worstTestStepResult } = this.eventDataCollector.getTestCaseAttempt(testCaseFinished.testCaseStartedId);
            this.log([pickle.name, worstTestStepResult.status === Status.PASSED, name(pickle.tags[0].name, options.parsedArgvOptions.links.issue), typeof formatterHelpers.parseTestCaseAttempt].join() + '\\n');
          });
        }
        async finished() { await super.finished(); setTimeout(() => console.log('left behind'), 50); }
      }`,
    'plugin.js': `module.exports = { type: 'formatter', optionsKey: 'plugin', formatter({ on, options, write, directory }) {
      on('message', message => message.testRunFinished && write(options.text + ' ' + message.testRunFinished.success + ' ' + (typeof directory)));
      return async () => write(' done');
    } };`
  }, { cucumber: { import: ['steps.ts'], format: ['./class.ts', './plugin.js:out/deep/plugin.txt'], formatOptions: './options.ts' } });
  const { code, output } = await run(root);
  assert.equal(code, 0, output);
  assert.equal(output, 's,true,42,function\nleft behind\n', 'it replaces our own report');
  assert.equal(read(root, 'out/deep/plugin.txt'), 'own options true string done');
  assert.match((await run(root, ['--verbose'])).output, /1 passed/);
});

test('formatters see lost processes, failed hooks and scenarios that never ran', async t => {
  const cucumber = { format: [['message', 'messages.ndjson']] };
  const files = (feature, steps) => ({ 'features/a.feature': feature, 'features/steps.ts': `import { AfterAll, BeforeAll, Given } from '@cucumber/cucumber';\n${steps}` });
  const crashing = withCucumber(t, {
    ...files('Feature: F\n  Scenario: crashes\n    Given it dies\n    Given nothing', `Given('nothing', () => {}); Given('it dies', async () => { await new Promise(resolve => setTimeout(resolve, 50)); process.kill(process.pid, 'SIGKILL'); });`),
    'features/late.feature': 'Feature: Late\n  Scenario: waited\n    Given nothing',
    'setup.ts': `export default (config: any) => { config.defer('features/late.feature', new Promise(resolve => setTimeout(resolve, 100))); };`
  }, { cucumber, globalSetup: 'setup.ts' });
  const hooks = withCucumber(t, files('Feature: F\n  Scenario: s\n    Given nothing\n    Given nothing', `BeforeAll({ name: 'database' }, () => { throw new Error('no database'); }); AfterAll(() => {}); Given('nothing', () => {});`), { cucumber });
  const stopped = withCucumber(t, files('Feature: F\n  Scenario: first\n    Given it fails\n  Scenario: second\n    Given nothing', `Given('it fails', () => { throw new Error('broken'); }); Given('nothing', () => {});`), { cucumber, concurrency: 1, failFast: true });
  const [lost, before, fast] = await Promise.all([crashing, hooks, stopped].map(root => run(root)));
  const results = root => {
    const messages = messagesIn(root);
    return only(messages, 'testCaseFinished').map(({ testCaseStartedId, willBeRetried }) => [
      only(messages, 'testCaseStarted').find(({ id }) => id === testCaseStartedId).attempt, willBeRetried,
      ...only(messages, 'testStepFinished').filter(step => step.testCaseStartedId === testCaseStartedId).map(({ testStepResult: { status, message } }) => [status, message?.split('\n')[0]].filter(Boolean).join(' '))
    ].join());
  };
  assert.equal(lost.code, 1, lost.output);
  assert.deepEqual(results(crashing).sort(), [
    '0,false,PASSED',
    '0,true,FAILED Its process was lost, so it starts again,SKIPPED',
    '1,false,FAILED This test was running each time a process was lost: the process stopped (signal: 9 (SIGKILL)),SKIPPED'
  ]);
  assert.equal(before.code, 1, before.output);
  assert.match(results(hooks)[0], /^0,false,FAILED BeforeAll hook "database" \(features\/steps\.ts:2:\d+\),SKIPPED$/);
  assert.deepEqual(messagesIn(hooks).map(message => Object.keys(message)[0]).filter(kind => /RunHook|Case/.test(kind)), [
    'testCase', 'testRunHookStarted', 'testRunHookFinished', 'testCaseStarted', 'testCaseFinished', 'testRunHookStarted', 'testRunHookFinished'
  ]);
  const [failed] = only(messagesIn(hooks), 'testRunHookFinished');
  assert.deepEqual([failed.result.status, failed.result.exception.message], ['FAILED', 'no database']);
  assert.equal(fast.code, 1, fast.output);
  assert.deepEqual(results(stopped), ['0,false,FAILED Error: broken', '0,false,SKIPPED']);
  for (const root of [crashing, hooks, stopped]) {
    assert.equal(only(messagesIn(root), 'testRunFinished')[0].success, false);
  }
  const times = only(messagesIn(crashing), 'testStepFinished').map(({ timestamp }) => timestamp.seconds);
  assert.ok(Math.min(...times) > Date.now() / 1000 - 60, 'scenarios of lost processes have a time as well');
});

test('every scenario that started also ends, however the run ends', { skip: process.platform === 'win32' }, async t => {
  const cucumber = { retryTagFilter: '@flaky', format: [['message', 'messages.ndjson']] };
  const steps = `import { Given } from '@cucumber/cucumber';\nimport { appendFileSync } from 'node:fs';
    const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    Given('nothing', () => {});
    Given('it takes {int} ms', (ms: number) => { appendFileSync('started', ''); return sleep(ms); });
    Given('it fails after {int} ms', async (ms: number) => { await sleep(ms); throw new Error('broken'); });
    Given('it attaches half a character', function () { this.log('\\\\ud83d is text'); this.attach('x\\u{1F600}'.slice(0, 2)); throw new Error('cut \\u{1F600}'.slice(0, 5)); });`;
  const start = (feature, config = {}, options = {}, args = []) => {
    const root = withCucumber(t, { 'features/a.feature': `Feature: F\n${feature}`, 'features/steps.ts': steps, ...options.files }, { cucumber, ...config });
    return run(root, args, options.run?.(root)).then(result => ({ ...result, root }));
  };
  const [stopped, interrupted, cut, invalid] = await Promise.all([
    // The first one may not try again beside the second one, which then ends the run.
    start('  @flaky\n  Scenario: waits\n    Given it fails after 0 ms\n  Scenario: ends the run\n    Given it fails after 150 ms', { concurrency: 2, retries: 1, failFast: true }, {
      files: { 'features/rule.ts': `import { setParallelCanAssign } from '@cucumber/cucumber';\nsetParallelCanAssign((pickle, running) => pickle.name !== 'waits' || running.length === 0);` }
    }),
    start('  Scenario: a\n    Given it takes 1000 ms\n  Scenario: b\n    Given nothing', { concurrency: 1 }, { run: root => ({ onStart: child => {
      const waiting = setInterval(() => {
        if (existsSync(join(root, 'started'))) {
          clearInterval(waiting);
          child.kill('SIGTERM');
        }
      }, 20);
    } }) }),
    start('  Scenario: s\n    Given it attaches half a character'),
    start('  Scenario: s\n    Given nothing', {}, { files: { 'features/more.ts': `import { Given } from '@cucumber/cucumber';\nGiven('a {int', () => {});` } })
  ]);
  for (const { root, output } of [stopped, interrupted, cut]) {
    const messages = messagesIn(root);
    const [started, ended] = ['testCaseStarted', 'testCaseFinished'].map(kind => only(messages, kind));
    assert.deepEqual(ended.map(({ testCaseStartedId }) => testCaseStartedId).sort(), started.map(({ id }) => id).sort(), output);
    for (const { testCaseStartedId } of ended.filter(({ willBeRetried }) => willBeRetried)) {
      const { testCaseId, attempt } = started.find(({ id }) => id === testCaseStartedId);
      assert.ok(started.some(each => each.testCaseId === testCaseId && each.attempt === attempt + 1), 'an announced attempt follows');
    }
    assert.equal(only(messages, 'testRunFinished').length, 1);
  }
  assert.equal(stopped.report.tests.find(({ titles }) => titles[1] === 'waits').attempts.length, 1);
  assert.match(only(messagesIn(stopped.root), 'testStepFinished').at(-1).testStepResult.message, /^The run ended before this scenario could be tried again[^]*broken/);
  assert.deepEqual([cut.code, cut.outcome], [1, { 'F › s': 'failed' }], cut.output);
  assert.deepEqual(only(messagesIn(cut.root), 'attachment').map(({ body }) => body), ['\\ud83d is text', 'x\ufffd']);
  assert.equal(interrupted.code, 130, interrupted.output);
  assert.deepEqual(only(messagesIn(interrupted.root), 'testRunFinished')[0].success, false);
  assert.equal(invalid.code, 2, invalid.output);
  assert.match(invalid.output, /features\/more\.ts: the step `a \{int` is not valid: a `}` is missing/);
  assert.equal(only(messagesIn(invalid.root), 'testRunFinished')[0].success, false, 'the report is complete');
});

test('problems with formatters are reported', async t => {
  const files = {
    'features/a.feature': 'Feature: F\n  Scenario: s\n    Given nothing',
    'steps.ts': `import { appendFileSync } from 'node:fs';\nimport { Given } from '@cucumber/cucumber';\nGiven('nothing', () => { appendFileSync('ran', ''); });`,
    'throws.js': `module.exports = { type: 'formatter', formatter({ on }) { on('message', () => { throw new Error('cannot count'); }); } };`,
    'empty.js': 'module.exports = {};',
    'waits.js': `module.exports = { type: 'formatter', formatter: () => () => new Promise(() => {}) };`,
    'defaults.ts': `import { Before, setDefaultTimeout } from '@cucumber/cucumber';\nsetDefaultTimeout(1000);\nBefore(() => {});`,
    'constructor.js': `module.exports = class { constructor() { throw new Error('no options'); } };`
  };
  const start = (format, config = {}, args = [], create = withCucumber) => {
    const root = create(t, files, { cucumber: { import: ['steps.ts'], format }, ...config });
    return run(root, args).then(result => ({ ...result, root }));
  };
  const message = ['message', 'messages.ndjson'];
  const [throwing, constructing, empty, unknown, missing, text, blocked, waiting, syntax, none, allowed, nowhere, preloaded] = await Promise.all([
    start([['./throws.js', 'out.txt'], message]), start([['./constructor.js', 'out.txt'], message]), start(['./empty.js']), start(['nyan']),
    start(['summary'], {}, [], project), start(['a:b:c']), start([['summary', 'steps.ts/summary.txt'], message]),
    start([['./waits.js', 'out.txt'], message]), start([message], { cucumber: { import: ['steps.ts'], format: [message], formatOptions: { snippetSyntax: './nowhere.js' } } }),
    start([message], {}, ['--tags', '@nothing']), start([message], {}, ['--tags', '@nothing', '--pass-with-no-tests']),
    start([message], {}, ['nothing.feature', '--pass-with-no-tests']), start([message], { preload: ['defaults.ts'] })
  ]);
  for (const [{ code, output, root }, problem] of [[throwing, /\.\/throws\.js failed[^]*cannot count/], [constructing, /\.\/constructor\.js failed[^]*no options/], [blocked, /summary failed/], [waiting, /\.\/waits\.js failed[^]*It waits for something that can never happen/], [syntax, /snippetSyntax failed/]]) {
    assert.equal(code, 1, output);
    assert.match(output, problem);
    assert.equal(only(messagesIn(root), 'testCaseFinished').length, 1, 'others are not affected');
  }
  for (const [{ code, output, root }, problem] of [
    [empty, /\.\/empty\.js could not be loaded\n\s+It exports neither a class nor a formatter plugin/],
    [unknown, /There is no formatter nyan\. .* html, /],
    [missing, /Formatters belong to the package @cucumber\/cucumber\. Install it/],
    [text, /Cannot read the format `a:b:c`/]
  ]) {
    assert.equal(code, 2, output);
    assert.match(output, problem);
    assert.ok(!existsSync(join(root, 'ran')), 'nothing runs without its report');
  }
  assert.deepEqual([none.code, allowed.code, nowhere.code, preloaded.code], [1, 0, 0, 0], [none, allowed, nowhere, preloaded].map(({ output }) => output).join('\n'));
  assert.deepEqual([none, allowed, nowhere, preloaded].map(({ root }) => only(messagesIn(root), 'testRunFinished')[0].success), [false, true, true, true]);
});
