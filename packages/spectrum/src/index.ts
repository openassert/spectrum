import { mergeTests as merge, test as base } from './registry.ts';
import { newContext } from './request.ts';
import type { BaseTest } from './types.ts';

export const test = base as unknown as BaseTest;
export const mergeTests = merge;
export const request = { newContext };
export { expect } from './expect.ts';

export type { RequestContext as APIRequestContext, ApiResponse as APIResponse, ContextOptions, RequestOptions, StorageState } from './request.ts';
export type { GlobalConfig } from './global-host.ts';
export type {
  FullConfig, FullProject, FullResult, Location, Reporter, Suite, TestCase, TestError, TestResult, TestStep
} from './reporter-types.ts';
export type { Annotation, TestInfo, TestStatus } from './test-info.ts';
export type { Expect, Fixtures, Matchers, TestType, Use } from './types.ts';
export default test;
