<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo-dark.svg">
    <img src="docs/logo-light.svg" alt="spectrum" width="420">
  </picture>
</h1>

A fast, concurrent API test runner. The core is written in Rust, the tests are written in TypeScript.

> **Early version.** The runner works and is tested, but the API may still change.

```ts
import { expect, test } from '@openassert/spectrum';

test('creates an item', async ({ request }) => {
  const response = await request.post('/items', { data: { name: 'first' } });
  await expect(response).toBeOK();
  expect(await response.json()).toMatchObject({ id: expect.any(String), name: 'first' });
});
```

## Why

API tests spend most of their time waiting for a backend. A runner that gives every concurrent test a process of its own
pays for many idle processes. spectrum runs many tests in each process and keeps them apart, so concurrency is limited by
your backend and not by the machine that runs the tests.

- One Rust process compiles the TypeScript, schedules all tests in one queue, and reports.
- A few Node processes run the tests. Each has many *slots*, and each slot runs one test at a time.
- Each slot has its own copy of your modules, globals, `process.env` and worker fixtures. After a failure the slot starts fresh.

## How tests run, compared to Playwright

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/how-tests-run-dark.svg">
  <img src="docs/how-tests-run-light.svg" alt="Playwright runs 60 tests at once in 60 processes that mostly wait. spectrum runs them in 3 processes, where other tests continue while one waits.">
</picture>

| | Playwright | spectrum |
|---|---|---|
| 60 tests at once | 60 worker processes | 3 Node processes with 20 slots each |
| While a test waits | Its process waits too | Its process runs other tests |
| TypeScript | Each worker loads the spec files it needs, compiled code is cached on disk | Compiled once per run, in Rust |
| Next test | In file order | The longest first, known from earlier runs |
| What keeps tests apart | Separate processes | Separate modules, globals, `process.env` and worker fixtures per slot |
| After a failure | A new process | A fresh slot in the same process |

