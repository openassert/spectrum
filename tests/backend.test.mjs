import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';

import { backend, lineOf, project, readBody, run } from './support.mjs';

test('the HTTP client covers what API tests send and read', async t => {
  let visits = 0;
  const url = await backend(t, async (request, response) => {
    const { pathname, search } = new URL(request.url, 'http://x');
    if (pathname === '/login') {
      response.writeHead(302, { location: '/me', 'set-cookie': ['session=abc; Path=/; HttpOnly', 'other=1; Path=/admin'] }).end();
    } else if (pathname === '/gzip') {
      response.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync('{"zipped":true}'));
    } else if (pathname === '/drop') {
      visits += 1;
      request.socket.destroy();
    } else {
      const body = await readBody(request);
      response.writeHead(pathname === '/missing' ? 404 : 200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ method: request.method, pathname, search, body, headers: request.headers }));
    }
  });
  const root = project(t, {
    'a.spec.ts': `
      import { test, expect, request as api } from '@openassert/spectrum';
      test('json, params and headers', async ({ request }) => {
        const response = await request.post('/echo?a=1', { data: { x: [1] }, params: { b: 'two words', c: 3 }, headers: { 'X-Own': 'yes' } });
        await expect(response).toBeOK();
        const echo = await response.json();
        expect(echo).toMatchObject({ method: 'POST', search: '?a=1&b=two+words&c=3', body: '{"x":[1]}' });
        expect(echo.headers).toMatchObject({ 'content-type': 'application/json', 'x-own': 'yes', 'x-all': 'set' });
        expect(response.headers()['content-type']).toBe('application/json');
      });
      test('form and multipart', async ({ request }) => {
        const form = await (await request.put('/echo', { form: { a: 'b c', n: 1 } })).json();
        expect(form.body).toBe('a=b+c&n=1');
        const parts = await (await request.post('/echo', { multipart: { field: 'v', file: { name: 'f.txt', mimeType: 'text/plain', buffer: Buffer.from('content') } } })).json();
        expect(parts.headers['content-type']).toContain('multipart/form-data; boundary=');
        expect(parts.body).toContain('filename="f.txt"');
        expect(parts.body).toContain('content');
      });
      test('redirects and cookies', async ({ request }) => {
        const followed = await request.post('/login', { data: {} });
        expect(followed.url()).toBe('${url}/me');
        expect(await followed.json()).toMatchObject({ method: 'GET', headers: { cookie: 'session=abc' } });
        const other = await api.newContext({ baseURL: '${url}' });
        const raw = await other.get('/login', { maxRedirects: 0 });
        expect(raw.status()).toBe(302);
        expect(raw.headersArray().filter(({ name }) => name === 'set-cookie')).toHaveLength(2);
        expect((await (await other.get('/me')).json()).headers.cookie).toBe('session=abc');
      });
      test('encodings and statuses', async ({ request }) => {
        expect(await (await request.get('/gzip')).json()).toEqual({ zipped: true });
        const missing = await request.get('/missing');
        expect([missing.status(), missing.ok()]).toEqual([404, false]);
        await expect(missing).not.toBeOK();
        await expect(request.get('/missing', { failOnStatusCode: true })).rejects.toThrow('404 Not Found');
      });
      test('network errors name the request and the line', async ({ request }) => { await request.get('/drop'); });
      test('not ok', async ({ request }) => { await expect(await request.get('/missing')).toBeOK(); });`
  }, { use: { baseURL: url, extraHTTPHeaders: { 'x-all': 'set' } } });
  const { report, outcome, test: find, output } = await run(root);
  assert.equal(report.totals.passed, 4, output);
  assert.equal(outcome['not ok'], 'failed');
  const [error] = find('network errors name the request and the line').attempts[0].errors;
  assert.match(error.message, /GET http.*\/drop failed: socket hang up/);
  assert.match(error.location, new RegExp(`^a\\.spec\\.ts:${lineOf(root, 'network errors')}:`));
  assert.equal(visits, 1, 'a request that may have been processed is not sent twice');
});

function meter() {
  const state = { active: 0, peak: 0 };
  return {
    state,
    hold: (ms, done) => {
      state.active += 1;
      state.peak = Math.max(state.peak, state.active);
      setTimeout(() => {
        state.active -= 1;
        done();
      }, ms);
    }
  };
}

