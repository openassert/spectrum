// HTTP client for tests. All contexts of a process share one pool of connections, so opening a
// context per call costs nothing.
import { constants } from 'node:buffer';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { basename, dirname } from 'node:path';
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
  /** Bytes a response may have, also once it is decompressed. 0 means no limit. */
  maxResponseSize?: number;
  failOnStatusCode?: boolean;
  /** Cookies to start with, or the path of a file with them. */
  storageState?: string | StorageState;
}

/** In the form that Playwright saves. Only browsers use what is in `origins`, so it is passed on as it is. */
export interface StorageState {
  cookies: {
    name: string; value: string; domain: string; path: string;
    /** Seconds since the epoch. -1 for a cookie that ends with the session. */
    expires: number;
    httpOnly: boolean; secure: boolean; sameSite: 'Strict' | 'Lax' | 'None';
  }[];
  origins: { origin: string; localStorage: { name: string; value: string }[] }[];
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
  /** Bytes the response may have, also once it is decompressed. 0 means no limit. */
  maxResponseSize?: number;
  failOnStatusCode?: boolean;
  ignoreHTTPSErrors?: boolean;
}

const DEFAULT_TIMEOUT = 30_000;
const MAX_REDIRECTS = 20;
/** What a request may still carry to another origin. Any other header could be a credential. */
const HARMLESS_HEADERS = new Set(['accept', 'accept-encoding', 'accept-language', 'content-language', 'content-type', 'user-agent']);
const agents = {
  http: new http.Agent({ keepAlive: true, maxSockets: Infinity, maxFreeSockets: 1024 }),
  // Explicit, because Node would otherwise decide by the environment of whoever opens the connection.
  https: new https.Agent({ keepAlive: true, maxSockets: Infinity, maxFreeSockets: 1024, rejectUnauthorized: true }),
  insecure: new https.Agent({ keepAlive: true, maxSockets: Infinity, maxFreeSockets: 1024, rejectUnauthorized: false })
};
// A map, because servers choose the key and an object would also answer to `constructor`.
const decoders = new Map<string, (input: Buffer, options: { maxOutputLength?: number }) => Promise<Buffer>>([
  ['gzip', promisify<Buffer, zlib.ZlibOptions, Buffer>(zlib.gunzip)],
  ['x-gzip', promisify<Buffer, zlib.ZlibOptions, Buffer>(zlib.gunzip)],
  ['deflate', promisify<Buffer, zlib.ZlibOptions, Buffer>(zlib.inflate)],
  ['br', promisify<Buffer, zlib.BrotliOptions, Buffer>(zlib.brotliDecompress)],
  ['zstd', promisify<Buffer, zlib.ZstdOptions, Buffer>(zlib.zstdDecompress)]
]);

let overloadStatuses = new Set<number>();
let onOverload = () => {};
let defaultMaxResponseSize = 0;
export let requestCount = 0;

export function configureRequests(statuses: number[], report: () => void): void {
  overloadStatuses = new Set(statuses);
  onOverload = report;
}

export function configureResponseSize(limit: number): void {
  defaultMaxResponseSize = limit;
}

interface Cookie {
  name: string; value: string; domain: string; hostOnly: boolean; path: string; secure: boolean; httpOnly: boolean; sameSite: string; expires: number;
}

/**
 * False for addresses and for names like `com` or `localhost`, whose subdomains belong to different sites.
 * Longer names of that kind, such as `co.uk`, are not recognised. That would take the public suffix list.
 */
