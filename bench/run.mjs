// Runs the same generated spec files with Playwright and with spectrum against a mock backend.
//   node bench/run.mjs [playwright:60 spectrum:60 spectrum:180 ...]
import { execFileSync, fork, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const generated = join(here, 'generated');
const plan = process.argv.length > 2 ? process.argv.slice(2) : ['playwright:60', 'spectrum:60', 'spectrum:60', 'spectrum:180', 'spectrum:600'];
const TESTS = 1662;
const TESTS_PER_FILE = 2;

/** 4 to 12 sequential requests per test and long-tailed durations, the same on every run. */
function workload() {
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  return Array.from({ length: TESTS }, (_, index) => {
    const requests = 4 + Math.floor(random() * 9);
    const total = Math.min(8000, 300 + Math.exp(random() * 3.2 + 5));
    return { index, requests, ms: Math.round(total / requests) };
  });
}

function generate(tests, url) {
  rmSync(generated, { recursive: true, force: true });
  mkdirSync(join(generated, 'specs'), { recursive: true });
  for (let file = 0; file * TESTS_PER_FILE < tests.length; file += 1) {
    const cases = tests.slice(file * TESTS_PER_FILE, (file + 1) * TESTS_PER_FILE).map(({ index, requests, ms }) => `
test('test ${index}', async () => {
  for (let call = 0; call < ${requests}; call += 1) {
    const context = await request.newContext({ baseURL: '${url}' });
    const response = await context.post('/items?ms=${ms}', { data: { call } });
    const body: { message: string; content: { items: unknown[] } } = await response.json();
    expect(body.message).toBe('success');
    expect(body.content.items).toHaveLength(40);
  }
});
`);
    writeFileSync(join(generated, 'specs', `file-${file}.spec.ts`), `import { expect, request, test } from '@playwright/test';\n${cases.join('')}`);
  }
  writeFileSync(join(generated, 'playwright.config.ts'), "export default { testDir: './specs', fullyParallel: true, reporter: 'json', timeout: 60_000 };\n");
  writeFileSync(join(generated, 'spectrum.config.json'), JSON.stringify({
    testDir: 'specs', timeout: 60000, alias: { '@playwright/test': '@openassert/spectrum' }
  }));
}

const cli = {
  playwright: createRequire(import.meta.url).resolve('@playwright/test/cli'),
  spectrum: join(here, '../packages/spectrum/bin/spectrum.js')
};

/** Resident memory of a process and all its descendants, in MB. Shared pages count once per process. */
function treeMemory(root) {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,rss='], { encoding: 'utf8' }).trim().split('\n')
    .map(line => line.trim().split(/\s+/).map(Number));
  const members = new Set([root]);
  for (let size = 0; size !== members.size;) {
    size = members.size;
    rows.filter(([, parent]) => members.has(parent)).forEach(([pid]) => members.add(pid));
  }
  return rows.filter(([pid]) => members.has(pid)).reduce((sum, [, , rss]) => sum + rss, 0) / 1024;
}

async function measure(runner, concurrency) {
  const report = join(generated, `${runner}.json`);
  const args = runner === 'playwright'
    ? [cli.playwright, 'test', `--workers=${concurrency}`]
    : [cli.spectrum, '--root', generated, '--json', report, '-j', concurrency];
  // `time` includes every process the runner started.
  const child = spawn('/usr/bin/time', ['-p', process.execPath, ...args], {
    cwd: generated, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: report }
  });
  let output = '';
  child.stderr.on('data', chunk => output += chunk);
  let memory = 0;
  const sampler = setInterval(() => memory = Math.max(memory, treeMemory(child.pid)), 500);
  const code = await new Promise(resolve => child.on('close', resolve));
  clearInterval(sampler);
  const time = name => Number(new RegExp(`^${name}\\s+([\\d.]+)`, 'm').exec(output)?.[1]);
  const result = JSON.parse(readFileSync(report, 'utf8'));
  const passed = runner === 'playwright' ? result.stats.expected : result.totals.passed;
  if (code !== 0 || passed !== TESTS) {
    throw new Error(`${runner} passed ${passed} of ${TESTS} tests, exit code ${code}\n${output.slice(-2000)}`);
  }
  return { wall: time('real'), cpu: time('user') + time('sys'), memory };
}

const server = fork(join(here, 'server.mjs'));
const url = `http://127.0.0.1:${await new Promise(resolve => server.once('message', resolve))}`;
const tests = workload();
const requests = tests.reduce((sum, test) => sum + test.requests, 0);
const waiting = tests.reduce((sum, test) => sum + test.requests * test.ms, 0) / 1000;
generate(tests, url);
if (plan.some(entry => entry.startsWith('playwright'))) {
  // Fills Playwright's compile cache, so that compiling is not part of its time.
  execFileSync(process.execPath, [cli.playwright, 'test', '--list'], { cwd: generated, stdio: 'ignore' });
}

console.log(`${TESTS} tests, ${requests} requests, ${Math.round(waiting)}s of backend latency. ${cpus()[0].model}, ${cpus().length} cores, ${Math.round(totalmem() / 2 ** 30)} GB, Node ${process.version}\n`);
console.log('| Runner | Concurrency | Ideal | Wall time | CPU time | Peak memory | Connections |\n|---|---|---|---|---|---|---|');
let known = false;
for (const entry of plan) {
  const [runner, concurrency] = entry.split(':');
  await fetch(`${url}/stats`);
  const { wall, cpu, memory } = await measure(runner, concurrency);
  const stats = await (await fetch(`${url}/stats`)).json();
  if (stats.requests !== requests) {
    throw new Error(`${entry} sent ${stats.requests} requests instead of ${requests}`);
  }
  const note = runner === 'spectrum' ? (known ? ', known durations' : ', first run') : '';
  known ||= runner === 'spectrum';
  const ideal = Math.max(waiting / concurrency, ...tests.map(test => test.requests * test.ms / 1000));
  console.log(`| ${runner}${note} | ${concurrency} | ${ideal.toFixed(1)}s | ${wall.toFixed(1)}s | ${cpu.toFixed(1)}s | ${Math.round(memory)} MB | ${stats.connections} |`);
}
server.disconnect();
