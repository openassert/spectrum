import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { project, run } from './support.mjs';

const spec = `import { test } from '@openassert/spectrum';
test('top', () => {});
test.describe('outer @tag', () => {
  test('first', () => {});
  for (const n of [1, 2]) {
    test(\`loop \${n}\`, () => {});
  }
  test.describe('inner', () => {
    test('deep',
      { tag: '@x' }, () => {});
  });
  test('last', () => {}); test('same line', () => {});
});
const make = (name: string) => test(name, () => {});
make('made one');
make('made two');
`;
const titles = ({ report }) => report.tests.map(test => test.titles.at(-1));

test('files and lines select the same tests as in Playwright', async t => {
  const files = { 'tests/a.spec.ts': spec, 'more/tests/a.spec.ts': spec, 'tests/b.spec.ts': spec.replace('top', 'other') };
  const outer = ['first', 'loop 1', 'loop 2', 'deep', 'last', 'same line'];
  const all = ['top', ...outer, 'made one', 'made two'];
  const cases = {
    'tests/a.spec.ts:2': ['top'],
    'tests/a.spec.ts:3': outer,
    'tests/a.spec.ts:6': ['loop 1', 'loop 2'],
    'tests/a.spec.ts:8': ['deep'],
    'tests/a.spec.ts:12': ['last', 'same line'],
    'tests/a.spec.ts:12:27': ['same line'],
    'tests/a.spec.ts:12:3': ['last'],
    'tests/a.spec.ts:14': ['made one', 'made two'],
    'tests/a.spec.ts:9 tests/a.spec.ts:4': ['first', 'deep'],
    'tests/a.spec.ts:2 tests/a.spec.ts': all,
    'tests/a.spec.ts:999 tests/b.spec.ts:2': ['other'],
    'tests/a.spec.ts:3 --grep @x': ['deep'],
    './tests/a.spec.ts': all,
    'ROOT/tests/a.spec.ts:2': ['top'],
    // A part of a path still stands for all files that have it.
    'a.spec:2': ['top', 'top']
  };
  await Promise.all(Object.entries(cases).map(async ([filters, expected]) => {
    const root = project(t, files);
    const result = await run(root, ['--list', ...filters.replace('ROOT', root).split(' ')]);
    assert.equal(result.code, 0, result.output);
    assert.deepEqual(titles(result), expected, filters);
  }));
  const root = project(t, files);
  const none = await run(root, ['tests/a.spec.ts:10']);
  assert.equal(none.code, 1);
  assert.match(none.output, /No tests matched/);
  assert.equal((await run(root, ['tests/a.spec.ts:10', '--list'])).code, 1);
  assert.equal((await run(root, ['tests/a.spec.ts:10', '--pass-with-no-tests'])).code, 0);
});

test('a line also selects tests of files that wait for data', async t => {
  const root = project(t, {
    'setup.ts': `import type { GlobalConfig } from '@openassert/spectrum';
      export default (config: GlobalConfig) => {
        process.env.FILES = config.files.map(file => file.split(/[\\\\/]/).pop()).join();
        config.defer('late.spec.ts', new Promise(resolve => setTimeout(resolve, 100)));
      };`,
    'late.spec.ts': spec,
    'other.spec.ts': spec,
    'files.spec.ts': `import { test, expect } from '@openassert/spectrum';\ntest('files', () => expect(process.env.FILES).toBe('files.spec.ts,late.spec.ts'));`
  }, { globalSetup: 'setup.ts' });
  const result = await run(root, ['late.spec.ts:9', 'files.spec.ts']);
  assert.equal(result.code, 0, result.output);
  assert.deepEqual(titles(result).sort(), ['deep', 'files']);
});

test('shards share all tests and keep groups together', async t => {
  const grouped = `import { test } from '@openassert/spectrum';
    test.describe('group', () => { test.beforeAll(() => {}); test('g1', () => {}); test('g2', () => {}); test('g3', () => {}); });
    test('alone 1', () => {}); test('alone 2', () => {});`;
  const files = { 'a.spec.ts': grouped, 'b.spec.ts': grouped, 'c.spec.ts': grouped };
  const names = async part => {
    const { report, code, output } = await run(project(t, files), ['--shard', part]);
    assert.equal(code, 0, output);
    return report.tests.map(({ file, titles: [...path] }) => `${file} ${path.join(' ')}`);
  };
  const [first, second] = await Promise.all(['1/2', '2/2'].map(names));
  assert.equal(new Set([...first, ...second]).size, 15);
  assert.equal(first.length + second.length, 15);
  assert.ok(Math.min(first.length, second.length) >= 6, 'parts are about even');
  for (const file of ['a', 'b', 'c']) {
    assert.ok([0, 3].includes(first.filter(name => name.startsWith(`${file}.spec.ts group`)).length), 'a group stays in one part');
  }
  const wrong = await run(project(t, files), ['--shard', '3/2']);
  assert.equal(wrong.code, 2);
  assert.match(wrong.output, /expected something like 2\/3/);
});

test('`.only` can be forbidden', async t => {
  const root = project(t, { 'a.spec.ts': `import { test } from '@openassert/spectrum';\ntest('a', () => {});\ntest.only('b', () => {});` });
  const allowed = await run(root);
  assert.deepEqual([allowed.code, allowed.outcome], [0, { b: 'passed' }]);
  const { code, output } = await run(root, ['--forbid-only']);
  assert.equal(code, 2);
  assert.match(output, /a\.spec\.ts:3: `\.only` is not allowed: b/);
});

