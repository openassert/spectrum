// HTTP client for tests. All contexts of a process share one pool of connections, so opening a
// context per call costs nothing.
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { basename } from 'node:path';
import type { ReadStream } from 'node:fs';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

import { Deadline } from './clock.ts';
import { currentScope } from './context.ts';

type Primitive = string | number | boolean;
interface FilePayload { name: string; mimeType: string; buffer: Buffer }

export interface ContextOptions {
  baseURL?: string;
  extraHTTPHeaders?: Record<string, string>;
  ignoreHTTPSErrors?: boolean;
  timeout?: number;
  maxRedirects?: number;
  failOnStatusCode?: boolean;
}

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  params?: Record<string, Primitive> | URLSearchParams | string;
  data?: unknown;
  form?: Record<string, Primitive> | FormData;
  multipart?: Record<string, Primitive | FilePayload | ReadStream> | FormData;
  timeout?: number;
  maxRedirects?: number;
  failOnStatusCode?: boolean;
  ignoreHTTPSErrors?: boolean;
}

const DEFAULT_TIMEOUT = 30_000;
const MAX_REDIRECTS = 20;
const agents = {
  http: new http.Agent({ keepAlive: true, maxSockets: Infinity, maxFreeSockets: 1024 }),
  https: new https.Agent({ keepAlive: true, maxSockets: Infinity, maxFreeSockets: 1024 }),
  insecure: new https.Agent({ keepAlive: true, maxSockets: Infinity, maxFreeSockets: 1024, rejectUnauthorized: false })
};
const decoders: Record<string, (input: Buffer) => Promise<Buffer>> = {
  gzip: promisify(zlib.gunzip),
  'x-gzip': promisify(zlib.gunzip),
  deflate: promisify(zlib.inflate),
  br: promisify(zlib.brotliDecompress),
  zstd: promisify(zlib.zstdDecompress)
};

let overloadStatuses = new Set<number>();
let onOverload = () => {};
export let requestCount = 0;

export function configureRequests(statuses: number[], report: () => void): void {
  overloadStatuses = new Set(statuses);
  onOverload = report;
}

interface Cookie { name: string; value: string; domain: string; hostOnly: boolean; path: string; secure: boolean; expires: number }

class CookieJar {
  private cookies: Cookie[] = [];

  store(url: URL, headers: string[]): void {
    for (const header of headers) {
      const [pair, ...attributes] = header.split(';').map(part => part.trim());
      const separator = pair.indexOf('=');
      if (separator < 1) {
        continue;
      }
      const settings = new Map(attributes.map(attribute => {
        const at = attribute.indexOf('=');
        return at < 0 ? [attribute.toLowerCase(), ''] : [attribute.slice(0, at).toLowerCase(), attribute.slice(at + 1)];
      }));
      const domain = settings.get('domain')?.replace(/^\./, '').toLowerCase();
      if (domain && url.hostname !== domain && !url.hostname.endsWith(`.${domain}`)) {
        continue;
      }
      const maxAge = settings.get('max-age');
      const cookie: Cookie = {
        name: pair.slice(0, separator),
        value: pair.slice(separator + 1),
        domain: domain || url.hostname,
        hostOnly: !domain,
        path: settings.get('path')?.startsWith('/') ? settings.get('path')! : url.pathname.replace(/\/[^/]*$/, '') || '/',
        secure: settings.has('secure'),
        expires: maxAge !== undefined ? Date.now() + Number(maxAge) * 1000
          : settings.has('expires') ? Date.parse(settings.get('expires')!) || Infinity : Infinity
      };
      this.cookies = this.cookies.filter(({ name, domain: other, path }) => (
        name !== cookie.name || other !== cookie.domain || path !== cookie.path
      ));
      if (cookie.expires > Date.now()) {
        this.cookies.push(cookie);
      }
    }
  }

