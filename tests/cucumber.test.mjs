import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { project, run } from './support.mjs';

const cucumber = { cucumber: {} };
const imports = `import { After, AfterAll, AfterStep, Before, BeforeAll, BeforeStep, DataTable, Given, setDefaultTimeout, setWorldConstructor, Status, Then, When, World, world } from '@cucumber/cucumber';
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const log = (text: string) => appendFileSync('log', text + '\\n');
`;
const logOf = root => (existsSync(join(root, 'log')) ? readFileSync(join(root, 'log'), 'utf8').trim().split('\n') : []);

test('features with every kind of step argument run', async t => {
  const root = project(t, {
    'features/basket.feature': `@shop
Feature: Basket
  Some words about it

  Background:
    Given a basket with 2 apples

  Scenario: Table and text
    When I add:
      | name | count |
      | pear | 3     |
      | plum | 4     |
    And I write
      """
      two
        lines
      """
    And I add and write:
      | 1 |
      """
      one more
      """
    And I write and add:
      """
      one more
      """
      | 1 |
    Then it holds 11 pieces

  @outline
  Scenario Outline: Adding <count> of "<name>"
    When I add <count> "<name>"
    Then it holds <total> pieces

    Examples:
      | name | count | total |
      | fig  | 1     | 3     |
      | kiwi | 5     | 7     |

  Rule: Colors
    Background:
      Given the color dark red
    Example: Parameter types
      Then the color is RED
      * the callback is called`,
    'features/steps/basket.ts': `${imports}
      import { defineParameterType } from '@cucumber/cucumber';
      defineParameterType({ name: 'color', regexp: ['red', /dark (?:red|blue)/], transformer: async text => text.split(' ').at(-1)!.toUpperCase() });
      setWorldConstructor(class extends World { pieces = 0; color = ''; add(count: number) { this.pieces += count; } });
      Given('a basket with {int} apple(s)', function (count: number) { this.add(count); });
      When('I add:', function (table: DataTable) {
        assert.deepEqual(table.raw()[0], ['name', 'count']);
        for (const { count } of table.hashes()) this.add(Number(count));
      });
      When('I add and write:', function (table: DataTable, text: string) { assert.equal(text, 'one more'); this.add(Number(table.raw()[0][0])); });
      When('I write and add:', function (text: string, table: DataTable) { assert.equal(text, 'one more'); this.add(Number(table.raw()[0][0])); });
      When('I write', (text: string) => assert.equal(text, 'two\\n  lines'));
      When(/^I add (\\d+) "([^"]*)"$/, async (count: string, name: string) => { await sleep(1); assert.match(name, /fig|kiwi/); world.add(Number(count)); });
      Then('it holds {int} pieces', function (count: number) { assert.equal(this.pieces, count); });
      Given('the color {color}', function (color: string) { this.color = color; });
      Then('the color is {word}', function (color: string) { assert.equal(this.color, color); });
      Then('the callback is called', (done: () => void) => { setTimeout(done, 5); });`
  }, cucumber);
  const { code, outcome, output, report } = await run(root);
  assert.equal(code, 0, output);
  assert.deepEqual(outcome, {
    'Basket › Table and text': 'passed',
    'Basket › Adding 1 of "fig"': 'passed',
    'Basket › Adding 5 of "kiwi"': 'passed',
    'Basket › Colors › Parameter types': 'passed'
  });
  assert.deepEqual(report.tests.find(({ titles }) => titles[1].startsWith('Adding 5')).tags, ['@shop', '@outline']);
});

