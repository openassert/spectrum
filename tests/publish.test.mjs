import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { dryRun } from '../scripts/dry-run.mjs';

const packages = Array.from({ length: 6 }, (_, i) => ({
  manifest: { name: `package-${i}`, version: '0.0.1' },
  args: ['stage', 'publish', `package-${i}.tgz`]
}));
const ready = { status: 0, stderr: '' };
const published = {
  status: 1,
  stderr: 'npm error You cannot publish over the previously published versions: 0.0.1.\nnpm error A complete log of this run can be found in: npm.log\n'
};

beforeEach(t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(process.stderr, 'write', () => true);
});

test('a dry run checks every published package and never reports it as ready', t => {
  const run = t.mock.fn(() => published);
  dryRun(packages, run);
  assert.deepEqual(run.mock.calls.map(call => call.arguments.slice(0, 2)),
    packages.map(({ args }) => ['npm', [...args, '--dry-run']]));
  assert.match(console.log.mock.calls.at(-1).arguments[0], /6 packages are already published, nothing was uploaded/);
});

test('a new release still reports all packages ready', () => {
  dryRun(packages, () => ready);
  assert.match(console.log.mock.calls.at(-1).arguments[0], /6 packages are ready, nothing was uploaded/);
});

test('a partially published release fails after checking all packages', t => {
  const run = t.mock.fn(() => ready);
  run.mock.mockImplementationOnce(() => published);
  assert.throws(() => dryRun(packages, run), /Only 1 of 6/);
  assert.equal(run.mock.callCount(), 6);
});

test('a login warning on an existing version fails after checking the remaining packages', t => {
  const run = t.mock.fn(() => published);
  run.mock.mockImplementationOnce(() => ({
    status: 1, stderr: 'npm warn stage This command requires you to be logged in to npm (dry-run)\n' + published.stderr
  }));
  assert.throws(() => dryRun(packages, run), /authenticate for package-0/);
  assert.equal(run.mock.callCount(), 6);
});

test('other npm failures still stop the dry run', t => {
  const run = t.mock.fn(() => ({ status: 1, stderr: 'npm error code E403\n' }));
  assert.throws(() => dryRun(packages, run), /Dry run failed for package-0/);
  assert.equal(run.mock.callCount(), 1);
});
