// Loads the modules that the Rust side compiled. V8 compiles each of them once per process, as a
// function. That function runs once per slot, so slots share the code but none of the state.
import { existsSync, readFileSync } from 'node:fs';
import Module, { createRequire, findPackageJSON, isBuiltin } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { types } from 'node:util';
import { constants, Script } from 'node:vm';

export interface CompiledModule {
  kind: 'module' | 'commonJs' | 'json';
  path: string;
  /**
   * The body of a function. Modules have the form that Vite's module runner uses as well, except that they yield what
   * they import. JSON as it is.
   */
  code: string;
  /** Whether a module has an `await` outside of functions. */
  waits: boolean;
  /** Import specifier to URL. Anything missing here is left to Node. */
  imports: Map<string, string>;
  shared: boolean;
  /** Whether it is used as it is on disk, because the compiler never saw it. */
  adopted?: boolean;
}

type Namespace = Record<string, unknown>;
interface Details { importedNames?: string[] }
type Import = (specifier: string, details?: Details) => Namespace | Pending;
type ImportLater = (specifier: unknown, options?: ImportCallOptions) => Promise<Namespace>;
type Require = ((specifier: string) => unknown) & Pick<NodeJS.Require, 'resolve' | 'cache' | 'extensions' | 'main'>;
type Steps = Generator<Namespace | Pending, void, Namespace | undefined>;
type LaterSteps = AsyncGenerator<Namespace | Pending, void, Namespace | undefined>;
type Body = (
  exports: Namespace, meta: object, load: Import, loadLater: ImportLater, exportAll: (source: Namespace) => void,
  require?: Require, module?: Module, filename?: string, dirname?: string
) => Steps | LaterSteps;
type CommonBody = (exports: unknown, require: Require, module: Module, filename: string, dirname: string, loadLater: ImportLater) => void;

/** An import that is not there yet. */
class Pending {
  readonly wait: () => Promise<Namespace>;
  /** For whoever cannot wait. Throws if there is no other way. */
  readonly now: () => Namespace;

  constructor(wait: () => Promise<Namespace>, now: () => Namespace) {
    this.wait = wait;
    this.now = now;
  }
}

/** One evaluated copy of a module. */
interface Instance {
  exports: Namespace;
  done: boolean;
  /** Why it stopped. */
  failure?: { error: unknown };
  /** Once it ran to its end. */
  finished(): Promise<void>;
  /** Runs the rest of it without waiting, for `require`. If that is not possible, it throws and the module can still be imported. */
  finishNow(): void;
  /** The import that keeps it from continuing. */
  waitingFor?: Instance;
  /** What `require` returns is in here, for files that are no modules. */
  common: boolean;
  /** What CommonJS code knows it as. */
  module?: Module;
  /** Modules with an `export *` from this one, as long as it may still get more names. */
  followers: Instance[];
}

export type Instances = Map<string, Instance>;

const PARAMETERS = '__vite_ssr_exports__, __vite_ssr_import_meta__, __vite_ssr_import__, __vite_ssr_dynamic_import__, __vite_ssr_exportAll__';
// Modules that are written for a compiler to CommonJS expect more. They may define the same names again, in the inner block.
const COMPILED_PARAMETERS = `${PARAMETERS}, require, module, __filename, __dirname`;
const COMMON_HEAD = '(function (exports, require, module, __filename, __dirname, __vite_ssr_dynamic_import__) {';
/** What a default export without a name is called in compiled code. */
export const UNNAMED = '__vite_ssr_export_default__';
/** Tells the resolve hook in `bootstrap.js` which module an import comes from. */
export const FROM = 'spectrum-from:';