test('hooks run in order and see the scenario', async t => {
  const root = project(t, {
    'features/a.feature': `Feature: F
  @tagged
  Scenario: good
    Given a step
    Given a step
  Scenario: bad
    Given it fails
    Given a step
  @skip
  Scenario: skipped
    Given it fails`,
    'features/support/hooks.ts': `${imports}
      setDefaultTimeout(1000);
      BeforeAll(function () { log('BeforeAll ' + this.parameters.region); });
      BeforeAll(() => log('BeforeAll 2'));
      Before(({ pickle, gherkinDocument }) => log(\`Before \${gherkinDocument.feature.name} \${pickle.name} \${pickle.tags.map(tag => tag.name)}\`));
      Before('@tagged and not @other', () => log('Before tagged'));
      Before({ tags: '@skip' }, () => 'skipped');
      Before(() => log('Before 2'));
      After(({ result, willBeRetried, error }) => log(\`After \${result!.status} \${willBeRetried} \${error?.message}\`));
      After({ name: 'first' }, function () { log('After first ' + (this instanceof World)); });
      BeforeStep(({ pickleStep }) => log('BeforeStep ' + pickleStep.text));
      AfterStep(({ result }) => { log('AfterStep ' + result!.status); if (result!.status === Status.FAILED) result!.message += '\\nid 42'; });
      AfterAll(() => log('AfterAll'));
      AfterAll(() => log('AfterAll 2'));`,
    'features/steps.ts': `${imports}
      Given('a step', () => log('step'));
      Given('it fails', () => { throw new Error('broken'); });`
  }, { concurrency: 1, cucumber: { worldParameters: { region: 'eu' } } });
  const { code, outcome, output, test: find } = await run(root);
  assert.equal(code, 1);
  assert.deepEqual(outcome, { 'F › good': 'passed', 'F › bad': 'failed', 'F › skipped': 'skipped' }, output);
  assert.deepEqual(logOf(root), [
    'BeforeAll eu', 'BeforeAll 2',
    'Before F good @tagged', 'Before tagged', 'Before 2',
    'BeforeStep a step', 'step', 'AfterStep PASSED', 'BeforeStep a step', 'step', 'AfterStep PASSED',
    'After first true', 'After PASSED false undefined',
    'Before F bad ', 'Before 2', 'BeforeStep it fails', 'AfterStep FAILED', 'After first true', 'After FAILED false broken',
    'Before F skipped @skip', 'After first true', 'After SKIPPED false undefined',
    'AfterAll 2', 'AfterAll'
  ]);
  const [error] = find('bad').attempts[0].errors;
  assert.equal(error.message, 'Given it fails (features/a.feature:7)\nError: broken\nid 42');
  assert.match(error.location, /^features\/steps\.ts:8:/);
});

test('a wrapper changes steps and hooks, wherever it is set', async t => {
  const root = project(t, {
    'features/a.feature': 'Feature: F\n  Scenario: s\n    Given I have 2 apples',
    'features/1.ts': `${imports}\n      Given('I have {int} apples', { wrapperOptions: { note: 'counted' } }, async (count: number) => log('step ' + count));\n      Before(() => log('before'));`,
    'features/2.ts': `import { setDefinitionFunctionWrapper } from '@cucumber/cucumber';\nimport { appendFileSync } from 'node:fs';
      setDefinitionFunctionWrapper((code: any, options: any) => function (this: any, ...args: any[]) { appendFileSync('log', 'wrapped ' + (options?.note ?? '') + '\\n'); return code.apply(this, args); });`
  }, cucumber);
  const { code, output } = await run(root);
  assert.equal(code, 0, output);
  assert.deepEqual(logOf(root), ['wrapped ', 'before', 'wrapped counted', 'step 2']);
  const once = await run(project(t, {
    'features/a.feature': 'Feature: F\n  Scenario: s\n    Given nothing',
    'features/a.ts': `import { BeforeAll, HookTarget } from '@cucumber/cucumber';\nBeforeAll({ on: HookTarget.COORDINATOR }, () => {});`
  }, cucumber));
  assert.equal(once.code, 1);
  assert.match(once.output, /BeforeAll\(\) runs once in every slot\. .* use globalSetup/);
});

test('concurrent scenarios share nothing', async t => {
  const scenarios = Array.from({ length: 200 }, (_, index) => `  Scenario: number ${index}\n    Given I am ${index}\n    Then I am still ${index}`);
  const root = project(t, {
    'features/many.feature': `Feature: Many\n${scenarios.join('\n')}`,
    'src/state.ts': `export const state = { seen: [] as number[] };`,
    'features/steps.ts': `${imports}
      import { state } from '../src/state';
      declare global { var current: number; }
      Before(() => { state.seen = []; });
      Given('I am {int}', async function (own: number) { state.seen.push(own); global.current = own; process.env.OWN = String(own); this.own = own; await sleep(Math.random() * 20); });
      Then('I am still {int}', function (own: number) { assert.deepEqual([state.seen, global.current, process.env.OWN, this.own], [[own], own, String(own), own]); });`
  }, { concurrency: 50, processes: 2, ...cucumber });
  const { code, output, report } = await run(root);
  assert.equal(code, 0, output);
  assert.equal(report.totals.passed, 200);
  assert.equal(report.stats.peakConcurrency, 50);
});