  header(url: URL): string {
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return this.cookies.filter(({ domain, hostOnly, path, secure, expires }) => (
      (url.hostname === domain || !hostOnly && url.hostname.endsWith(`.${domain}`))
      && (url.pathname === path || url.pathname.startsWith(path.endsWith('/') ? path : `${path}/`))
      && (!secure || url.protocol === 'https:' || local) && expires > Date.now()
    )).map(({ name, value }) => `${name}=${value}`).join('; ');
  }
}

export class ApiResponse {
  private readonly message: http.IncomingMessage;
  private readonly address: string;
  private content: Buffer | undefined;

  constructor(message: http.IncomingMessage, url: string, content: Buffer) {
    this.message = message;
    this.address = url;
    this.content = content;
  }

  url(): string {
    return this.address;
  }

  status(): number {
    return this.message.statusCode!;
  }

  statusText(): string {
    return this.message.statusMessage ?? '';
  }

  ok(): boolean {
    return this.status() >= 200 && this.status() < 300;
  }

  headers(): Record<string, string> {
    const result: Record<string, string> = {};
    for (const { name, value } of this.headersArray()) {
      const key = name.toLowerCase();
      const separator = key === 'set-cookie' ? '\n' : ', ';
      result[key] = key in result ? result[key] + separator + value : value;
    }
    return result;
  }

  headersArray(): { name: string; value: string }[] {
    const { rawHeaders } = this.message;
    return Array.from({ length: rawHeaders.length / 2 }, (_, index) => ({ name: rawHeaders[index * 2], value: rawHeaders[index * 2 + 1] }));
  }

  async body(): Promise<Buffer> {
    if (!this.content) {
      throw new Error('The response has been disposed');
    }
    return this.content;
  }

  async text(): Promise<string> {
    return (await this.body()).toString('utf8');
  }

  async json(): Promise<any> {
    return JSON.parse(await this.text());
  }

  /** Start of the body, for failure messages. */
  preview(): string {
    const text = this.content?.toString('utf8') ?? '';
    return text.length > 1000 ? `${text.slice(0, 1000)}…` : text;
  }

  async dispose(): Promise<void> {
    this.content = undefined;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }
}

async function multipart(fields: NonNullable<RequestOptions['multipart']>): Promise<FormData> {
  if (fields instanceof FormData) {
    return fields;
  }
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value !== 'object') {
      form.append(name, String(value));
    } else if ('buffer' in value && 'mimeType' in value) {
      form.append(name, new File([new Uint8Array(value.buffer)], value.name, { type: value.mimeType }));
    } else {
      const path = String((value as ReadStream).path);
      (value as ReadStream).destroy();
      form.append(name, new File([new Uint8Array(await readFile(path))], basename(path)));
    }
  }
  return form;
}

async function encodeBody(options: RequestOptions): Promise<{ body?: Buffer; type?: string }> {
  if ([options.data, options.form, options.multipart].filter(value => value !== undefined && value !== null).length > 1) {
    throw new Error('Only one of data, form and multipart can be sent');
  }
  if (options.multipart) {
    const encoded = new Response(await multipart(options.multipart));
    return { body: Buffer.from(await encoded.arrayBuffer()), type: encoded.headers.get('content-type')! };
  }
  if (options.form) {
    const entries = options.form instanceof FormData ? [...options.form] : Object.entries(options.form);
    const form = new URLSearchParams(entries.map(([name, value]) => [name, String(value)]));
    return { body: Buffer.from(form.toString()), type: 'application/x-www-form-urlencoded' };
  }
  const { data } = options;
  if (data === undefined || data === null) {
    return {};
  }
  if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
    return { body: Buffer.from(data), type: 'application/octet-stream' };
  }
  if (typeof data === 'string') {
    const declared = Object.entries(options.headers ?? {}).find(([name]) => name.toLowerCase() === 'content-type')?.[1];
    return { body: Buffer.from(declared?.includes('json') && !isJson(data) ? JSON.stringify(data) : data), type: 'application/octet-stream' };
  }
  return { body: Buffer.from(JSON.stringify(data)), type: 'application/json' };
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