let modules = new Map<string, CompiledModule>();
let runPackage = <T>(load: () => T): T => load();
/** Whether packages are found and loaded as by `require`. Some have another build for that. */
let requirePackages = false;
const bodies = new Map<string, Body | CommonBody>();
const owners = new WeakMap<Namespace, Instance>();
const packages = new Map<string, Namespace>();
/** Where `require` leads. All slots get the same answer. */
const addresses = new Map<string, string>();
/** Packages that are on their way. Until then, Node refuses to load them at once. */
const arriving = new Set<Promise<unknown>>();
/** What belongs to no slot: shared modules, and everything in processes without slots. */
const outside: Instances = new Map();

export function configureModules(options: {
  modules: Map<string, CompiledModule>; runPackage?: typeof runPackage; requirePackages?: boolean;
}): void {
  modules = options.modules;
  runPackage = options.runPackage ?? runPackage;
  requirePackages = options.requirePackages ?? false;
}

/** Imports a file by its path, into a slot or outside of all slots. */
export async function importFile(path: string, instances: Instances = outside): Promise<Namespace> {
  const url = pathToFileURL(path).href;
  return modules.has(url) ? importModule(url, instances) : await import(url);
}

async function importModule(url: string, instances: Instances): Promise<Namespace> {
  if (hasToWait(url, instances)) {
    await arrivals();
  }
  const instance = instanceOf(url, instances);
  if (!instance.done) {
    await instance.finished();
  }
  return instance.exports;
}

/** A shared module that failed may work the next time, but slots that start over do not load it again. */
export function forgetFailures(): void {
  for (const [url, { failure }] of outside) {
    if (failure) {
      outside.delete(url);
    }
  }
}

/** CommonJS files run at once, so what they need must not be on its way. */
const hasToWait = (url: string, instances: Instances): boolean => (
  arriving.size > 0 && instances !== outside && !instances.has(url) && modules.get(url)!.kind === 'commonJs'
);

async function arrivals(): Promise<void> {
  while (arriving.size > 0) {
    await Promise.allSettled(arriving);
  }
}

function arrival(loading: Promise<Namespace>): Promise<Namespace> {
  const settled = () => void arriving.delete(loading);
  arriving.add(loading);
  loading.then(settled, settled);
  return loading;
}

function bodyOf<B extends Body | CommonBody>(url: string, code: string, head: string, tail: string): B {
  let body = bodies.get(url);
  if (!body) {
    body = new Script(`${head}${code}\n${tail}`, {
      filename: url,
      columnOffset: -head.length,
      // Only for code that is made from text. Everywhere else, the compiler has replaced `import()`.
      importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER
    }).runInThisContext() as B;
    bodies.set(url, body);
  }
  return body as B;
}

/** `parent` is the CommonJS module that asks for it with `require`. */
function instanceOf(url: string, importing: Instances, importer?: Instance, parent?: Module): Instance {
  const compiled = modules.get(url)!;
  const instances = compiled.shared ? outside : importing;
  const known = instances.get(url);
  if (known) {
    if (parent && known.module && !parent.children.includes(known.module)) {
      parent.children.push(known.module);
    }
    return known;
  }
  return compiled.kind === 'module' ? new ModuleInstance(url, compiled, instances, importer, parent) : commonInstance(url, compiled, instances, parent ?? parentOf(importer));
}

/** Where imports stand for `require`, whoever imports something is its parent. */
const parentOf = (importer?: Instance): Module | undefined => (requirePackages ? importer?.module : undefined);

/** There can be many thousands of these, and most of them are done before anybody asks. */
class ModuleInstance implements Instance {
  readonly exports: Namespace = Object.create(null, { [Symbol.toStringTag]: { value: 'Module' } });
  done = false;
  failure?: { error: unknown };
  waitingFor?: Instance;
  readonly common = false;
  module?: Module;
  readonly followers: Instance[] = [];
  private readonly url: string;
  private readonly compiled: CompiledModule;
  private readonly instances: Instances;
  /** The code that is left to run. */
  private steps?: Steps | LaterSteps;
  private running = false;
  private waiting?: Pending;
  private settled?: PromiseWithResolvers<void>;