test('problems with steps are explained', async t => {
  const root = project(t, {
    'features/a.feature': `Feature: F
  Scenario: undefined
    Given I have 3 "red" cars:
      | a |
  Scenario: ambiguous
    When I open the door
  Scenario: slow
    Given it hangs
  Scenario: stray
    Given it throws later
  Scenario: arguments
    Given 1 argument
  Scenario: pending
    Given it is pending
  Scenario: soft
    Given it checks softly
  Scenario: healthy
    Given nothing`,
    'features/steps.ts': `${imports}
      import { expect } from '@openassert/spectrum';
      When('I open the {word}', () => {});
      When(/^I open the door$/, () => {});
      Given('it hangs', { timeout: 50 }, () => new Promise(() => {}));
      Given('it throws later', async () => { setTimeout(() => { throw new Error('from a timer'); }, 5); await sleep(3000); });
      Given('{int} argument', () => {});
      Given('it is pending', () => 'pending');
      Given('it checks softly', () => { expect.soft(1).toBe(2); });
      Given('nothing', () => sleep(100));`
  }, cucumber);
  const { code, outcome, output, test: find, report } = await run(root);
  assert.equal(code, 1);
  assert.deepEqual([outcome['F › healthy'], report.totals.failed], ['passed', 7], output);
  const errors = title => find(title).attempts[0].errors.map(({ message }) => message);
  assert.deepEqual(errors('undefined'), ['Given I have 3 "red" cars: (features/a.feature:3)\nThis step has no definition. It could start with:\n\n'
    + `Given('I have {int} {string} cars:', async function (int, string, table) {\n});`]);
  assert.match(errors('ambiguous')[0], /More than one definition matches this step:\n {2}I open the \{word\} \(features\/steps\.ts:8:7\)\n {2}\/\^I open the door\$\/ \(features\/steps\.ts:9:7\)/);
  assert.match(errors('slow')[0], /function timed out, ensure the promise resolves within 50 milliseconds/);
  assert.equal(find('slow').attempts[0].status, 'timedOut');
  assert.match(errors('stray')[0], /Given it throws later .*\n.*from a timer/);
  assert.ok(find('stray').attempts[0].duration < 1000, 'a stray error ends the step');
  assert.match(errors('arguments')[0], /The function has 0 parameters, but it gets 1 from the step/);
  assert.match(errors('pending')[0], /This step is pending/);
  assert.equal(errors('soft').length, 1);
  assert.match(errors('soft')[0], /^Given it checks softly .*\n[^]*Expected: 2/);

  const listed = await run(root, ['--list']);
  assert.equal(listed.code, 1);
  assert.match(listed.output, /8 tests in 1 files/);
  assert.match(listed.output, /features\/a\.feature:3: `Given I have 3 "red" cars:` has no definition/);
  assert.match(listed.output, /features\/a\.feature:6: `When I open the door` matches more than one definition/);
});

