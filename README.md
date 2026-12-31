<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo-dark.svg">
    <img src="docs/logo-light.svg" alt="spectrum" width="320">
  </picture>
</h1>

spectrum is a test runner with a Rust core for tests written in TypeScript. You write API tests with the same functions
as in `@playwright/test`. UI tests run as Cucumber features, with the step definitions you already have. With 60 API
tests at once, it used **95% less CPU time and 92% less memory** than Playwright in our [benchmark](#benchmark).

A few Node processes run many tests at once, each in a slot with its own modules, globals, `process.env` and worker
fixtures. A test that waits for a backend or a browser then costs little memory and CPU, so one machine can run far more
of them at the same time than with a process per test.

> This is an early version. The runner works and is tested, but the API may still change.

## How tests run

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/how-tests-run-dark.svg">
  <img src="docs/how-tests-run-light.svg" alt="Playwright runs 60 tests at once in 60 processes that mostly wait. spectrum runs them in 3 processes, where other tests continue while one waits.">
</picture>

Playwright gives each concurrent test a worker process, which is idle whenever its test waits. In this example, each
spectrum process runs 20 tests at once and carries on with the others while one waits. One Rust process compiles the
TypeScript once per run and schedules all tests from a single queue, starting with the ones that took longest in earlier
runs. After a failed spec, its slot starts fresh.

## Install

```sh
pnpm add -D @openassert/spectrum
```

You need Node 24 or newer. The package installs a prebuilt binary for Linux (x64, arm64), macOS (Apple Silicon, Intel)
or Windows (x64).

## API tests

Save this as `tests/items.spec.ts`:

```ts
import { expect, test } from '@openassert/spectrum';

test('creates an item', async ({ request }) => {
  const response = await request.post('/items', { data: { name: 'first' } });
  await expect(response).toBeOK();
  expect(await response.json()).toMatchObject({ id: expect.any(String), name: 'first' });
});
```

Set the base URL in `spectrum.config.json` and run `pnpm spectrum`:

```json
{ "use": { "baseURL": "http://localhost:3000" } }
```

The API covers what API tests use from `@playwright/test`: `test`, `describe`, hooks, `test.extend` with test and worker
fixtures, `test.use`, `test.step`, `testInfo`, `request` with `storageState`, and `expect` with soft and polled
assertions. Existing specs run unchanged with an alias:

```json
{ "alias": { "@playwright/test": "@openassert/spectrum" } }
```

Some API tests also need a page, so specs can use `browser`, `context` and `page` through the Playwright in your
project. There are no projects or traces, so keep a suite of Playwright UI specs on Playwright.

## UI tests with Cucumber

Add a `cucumber` part to the config and spectrum runs feature files instead of specs. Step files need no changes: their
imports of `@cucumber/cucumber` resolve to spectrum's implementation of that API.

```json
{ "concurrency": 4, "cucumber": {} }
```

Save a feature as `features/home.feature` and its steps as `features/steps/browser.ts`:

```gherkin
Feature: Home page

  Scenario: The page has a title
    When I open "https://example.com"
    Then the title is "Example Domain"
```

```ts
import { After, AfterAll, Before, BeforeAll, Then, When } from '@cucumber/cucumber';
import { chromium, expect, type Browser } from '@playwright/test';

let browser: Browser;

BeforeAll(async () => {
  browser = await chromium.launch();
});
AfterAll(() => browser.close());

Before(async function () {
  this.page = await browser.newPage();
});
After(async function () {
  await this.page.close();
});

When('I open {string}', async function (url: string) {
  await this.page.goto(url);
});

Then('the title is {string}', async function (title: string) {
  await expect(this.page).toHaveTitle(title);
});
```

Then run `pnpm spectrum`. The project needs `@playwright/test` and a browser (`pnpm exec playwright install chromium`).
Each slot works like a Cucumber worker and runs `BeforeAll` once, so this opens at most `concurrency` browsers. Features
do not have to use a browser. [Cucumber features](docs/cucumber.md) has the details.

## What is not isolated

Tests in one process share the working directory, changes to built-in prototypes and state inside packages from
`node_modules`. They share the connections of `fetch` and other HTTP clients too, so if one test sets
`NODE_TLS_REJECT_UNAUTHORIZED=0`, others may reuse its unverified connections. The `request` fixture keeps connections
apart. The CPU is shared as well: a test that computes for a second delays the others, so mark such tests as
`exclusive`.

## Command line

```sh
spectrum                                # run everything
spectrum users orders                   # files whose path contains one of these
spectrum users.spec.ts:42               # the test or group declared on this line
spectrum --grep @smoke -j 120           # filter by file, title or tag, 120 tests at once
spectrum --tags "@smoke and not @slow"  # scenarios by tag expression
spectrum --list                         # show what would run
spectrum --shard 1/3                    # one of three parts, for several machines
```

The exit code is 0 when all tests passed, 1 for failures, 2 for setup errors and 130 after an interrupt. On Ctrl-C,
running tests may finish and clean up while no new test starts. A second Ctrl-C stops everything.
See [all flags](docs/configuration.md#command-line).

## Configuration

`spectrum.config.json` is optional.

```json
{
  "testDir": "tests",
  "concurrency": 120,
  "retries": 1,
  "use": { "baseURL": "http://localhost:3000" },
  "limits": [{ "grep": "@shared-account", "max": 5 }]
}
```

`concurrency` is the number of tests running at once, 64 by default, and `limits` caps it for tests that share
something. There are also `globalSetup` and `reporter`, which takes reporters written for Playwright.
[Configuration](docs/configuration.md) lists every option.

## Benchmark

| Runner | Tests at once | Time | Best possible time | CPU time | Memory |
|---|---|---|---|---|---|
| Playwright 1.61 | 60 | 49.6s | 38.2s | 178s | 7.8 GB |
| spectrum 0.0.2 | 60 | 41.3s | 38.2s | 9s | 0.6 GB |
| spectrum 0.0.2 | 180 | 13.3s | 12.7s | 8s | 1.1 GB |
| spectrum 0.0.2 | 600 | 4.4s | 3.9s | 7s | 1.4 GB |

These are 1,662 generated API tests that mostly wait for a mock backend, run on an Apple M5 with 10 cores and 16 GB of
memory. Both runners used the same spec files. UI tests have not been benchmarked. Best possible time is what the
backend alone needs at that concurrency. Memory is summed over all processes, which counts shared memory more than once
and overstates Playwright. The runs with 180 and 600 already knew which tests take longest and started those first, the
one with 60 did not. Playwright was only run with 60, because 180 worker processes would likely need more memory than
the machine has. A real backend slows down under load, so expect smaller gains in practice. `pnpm bench` measures it on
your own hardware.

## Develop

You need Node 24, pnpm and Rust. After `pnpm install`, `pnpm test` runs the Rust unit tests and the end-to-end tests in
`tests`. Maintainers find the release steps in [Releasing](docs/releasing.md).

## License

[MIT](https://github.com/openassert/spectrum/blob/main/LICENSE). The packages with the binaries also contain the licenses of the libraries that are compiled into them.