interface Exchange { url: URL; method: string; headers: Record<string, string>; body?: Buffer; insecure: boolean; signal: AbortSignal }

function exchange({ url, method, headers, body, insecure, signal }: Exchange): Promise<{ message: http.IncomingMessage; content: Buffer }> {
  requestCount += 1;
  return new Promise((resolve, reject) => {
    const secure = url.protocol === 'https:';
    const request = (secure ? https : http).request(url, {
      method, headers, signal, agent: secure ? (insecure ? agents.insecure : agents.https) : agents.http
    });
    let answered = false;
    request.on('error', error => {
      // The server may close an idle connection just as we reuse it. Nothing was processed then.
      if (request.reusedSocket && !signal.aborted && (error as NodeJS.ErrnoException).code === 'ECONNRESET' && !answered) {
        exchange({ url, method, headers, body, insecure, signal }).then(resolve, reject);
      } else {
        reject(error);
      }
    });
    request.on('response', message => {
      answered = true;
      const chunks: Buffer[] = [];
      message.on('data', chunk => chunks.push(chunk));
      message.on('error', reject);
      message.on('end', () => {
        const content = Buffer.concat(chunks);
        const decode = decoders[message.headers['content-encoding']?.toLowerCase() ?? ''];
        if (decode && content.length > 0) {
          decode(content).then(decoded => resolve({ message, content: decoded }), reject);
        } else {
          resolve({ message, content });
        }
      });
    });
    request.end(body);
  });
}

export class RequestContext {
  private readonly options: ContextOptions;
  private readonly cookies = new CookieJar();
  private disposed = false;

  constructor(options: ContextOptions) {
    this.options = options;
  }

  get(url: string, options?: RequestOptions): Promise<ApiResponse> {
    return this.fetch(url, { ...options, method: 'GET' });
  }

  post(url: string, options?: RequestOptions): Promise<ApiResponse> {
    return this.fetch(url, { ...options, method: 'POST' });
  }

  put(url: string, options?: RequestOptions): Promise<ApiResponse> {
    return this.fetch(url, { ...options, method: 'PUT' });
  }

  patch(url: string, options?: RequestOptions): Promise<ApiResponse> {
    return this.fetch(url, { ...options, method: 'PATCH' });
  }

  delete(url: string, options?: RequestOptions): Promise<ApiResponse> {
    return this.fetch(url, { ...options, method: 'DELETE' });
  }

  head(url: string, options?: RequestOptions): Promise<ApiResponse> {
    return this.fetch(url, { ...options, method: 'HEAD' });
  }