test('scenarios can be selected, retried and stopped', async t => {
  const root = project(t, {
    'features/a.feature': `Feature: A
  @smoke
  Scenario: one
    Given it works
  @smoke @wip
  Scenario: two
    Given it works
  Scenario Outline: many
    Given it works
    Examples:
      | n |
      | 1 |
      | 2 |`,
    'features/b.feature': `Feature: B
  @flaky
  Scenario: second try
    Given it works from attempt 2
  Scenario: never
    Given it works from attempt 9
  Scenario: late
    Given it works`,
    'steps/first.ts': `${imports}
      Before(function () { this.order = []; this.order.push('first'); });
      Given('it works', () => {});`,
    'steps/more.ts': `${imports}
      let attempts = 0;
      After(({ result, willBeRetried }) => log(\`\${result!.status} \${willBeRetried}\`));
      Given('it works from attempt {int}', (attempt: number) => { attempts += 1; if (attempts < attempt) throw new Error('attempt ' + attempts); });`
  }, { concurrency: 1, cucumber: { import: ['steps/more.ts', 'steps/**/*.ts'], tags: 'not @wip', retryTagFilter: '@flaky' } });
  const names = async (...args) => (await run(root, ['--list', ...args])).output.split('\n').filter(line => line.includes('›')).map(line => line.split(' › ').at(-1));
  assert.deepEqual(await names('a.feature'), ['one', 'many (example 1)', 'many (example 2)']);
  assert.deepEqual(await names('--tags', '@smoke and (@wip or @other)'), ['two']);
  assert.deepEqual(await names('features/a.feature:3', 'b.feature:7'), ['one', 'late']);
  assert.deepEqual(await names('features/a.feature:3:13'), ['one', 'many (example 2)']);
  assert.deepEqual(await names('features/a.feature:8'), ['many (example 1)', 'many (example 2)']);
  assert.deepEqual(await names('--grep', '^features/b.*(try|late)'), ['second try', 'late']);
  assert.match((await run(root, ['--tags', '@a and'])).output, /Tag expression `@a and` is not valid: a tag is missing at the end/);
  assert.match((await run(root, ['nothing.feature'])).output, /No feature file fits nothing\.feature/);

  const { code, outcome, output, report } = await run(root, ['b.feature', '--retries', '1', '--fail-fast']);
  assert.equal(code, 1);
  assert.deepEqual(outcome, { 'B › second try': 'flaky', 'B › never': 'failed', 'B › late': 'didNotRun' }, output);
  assert.equal(report.tests.find(({ titles }) => titles[1] === 'never').attempts.length, 1, 'only some are retried');
  assert.deepEqual(logOf(root), ['FAILED true', 'PASSED false', 'FAILED false']);
});

test('a rule of the project decides what runs at the same time', async t => {
  const steps = rule => `${imports}
      import { parallelCanAssignHelpers, setParallelCanAssign } from '@cucumber/cucumber';
      ${rule}
      Given('it runs', async () => { log('+' + world.name); await sleep(30); log('-' + world.name); });
      Before(({ pickle }) => { world.name = pickle.name; });`;
  const feature = `Feature: F\n${Array.from({ length: 12 }, (_, index) => `${index % 2 ? '  @account\n' : ''}  Scenario: ${index % 2 ? 'account' : 'free'}\n    Given it runs`).join('\n')}`;
  const run12 = async rule => {
    const root = project(t, { 'features/a.feature': feature, 'features/steps.ts': steps(rule) }, { concurrency: 6, processes: 2, ...cucumber });
    const result = await run(root);
    let accounts = 0;
    const most = Math.max(...logOf(root).filter(line => line.endsWith('account')).map(line => (accounts += line[0] === '+' ? 1 : -1)));
    return { ...result, most };
  };
  const [free, helper, stuck, broken] = await Promise.all([
    run12(''),
    run12(`setParallelCanAssign(parallelCanAssignHelpers.atMostOnePicklePerTag(['@account']));`),
    run12('setParallelCanAssign(() => false);'),
    run12(`setParallelCanAssign(() => { throw new Error('no idea'); });`)
  ]);
  assert.ok(free.most > 1);
  assert.deepEqual([helper.code, helper.report.totals.passed, helper.most], [0, 12, 1], helper.output);
  assert.ok(helper.report.stats.peakConcurrency > 1);
  assert.deepEqual([stuck.code, stuck.report.totals.passed, stuck.report.stats.peakConcurrency], [0, 12, 1], stuck.output);
  assert.equal(stuck.output.match(/setParallelCanAssign allowed no scenario while none was running/g).length, 1);
  assert.equal(broken.code, 2);
  assert.match(broken.output, /no idea[^]*The rule from setParallelCanAssign failed/);
});

