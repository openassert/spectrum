// What a server, a redirect, another user or an unrelated package must not be able to do.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import { backend, project, readBody, run } from './support.mjs';

const head = `import { test, expect, request as api } from '@openassert/spectrum';\n`;
const repository = fileURLToPath(new URL('..', import.meta.url));
const echo = async (request, response) => response.end(JSON.stringify({ body: await readBody(request), headers: request.headers }));

test('a redirect to another origin carries no custom headers', async t => {
  const other = await backend(t, echo);
  const url = await backend(t, (request, response) => {
    if (request.url === '/same') {
      response.writeHead(307, { location: '/echo' }).end();
    } else if (request.url === '/other') {
      response.writeHead(307, { location: `${other}/echo` }).end();
    } else {
      void echo(request, response);
    }
  });
  const root = project(t, {
    'a.spec.ts': `${head}
      const options = { data: { a: 1 }, headers: { 'X-Own-Token': 'own', authorization: 'Bearer x', accept: 'application/json' } };
      test('same origin', async ({ request }) => {
        const { headers } = await (await request.post('/same', options)).json();
        expect(headers).toMatchObject({ 'x-api-key': 'key', 'x-own-token': 'own', authorization: 'Bearer x' });
      });
      test('other origin', async ({ request }) => {
        const { headers, body } = await (await request.post('/other', options)).json();
        expect(['x-api-key', 'x-own-token', 'authorization'].filter(name => name in headers)).toEqual([]);
        expect(headers).toMatchObject({ accept: 'application/json', 'content-type': 'application/json', host: '${new URL(other).host}' });
        expect(body).toBe('{"a":1}');
      });`
  }, { use: { baseURL: url, extraHTTPHeaders: { 'X-Api-Key': 'key' } } });
  const { code, output } = await run(root);
  assert.equal(code, 0, output);
});

test('cookies cannot be set for top-level names and parts of addresses', async t => {
  const url = await backend(t, (request, response) => {
    const domain = new URL(request.url, 'http://x').searchParams.get('domain');
    if (domain) {
      response.setHeader('set-cookie', `s=1; Domain=${domain}`);
    }
    void echo(request, response);
  });
  const { port } = new URL(url);
  const root = project(t, {
    'a.spec.ts': `${head}
      import dns from 'node:dns';
      // Not every system resolves subdomains of localhost.
      dns.lookup = ((_: string, options: any, done: any) => (
        options.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4)
      )) as any;
      const at = (host: string, path = '/') => 'http://' + host + ':${port}' + path;
      const cookie = async (domain: string, from: string, to: string) => {
        const context = await api.newContext();
        await context.get(at(from, '/?domain=' + domain));
        return (await (await context.get(at(to))).json()).headers.cookie;
      };
      test('single label', async () => { expect(await cookie('localhost', 'a.localhost', 'b.localhost')).toBeUndefined(); });
      test('trailing dot', async () => { expect(await cookie('localhost.', 'a.localhost', 'b.localhost')).toBeUndefined(); });
      test('part of an address', async () => { expect(await cookie('0.0.1', '127.0.0.1', '127.0.0.1')).toBeUndefined(); });
      test('the host itself', async () => {
        expect(await cookie('localhost', 'localhost', 'localhost')).toBe('s=1');
        expect(await cookie('localhost', 'localhost', 'a.localhost')).toBeUndefined();
        expect(await cookie('127.0.0.1', '127.0.0.1', '127.0.0.1')).toBe('s=1');
      });
      test('subdomains of one site', async () => { expect(await cookie('site.localhost', 'a.site.localhost', 'b.site.localhost')).toBe('s=1'); });`
  });
  const { code, output } = await run(root);
  assert.equal(code, 0, output);
});

test('odd content encodings do not make a request hang', async t => {
  const url = await backend(t, (request, response) => {
    response.writeHead(200, { 'content-encoding': request.url.slice(1) }).end('plain');
  });
  const root = project(t, {
    'a.spec.ts': `${head}
      for (const name of ['constructor', '__proto__', 'toString', 'unknown']) {
        test(name, async ({ request }) => { expect(await (await request.get('${url}/' + name)).text()).toBe('plain'); });
      }`
  }, { timeout: 3000 });
  const { code, output } = await run(root);
  assert.equal(code, 0, output);
});

test('responses are limited in size, also once decompressed', async t => {
  const url = await backend(t, (request, response) => {
    const body = Buffer.alloc(Number(request.url.split('/')[2]));
    const zipped = request.url.startsWith('/gzip');
    response.writeHead(200, zipped ? { 'content-encoding': 'gzip' } : {}).end(zipped ? gzipSync(body) : body);
  });
  const root = project(t, {
    'a.spec.ts': `${head}
      for (const kind of ['plain', 'gzip']) {
        test(kind, async ({ request }) => {
          const size = async (bytes: number, options = {}) => (await (await request.get('${url}/' + kind + '/' + bytes, options)).body()).length;
          expect(await size(1000)).toBe(1000);
          await expect(size(200_000)).rejects.toThrow('larger than 1000 bytes');
          expect(await size(200_000, { maxResponseSize: 0 })).toBe(200_000);
          expect(await size(200_000, { maxResponseSize: Infinity })).toBe(200_000);
          const context = await api.newContext({ maxResponseSize: 10 });
          await expect(context.get('${url}/' + kind + '/11')).rejects.toThrow('larger than 10 bytes');
        });
      }`
  }, { maxResponseSize: 1000 });
  const { code, output } = await run(root);
  assert.equal(code, 0, output);
});