  constructor(url: string, compiled: CompiledModule, instances: Instances, importer?: Instance, parent?: Module) {
    this.url = url;
    this.compiled = compiled;
    this.instances = instances;
    const { path, waits, imports } = compiled;
    const head = `(${waits ? 'async ' : ''}function* (${requirePackages ? COMPILED_PARAMETERS : PARAMETERS}) {"use strict";{`;
    const body = bodyOf<Body>(url, compiled.code, head, '}})');
    instances.set(url, this);
    owners.set(this.exports, this);
    if (importer) {
      // Its body starts to run below, and may already lead back to the importer.
      importer.waitingFor = this;
    }
    const meta = {
      url, filename: path, dirname: dirname(path), main: false,
      resolve: (specifier: string) => imports.get(specifier) ?? resolve(specifier, url)
    };
    let extra: Parameters<Body> extends [any, any, any, any, any, ...infer Extra] ? Extra : never = [];
    if (requirePackages) {
      const module = commonModule(path, parent ?? parentOf(importer));
      const require = requireFrom(url, compiled, instances, module);
      this.module = Object.assign(module, { exports: this.exports, require });
      extra = [require, module, path, meta.dirname];
    }
    this.steps = body(
      this.exports, meta, (specifier, details) => this.load(specifier, details), importLater(url, compiled, instances),
      source => exportAll(this, source), ...extra
    );
    if (waits) {
      this.runLater(this.steps as LaterSteps).catch(error => this.fail(error));
      return;
    }
    try {
      this.proceed();
    } catch {
      // Whoever imports the module reports the error.
      return;
    }
    if (this.waiting) {
      this.follow().catch(error => this.fail(error));
    }
  }

  finished(): Promise<void> {
    if (!this.settled) {
      this.settled = Promise.withResolvers();
      this.settled.promise.catch(() => {});
      this.settle();
    }
    return this.settled.promise;
  }

  finishNow(): void {
    const { compiled: { path, waits } } = this;
    if (this.failure) {
      throw this.failure.error;
    }
    if (waits && !this.done) {
      throw refusal('ERR_REQUIRE_ASYNC_MODULE', `${path} has an \`await\` outside of functions, so it cannot be loaded at once`);
    }
    if (this.running) {
      throw refusal('ERR_REQUIRE_CYCLE_MODULE', `${path} is still loading, because what it imports leads back to it`);
    }
    while (this.waiting) {
      this.proceed(this.waiting.now());
    }
  }

  /** What the module gets for an import. */
  private load(specifier: string, details?: Details): Namespace | Pending {
    const { url, compiled, instances } = this;
    const target = compiled.imports.get(specifier);
    if (target === undefined || !modules.has(target)) {
      const name = target ?? specifier;
      const loaded = isLoader(name) ? ownLoader(instances) : knownPackage(name, url);
      return loaded ? checked(loaded, specifier, details) : new Pending(
        async () => checked(await importPackage(name, url), specifier, details),
        () => checked(packageNow(name, url), specifier, details)
      );
    }
    if (hasToWait(target, instances)) {
      return new Pending(async () => {
        await arrivals();
        const names = this.loadOwn(target, specifier, details);
        return names instanceof Pending ? names.wait() : names;
      }, () => {
        const names = this.loadOwn(target, specifier, details);
        return names instanceof Pending ? names.now() : names;
      });
    }
    return this.loadOwn(target, specifier, details);
  }

  private loadOwn(target: string, specifier: string, details?: Details): Namespace | Pending {
    const imported = instanceOf(target, this.instances, this);
    this.waitingFor = undefined;
    if (imported.done) {
      return checked(imported.exports, specifier, details);
    }
    // In a cycle somebody has to continue first, with the exports that are there so far.
    for (let each: Instance | undefined = imported; each; each = each.waitingFor) {
      if (each === this) {
        return imported.exports;
      }
    }
    this.waitingFor = imported;
    const arrived = () => {
      this.waitingFor = undefined;
      return checked(imported.exports, specifier, details);
    };
    return new Pending(() => imported.finished().then(arrived), () => {
      imported.finishNow();
      return arrived();
    });
  }