test('what tests print can always be shown', async t => {
  const files = { 'a.spec.ts': `import { test } from '@openassert/spectrum';\ntest('talks', () => { console.log('hello from a test'); });\ntest('silent', () => {});` };
  const [quiet, shown] = await Promise.all([[], ['--print-output', '--quiet']].map(args => run(project(t, files), args)));
  assert.doesNotMatch(quiet.output, /hello from a test/);
  assert.match(shown.output, /Output of a\.spec\.ts › talks:\n {2}hello from a test/);
  assert.doesNotMatch(shown.output, /silent/);
});

test('scenarios can be named by lines and shared by shards', async t => {
  const files = {
    'steps.ts': `import { Given } from '@cucumber/cucumber'; Given('it works', () => {});`,
    'features/a.feature': `Feature: F
  Scenario: one
    Given it works
  Scenario Outline: many
    Given it works
    Examples:
      | n |
      | 1 |
      | 2 |
  Scenario: last
    Given it works`
  };
  const lines = async (...filters) => {
    const { code, output, report } = await run(project(t, files, { cucumber: { import: ['steps.ts'] } }), ['--list', ...filters]);
    assert.equal(code, 0, output);
    return report.tests.map(({ line }) => line);
  };
  const [a, b, c, d, e] = await Promise.all([
    lines('features/a.feature:2:9'), lines('features/a.feature:4'),
    // As in Cucumber, lines win over the same path without.
    lines('features/a.feature', 'features/a.feature:10'),
    lines('--shard', '1/3'), lines('--shard', '2/3')
  ]);
  assert.deepEqual([a, b, c, d, e], [[2, 9], [8, 9], [10], [2, 10], [8]]);
});

test('tests that a helper declares belong to the line that calls it', async t => {
  const files = {
    'helper.ts': `import { test } from '@openassert/spectrum';
export const share = (name: string) => {
  test('shared ' + name, () => {});
  test.describe('group ' + name, () => { test('inner ' + name, () => {}); });
};
export const only = () => test.only('alone', () => {});`,
    'a.spec.ts': `import { test } from '@openassert/spectrum'; import { share } from './helper';
test('two', () => {});
test('three', () => {});
share('a');
test.describe('here', () => {
  share('b');
});
share('c'); share('d');`,
    'only.spec.ts': `import { only } from './helper';\nonly();`,
    'reporter.ts': `import { writeFileSync } from 'node:fs';
      export default class { onBegin(_: any, suite: any) { writeFileSync('places', suite.allTests().map((test: any) => [test.title, test.location, test.parent.location].map(each => JSON.stringify(each)?.replaceAll(import.meta.dirname, '')).join(' ')).join('\\n')); } }`
  };
  const select = async (...filters) => {
    const { code, output, report } = await run(project(t, files), ['--list', ...filters]);
    assert.equal(code, 0, output);
    return titles({ report });
  };
  const [three, four, five, six, eight, column] = await Promise.all(['a.spec.ts:3', 'a.spec.ts:4', 'a.spec.ts:5', 'a.spec.ts:6', 'a.spec.ts:8', 'a.spec.ts:8:13'].map(filter => select(filter)));
  assert.deepEqual([three, four, five, six], [['three'], ['shared a', 'inner a'], ['shared b', 'inner b'], ['shared b', 'inner b']]);
  assert.deepEqual([eight, column], [['shared c', 'inner c', 'shared d', 'inner d'], ['shared d', 'inner d']]);

  const forbidden = await run(project(t, files), ['only.spec.ts', '--forbid-only']);
  assert.match(forbidden.output, /helper\.ts:6: `\.only` is not allowed: alone/);
  const root = project(t, files, { reporter: ['./reporter.ts'] });
  assert.equal((await run(root, ['a.spec.ts:3', 'a.spec.ts:4'])).code, 0);
  assert.deepEqual(readFileSync(join(root, 'places'), 'utf8').split('\n'), [
    '"three" {"file":"/a.spec.ts","line":3,"column":1} {"file":"/a.spec.ts","line":0,"column":0}',
    '"shared a" {"file":"/helper.ts","line":3,"column":3} {"file":"/a.spec.ts","line":0,"column":0}',
    '"inner a" {"file":"/helper.ts","line":4,"column":42} {"file":"/helper.ts","line":4,"column":8}'
  ]);
});

test('folders may have brackets in their names', async t => {
  const files = {
    'app/(group)/[id]/a.spec.ts': `import { test, expect } from '@openassert/spectrum';
import { handlers } from './routes (old)/handlers';
test('one', () => {});
test('two', () => { expect(1).toBe(2); });
test('three', () => { handlers['/api (v1)'](); });`,
    'app/(group)/[id]/routes (old)/handlers.ts': `export const handlers: Record<string, () => void> = {\n  '/api (v1)': () => { throw new Error('from a handler'); }\n};`
  };
  const root = project(t, files);
  const { outcome, output, test: find } = await run(root);
  assert.deepEqual(outcome, { one: 'passed', two: 'failed', three: 'failed' }, output);
  assert.match(find('two').attempts[0].errors[0].location, /^app\/\(group\)\/\[id\]\/a\.spec\.ts:4:31$/);
  assert.match(find('three').attempts[0].errors[0].location, /^app\/\(group\)\/\[id\]\/routes \(old\)\/handlers\.ts:2:30\n {4}at app\/\(group\)\/\[id\]\/a\.spec\.ts:5:/);
  assert.match(output, /> +4 \| test\('two'/);
  assert.deepEqual((await run(root, ['app/(group)/[id]/a.spec.ts:3'])).outcome, { one: 'passed' });
});
