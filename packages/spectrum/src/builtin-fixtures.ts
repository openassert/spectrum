import type { FixtureDefinitions } from './fixtures.ts';
import { newContext } from './request.ts';
import type { ContextOptions, RequestContext } from './request.ts';

export interface BuiltinOptions {
  baseURL: string | undefined;
  extraHTTPHeaders: Record<string, string> | undefined;
  ignoreHTTPSErrors: boolean;
}

export const builtinFixtures: FixtureDefinitions = {
  baseURL: [undefined, { option: true }],
  extraHTTPHeaders: [undefined, { option: true }],
  ignoreHTTPSErrors: [false, { option: true }],
  request: async (
    { baseURL, extraHTTPHeaders, ignoreHTTPSErrors }: ContextOptions,
    use: (context: RequestContext) => Promise<void>
  ) => {
    const context = await newContext({ baseURL, extraHTTPHeaders, ignoreHTTPSErrors });
    await use(context);
    await context.dispose();
  }
};
