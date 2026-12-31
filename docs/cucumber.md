# Cucumber features

With a `cucumber` part in the config, spectrum runs feature files instead of specs, with the step definitions your
project already has. The [README](../README.md#ui-tests-with-cucumber) has a quick start with a browser. Everything in
[Configuration](configuration.md) applies to features as well, unless this page says otherwise.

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
spectrum features/login.feature:12:30   # the scenarios or examples on these lines
spectrum --list                         # also names steps without a definition, or with more than one
```

`paths`, `import`, `require`, `tags`, `retryTagFilter` and `worldParameters` mean the same as in Cucumber's own
configuration. Without `paths`, features are read from `features/**/*.feature`. Without `import` and `require`, every
script under `features` is loaded. A folder can be given in place of a pattern and selects the features or step files in
it, TypeScript included.

Use `require` instead of `import` if your project does so today. Packages are then loaded the way `require` loads them,
and some ship a different build for that.

Step files keep importing `@cucumber/cucumber`, and spectrum answers those imports with its own implementation. For
types, keep `@cucumber/cucumber` installed or import from `@openassert/spectrum/cucumber`.

## Slots and workers

A slot does what a Cucumber worker does, and `CUCUMBER_WORKER_ID` is set to its number.

- `BeforeAll` and `AfterAll` hooks run once in every slot that is needed. Scenarios only go to slots that are ready. If
  some slots wait longer for a browser, the others start with the longest scenarios.
- A slot keeps its state between scenarios, even after a failure. Each scenario has its own World.
- Every slot has its own copy of the project's modules, but slots share processes. See
  [what is not isolated](../README.md#what-is-not-isolated).
- A slot only loads the step files that its scenarios need. Files that also define hooks, a World, parameter types or
  timeouts are always loaded.
- Steps and hooks that come from a package apply to all slots.
- A step whose parameter type is not defined anywhere is left out, with a warning. Only the scenarios that need it fail.
- `setParallelCanAssign` decides which scenarios run at the same time. If a few scenarios only share an account,
  [`limits`](configuration.md#options) is simpler.
- The `timeout` option does not apply. Steps and hooks have their own limit, 5 seconds unless `setDefaultTimeout`
  changes it.

## Formatters

Cucumber's own formatters work, and so do those that others wrote for it, such as Allure's. `format` and `formatOptions`
are the same as in Cucumber:

```json
{
  "cucumber": {
    "format": ["progress", "html:reports/cucumber.html", ["json", "reports/cucumber.json"]],
    "formatOptions": { "theme": { "step": { "keyword": ["bold"] } } }
  }
}
```

Cucumber's code runs the formatters, so your project needs `@cucumber/cucumber` 10 or later. `formatOptions` can also be
the path of a module that exports the options, for values that JSON cannot express, such as regular expressions.

A formatter that writes to the terminal replaces spectrum's own report. `--verbose` shows both, and `printOutput` adds
what the scenarios wrote.

Formatters run in a process of their own, beside the tests. The messages about a scenario's steps arrive when the
scenario ends, with the times at which the steps ran. Formatters learn about features that have selected scenarios and
about no others. A `BeforeAll` hook that fails shows up as the first step of the scenarios that needed it.

If a formatter fails, the run continues and the exit code is 1.

[Reporters](configuration.md#reporters) written for Playwright and `--json` work with features too.
