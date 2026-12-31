import assert from 'node:assert/strict';
import { existsSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { backend, project, run } from './support.mjs';

// The benchmark has Playwright installed. Its browsers are a separate download.
const bench = fileURLToPath(new URL('../bench/', import.meta.url));
const { chromium } = createRequire(join(bench, 'package.json'))('@playwright/test');
const skip = existsSync(chromium.executablePath()) ? false : 'needs `playwright install chromium`';

test('tests can use a page of the Playwright in the project', { skip }, async t => {
  const url = await backend(t, (request, response) => {
    response.setHeader('content-type', 'text/html');
    response.end(`<h1>Hello ${request.headers.cookie ?? 'nobody'}</h1><p hidden>secret</p>`);
  });
  const root = project(t, {
    'package.json': '{ "type": "module" }',
    'a.spec.ts': `
      import { test, expect } from '@playwright/test';
      test('page', async ({ page }) => {
        await page.goto('/');
        await expect(page.locator('h1'), 'the title').toHaveText('Hello nobody');
        await expect(page.locator('p')).not.toBeVisible();
        await expect(page).toHaveURL(/127/);
        expect(await page.title()).toBe('');
      });
      test('browser and storage', async ({ browser, request }) => {
        await expect(await request.get('/')).toBeOK();
        const context = await browser.newContext({ storageState: { cookies: [{ name: 'who', value: 'me', url: '${url}' } as any], origins: [] } });
        const own = await context.newPage();
        await own.goto('${url}');
        await expect(own.locator('h1')).toHaveText('Hello who=me');
        await expect(await context.request.get('${url}')).toBeOK();
        await context.close();
      });
      test('fails', async ({ page }) => {
        await page.goto('/');
        await expect(page.locator('h1')).toHaveText('Bye');
      });
      test('waits longer', async ({ page }) => {
        await page.goto('/');
        await page.evaluate(() => { setTimeout(() => { document.querySelector('h1')!.textContent = 'Bye'; }, 600); });
        await expect.configure({ timeout: 3000 })(page.locator('h1')).toHaveText('Bye');
      });
      test('does not wait', async ({ page }) => {
        await page.goto('/');
        const startedAt = Date.now();
        await expect.configure({ timeout: 1 }).soft(page.locator('h1')).toHaveText('Bye');
        expect(Date.now() - startedAt).toBeLessThan(250);
      });`
  }, { alias: { '@playwright/test': '@openassert/spectrum' }, use: { baseURL: url }, expectTimeout: 300, concurrency: 2 });
  symlinkSync(join(bench, 'node_modules'), join(root, 'node_modules'));
  const { outcome, output, test: find } = await run(root);
  assert.deepEqual(outcome, { page: 'passed', 'browser and storage': 'passed', fails: 'failed', 'waits longer': 'passed', 'does not wait': 'failed' }, output);
  const [error] = find('fails').attempts[0].errors;
  assert.match(error.message, /toHaveText[^]*Bye/);
  assert.match(error.location, /^a\.spec\.ts:21:/);
  assert.equal(find('does not wait').attempts[0].errors.length, 1);
});

test('without Playwright, only tests that want a browser fail', async t => {
  const root = project(t, {
    'a.spec.ts': `import { test } from '@openassert/spectrum';\ntest('api', () => {});\n(test as any)('page', async ({ page }: any) => { page; });`
  });
  const { outcome, test: find } = await run(root);
  assert.deepEqual(outcome, { api: 'passed', page: 'failed' });
  assert.match(find('page').attempts[0].errors[0].message, /Browsers need @playwright\/test in the project/);
});