test('a test that turns off TLS verification does not turn it off for others', async t => {
  const root = project(t, {
    'a.spec.ts': `${head}
      const url = process.env.TEST_URL!;
      const state = (process as any).marks ??= { opened: false, checked: false };
      test('trusts anything', async ({ request }) => {
        process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
        await expect(await request.get(url)).toBeOK();
        state.opened = true;
        await expect.poll(() => state.checked).toBe(true);
      });
      test('verifies', async ({ request }) => {
        await expect.poll(() => state.opened).toBe(true);
        try {
          await expect(request.get(url)).rejects.toThrow(/self-signed/);
          await expect(await request.get(url, { ignoreHTTPSErrors: true })).toBeOK();
        } finally {
          state.checked = true;
        }
      });`
  });
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost',
    '-keyout', join(root, 'key.pem'), '-out', join(root, 'cert.pem')], { stdio: 'ignore' });
  const server = https.createServer({ key: readFileSync(join(root, 'key.pem')), cert: readFileSync(join(root, 'cert.pem')) }, (_, response) => response.end('ok'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { code, output } = await run(root, [], { env: { TEST_URL: `https://127.0.0.1:${server.address().port}/`, NODE_TLS_REJECT_UNAUTHORIZED: undefined } });
  assert.equal(code, 0, output);
});

test('failures show no query and print no control sequences or commands', async t => {
  const url = await backend(t, (_, response) => response.writeHead(500).end('\x1b]0;title\x07\x1b[2Jbroken\n::error::injected'));
  const root = project(t, {
    'a.spec.ts': `${head}
      test('fails', async ({ request }) => {
        const response = await request.get('${url}/path?token=hidden');
        console.log(await response.text());
        await expect(response).toBeOK();
      });`
  });
  const { code, output, test: find } = await run(root, [], { env: { GITHUB_ACTIONS: 'true' } });
  assert.equal(code, 1);
  const [{ message }] = find('fails').attempts[0].errors;
  assert.ok(message.startsWith(`Expected ${url}/path?… to answer`), message);
  assert.ok(!output.includes('hidden'), output);
  assert.equal(output.match(/broken/g).length, 2, 'once in the message and once in the output of the test');
  assert.doesNotMatch(output, /[\x00-\x08\x0b-\x1f\x7f]|^\s*::/m);
});

test('compiled code is cached in the project, not in a folder that users share', async t => {
  const root = project(t, { 'a.spec.ts': `${head}test('passes', () => {});`, 'temporary/.keep': '' });
  const temporary = join(root, 'temporary');
  const { code, output } = await run(root, [], { env: { TMPDIR: temporary, TMP: temporary, TEMP: temporary, NODE_COMPILE_CACHE: undefined } });
  assert.equal(code, 0, output);
  assert.deepEqual(readdirSync(temporary), ['.keep']);
  assert.ok(existsSync(join(root, '.spectrum/compile-cache')));
});

test('an installation does not run the binary of an unrelated package', { skip: process.platform === 'win32' }, t => {
  const root = project(t, {});
  const installed = join(root, 'node_modules/@openassert/spectrum');
  mkdirSync(installed, { recursive: true });
  for (const name of ['bin', 'package.json']) {
    cpSync(join(repository, 'packages/spectrum', name), join(installed, name), { recursive: true });
  }
  const unrelated = join(root, 'node_modules/target/release/spectrum');
  mkdirSync(join(unrelated, '..'), { recursive: true });
  writeFileSync(unrelated, '#!/bin/sh\necho unrelated\n');
  chmodSync(unrelated, 0o755);
  const env = { ...process.env };
  delete env.SPECTRUM_BINARY;
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(installed, 'bin/spectrum.js')], { cwd: root, env, encoding: 'utf8' });
  assert.equal(status, 2, stdout + stderr);
  assert.match(stderr, /spectrum has no binary for/);
});

test('a release binary does not look for code where it was built', t => {
  const root = project(t, { 'a.spec.ts': `${head}test('passes', () => {});` });
  const env = { ...process.env };
  delete env.SPECTRUM_RUNTIME;
  const binary = join(repository, 'target/release', process.platform === 'win32' ? 'spectrum.exe' : 'spectrum');
  const { status, stdout, stderr } = spawnSync(binary, ['--root', root], { env, encoding: 'utf8' });
  assert.equal(status, 2, stdout + stderr);
  assert.match(stderr, /Cannot find the @openassert\/spectrum package/);
});
