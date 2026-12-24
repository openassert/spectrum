import { mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { SkipError } from './errors.ts';
import type { ReportedError } from './errors.ts';

export interface Annotation { type: string; description?: string }
export interface Attachment { name: string; contentType: string; body: Buffer; /** Where it came from, if it was a file. */ path?: string }
export type ModifierKind = 'skip' | 'fixme' | 'fail' | 'slow';
export type TestStatus = 'passed' | 'failed' | 'timedOut' | 'skipped';

/** The one implicit project, for code that was written for Playwright. */
export interface Project { name: string; retries: number; timeout: number; use: Record<string, unknown> }

interface Setup {
  id: string;
  title: string;
  titlePath: string[];
  file: string;
  line: number;
  tags: string[];
  annotations: Annotation[];
  retry: number;
  slot: number;
  timeout: number;
  outputRoot: string;
  project: Project;
  expectedStatus: TestStatus;
  onTimeoutChange: (timeout: number) => void;
}

/** What a test can learn about itself, compatible with the common parts of Playwright's object. */
export class TestInfo {
  readonly title: string;
  readonly titlePath: string[];
  readonly file: string;
  readonly line: number;
  readonly tags: string[];
  readonly annotations: Annotation[];
  readonly attachments: Attachment[] = [];
  readonly errors: ReportedError[] = [];
  readonly retry: number;
  /** Tests are never repeated, so this is always the first round. */
  readonly repeatEachIndex = 0;
  /** The slot, which plays the part of a worker process. */
  readonly parallelIndex: number;
  readonly workerIndex: number;
  readonly testId: string;
  readonly outputDir: string;
  readonly project: Project;
  expectedStatus: TestStatus;
  status: TestStatus | undefined;
  duration = 0;
  timeout: number;
  private readonly onTimeoutChange: (timeout: number) => void;

  constructor(setup: Setup) {
    this.title = setup.title;
    this.titlePath = setup.titlePath;
    this.file = setup.file;
    this.line = setup.line;
    this.tags = setup.tags;
    this.annotations = setup.annotations;
    this.retry = setup.retry;
    this.parallelIndex = setup.slot;
    this.workerIndex = setup.slot;
    this.project = setup.project;
    this.timeout = setup.timeout;
    this.expectedStatus = setup.expectedStatus;
    this.onTimeoutChange = setup.onTimeoutChange;
    this.testId = setup.id;
    const slug = setup.title.replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 60).replace(/^-|-$/g, '');
    this.outputDir = join(setup.outputRoot, `${slug}-${this.testId}${setup.retry ? `-retry${setup.retry}` : ''}`);
  }

  get error(): ReportedError | undefined {
    return this.errors[0];
  }

  setTimeout(timeout: number): void {
    this.timeout = timeout;
    this.onTimeoutChange(timeout);
  }

  /** Changes this test when the condition holds. Skipping stops it at once. */
  modify(kind: ModifierKind, condition: unknown, description?: string): void {
    if (!condition) {
      return;
    }
    this.annotations.push({ type: kind, description });
    if (kind === 'fail') {
      this.expectedStatus = 'failed';
    } else if (kind === 'slow') {
      this.setTimeout(this.timeout * 3);
    } else {
      this.expectedStatus = 'skipped';
      throw new SkipError(description ?? 'Skipped');
    }
  }

  skip(condition: unknown = true, description?: string): void {
    this.modify('skip', condition, description);
  }

  fixme(condition: unknown = true, description?: string): void {
    this.modify('fixme', condition, description);
  }

  fail(condition: unknown = true, description?: string): void {
    this.modify('fail', condition, description);
  }

  slow(condition: unknown = true, description?: string): void {
    this.modify('slow', condition, description);
  }

  outputPath(...segments: string[]): string {
    mkdirSync(this.outputDir, { recursive: true });
    return join(this.outputDir, ...segments);
  }

  async attach(name: string, options: { body?: string | Buffer; path?: string; contentType?: string } = {}): Promise<void> {
    const { body, path } = options;
    if ((body === undefined) === (path === undefined)) {
      throw new Error('attach() needs either a body or a path');
    }
    const contentType = options.contentType ?? (typeof body === 'string' ? 'text/plain' : 'application/octet-stream');
    // A file may be gone by the time the test ends.
    const content = path === undefined ? Buffer.from(body as string | Buffer) : await readFile(path);
    this.attachments.push({ name, contentType, path, body: content });
  }

  /** Files are only written for tests that need a closer look. Reporters get the content itself. */
  saveAttachments(): { name: string; contentType: string; path: string }[] {
    return this.attachments.map(({ name, contentType, path, body }, index) => {
      const file = path ? basename(path) : `${name.replace(/[^\w.-]+/g, '-')}${contentType.includes('json') ? '.json' : ''}`;
      const target = this.outputPath(`${index + 1}-${file}`);
      writeFileSync(target, body);
      return { name, contentType, path: target };
    });
  }
}
