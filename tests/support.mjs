// Runs the real command on throwaway projects.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const command = fileURLToPath(new URL('../packages/spectrum/bin/spectrum.js', import.meta.url));

const RUN_LIMIT = 20_000;

export function project(t, files, config = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'spectrum-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const all = { 'spectrum.config.json': JSON.stringify({ concurrency: 8, processes: 1, ...config }), ...files };
  for (const [name, content] of Object.entries(all)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}

export async function run(root, args = [], { env = {}, onStart } = {}) {
  const child = spawn(process.execPath, [command, '--root', root, '--json', join(root, 'report.json'), ...args], {
    // A group of its own, so that a run that hangs can be stopped as a whole.
    env: { ...process.env, CI: '1', NO_COLOR: '1', ...env }, detached: process.platform !== 'win32'
  });
  let output = '';
  child.stdout.on('data', chunk => output += chunk);
  child.stderr.on('data', chunk => output += chunk);
  onStart?.(child);
  const limit = setTimeout(() => {
    output += `\nStopped after ${RUN_LIMIT}ms`;
    process.platform === 'win32' ? child.kill('SIGKILL') : process.kill(-child.pid, 'SIGKILL');
  }, RUN_LIMIT);
  const code = await new Promise(resolve => child.on('close', resolve));
  clearTimeout(limit);
  let report;
  try {
    report = JSON.parse(readFileSync(join(root, 'report.json'), 'utf8'));
  } catch {
    // Runs that stop before executing tests write no report.
  }
  const outcome = Object.fromEntries((report?.tests ?? []).map(test => [test.titles.join(' › '), test.outcome]));
  return { code, output, report, outcome, test: title => report.tests.find(test => test.titles.at(-1) === title) };
}

export async function backend(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

export const lineOf = (root, text) => (
  readFileSync(join(root, 'a.spec.ts'), 'utf8').split('\n').findIndex(line => line.includes(text)) + 1
);

export const readBody = async request => {
  const chunks = [];
  for await (const chunk of request) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
};