  /** Runs it up to an import that is not there yet, or to its end. */
  private proceed(names?: Namespace): void {
    this.running = true;
    try {
      const steps = this.steps as Steps;
      let step = steps.next(names);
      while (!step.done && !(step.value instanceof Pending)) {
        step = steps.next(step.value);
      }
      this.waiting = step.done ? undefined : step.value as Pending;
      if (step.done) {
        this.complete();
      }
    } catch (error) {
      this.fail(error);
      throw error;
    } finally {
      this.running = false;
    }
  }

  /** Continues with each import that arrives. */
  private async follow(): Promise<void> {
    while (this.waiting) {
      // Whoever cannot wait goes first. Node refuses to load a package at once that it already imports.
      await undefined;
      const current: Pending | undefined = this.waiting;
      const names = await current?.wait();
      if (current && this.waiting === current) {
        this.proceed(names);
      }
    }
  }

  private async runLater(steps: LaterSteps): Promise<void> {
    let step = await steps.next();
    while (!step.done) {
      step = await steps.next(step.value instanceof Pending ? await step.value.wait() : step.value);
    }
    this.complete();
  }

  private complete(): void {
    this.done = true;
    this.steps = undefined;
    if (this.module) {
      this.module.loaded = true;
    }
    arrange(this.exports);
    this.followers.splice(0).forEach(follower => exportAll(follower, this.exports));
    this.settle();
  }

  private fail(error: unknown): void {
    if (!this.done && !this.failure) {
      this.failure = { error };
      this.steps = undefined;
      this.waiting = undefined;
      this.settle();
    }
  }

  private settle(): void {
    if (this.done) {
      this.settled?.resolve();
    } else if (this.failure) {
      this.settled?.reject(this.failure.error);
    }
  }
}

const refusal = (code: string, message: string): Error => Object.assign(new Error(message), { code });

