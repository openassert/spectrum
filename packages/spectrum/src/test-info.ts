import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import type { ReportedError } from './errors.ts';

export interface Annotation { type: string; description?: string }
export interface Attachment { name: string; contentType: string; path?: string; body?: Buffer }
export type TestStatus = 'passed' | 'failed' | 'timedOut' | 'skipped';

interface Setup {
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
  /** The slot, which plays the part of a worker process. */
  readonly parallelIndex: number;
  readonly workerIndex: number;
  readonly testId: string;
  readonly outputDir: string;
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
    this.timeout = setup.timeout;
    this.expectedStatus = setup.expectedStatus;
    this.onTimeoutChange = setup.onTimeoutChange;
    this.testId = createHash('sha256').update([setup.file, ...setup.titlePath].join('\0')).digest('hex').slice(0, 16);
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
    this.attachments.push({ name, contentType, path, body: typeof body === 'string' ? Buffer.from(body) : body });
  }

  /** Files are only written for tests that need a closer look. */
  saveAttachments(): { name: string; contentType: string; path: string }[] {
    return this.attachments.map(({ name, contentType, path, body }, index) => {
      const file = path ? basename(path) : `${name.replace(/[^\w.-]+/g, '-')}${contentType.includes('json') ? '.json' : ''}`;
      const target = this.outputPath(`${index + 1}-${file}`);
      if (path) {
        copyFileSync(path, target);
      } else {
        writeFileSync(target, body!);
      }
      return { name, contentType, path: target };
    });
  }
}