test('projects with CommonJS modules work, and packages can bring hooks', async t => {
  const root = project(t, {
    'node_modules/plugin/index.js': `
      const { Before, BeforeAll, Given, world } = require('@cucumber/cucumber');
      BeforeAll(() => { global.pluginReady = true; });
      Before(() => { world.plugged = global.pluginReady; });
      Given('a step from a package', function () { if (!this.plugged) throw new Error('no hook'); });`,
    'features/a.feature': `Feature: F\n${Array.from({ length: 20 }, (_, index) => `  Scenario: s${index}\n    Given I am ${index}\n    Then I am still ${index}\n    And a step from a package`).join('\n')}`,
    'lib/data.json': '{ "limit": 20 }',
    'lib/state.js': `const data = require('./data.json'); exports.seen = []; exports.limit = data.limit; exports.dir = __dirname;`,
    'features/steps/steps.js': `
      require('plugin');
      const assert = require('node:assert');
      const { Given, Then, setWorldConstructor, World } = require('@cucumber/cucumber');
      const state = require('../../lib/state');
      class Own extends World { constructor(options) { super(options); this.seen = state.seen = []; } }
      setWorldConstructor(Own);
      Given('I am {int}', async function (own) { state.seen.push(own); await new Promise(resolve => setTimeout(resolve, Math.random() * 20)); });
      Then('I am still {int}', function (own) { assert.deepEqual([this.seen, state.seen, state.limit], [[own], [own], 20]); assert.match(state.dir, /lib$/); });`
  }, { concurrency: 10, ...cucumber });
  const { code, output, report } = await run(root);
  assert.equal(code, 0, output);
  assert.equal(report.totals.passed, 20);
});

test('lost processes, late data and reporters work with features', async t => {
  const root = project(t, {
    'setup.ts': `export default (config: any) => { process.env.READY = 'yes'; config.defer('features/late.feature', new Promise(resolve => setTimeout(resolve, 100))); };`,
    'reporter.ts': `import { appendFileSync } from 'node:fs';
      export default class { onBegin(_: any, suite: any) { appendFileSync('seen', suite.allTests().length + '\\n'); }
        onTestEnd(test: any, result: any) { appendFileSync('seen', [test.title, result.status, result.steps.map((step: any) => step.title)].join(' | ') + '\\n'); } }`,
    'features/a.feature': `Feature: A
  Scenario: crashes
    Given the process dies
  Scenario Outline: neighbour <n>
    Given it takes a moment
    Examples:
      | n |
      | 1 |
      | 2 |
      | 3 |`,
    'features/late.feature': `Feature: Late\n  Scenario: waited\n    Given it takes a moment`,
    'features/steps.ts': `${imports}
      import { setParallelCanAssign } from '@cucumber/cucumber';
      setParallelCanAssign(() => true);
      Before({ name: 'environment' }, () => assert.equal(process.env.READY, 'yes'));
      Given('the process dies', async () => { await sleep(50); process.kill(process.pid, 'SIGKILL'); });
      Given('it takes a moment', () => sleep(150));`
  }, { concurrency: 4, globalSetup: 'setup.ts', reporter: ['./reporter.ts'], ...cucumber });
  const { code, output, outcome, test: find } = await run(root);
  assert.equal(code, 1);
  assert.deepEqual(outcome, {
    'A › crashes': 'failed', 'A › neighbour 1': 'passed', 'A › neighbour 2': 'passed', 'A › neighbour 3': 'passed', 'Late › waited': 'passed'
  }, output);
  assert.match(find('crashes').attempts.at(-1).errors[0].message, /This test was running each time a process was lost/);
  const [count, ...ends] = readFileSync(join(root, 'seen'), 'utf8').trim().split('\n');
  assert.equal(count, '5');
  assert.ok(ends.includes('waited | passed | Before hook "environment",Given it takes a moment'), ends.join('\n'));
});