function importLater(url: string, { imports }: Pick<CompiledModule, 'imports'>, instances: Instances): ImportLater {
  return async (specifier, options) => {
    const name = String(specifier);
    if (isLoader(name)) {
      return ownLoader(instances);
    }
    if (requirePackages && !imports.has(name) && !/^(\.|\/|\w+:)/.test(name)) {
      return importPackage(name, url);
    }
    const target = imports.get(name) ?? resolve(name, url);
    // There is one copy for each slot, whatever comes after the path.
    const [address] = target.split(/[?#]/);
    if (isOwn(address)) {
      return importModule(address, instances);
    }
    if (/^file:.*\.[mc]?tsx?$/.test(address) && !address.includes('/node_modules/') && existsSync(fileURLToPath(address))) {
      throw new Error(`${fileURLToPath(address)} is imported by a computed path, so it was not compiled. `
        + 'Add a pattern that matches it to "include" in spectrum.config.json.');
    }
    return arrival(runPackage(() => import(target, options)));
  };
}

/**
 * Whether slots get their own copies of a file. The compiler does not see files that only a computed path leads to, but
 * CommonJS and JSON work without it.
 */
function isOwn(url: string): boolean {
  if (modules.has(url)) {
    return true;
  }
  if (!/^file:.*\.(c?js|json)$/.test(url) || url.includes('/node_modules/')) {
    return false;
  }
  const path = fileURLToPath(url);
  const kind = path.endsWith('.json') ? 'json' : 'commonJs';
  try {
    if (path.endsWith('.js') && JSON.parse(readFileSync(findPackageJSON(url)!, 'utf8')).type === 'module') {
      return false;
    }
  } catch {
    // No package says what it is.
  }
  try {
    const code = readFileSync(path, 'utf8').replace(/^(\ufeff|#!.*)+/, '');
    if (kind === 'commonJs') {
      // Fails for modules, which Node has to load.
      bodyOf<CommonBody>(url, code, COMMON_HEAD, '})');
    }
    modules.set(url, { kind, path, code, waits: false, imports: new Map(), shared: false, adopted: true });
    return true;
  } catch {
    return false;
  }
}

/** Gives a module that has run the order and names that it would have in Node. */
function arrange(exports: Namespace): void {
  // Tests may be made from a list of what a module exports.
  const names = Object.keys(exports);
  const sorted = names.toSorted();
  if (names.some((name, index) => name !== sorted[index])) {
    for (const name of sorted) {
      const property = Object.getOwnPropertyDescriptor(exports, name)!;
      delete exports[name];
      Object.defineProperty(exports, name, property);
    }
  }
  try {
    const { default: value } = exports;
    if (typeof value === 'function' && value.name === UNNAMED) {
      Object.defineProperty(value, 'name', { value: 'default', configurable: true });
    }
  } catch {
    // It comes from a module that has to wait for this one.
  }
}

/** JSON and CommonJS, which are complete as soon as they ran. */
function commonInstance(url: string, compiled: CompiledModule, instances: Instances, parent?: Module): Instance {
  const { kind, code, path } = compiled;
  const module = commonModule(path, parent);
  const exports: Namespace = Object.create(null, { [Symbol.toStringTag]: { value: 'Module' } });
  const instance: Instance = { exports, done: false, finished: async () => {}, finishNow() {}, common: true, module, followers: [] };
  instances.set(url, instance);
  if (kind === 'json') {
    module.exports = JSON.parse(code);
  } else {
    const body = bodyOf<CommonBody>(url, code, COMMON_HEAD, '})');
    const require = requireFrom(url, compiled, instances, module);
    Object.assign(module, { require });
    try {
      body.call(module.exports, module.exports, require, module, path, dirname(path), importLater(url, compiled, instances));
    } catch (error) {
      // As in Node, the next import tries again.
      instances.delete(url);
      parent?.children.splice(parent.children.indexOf(module), 1);
      throw error;
    }
  }
  module.loaded = true;
  instance.done = true;
  // Where imports stand for `require`, a file that was compiled from a module keeps its own default.
  describeExports(exports, module.exports, kind === 'commonJs', requirePackages);
  return instance;
}

/** Fills a namespace with what an import finds in something that is no module. */
function describeExports(names: Namespace, value: any, hasNames: boolean, mayKeepDefault: boolean): Namespace {
  const isObject = hasNames && value !== null && ['object', 'function'].includes(typeof value);
  const keepsDefault = mayKeepDefault && isObject && Boolean(value.__esModule);
  for (const name of isObject ? Object.keys(value) : []) {
    if (name !== 'default') {
      Object.defineProperty(names, name, { enumerable: true, get: () => value[name] });
    }
  }
  return Object.defineProperty(names, 'default', { enumerable: true, get: () => (keepsDefault ? value.default : value) });
}

/** Where the files of a folder find their packages. */
const packageFolders = new Map<string, string[]>();

function packageFoldersOf(folder: string): string[] {
  let folders = packageFolders.get(folder);
  if (!folders) {
    const above = dirname(folder);
    folders = above === folder ? [] : packageFoldersOf(above);
    if (basename(folder) !== 'node_modules') {
      folders = [join(folder, 'node_modules'), ...folders];
    }
    packageFolders.set(folder, folders);
  }
  return folders;
}

/** What CommonJS code calls `module`. */
function commonModule(path: string, parent?: Module): Module {
  const module = new Module(path, parent);
  module.filename = path;
  module.paths = packageFoldersOf(module.path).slice();
  return module;
}

function requireFrom(url: string, { imports }: Pick<CompiledModule, 'imports'>, instances: Instances, parent?: Module): Require {
  let native: NodeJS.Require | undefined;
  const nodes = () => (native ??= createRequire(url));
  /** Where something leads that the compiler left to Node, or could not know. */
  const find = (specifier: string): string | undefined => {
    if (isBuiltin(specifier)) {
      return undefined;
    }
    const key = packageKey(specifier, url);
    let address = addresses.get(key);
    if (address === undefined) {
      try {
        address = pathToFileURL(nodes().resolve(specifier)).href;
        addresses.set(key, address);
      } catch {
        // Loading it fails as well, and explains it better.
      }
    }
    return address;
  };
  const require = (specifier: string) => {
    if (isLoader(specifier)) {
      return ownLoader(instances).default;
    }
    const target = imports.get(specifier);
    const address = target ?? find(specifier);
    if (address === undefined || !isOwn(address)) {
      return runPackage(() => nodes()(target === undefined ? specifier : fileURLToPath(target)));
    }
    parent ??= commonModule(fileURLToPath(url));
    const instance = instanceOf(address, instances, undefined, parent);
    if (instance.common) {
      return instance.module!.exports;
    }
    try {
      instance.finishNow();
    } catch (error) {
      const { code, message } = error as NodeJS.ErrnoException;
      throw code?.startsWith('ERR_REQUIRE_') ? refusal(code, `require('${specifier}') failed: ${message}. Use \`import\` instead.`) : error;
    }
    const exports = required(instance.exports);
    // From now on it is in the list of what the parent asked for.
    instance.module ??= Object.assign(commonModule(fileURLToPath(address), parent), { exports, loaded: true });
    return exports;
  };
  let cache: NodeJS.Require['cache'] | undefined;
  return Object.defineProperties(require, {
    resolve: { enumerable: true, get: () => nodes().resolve },
    extensions: { enumerable: true, get: () => nodes().extensions },
    cache: { enumerable: true, get: () => (cache ??= cacheOf(nodes().cache, instances)) },
    // No file of the project is what was started. In a module this must also differ from a `module` that is not there.
    main: { enumerable: true, value: null }
  }) as unknown as Require;
}

const views = new WeakMap<Namespace, Namespace>();

/** What `require` returns for a module. Compiled code looks for `__esModule` to know whether there is a default. */
function required(exports: Namespace): unknown {
  if ('module.exports' in exports) {
    return exports['module.exports'];
  }
  if (!('default' in exports) || '__esModule' in exports) {
    return exports;
  }
  let view = views.get(exports);
  if (!view) {
    view = Object.create(null, { [Symbol.toStringTag]: { value: 'Module' }, __esModule: { enumerable: true, value: true } }) as Namespace;
    for (const name of Object.keys(exports)) {
      Object.defineProperty(view, name, { enumerable: true, get: () => exports[name] });
    }
    views.set(exports, view);
  }
  return view;
}

/** `require.cache` with the files of the project. After a file was deleted from it, `require` runs it again. */
function cacheOf(cache: NodeJS.Require['cache'], instances: Instances): NodeJS.Require['cache'] {
  const find = (path: string | symbol) => {
    const url = typeof path === 'string' && /^([/\\]|\w:)/.test(path) ? pathToFileURL(path).href : '';
    const holder = modules.get(url)?.shared ? outside : instances;
    const instance = holder.get(url);
    return instance?.common ? { module: instance.module, forget: () => holder.delete(url) } : undefined;
  };
  return new Proxy(cache, {
    has: (target, path) => find(path) !== undefined || Reflect.has(target, path),
    get: (target, path) => find(path)?.module ?? Reflect.get(target, path),
    ownKeys(target) {
      const own = [...instances, ...outside].filter(([, { common }]) => common).map(([url]) => fileURLToPath(url));
      return [...new Set([...Reflect.ownKeys(target), ...own])];
    },
    getOwnPropertyDescriptor(target, path) {
      const value = find(path)?.module;
      return value ? { value, writable: true, enumerable: true, configurable: true } : Reflect.getOwnPropertyDescriptor(target, path);
    },
    deleteProperty(target, path) {
      find(path)?.forget();
      return Reflect.deleteProperty(target, path);
    }
  });
}

const isLoader = (specifier: string): boolean => specifier === 'node:module' || specifier === 'module';
const loaders = new WeakMap<Instances, Namespace>();

/** `node:module`, with a `createRequire` that finds the copies of this slot. */
function ownLoader(instances: Instances): Namespace {
  let names = loaders.get(instances);
  if (!names) {
    const createOwn = (from: string | URL) => {
      // Node checks what it is given.
      createRequire(from);
      const url = String(from).startsWith('file:') ? String(from) : pathToFileURL(String(from)).href;
      return requireFrom(url, modules.get(url) ?? { imports: new Map() }, instances);
    };
    const own: typeof Module = new Proxy(Module, {
      get: (target, name) => (name === 'createRequire' ? createOwn : name === 'Module' ? own : Reflect.get(target, name))
    });
    names = describeExports(Object.create(null) as Namespace, own, true, false);
    loaders.set(instances, names);
  }
  return names;
}

const resolve = (specifier: string, from: string): string => import.meta.resolve(FROM + JSON.stringify([specifier, from]));

/** Packages and Node's own modules exist once per process. Modules of one folder find the same packages. */
const packageKey = (specifier: string, from: string): string => (
  `${specifier}\0${isBuiltin(specifier) ? '' : from.slice(0, from.lastIndexOf('/'))}`
);

function knownPackage(specifier: string, from: string): Namespace | undefined {
  const key = packageKey(specifier, from);
  const known = packages.get(key) ?? (requirePackages ? requirePackage(specifier, from) : undefined);
  if (known) {
    packages.set(key, known);
  }
  return known;
}

async function importPackage(specifier: string, from: string): Promise<Namespace> {
  let names = knownPackage(specifier, from);
  if (!names) {
    names = await arrival(runPackage(() => import(FROM + JSON.stringify([specifier, from])) as Promise<Namespace>));
    packages.set(packageKey(specifier, from), names);
  }
  return names;
}

/** The same package as from an import, for a module that cannot wait. */
function packageNow(specifier: string, from: string): Namespace {
  const known = knownPackage(specifier, from);
  if (known) {
    return known;
  }
  const address = isBuiltin(specifier) ? specifier : resolve(specifier, from);
  const value = runPackage(() => createRequire(from)(address.startsWith('file:') ? fileURLToPath(address) : address));
  return types.isModuleNamespaceObject(value)
    ? value as Namespace
    : describeExports(Object.create(null) as Namespace, value, !address.endsWith('.json'), false);
}

const requiredPackages = new WeakMap<object, Namespace>();

/** What an import becomes when it is compiled to `require`. Nothing if the package only works as a module. */
function requirePackage(specifier: string, from: string): Namespace | undefined {
  let value: unknown;
  try {
    value = runPackage(() => createRequire(from)(specifier.startsWith('file:') ? fileURLToPath(specifier) : specifier));
  } catch (error) {
    if (['ERR_REQUIRE_ASYNC_MODULE', 'ERR_REQUIRE_ESM', 'ERR_PACKAGE_PATH_NOT_EXPORTED'].includes((error as NodeJS.ErrnoException)?.code ?? '')) {
      return undefined;
    }
    throw error;
  }
  if (value === null || !['object', 'function'].includes(typeof value)) {
    return { default: value };
  }
  const exports = value as Namespace;
  let names = requiredPackages.get(exports);
  if (!names) {
    names = Object.create(Object.getPrototypeOf(exports)) as Namespace;
    for (const name of Object.getOwnPropertyNames(exports)) {
      Object.defineProperty(names, name, {
        enumerable: Object.prototype.propertyIsEnumerable.call(exports, name), configurable: true, get: () => exports[name]
      });
    }
    if (!exports.__esModule) {
      Object.defineProperty(names, 'default', { enumerable: true, value: exports });
    }
    requiredPackages.set(exports, names);
  }
  return names;
}

function checked(exports: Namespace, specifier: string, details?: Details): Namespace {
  // Compiled to `require`, a missing name is just undefined.
  const missing = requirePackages ? undefined : details?.importedNames?.find(name => !(name in exports));
  if (missing !== undefined) {
    throw new SyntaxError(`The requested module '${specifier}' does not provide an export named '${missing}'`);
  }
  return exports;
}

/** `export * from`. In a cycle the source may not have all of its names yet, so they are added once they appear. */
function exportAll(instance: Instance, source: Namespace): void {
  const { exports, followers } = instance;
  const origin = owners.get(source);
  if (origin && !origin.done && !origin.followers.includes(instance)) {
    origin.followers.push(instance);
  }
  let added = false;
  for (const name of Object.keys(source)) {
    if (name !== 'default' && !(name in exports)) {
      Object.defineProperty(exports, name, { enumerable: true, configurable: true, get: () => source[name] });
      added = true;
    }
  }
  if (added) {
    if (instance.done) {
      arrange(exports);
    }
    followers.forEach(follower => exportAll(follower, exports));
  }
}

/** Files of the project that Node loaded itself, by address. */
const served = new Map<string, Instance>();

/**
 * What Node gets when it loads a file of the project itself, because a package or generated code asks for it: a module
 * that passes on the exports of a copy outside of all slots. Nothing if Node can read the file as it is.
 */
export function sourceFor(url: string): { format: 'module' | 'commonjs'; source: string } | undefined {
  const [address] = url.split(/[?#]/);
  const compiled = modules.get(address);
  if (compiled?.kind === 'commonJs' && address.endsWith('.cts')) {
    return { format: 'commonjs', source: compiled.code.replaceAll('__vite_ssr_dynamic_import__(', 'import(') };
  }
  if (compiled?.kind !== 'module') {
    return undefined;
  }
  // Whoever adds something to the address wants to load the file again.
  const instance = instanceOf(address, url === address ? outside : new Map());
  served.set(url, instance);
  try {
    instance.finishNow();
  } catch (error) {
    if (instance.failure) {
      throw error;
    }
  }
  const names = instance.done ? Object.keys(instance.exports) : exportedNames(address);
  return {
    format: 'module',
    source: [
      `import { servedModule } from ${JSON.stringify(import.meta.url)};`,
      `const names = ${instance.done ? '' : 'await '}servedModule(${JSON.stringify(url)});`,
      ...names.map((name, index) => `const name${index} = names[${JSON.stringify(name)}];`),
      `export { ${names.map((name, index) => `name${index} as ${JSON.stringify(name)}`).join(', ')} };`
    ].join('\n')
  };
}

export function servedModule(url: string): Namespace | Promise<Namespace> {
  const instance = served.get(url)!;
  return instance.done ? instance.exports : instance.finished().then(() => instance.exports);
}

/** What a module that has not run yet is going to export, as far as the project's own files tell. */
function exportedNames(url: string, seen = new Set<string>()): string[] {
  const { code, imports } = modules.get(url)!;
  seen.add(url);
  const text = '("(?:[^"\\\\]|\\\\.)*")';
  const find = (pattern: string) => [...code.matchAll(new RegExp(`^${pattern}`, 'gm'))].map(([, ...found]) => found);
  const sources = new Map(find(`const (__vite_ssr_import_\\d+__) = yield __vite_ssr_import__\\(${text}`) as [string, string][]);
  const passedOn = find('__vite_ssr_exportAll__\\((\\w+)\\)').flatMap(([name]) => {
    const target = imports.get(JSON.parse(sources.get(name)!) as string);
    return target && modules.get(target)?.kind === 'module' && !seen.has(target) ? exportedNames(target, seen) : [];
  });
  const own = find(`Object\\.defineProperty\\(__vite_ssr_exports__, ${text}`).map(([name]) => JSON.parse(name) as string);
  return [...new Set([...own, ...passedOn.filter(name => name !== 'default')])];
}