At the same concurrency, waiting for the backend takes equally long in both. The difference is what each concurrent test
costs in memory and CPU, and so how many can run at once. The [benchmark](#benchmark) has numbers.

Sharing a process has a price: see [what is not isolated](#what-is-not-isolated).

## Install

```sh
pnpm add --save-dev @openassert/spectrum
pnpm spectrum
```

This needs Node 24 or newer. The package brings a prebuilt binary for Linux (x64, arm64), macOS (Apple Silicon, Intel) or
Windows (x64), so you do not need Rust.

## Use

```sh
spectrum                      # run everything
spectrum users orders         # only files whose path contains one of these
spectrum users.spec.ts:42     # only the test, or the tests of the group, in this line
spectrum --grep @smoke -j 120 # filter by title or tag, 120 tests at once
spectrum --list               # show what would run
spectrum --fail-fast          # start no more tests after the first failure
spectrum --shard 1/3          # one of three parts, for several machines
spectrum --json report.json   # also write a report, or with --list the selection
```

Several paths and lines add up. If a path names a file, only that file is meant. If tests are declared by a function in
another file, the line that calls it selects them.

Exit codes: 0 when all tests passed, 1 for failures, 2 for setup errors, 130 when interrupted.

After Ctrl-C or a `SIGTERM`, as CI servers send it to cancel a job, running tests may finish and clean up. No new test
starts, and reporters and the global teardown still run. A second request more than a second later stops everything,
including programs that the setup, tests or reporters started.

`spectrum.config.json` is optional:

```json
{
  "testDir": "tests",
  "concurrency": 120,
  "retries": 1,
  "timeout": 30000,
  "use": { "baseURL": "http://localhost:3000" },
  "limits": [{ "grep": "@shared-account", "max": 5 }],
  "exclusive": "@cpu"
}
```

| Option | Default | Meaning |
|---|---|---|
| `testDir`, `testMatch` | `.`, `**/*.{spec,test}.{ts,mts,js,mjs}` | Where the specs are |
| `concurrency` | 64 | Tests running at once, over all processes |
| `processes` | one per 24 tests, at most one per core | Node processes |
| `timeout`, `expectTimeout` | 30000, 5000 | Milliseconds for a test and for `expect.poll` |
| `maxResponseSize` | 104857600 | Bytes a response may have, also once decompressed. 0 for no limit. Can be set per request as well |
| `retries` | 0 | Extra attempts for a failed test |
| `grep`, `grepInvert` | | Filter by file, title and tags |
| `limits` | | Cap how many matching tests run at once |
| `exclusive` | | Matching tests run alone in a separate process, for CPU-heavy work |
| `failFast` | `false` | Start no more tests after the first one that failed, also `--fail-fast` |
| `forbidOnly` | `false` | Fail when a test is marked with `.only`, for CI. Also `--forbid-only` |
| `backoff` | on for 429 and 503 | Lower the concurrency while the backend is overloaded |
| `use` | | Fixture options for every test |
| `preload` | | Modules that every process imports once before its first spec file, for example to load an env file |
| `globalSetup`, `globalTeardown` | | Files that run before and after all tests, see below |
| `include` | | Patterns for modules that are only imported by a computed path, such as ``import(`./data/${name}.ts`)``. CommonJS and JSON files do not need it |
| `reporter` | | Your own reporters, see below |
| `quiet` | `false` | Leave the results to those reporters, also `--quiet` |
| `printOutput` | `false` | Print what each test wrote once it ends, also if it passed and with `quiet`. Also `--print-output` |
| `passWithNoTests` | `false` | Succeed when no test is selected, also `--pass-with-no-tests` |
| `alias` | | Replace import specifiers, in your code and in packages |
| `shared` | | Project modules that all slots of a process share |
| `cucumber` | | Run Cucumber features instead of specs, see below |
| `outputDir` | `test-results` | Attachments of failed tests, also `--output-dir` |
| `hangTimeout` | 60000 | Replace a Node process that is silent for this long |

## Global setup

`globalSetup` runs once before any spec file is loaded, so specs can declare tests from data that it creates.

```ts
import type { GlobalConfig } from '@openassert/spectrum';

export default async function setup(config: GlobalConfig) {
  const server = await startServer();
  process.env.SERVER_URL = server.url;
  return () => server.close();
}
```

- Tests see the environment variables that the setup changed.
- The setup's process stays alive during the run, so a server it started keeps working.
- After the tests, the returned function runs first and then `globalTeardown`. This also happens when tests fail or after
  Ctrl-C.
- When the setup fails, no test and no teardown runs, and the exit code is 2.
- A file without a default function is treated as a plain script. It is finished when it has nothing left to wait for.
- `--list` does not run the setup.
- `config.files` has the spec files that were asked for, so the setup can prepare only what they need.

### Data that takes long to prepare

`config.defer(files, promise)` holds back only the spec files that need some data. All other tests start at once.

```ts
import type { GlobalConfig } from '@openassert/spectrum';

export default function setup(config: GlobalConfig) {
  config.defer('tests/reports/**/*.spec.ts', createReports());
  config.defer(['tests/invoices.spec.ts'], createInvoices());
}
```

A file that is named more than once waits for all of its promises. When a promise rejects, only its files fail.

## Reporters

Reporters for Playwright work here as well. `reporter` takes files and packages, with options if needed:

```json
{ "reporter": ["./reports/progress.ts", ["some-reporter-package", { "outputDir": "reports" }]] }
```

```ts
import type { Reporter, TestCase, TestResult } from '@openassert/spectrum';

export default class Slowest implements Reporter {
  onTestEnd(test: TestCase, result: TestResult) {
    if (result.duration > 10_000) {
      console.log(`${test.title} took ${result.duration}ms`);
    }
  }
}
```

- Reporters run in a process of their own, so a slow one does not slow down the tests. They start after `globalSetup`.
- `onBegin` receives all tests. If files wait for data from `config.defer`, it is called once they are loaded, and events
  from before that follow right after it.
- `globalTeardown` runs after reporters have handled all test results, and before `onEnd`.
- `onEnd` may return `{ status }` to change the result of the run.
- A reporter that cannot be loaded stops the run before the first test. One that throws later is logged, and the run continues.
- Steps are those from `test.step`. `stdout` holds everything a test printed, to either stream.
- Playwright's built-in reporters, such as `html`, are not included. Use `--json` for a machine-readable report.

## Cucumber features

With a `cucumber` part in the config, spectrum runs feature files instead of specs. Step definitions stay as they are,
because imports of `@cucumber/cucumber` lead to spectrum's own implementation of its API.

```json
{
  "concurrency": 50,
  "retries": 1,
  "cucumber": {
    "paths": ["features/**/*.feature"],
    "import": ["features/support/**/*.ts", "features/steps/**/*.ts"],
    "tags": "not @wip",
    "retryTagFilter": "@flaky",
    "worldParameters": { "region": "eu" }
  }
}
```

```sh
spectrum --tags "@smoke and not @slow"  # instead of the tags from the config
spectrum features/login.feature:12:30   # the scenarios or examples in these lines
spectrum --list                         # also names steps without a definition, or with several
```

`paths`, `import`, `require`, `tags`, `retryTagFilter` and `worldParameters` mean the same as in Cucumber's own
configuration. Use `require` instead of `import` if your project does so today: packages are then loaded as by `require`,
and some of them have another build for that. A folder stands for the features or step files in it, also those in TypeScript.

A slot plays the part of one of Cucumber's workers:

- `BeforeAll` and `AfterAll` hooks run once in every slot that is needed, and scenarios only go to slots that are ready. If
  some wait longer for a browser, the others start with the longest scenarios. A slot keeps its state between scenarios,
  also after a failure. Each scenario has its own World.
- Every slot has its own copy of the project's modules, but slots share processes. See
  [what is not isolated](#what-is-not-isolated).
- A slot only loads step files that its scenarios need. Files that also define hooks, a World, parameter types or
  timeouts are always loaded.
- Steps and hooks that come from a package count for all slots.
- A step whose parameter type is not defined anywhere is left out, with a warning. Only scenarios that need it fail.
- `setParallelCanAssign` decides which scenarios run at the same time. If a few scenarios only share an account, `limits`
  is simpler.
- `timeout` does not apply. Steps and hooks have their own, 5 seconds unless `setDefaultTimeout` changes it.

For types, keep `@cucumber/cucumber` installed or import from `@openassert/spectrum/cucumber`.

### Formatters

Cucumber's own formatters work, and so do those that others wrote for it, such as Allure's. `format` and `formatOptions`
are the same as in Cucumber:

```json
{
  "cucumber": {
    "format": ["progress", "html:reports/cucumber.html", ["./reports/slow-steps.ts", "reports/slow.txt"]],
    "formatOptions": { "theme": { "step": { "keyword": ["bold"] } } }
  }
}
```

- They need `@cucumber/cucumber` 10 or later in your project, because its code runs them.
- One that writes to the terminal replaces spectrum's own report. `--verbose` shows both, and `printOutput` adds what the
  scenarios wrote.
- `formatOptions` can also be the path of a module that exports them, for options that JSON cannot express, such as
  regular expressions.
- They run in a process of their own, beside the tests. The messages about a scenario's steps arrive when the scenario
  ends, with the times at which the steps ran.
- They learn about features with selected scenarios, not about all others.
- A `BeforeAll` hook that fails shows up as the first step of the scenarios that needed it.
- A formatter that fails does not stop the run, but its exit code is then 1.

[Reporters](#reporters) for Playwright and `--json` work with features as well.

## Choosing the concurrency

More is not always faster, because a busy backend answers more slowly. Try a few values and keep the fastest one. Put all
tests into one run rather than several: a few long tests keep every separate run open, and the summary names them.

## Coming from Playwright

The API follows the parts of `@playwright/test` that API tests use: `test`, `describe`, hooks, `test.extend` with test and
worker fixtures, `test.use`, `test.step`, `testInfo`, `request` with `storageState`, and `expect` with soft and polled
assertions. An alias lets existing specs run without edits:

```json
{ "alias": { "@playwright/test": "@openassert/spectrum" } }
```

A few API tests also need a page. For those, `browser`, `context`, `page` and assertions about them come from the Playwright
that your project has installed. There are no projects or traces, and spectrum is not meant for suites that mostly use
browsers.

When a redirect leads to another origin, only harmless headers such as `accept` and `content-type` go along. Any other
header, from `extraHTTPHeaders` or from the call, could be a credential. If the other origin needs them, use
`maxRedirects: 0` and send the second request yourself.

## What is not isolated

Concurrent tests share a process, so these are shared too:

- The working directory and changes to built-in prototypes
- State inside packages from `node_modules`
- Connections of `fetch` and of other HTTP clients. If one test sets `NODE_TLS_REJECT_UNAUTHORIZED=0`, others may reuse its
  unverified connections. The `request` fixture keeps them apart.
- The CPU: a test that computes for a second delays its neighbours. Mark such tests as `exclusive`.

## Benchmark

1,662 generated tests that mostly wait for a mock backend, as API tests do. Both runners run the same spec files.

| Runner | Tests at once | Time | Best possible time | CPU time | Memory |
|---|---|---|---|---|---|
| Playwright 1.61 | 60 | 49.6s | 38.2s | 178s | 7.8 GB |
| spectrum | 60 | 40.9s | 38.2s | 12s | 0.6 GB |
| spectrum | 180 | 13.4s | 12.7s | 11s | 1.1 GB |
| spectrum | 600 | 4.4s | 3.9s | 7s | 1.4 GB |

- **Best possible time** is how long the backend alone takes to answer at that concurrency.
- **Memory** adds up all processes. Memory that processes share is counted more than once, so Playwright's real usage is
  lower than shown.
- **Test order:** spectrum starts the tests that took longest in earlier runs first. The rows for 180 and 600 benefit from
  that, the one for 60 is a first run.
- **Hardware:** Apple M5 with 10 cores and 16 GB of memory. Playwright was only run with 60, because 180 worker processes
  would likely need more memory than that.

A real backend slows down under load, which the mock does not, so expect smaller gains in practice. Run `pnpm bench` to
measure it on your own hardware.

## Develop

You need Node 24, pnpm and Rust.

```sh
pnpm install
pnpm test       # Rust unit tests, then end-to-end tests, then real npm and pnpm installs
pnpm typecheck
pnpm bench
pnpm package    # installable tarballs for your platform, in npm/
```

Every push to `main` and every pull request is tested on Linux. The *Build all platforms* workflow builds the npm packages
for Linux, macOS and Windows, and installs them on each. It is started by hand and does not publish anything. Maintainers find
the steps for a release in [Releasing](docs/releasing.md).

| Path | Content |
|---|---|
| `crates/spectrum` | Command line, compiler, scheduler, reports |
| `packages/spectrum` | The npm package: test API, fixtures, assertions, HTTP client |
| `tests` | End-to-end tests that run the real command |
| `bench` | The benchmark above |
| `scripts` | Packaging, versions and publishing |

## License

[MIT](https://github.com/openassert/spectrum/blob/main/LICENSE). The packages with the binaries also contain the licences of the libraries that are compiled into them.