test('a failed BeforeAll hook fails scenarios, and a failed AfterAll hook the run', async t => {
  const files = hook => ({
    'features/a.feature': 'Feature: F\n  Scenario: s\n    Given nothing',
    'features/steps.ts': `${imports}\n${hook}(() => { throw new Error('no database'); });\nGiven('nothing', () => {});`
  });
  const [before, after, broken, unsaved] = await Promise.all([
    run(project(t, files('BeforeAll'), cucumber)),
    run(project(t, files('AfterAll'), cucumber)),
    run(project(t, { ...files('Before'), 'features/more.ts': `throw new Error('cannot load');` }, cucumber)),
    // The folder for attachments is a file.
    run(project(t, { ...files('Before'), 'features/more.ts': `${imports}\nAfter(function () { this.attach('text'); });`, out: '' }, { outputDir: 'out', ...cucumber }))
  ]);
  assert.deepEqual([before.code, before.outcome], [1, { 'F › s': 'failed' }], before.output);
  assert.match(before.output, /BeforeAll hook \(features\/steps\.ts:7:\d+\)\n\s+no database/);
  assert.deepEqual([after.code, after.outcome], [1, { 'F › s': 'passed' }], after.output);
  assert.match(after.output, /AfterAll hook \(features\/steps\.ts:7:\d+\)\n\s+no database/);
  assert.equal(broken.code, 1);
  assert.deepEqual([unsaved.code, unsaved.outcome], [1, { 'F › s': 'failed' }], unsaved.output);
  assert.match(broken.output, /The step definitions could not be loaded\n\s+cannot load[^]*features\/more\.ts:1/);
});

test('scenarios go to the slots that are ready, and all slots are cleaned up', async t => {
  const feature = `Feature: F\n${['a', 'b', 'c'].map(name => `  Scenario: ${name}\n    Given a step`).join('\n')}`;
  const start = (prepare, config = {}) => {
    const root = project(t, {
      'features/a.feature': feature,
      'features/steps.ts': `${imports}
        const slot = process.env.CUCUMBER_WORKER_ID;
        BeforeAll(async () => { ${prepare} log('ready ' + slot); });
        AfterAll(() => log('closed ' + slot));
        Given('a step', async () => { await sleep(20); log('step ' + slot); });`
    }, { concurrency: 2, ...config, ...cucumber });
    return run(root).then(result => ({ ...result, log: logOf(root) }));
  };
  const [late, unused, printed, stray] = await Promise.all([
    start(`console.log('prepares ' + slot); if (slot === '0') await sleep(700);`),
    start(`if (slot === '0') { await sleep(300); throw new Error('no browser'); }`),
    start(`console.log('prepares ' + slot); if (slot === '1') await sleep(700); throw new Error('no database');`),
    start(`setTimeout(() => { throw new Error('connection lost'); }, 20); await sleep(4000);`, { concurrency: 1 })
  ]);
  assert.equal(late.code, 0, late.output);
  assert.deepEqual(late.log, ['ready 1', 'step 1', 'step 1', 'step 1', 'closed 1', 'ready 0', 'closed 0']);
  assert.deepEqual([unused.code, unused.report.totals.passed], [1, 3], unused.output);
  assert.match(unused.output, /BeforeAll hook \(features\/steps\.ts:\d+:\d+\)\n\s+no browser/, 'nobody else would tell');
  assert.equal(printed.report.totals.failed, 3, printed.output);
  assert.match(printed.test('a').attempts[0].output, /^prepares \d\n$/, 'the output belongs to the first scenario');
  assert.match(printed.test('a').attempts[0].errors[0].message, /no database/);
  assert.equal(stray.report.totals.failed, 3, stray.output);
  assert.match(stray.test('a').attempts[0].errors[0].message, /BeforeAll hook .*\nconnection lost/);
  assert.ok(stray.report.stats.totalMs < 3000, 'the hook ends with its error');
});

