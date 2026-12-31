// Browsers and assertions about pages. Both come from the Playwright that the project has installed, for the few API
// tests that also need a page.
import { createRequire } from 'node:module';
import { join } from 'node:path';

import type { FixtureDefinitions } from './fixtures.ts';

type Playwright = Record<string, { launch(options: object): Promise<Browser> }> & { expect: any };
interface Browser { newContext(options: object): Promise<Context>; close(): Promise<void> }
interface Context { newPage(): Promise<unknown>; close(): Promise<void> }

let root = '';
let expectTimeout = 0;
let loaded: Playwright | undefined;

export function configureBrowsers(options: { root: string; expectTimeout: number }): void {
  ({ root, expectTimeout } = options);
}

function playwright(): Playwright {
  if (!loaded) {
    const project = createRequire(join(root, 'package.json'));
    for (const name of ['@playwright/test', 'playwright']) {
      try {
        // Its usual name may be an alias for this runner, but the files next to it are not.
        loaded = createRequire(project.resolve(`${name}/package.json`))('playwright/test') as Playwright;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') {
          throw error;
        }
      }
    }
    if (!loaded) {
      throw new Error('Browsers need @playwright/test in the project. Install it, and a browser with `playwright install chromium`.');
    }
  }
  return loaded;
}

/** Whether only Playwright knows how to make assertions about a value. */
export function isOfBrowser(value: unknown): boolean {
  // Its classes have other names in every build.
  const { _apiName, _type } = (typeof value === 'object' && value !== null ? value : {}) as { _apiName?: string; _type?: string };
  return ['Locator', 'Page'].includes(_apiName ?? _type ?? '') && typeof (value as { evaluate?: unknown }).evaluate === 'function';
}

export const expectOfBrowser = (received: unknown, timeout = expectTimeout): any => playwright().expect.configure({ timeout })(received);

const workerOption = { option: true, scope: 'worker' };

/** Options of a context, by the names that they have as fixtures. */
const contextOptions = ['baseURL', 'extraHTTPHeaders', 'ignoreHTTPSErrors', 'storageState', 'viewport', 'userAgent', 'locale', 'timezoneId'];

export const browserFixtures: FixtureDefinitions = {
  playwright: [async ({}, use: (value: unknown) => Promise<void>) => use(playwright()), { scope: 'worker' }],
  browserName: ['chromium', workerOption],
  headless: [true, workerOption],
  channel: [undefined, workerOption],
  launchOptions: [{}, workerOption],
  browser: [async (
    { browserName, headless, channel, launchOptions }: { browserName: string; headless: boolean; channel?: string; launchOptions: object },
    use: (browser: Browser) => Promise<void>
  ) => {
    const browser = await playwright()[browserName].launch({ headless, channel, ...launchOptions });
    await use(browser);
    await browser.close();
  }, { scope: 'worker' }],
  viewport: [undefined, { option: true }],
  userAgent: [undefined, { option: true }],
  locale: [undefined, { option: true }],
  timezoneId: [undefined, { option: true }],
  contextOptions: [{}, { option: true }],
  context: async (
    { browser, contextOptions: extra, baseURL, extraHTTPHeaders, ignoreHTTPSErrors, storageState, viewport, userAgent, locale, timezoneId }: Record<string, any>,
    use: (context: Context) => Promise<void>
  ) => {
    const given: Record<string, unknown> = { baseURL, extraHTTPHeaders, ignoreHTTPSErrors, storageState, viewport, userAgent, locale, timezoneId };
    const options = Object.fromEntries(contextOptions.filter(name => given[name] !== undefined).map(name => [name, given[name]]));
    const context = await (browser as Browser).newContext({ ...options, ...extra });
    await use(context);
    await context.close();
  },
  page: async ({ context }: { context: Context }, use: (page: unknown) => Promise<void>) => use(await context.newPage())
};
