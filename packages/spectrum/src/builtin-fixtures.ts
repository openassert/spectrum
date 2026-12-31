import { browserFixtures } from './browser.ts';
import type { FixtureDefinitions } from './fixtures.ts';
import { newContext } from './request.ts';
import type { ContextOptions, RequestContext, StorageState } from './request.ts';

export interface BuiltinOptions {
  baseURL: string | undefined;
  extraHTTPHeaders: Record<string, string> | undefined;
  ignoreHTTPSErrors: boolean;
  /** Cookies to start with, or the path of a file that `request.storageState({ path })` wrote. */
  storageState: string | StorageState | undefined;
}

export const builtinFixtures: FixtureDefinitions = {
  ...browserFixtures,
  baseURL: [undefined, { option: true }],
  extraHTTPHeaders: [undefined, { option: true }],
  ignoreHTTPSErrors: [false, { option: true }],
  storageState: [undefined, { option: true }],
  request: async (
    { baseURL, extraHTTPHeaders, ignoreHTTPSErrors, storageState }: ContextOptions,
    use: (context: RequestContext) => Promise<void>
  ) => {
    const context = await newContext({ baseURL, extraHTTPHeaders, ignoreHTTPSErrors, storageState });
    await use(context);
    await context.dispose();
  }
};