test('files listed under `require` get what packages offer to `require`', async t => {
  const step = kind => `import { Given, Then } from '@cucumber/cucumber';
    import assert from 'node:assert';
    import dual, { build } from 'dual';
    import * as all from 'dual';
    import transpiled from 'transpiled';
    import callable from 'callable';
    import { onlyModule } from 'only-module';
    import { version } from 'callable/package.json';
    import compiled, { extra } from '../lib/compiled.cjs';
    import { started, folder } from '../lib/start';
    Then('packages are right', async () => {
      assert.deepEqual([${kind === 'require' ? 'compiled' : '(compiled as any).default'}, extra], ['own default', 1]);
      assert.deepEqual([build, all.build, (await import('dual')).build], ['${kind}', '${kind}', '${kind}']);
      assert.equal(dual.build, '${kind}');
      assert.equal(${kind === 'require' ? 'transpiled' : '(transpiled as any).default'}, 'the default');
      assert.equal(callable(), 'called');
      assert.equal(onlyModule, 1);
      assert.equal(version, '1.0.0');
      assert.deepEqual([started, folder], [false, '${kind === 'require' ? 'lib' : 'none'}']);
    });`;
  const files = kind => ({
    'node_modules/dual/package.json': '{ "exports": { "require": "./r.js", "import": "./i.mjs" } }',
    'node_modules/dual/r.js': `exports.build = 'require';`,
    'node_modules/dual/i.mjs': `export const build = 'import'; export default { build };`,
    'node_modules/transpiled/index.js': `Object.defineProperty(exports, '__esModule', { value: true }); exports.default = 'the default';`,
    'node_modules/callable/index.js': `module.exports = () => 'called';`,
    'node_modules/callable/package.json': '{ "version": "1.0.0" }',
    'node_modules/only-module/package.json': '{ "type": "module", "exports": { "import": "./index.js" } }',
    'node_modules/only-module/index.js': `export const onlyModule = await 1;`,
    'lib/compiled.cjs': `Object.defineProperty(exports, '__esModule', { value: true }); exports.default = 'own default'; exports.extra = 1;`,
    'lib/start.ts': `declare const require: any, module: any, __dirname: string;
      export const started = typeof require !== 'undefined' && require.main === module;
      export const folder = typeof __dirname === 'string' ? __dirname.split(/[\\\\/]/).pop() : 'none';`,
    'features/a.feature': 'Feature: F\n  Scenario: s\n    Then packages are right',
    'steps/a.ts': step(kind)
  });
  const [required, imported] = await Promise.all([
    run(project(t, files('require'), { cucumber: { require: ['steps/*.ts'] } })),
    run(project(t, { ...files('import'), 'steps/a.ts': step('import').replace("import { version } from 'callable/package.json';", "const version = '1.0.0';") }, { cucumber: { import: ['steps/*.ts'] } }))
  ]);
  assert.equal(required.code, 0, required.output);
  assert.equal(imported.code, 0, imported.output);
});

test('step files that cannot be loaded do not take scenarios with them', async t => {
  const steps = `${imports}\nGiven('nothing', () => {});`;
  const waiting = project(t, {
    'setup.ts': `export default (config: any) => { config.defer('features/late.feature', new Promise(resolve => setTimeout(resolve, 50))); };`,
    'teardown.ts': `import { writeFileSync } from 'node:fs'; writeFileSync('torn-down', '');`,
    'features/a.feature': 'Feature: A\n  Scenario: s\n    Given nothing',
    'features/late.feature': 'Feature: Late\n  Scenario: s\n    Given nothing',
    'features/steps.ts': steps,
    'features/broken.ts': `throw new Error('cannot load');`
  }, { globalSetup: 'setup.ts', globalTeardown: 'teardown.ts', ...cucumber });
  // Its first load only lists the steps. The second one is for the first scenario.
  const once = project(t, {
    'features/a.feature': 'Feature: F\n  Scenario: first\n    Given a step\n    Given nothing\n  Scenario: second\n    Given a step',
    'features/hooks.ts': `${imports}\nBefore(() => log('before')); After(({ result, willBeRetried }) => log('after ' + result!.status + ' ' + willBeRetried)); AfterAll(() => log('end of a slot'));`,
    'features/steps.ts': steps,
    'features/flaky.ts': `${imports}\nlog('load');\nif (readFileSync('log', 'utf8').match(/load/g)!.length === 2) throw new Error('no connection');\nGiven('a step', () => log('step'));`.replace('appendFileSync }', 'appendFileSync, readFileSync }')
  }, { concurrency: 1, retries: 1, ...cucumber });
  const [late, retried] = await Promise.all([waiting, once].map(root => run(root)));
  assert.equal(late.code, 1, late.output);
  assert.match(late.output, /The step definitions could not be loaded\n\s+cannot load[^]*features\/broken\.ts:1/);
  assert.ok(existsSync(join(waiting, 'torn-down')), 'the teardown runs');
  assert.deepEqual([retried.code, retried.outcome], [0, { 'F › first': 'flaky', 'F › second': 'passed' }], retried.output);
  assert.match(retried.test('first').attempts[0].errors[0].message, /^Given a step \(features\/a\.feature:3\)\nno connection/);
  assert.deepEqual(logOf(once), ['load', 'before', 'load', 'after FAILED true', 'end of a slot', 'before', 'load', 'step', 'after PASSED false', 'before', 'step', 'after PASSED false', 'end of a slot']);
});

