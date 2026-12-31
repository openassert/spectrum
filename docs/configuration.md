# Configuration

Reference for the command line, `spectrum.config.json`, global setup and reporters. The [README](../README.md) has the
quick starts, and [Cucumber features](cucumber.md) covers the `cucumber` part of the config.

## Command line

```sh
spectrum                                # run everything
spectrum users orders                   # files whose path contains one of these
spectrum users.spec.ts:42               # the test or group declared on this line
spectrum features/login.feature:12:30   # the scenarios or examples on these lines
spectrum --grep @smoke -j 120           # filter by file, title or tag, 120 tests at once
spectrum --tags "@smoke and not @slow"  # features only, replaces the tags from the config
spectrum --list                         # show what would run
spectrum --fail-fast                    # start no more tests after the first failure
spectrum --shard 1/3                    # one of three parts, for several machines
spectrum --json report.json             # also write a report, or with --list the selection
```

Several paths and lines can be combined. A path that names a file selects only that file, and not others whose path
contains the same text. If a function in another file declares the tests, the line that calls it selects them.

| Flag | Meaning |
|---|---|
| `--root <folder>` | Project root, the current folder by default |
| `-c`, `--config <file>` | Config file, relative to the root |
| `-g`, `--grep`, `-G`, `--grep-invert` | Run or skip tests that match a JavaScript regular expression |
| `-t`, `--tags` | Tag expression for scenarios, replaces the one in the config |
| `-j`, `--concurrency`, `-p`, `--processes` | Tests at once, and the Node processes that share them |
| `--retries`, `--timeout` | As in the config |
| `--fail-fast`, `--forbid-only`, `--pass-with-no-tests`, `--output-dir` | As in the config |
| `--shard <part/parts>` | Run one part of the tests, so that several machines can share them |
| `--json <path>` | Write a JSON report |
| `--list` | List the selected tests without running them |
| `-v`, `--verbose` | Print every test as it finishes |
| `-q`, `--quiet` | Leave the results to the reporters from the config |
| `--print-output` | Print what each test wrote when it ends |

Exit codes are 0 when all tests passed, 1 for failures, 2 for setup errors and 130 after an interrupt.

After Ctrl-C or a `SIGTERM`, which CI servers send to cancel a job, running tests may finish and clean up. No new test
starts, and reporters and the global teardown still run. A second signal more than a second after the first stops
everything, including programs that the setup, tests or reporters started.

## Options

`spectrum.config.json` is optional. Unknown options are an error.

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
| `concurrency` | 64 | Tests running at once, across all processes |
| `processes` | one per 24 tests, at most one per core | Node processes |
| `timeout` | 30000 | Milliseconds for a test |
| `expectTimeout` | 5000 | Milliseconds for `expect.poll` and page assertions |
| `maxResponseSize` | 104857600 | Largest response in bytes, compressed or decompressed. 0 means no limit. A request can set its own |
| `retries` | 0 | Extra attempts for a failed test |
| `grep`, `grepInvert` | | Regular expressions matched against file, title and tags |
| `limits` | | Caps on matching tests running at once: `[{ "grep": "@shared-account", "max": 5 }]` |
| `exclusive` | | Matching tests, say `@cpu`, run alone in a separate process |
| `failFast` | `false` | Start no more tests once one has failed for good |
| `forbidOnly` | `false` | Fail if a test is marked `.only`, for CI |
| `backoff` | on for 429 and 503 | Lower the concurrency while the backend is overloaded |
| `use` | | Fixture options for every test |
| `preload` | | Modules each process imports once before its first spec file, for example to load an env file |
| `globalSetup`, `globalTeardown` | | Files that run before and after all tests |
| `include` | | Patterns for modules imported only by a computed path, such as ``import(`./data/${name}.ts`)``. Not needed for CommonJS and JSON files |
| `alias` | | Replace import specifiers, in your code and in packages |
| `shared` | | Project modules that all slots of a process share |
| `reporter` | | Your own reporters |
| `quiet` | `false` | Leave the results to those reporters |
| `printOutput` | `false` | Print each test's output when it ends, even if it passed or `quiet` is set |
| `passWithNoTests` | `false` | Succeed when no test is selected |
| `outputDir` | `test-results` | Attachments of failed tests |
| `hangTimeout` | 60000 | Replace a Node process that has been silent this long |
| `node` | the one that started spectrum | Node executable for the test processes |
| `cucumber` | | Run Cucumber features instead of specs |

`backoff` takes `enabled`, `statuses`, `threshold` and `min`. With the defaults, three responses with status 429 or 503
within two seconds lower the concurrency, and it never drops below 4.

### Choosing the concurrency

Try a few values and keep the fastest. More is not always faster, because a busy backend answers more slowly. Put all
tests into one run instead of several. A few long tests keep every separate run open, and the summary names them.

### Redirects

On a redirect to another origin, spectrum only forwards harmless headers such as `accept` and `content-type`. Any other
header, from `extraHTTPHeaders` or from the call, could be a credential. If the other origin needs your headers, set
`maxRedirects: 0` and send the second request yourself.

## Global setup

`globalSetup` runs once before any spec file is loaded, so specs can declare tests from data that it creates.

```ts
import type { GlobalConfig } from '@openassert/spectrum';
import { startServer } from './server.ts';

export default async function setup(config: GlobalConfig) {
  const server = await startServer();
  process.env.SERVER_URL = server.url;
  return () => server.close();
}
```

Tests see the environment variables the setup changed. The setup's process stays alive during the run, so a server it
started keeps working. The returned function runs after the tests, followed by `globalTeardown`, even when tests fail or
the run is interrupted. If the setup itself fails, no test and no teardown runs, and the exit code is 2.

A file without a default function is run as a plain script. It is finished when it has nothing left to wait for.
`--list` does not run the setup.

`config.files` lists the spec or feature files that were asked for, so the setup can prepare only what they need.

### Data that takes long to prepare

`config.defer(files, promise)` holds back only the files that need some data. All other tests start at once.

```ts
import type { GlobalConfig } from '@openassert/spectrum';
import { createInvoices, createReports } from './data.ts';

export default function setup(config: GlobalConfig) {
  config.defer('tests/reports/**/*.spec.ts', createReports());
  config.defer(['tests/invoices.spec.ts'], createInvoices());
}
```

Call it before the setup returns. A file that is named more than once waits for all of its promises. When a promise
rejects, only its files fail.

## Reporters

Reporters written for Playwright work here. `reporter` takes files and packages, with options if needed:

```json
{ "reporter": ["./reports/slowest.ts", ["some-reporter-package", { "outputDir": "reports" }]] }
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

Reporters run in a process of their own, so a slow one does not slow down the tests. They start after `globalSetup`.
`onBegin` receives all tests. If files still wait for `config.defer`, it is called once they are loaded, and the events
from before that follow right after it. `globalTeardown` runs when the reporters have handled all test results and
before `onEnd`, which may return `{ status }` to change the result of the run.

A reporter that cannot be loaded stops the run before the first test. One that throws later is logged, and the run
continues. Steps are those from `test.step`, and `stdout` holds everything a test printed to either stream.

Playwright's built-in reporters, such as `html`, are not included. `--json` writes a machine-readable report.
