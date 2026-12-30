// What a reporter gets to see. The shapes follow Playwright's reporter interface.
import type { Annotation, TestStatus } from './test-info.ts';

export interface Location { file: string; line: number; column: number }

export interface TestError {
  message?: string;
  stack?: string;
  /** The source lines around the error. */
  snippet?: string;
  /** Set instead of a message when something else than an error was thrown. */
  value?: string;
  location?: Location;
  cause?: TestError;
}

export interface TestStep {
  title: string;
  category: string;
  startTime: Date;
  duration: number;
  error?: TestError;
  location?: Location;
  parent?: TestStep;
  steps: TestStep[];
  annotations: Annotation[];
  attachments: ResultAttachment[];
  titlePath(): string[];
}

export interface ResultAttachment { name: string; contentType: string; path?: string; body?: Buffer }

export interface TestResult {
  status: TestStatus | 'interrupted';
  startTime: Date;
  duration: number;
  retry: number;
  workerIndex: number;
  parallelIndex: number;
  error?: TestError;
  errors: TestError[];
  annotations: Annotation[];
  attachments: ResultAttachment[];
  /** Everything the test printed, to either stream. */
  stdout: (string | Buffer)[];
  stderr: (string | Buffer)[];
  steps: TestStep[];
}

export interface TestCase {
  type: 'test';
  id: string;
  title: string;
  location: Location;
  parent: Suite;
  tags: string[];
  annotations: Annotation[];
  expectedStatus: TestStatus | 'interrupted';
  timeout: number;
  retries: number;
  repeatEachIndex: number;
  results: TestResult[];
  ok(): boolean;
  outcome(): 'skipped' | 'expected' | 'unexpected' | 'flaky';
  titlePath(): string[];
}

export interface Suite {
  type: 'root' | 'project' | 'file' | 'describe';
  title: string;
  location?: Location;
  parent?: Suite;
  suites: Suite[];
  tests: TestCase[];
  allTests(): TestCase[];
  entries(): (TestCase | Suite)[];
  project(): FullProject | undefined;
  titlePath(): string[];
}

export interface FullProject {
  name: string;
  testDir: string;
  outputDir: string;
  snapshotDir: string;
  retries: number;
  repeatEach: number;
  timeout: number;
  testMatch: string[];
  testIgnore: string[];
  grep: RegExp;
  grepInvert: RegExp | null;
  dependencies: string[];
  metadata: Record<string, any>;
  use: Record<string, any>;
}

export interface FullConfig {
  rootDir: string;
  configFile?: string;
  version: string;
  workers: number;
  fullyParallel: boolean;
  forbidOnly: boolean;
  globalTimeout: number;
  globalSetup: string | null;
  globalTeardown: string | null;
  maxFailures: number;
  shard: { current: number; total: number } | null;
  webServer: null;
  grep: RegExp;
  grepInvert: RegExp | null;
  metadata: Record<string, any>;
  projects: FullProject[];
  reporter: [string, unknown][];
}

export interface FullResult { status: 'passed' | 'failed' | 'timedout' | 'interrupted'; startTime: Date; duration: number }

export interface Reporter {
  onBegin?(config: FullConfig, suite: Suite): unknown;
  onTestBegin?(test: TestCase, result: TestResult): unknown;
  onStepBegin?(test: TestCase, result: TestResult, step: TestStep): unknown;
  onStepEnd?(test: TestCase, result: TestResult, step: TestStep): unknown;
  onStdOut?(chunk: string | Buffer, test: void | TestCase, result: void | TestResult): unknown;
  onStdErr?(chunk: string | Buffer, test: void | TestCase, result: void | TestResult): unknown;
  onTestEnd?(test: TestCase, result: TestResult): unknown;
  onError?(error: TestError): unknown;
  /** May change the status, and with it the exit code of the run. */
  onEnd?(result: FullResult): Promise<{ status?: FullResult['status'] } | undefined | void> | void;
  onExit?(): unknown;
  printsToStdio?(): boolean;
}