test('limits cap matching tests only', async t => {
  const users = meter();
  const others = meter();
  const url = await backend(t, (request, response) => (request.url === '/user' ? users : others).hold(40, () => response.end('{}')));
  const root = project(t, {
    'a.spec.ts': `
      import { test } from '@openassert/spectrum';
      for (let i = 0; i < 20; i += 1) test('user ' + i, { tag: '@users' }, async ({ request }) => { await request.get('${url}/user'); });
      for (let i = 0; i < 60; i += 1) test('other ' + i, async ({ request }) => { await request.get('${url}/other'); });`
  }, { concurrency: 20, processes: 2, limits: [{ grep: '@users', max: 3 }] });
  const { code, output } = await run(root);
  assert.equal(code, 0, output);
  assert.equal(users.state.peak, 3);
  assert.ok(others.state.peak >= 15, `others ran ${others.state.peak} at once`);
});

test('exclusive tests run in a process of their own, one at a time', async t => {
  const root = project(t, {
    'a.spec.ts': `
      import { test, expect } from '@openassert/spectrum';
      const state = (process as any).marks ??= { running: 0, other: 0 };
      for (let i = 0; i < 3; i += 1) test('heavy ' + i, { tag: '@cpu' }, async () => {
        expect(++state.running).toBe(1); await new Promise(r => setTimeout(r, 30)); state.running -= 1; expect(state.other).toBe(0);
      });
      for (let i = 0; i < 10; i += 1) test('light ' + i, () => { state.other += 1; });`
  }, { exclusive: '@cpu' });
  const { code, output } = await run(root);
  assert.equal(code, 0, output);
});

test('concurrency drops while the backend is overloaded', async t => {
  let active = 0;
  let rejected = 0;
  const capacity = 20;
  const url = await backend(t, (request, response) => {
    active += 1;
    const over = active > capacity;
    rejected += Number(over);
    setTimeout(() => {
      active -= 1;
      response.writeHead(over ? 503 : 200).end('{}');
    }, 40);
  });
  const spec = `
    import { test, expect } from '@openassert/spectrum';
    for (let i = 0; i < 400; i += 1) test('t' + i, async ({ request }) => { for (let k = 0; k < 5; k += 1) await request.get('${url}/'); });`;
  const adaptive = await run(project(t, { 'a.spec.ts': spec }, { concurrency: 60, processes: 2 }));
  const withBackoff = rejected;
  rejected = 0;
  const fixed = await run(project(t, { 'a.spec.ts': spec }, { concurrency: 60, processes: 2, backoff: { enabled: false } }));
  assert.ok(adaptive.report.stats.backoffs >= 1, adaptive.output);
  assert.ok(adaptive.report.stats.lowestConcurrency < 60);
  assert.equal(fixed.report.stats.backoffs, 0);
  assert.ok(withBackoff < rejected * 0.8, `${withBackoff} rejected with backoff, ${rejected} without`);
});

test('contexts can hand over their cookies', async t => {
  const url = await backend(t, (request, response) => {
    response.setHeader('set-cookie', ['a=1; Path=/', 'b=2; Path=/; HttpOnly; SameSite=Strict; Max-Age=60']);
    response.end(JSON.stringify({ cookie: request.headers.cookie ?? '' }));
  });
  const { hostname } = new URL(url);
  const root = project(t, {
    'a.spec.ts': `
      import { test, expect, request as api } from '@openassert/spectrum';
      const state = { cookies: [{ name: 'own', value: 'x', domain: '${hostname}', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' as const }], origins: [{ origin: 'https://a.test', localStorage: [{ name: 'k', value: 'v' }] }] };
      test('saves and restores', async ({ request }, info) => {
        await request.get('/');
        const saved = await request.storageState({ path: info.outputPath('state.json') });
        expect(saved.cookies).toEqual([
          { name: 'a', value: '1', domain: '${hostname}', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' },
          { name: 'b', value: '2', domain: '${hostname}', path: '/', expires: expect.any(Number), httpOnly: true, secure: false, sameSite: 'Strict' }
        ]);
        expect(saved.cookies[1].expires).toBeGreaterThan(Date.now() / 1000);
        for (const storageState of [saved, info.outputPath('state.json')]) {
          const other = await api.newContext({ baseURL: '${url}', storageState });
          expect((await (await other.get('/')).json()).cookie).toBe('a=1; b=2');
        }
      });
      test.describe('option', () => {
        test.use({ storageState: state });
        test('applies to the request fixture', async ({ request }) => {
          expect((await (await request.get('/')).json()).cookie).toBe('own=x');
          expect((await request.storageState()).origins).toEqual(state.origins);
        });
      });`
  }, { use: { baseURL: url } });
  const { code, output } = await run(root);
  assert.equal(code, 0, output);
});
