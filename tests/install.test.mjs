// Installs the packed tarballs the way a user would, then type-checks and runs a spec.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { basename } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { project } from './support.mjs';

const packages = execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/package.mjs', import.meta.url))], { encoding: 'utf8' })
  .trim().split('\n');
const local = Object.fromEntries(packages.map(path => [
  basename(path).replace(/-\d[^-]*\.tgz$/, '').replace('openassert-', '@openassert/'), `file:${path}`
]));
const [platform] = Object.keys(local);

const spec = `
  import { test as base, expect, type APIRequestContext } from '@openassert/spectrum';
  const test = base.extend<{ api: APIRequestContext; user: string }, { pool: number }>({
    pool: [async ({}, use) => { await use(1); }, { scope: 'worker' }],
    user: ['someone', { option: true }],
    api: async ({ request, user }, use) => { const name: string = user; expect(name).toBe('someone'); await use(request); }
  });
  test('typed', { tag: '@smoke' }, async ({ api, pool }, info) => {
    const count: number = pool;
    expect(count, 'one pool').toBe(1);
    expect(typeof api.get).toBe('function');
    expect(info.title).toBe('typed');
    // @ts-expect-error fixtures are typed
    expect(pool.missing).toBeUndefined();
  });`;

for (const [manager, install] of Object.entries({
  npm: ['install', '--no-audit', '--no-fund'],
  pnpm: ['install', '--prefer-offline', '--no-frozen-lockfile']
})) {
  test(`a project that installs with ${manager} can type-check and run specs`, t => {
    const root = project(t, {
      // Overrides keep the platform package local too, as it is not in a registry.
      'package.json': JSON.stringify({
        name: 'consumer', private: true, type: 'module', scripts: { test: 'spectrum', types: 'tsc' },
        devDependencies: { '@openassert/spectrum': local['@openassert/spectrum'], typescript: '^6.0.2', '@types/node': '^26.6.12' },
        overrides: { [platform]: local[platform] }
      }),
      'pnpm-workspace.yaml': `overrides:\n  '${platform}': '${local[platform]}'\n`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'esnext', moduleResolution: 'bundler', target: 'es2024', strict: true, noEmit: true, types: ['node'] },
        include: ['*.ts']
      }),
      'a.spec.ts': spec
    });
    const execute = (...args) => {
      const { status, stdout, stderr, error } = spawnSync(manager, args, {
        cwd: root, encoding: 'utf8', timeout: 50_000, shell: process.platform === 'win32', env: { ...process.env, CI: '1', NO_COLOR: '1' }
      });
      assert.equal(status, 0, `${manager} ${args.join(' ')}\n${error ?? ''}${stdout}${stderr}`);
      return stdout;
    };
    execute(...install);
    execute('run', 'types');
    assert.match(execute('run', 'test'), /1 passed/);
  });
}
