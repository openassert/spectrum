// Installs the packages from a registry the way a user would, then type-checks and runs a spec.
// SPECTRUM_PACKAGES names a folder with finished tarballs. Without it, the local build is packed.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { registry } from './registry.mjs';
import { project } from './support.mjs';

if (!process.env.SPECTRUM_PACKAGES) {
  execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/package.mjs', import.meta.url))]);
}
const tarballs = resolve(process.env.SPECTRUM_PACKAGES ?? fileURLToPath(new URL('../npm', import.meta.url)));

// Both managers keep packages by name and version, and these change without a new version.
const cache = mkdtempSync(join(tmpdir(), 'spectrum-cache-'));
after(() => rmSync(cache, { recursive: true, force: true, maxRetries: 5 }));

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

const steps = `
  import { Before, DataTable, defineParameterType, Given, setWorldConstructor, Status, World, type IWorldOptions } from '@openassert/spectrum/cucumber';
  class Shop extends World<{ region: string }> { pieces = 0; constructor(options: IWorldOptions) { super(options); } }
  setWorldConstructor(Shop);
  defineParameterType({ name: 'flag', regexp: /on|off/, transformer: text => text === 'on' });
  Before({ tags: '@shop' }, function (this: Shop, { pickle, result }) { const region: string = this.parameters.region; this.log(region + pickle.name); return result?.status === Status.FAILED; });
  Given('{int} pieces', async function (this: Shop, count: number, table: DataTable) { this.pieces += count + table.hashes().length; });
  // @ts-expect-error a step needs a function
  Given('nothing');`;

for (const [manager, install] of Object.entries({
  npm: ['install', '--no-audit', '--no-fund', `--cache=${join(cache, 'npm')}`],
  pnpm: ['install', '--no-frozen-lockfile', `--store-dir=${join(cache, 'pnpm')}`, `--cache-dir=${join(cache, 'pnpm-cache')}`]
})) {
  test(`a project that installs with ${manager} can type-check and run specs`, async t => {
    const { address, versions } = await registry(t, tarballs);
    const root = project(t, {
      '.npmrc': `@openassert:registry=${address}\n`,
      'package.json': JSON.stringify({
        name: 'consumer', private: true, type: 'module', scripts: { test: 'spectrum', types: 'tsc' },
        devDependencies: { '@openassert/spectrum': versions['@openassert/spectrum'], typescript: '^6.0.2', '@types/node': '^26.6.12' }
      }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'esnext', moduleResolution: 'bundler', target: 'es2024', strict: true, noEmit: true, types: ['node'] },
        include: ['*.ts']
      }),
      'a.spec.ts': spec,
      'steps.ts': steps
    });
    // Not the synchronous variant, because the registry has to answer meanwhile.
    const execute = (...args) => new Promise((done, fail) => {
      execFile(manager, args, {
        cwd: root, encoding: 'utf8', timeout: 100_000, shell: process.platform === 'win32', env: { ...process.env, CI: '1', NO_COLOR: '1' }
      }, (error, stdout, stderr) => (
        error ? fail(new Error(`${manager} ${args.join(' ')}\n${error.message}\n${stdout}${stderr}`)) : done(stdout)
      ));
    });
    await execute(...install);
    await execute('run', 'types');
    assert.match(await execute('run', 'test'), /1 passed/);
  });
}