function hasSubdomains(domain: string, { hostname }: URL): boolean {
  return isIP(hostname.replace(/^\[|\]$/g, '')) === 0 && domain.replace(/\.$/, '').includes('.');
}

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
      let domain = settings.get('domain')?.replace(/^\./, '').toLowerCase();
      if (domain && url.hostname !== domain && (!url.hostname.endsWith(`.${domain}`) || !hasSubdomains(domain, url))) {
        continue;
      }
      if (domain && !hasSubdomains(domain, url)) {
        domain = undefined;
      }
      const maxAge = settings.get('max-age');
      const cookie: Cookie = {
        name: pair.slice(0, separator),
        value: pair.slice(separator + 1),
        domain: domain || url.hostname,
        hostOnly: !domain,
        path: settings.get('path')?.startsWith('/') ? settings.get('path')! : url.pathname.replace(/\/[^/]*$/, '') || '/',
        secure: settings.has('secure'),
        httpOnly: settings.has('httponly'),
        sameSite: settings.get('samesite') ?? 'Lax',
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

  restore(saved: StorageState['cookies']): void {
    this.cookies = saved.map(({ domain, expires, ...cookie }) => ({
      ...cookie, domain: domain.replace(/^\./, '').toLowerCase(), hostOnly: !domain.startsWith('.'), expires: expires < 0 ? Infinity : expires * 1000
    }));
  }

  save(): StorageState['cookies'] {
    const names = { strict: 'Strict', none: 'None' } as Record<string, 'Strict' | 'None'>;
    return this.cookies.filter(({ expires }) => expires > Date.now()).map(({ name, value, domain, hostOnly, path, expires, httpOnly, secure, sameSite }) => ({
      name, value, domain: hostOnly ? domain : `.${domain}`, path, expires: expires === Infinity ? -1 : expires / 1000,
      httpOnly, secure, sameSite: names[sameSite.toLowerCase()] ?? 'Lax'
    }));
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

interface Exchange { url: URL; method: string; headers: Record<string, string>; body?: Buffer; insecure: boolean; maxSize: number; signal: AbortSignal }

function exchange(options: Exchange): Promise<{ message: http.IncomingMessage; content: Buffer }> {
  const { url, method, headers, body, insecure, maxSize, signal } = options;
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
        exchange(options).then(resolve, reject);
      } else {
        reject(error);
      }
    });
    request.on('response', message => {
      answered = true;
      const chunks: Buffer[] = [];
      let size = 0;
      const tooLarge = () => new Error(`The response is larger than ${maxSize} bytes. Raise maxResponseSize if that is expected.`);
      message.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (maxSize > 0 && size > maxSize) {
          reject(tooLarge());
          message.destroy();
          return;
        }
        chunks.push(chunk);
      });
      message.on('error', reject);
      message.on('end', () => {
        const content = Buffer.concat(chunks);
        const decode = decoders.get(message.headers['content-encoding']?.toLowerCase() ?? '');
        if (decode && content.length > 0) {
          // Decompression stops at the limit, so a small response cannot fill the memory.
          decode(content, maxSize > 0 ? { maxOutputLength: maxSize } : {}).then(
            decoded => resolve({ message, content: decoded }),
            error => reject((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE' ? tooLarge() : error)
          );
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
  private readonly origins: StorageState['origins'];
  private disposed = false;

  constructor(options: ContextOptions, state?: StorageState) {
    this.options = options;
    this.cookies.restore(state?.cookies ?? []);
    this.origins = state?.origins ?? [];
  }

  /** The cookies so far. Another context can start with them, also one of a browser. */
  async storageState({ path }: { path?: string } = {}): Promise<StorageState> {
    const state = { cookies: this.cookies.save(), origins: this.origins };
    if (path) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, JSON.stringify(state, null, 2));
    }
    return state;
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
      const error = new Error(`${label}: Timeout ${timeout}ms exceeded`);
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
    // The variable may be set for this slot only, so it decides which connections the request may share.
    const insecure = (options.ignoreHTTPSErrors ?? this.options.ignoreHTTPSErrors ?? false) || process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0';
    const maxSize = Math.min(options.maxResponseSize ?? this.options.maxResponseSize ?? defaultMaxResponseSize, constants.MAX_LENGTH);

    for (let redirects = 0; ; redirects += 1) {
      const cookie = ownCookies ?? this.cookies.header(url);
      const { cookie: _, ...rest } = headers;
      headers = cookie ? { ...rest, cookie } : rest;
      const length: Record<string, string> = body || !['GET', 'HEAD'].includes(method) ? { 'content-length': String(body?.length ?? 0) } : {};
      const { message, content } = await exchange({ url, method, headers: { ...headers, ...length }, body, insecure, maxSize, signal });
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
        // Credentials were meant for the first host only, and they come in headers of any name.
        headers = Object.fromEntries(Object.entries(headers).filter(([name]) => HARMLESS_HEADERS.has(name)));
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
  const { storageState } = options;
  return new RequestContext(options, typeof storageState === 'string' ? JSON.parse(await readFile(storageState, 'utf8')) as StorageState : storageState);
}