  async fetch(address: string, options: RequestOptions = {}): Promise<ApiResponse> {
    // Network errors surface in a callback without the caller, so remember who asked.
    const caller = new Error();
    const method = (options.method ?? 'GET').toUpperCase();
    let url: URL;
    try {
      url = new URL(address, this.options.baseURL);
    } catch {
      throw new Error(`Invalid URL "${address}"${this.options.baseURL ? ` with baseURL "${this.options.baseURL}"` : '. A relative URL needs a baseURL.'}`);
    }
    if (this.disposed) {
      throw new Error('The request context has been disposed');
    }
    const params = options.params instanceof URLSearchParams || typeof options.params === 'string'
      ? [...new URLSearchParams(options.params)]
      : Object.entries(options.params ?? {}).filter(([, value]) => value !== undefined).map(([name, value]) => [name, String(value)]);
    params.forEach(([name, value]) => url.searchParams.append(name, value));

    const label = `${method} ${url.origin}${url.pathname}`;
    const scope = currentScope();
    if (scope?.ended) {
      throw new Error(`${label} was not sent, because its test is already over`);
    }
    const controller = new AbortController();
    const key = Symbol(label);
    scope?.requests.set(key, { label, startedAt: performance.now(), cancel: reason => controller.abort(reason) });
    const timeout = options.timeout ?? this.options.timeout ?? DEFAULT_TIMEOUT;
    const deadline = new Deadline(timeout, () => {
      const error = new Error(`${label} did not finish within ${timeout}ms`);
      error.name = 'TimeoutError';
      controller.abort(error);
    });
    try {
      const response = await this.follow(url, method, options, controller.signal);
      if (overloadStatuses.has(response.status())) {
        onOverload();
      }
      if ((options.failOnStatusCode ?? this.options.failOnStatusCode) && !response.ok()) {
        throw new Error(`${response.status()} ${response.statusText()}\n${response.preview()}`);
      }
      return response;
    } catch (error) {
      const reason = controller.signal.aborted ? controller.signal.reason as Error : error as NodeJS.ErrnoException;
      const text = reason.message.startsWith(label) ? reason.message : `${label} failed: ${reason.message || (reason as NodeJS.ErrnoException).code}`;
      const failure = new Error(text);
      failure.name = reason.name;
      failure.stack = `${failure.name}: ${text}\n${caller.stack?.split('\n').slice(1).join('\n')}`;
      Object.assign(failure, 'code' in reason ? { code: reason.code } : {});
      throw failure;
    } finally {
      deadline.clear();
      scope?.requests.delete(key);
    }
  }

  private async follow(start: URL, startMethod: string, options: RequestOptions, signal: AbortSignal): Promise<ApiResponse> {
    let url = start;
    let method = startMethod;
    let { body, type } = await encodeBody(options);
    let headers: Record<string, string> = { 'user-agent': 'spectrum', accept: '*/*', 'accept-encoding': 'gzip, deflate, br' };
    for (const [name, value] of Object.entries({ ...this.options.extraHTTPHeaders, ...options.headers })) {
      if (value !== undefined) {
        headers[name.toLowerCase()] = String(value);
      }
    }
    if (options.multipart || type && !headers['content-type']) {
      headers['content-type'] = type!;
    }
    const ownCookies = headers.cookie;
    const maxRedirects = options.maxRedirects ?? this.options.maxRedirects ?? MAX_REDIRECTS;
    const insecure = options.ignoreHTTPSErrors ?? this.options.ignoreHTTPSErrors ?? false;

    for (let redirects = 0; ; redirects += 1) {
      const cookie = ownCookies ?? this.cookies.header(url);
      const { cookie: _, ...rest } = headers;
      headers = cookie ? { ...rest, cookie } : rest;
      const length: Record<string, string> = body || !['GET', 'HEAD'].includes(method) ? { 'content-length': String(body?.length ?? 0) } : {};
      const { message, content } = await exchange({ url, method, headers: { ...headers, ...length }, body, insecure, signal });
      this.cookies.store(url, message.headers['set-cookie'] ?? []);
      const { statusCode = 0, headers: { location } } = message;
      if (![301, 302, 303, 307, 308].includes(statusCode) || !location || maxRedirects === 0) {
        return new ApiResponse(message, url.href, content);
      }
      if (redirects >= maxRedirects) {
        throw new Error(`More than ${maxRedirects} redirects`);
      }
      const target = new URL(location, url);
      if (statusCode === 303 && method !== 'HEAD' || [301, 302].includes(statusCode) && method === 'POST') {
        method = 'GET';
        body = undefined;
        delete headers['content-type'];
      }
      if (target.origin !== url.origin) {
        // Credentials were meant for the first host only.
        delete headers.authorization;
        if (ownCookies) {
          throw new Error(`Refusing to forward an explicit Cookie header to ${target.origin}. Use maxRedirects: 0 and handle the redirect.`);
        }
      }
      url = target;
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }
}

export async function newContext(options: ContextOptions = {}): Promise<RequestContext> {
  return new RequestContext(options);
}