test('folders stand for the files in them', async t => {
  const files = {
    'specs/a.feature': 'Feature: A\n  Scenario: a\n    Given one\n    Given two',
    'specs/deep/b.feature': 'Feature: B\n  Scenario: b\n    Given one',
    'specs/notes.txt': 'Feature: no',
    'packages/x/specs/c.feature': 'Feature: C\n  Scenario: c\n    Given two',
    'steps/one.ts': `import { Given } from '@cucumber/cucumber';\nGiven('one', () => {});`,
    'steps/more/two.js': `const { Given } = require('@cucumber/cucumber');\nGiven('two', () => {});`,
    'steps/data.json': '{}'
  };
  const names = async (cucumber, ...args) => {
    const { code, output, report } = await run(project(t, files, { cucumber }), args);
    assert.equal(code, 0, output);
    return report.tests.map(({ titles }) => titles.at(-1));
  };
  const [plain, slashes, wild, required, one] = await Promise.all([
    names({ paths: ['specs'], import: ['steps'] }), names({ paths: ['./specs/'], import: ['./steps/'] }),
    names({ paths: ['packages/*/specs', 'specs/deep'], import: ['ste*'] }), names({ paths: ['.'], require: ['steps'] }),
    names({ paths: ['specs/a.feature', 'specs'], import: ['steps'] }, 'specs/deep/b.feature')
  ]);
  assert.deepEqual([plain, slashes, wild, required.sort(), one], [['a', 'b'], ['a', 'b'], ['c', 'b'], ['a', 'b', 'c'], ['b']]);
});

test('steps with an unknown parameter type are left out', async t => {
  const root = project(t, {
    'features/a.feature': 'Feature: F\n  Scenario: works\n    Given nothing',
    'features/b.feature': 'Feature: F\n  Scenario: needs it\n    Given a round thing',
    'features/steps.ts': `${imports}\nGiven('nothing', () => {});\nGiven('a {shape} thing', () => {});`
  }, cucumber);
  const [free, needed] = [await run(root, ['a.feature']), await run(root)];
  assert.equal(free.code, 0, free.output);
  assert.match(free.output, /features\/steps\.ts: the step `a \{shape\} thing` is left out, because there is no parameter type `shape`/);
  assert.deepEqual([needed.code, needed.outcome], [1, { 'F › works': 'passed', 'F › needs it': 'failed' }], needed.output);
  assert.match(needed.test('needs it').attempts[0].errors[0].message, /This step has no definition/);
});

test('only features with selected scenarios wait for data', async t => {
  const feature = (name, tag) => `Feature: ${name}\n  ${tag}\n  Scenario: ${name}\n    Given nothing`;
  const root = project(t, {
    'setup.ts': `export default (config: any) => { config.defer('features/late/*.feature', new Promise(resolve => setTimeout(resolve, 50))); };`,
    ...Object.fromEntries(['a', 'b', 'c', 'd'].map((name, index) => [`features/late/${name}.feature`, feature(name, index ? '@no' : '@yes')])),
    'features/now.feature': feature('now', '@no'),
    'features/steps.ts': `${imports}\nGiven('nothing', () => {});`
  }, { globalSetup: 'setup.ts', cucumber: { tags: '@yes' } });
  const { code, outcome, output } = await run(root);
  assert.deepEqual([code, outcome], [0, { 'a › a': 'passed' }], output);
  assert.match(output, /Running 0 tests from 0 files, 8 at once on 1 process\. 1 more files wait for the global setup\./);
});
