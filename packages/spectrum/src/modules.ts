// Loads the modules that the Rust side compiled. V8 compiles each of them once per process, as a
// function. That function runs once per slot, so slots share the code but none of the state.
import { existsSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Script } from 'node:vm';

export interface CompiledModule {
  kind: 'module' | 'commonJs' | 'json';
  path: string;
  /** A function body, for modules in the form that Vite's module runner uses as well. JSON as it is. */
  code: string;
  /** Import specifier to URL. Anything missing here is left to Node. */
  imports: Map<string, string>;
  shared: boolean;
}

type Namespace = Record<string, unknown>;
type Import = (specifier: string, details?: { importedNames?: string[] }) => Namespace | Promise<Namespace>;
type Require = ((specifier: string) => unknown) & Pick<NodeJS.Require, 'resolve' | 'cache' | 'main'>;
type Body = (
  exports: Namespace, meta: object, load: Import, loadLater: (specifier: unknown, options?: ImportCallOptions) => Promise<Namespace>,
  exportAll: (source: Namespace) => void, require?: Require, module?: CommonModule, filename?: string, dirname?: string
) => Promise<void>;
type CommonBody = (exports: unknown, require: Require, module: CommonModule, filename: string, dirname: string) => void;
interface CommonModule { exports: unknown; id: string; filename: string; loaded: boolean }

/** One evaluated copy of a module. */
interface Instance {
  exports: Namespace;
  finished: Promise<void>;
  done: boolean;
  /** The import that keeps it from continuing. */
  waitingFor?: Instance;
  /** What `require` returns, for files that are no modules. */
  common?: { exports: unknown };
  /** Modules with an `export *` from this one, as long as it may still get more names. */
  followers: Instance[];
}

export type Instances = Map<string, Instance>;

const PARAMETERS = '__vite_ssr_exports__, __vite_ssr_import_meta__, __vite_ssr_import__, __vite_ssr_dynamic_import__, __vite_ssr_exportAll__';
const HEAD = `(async function (${PARAMETERS}) {"use strict";{`;
// Modules that are written for a compiler to CommonJS expect more. They may define the same names again, in the inner block.
const COMPILED_HEAD = `(async function (${PARAMETERS}, require, module, __filename, __dirname) {"use strict";{`;
const COMMON_HEAD = '(function (exports, require, module, __filename, __dirname) {';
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
  return modules.has(url) ? evaluated(instanceOf(url, instances)) : await import(url);
}

const evaluated = ({ exports, finished }: Instance): Promise<Namespace> => finished.then(() => exports);

function bodyOf<B extends Body | CommonBody>(url: string, code: string, head: string, tail: string): B {
  let body = bodies.get(url);
  if (!body) {
    body = new Script(`${head}${code}\n${tail}`, { filename: url, columnOffset: -head.length }).runInThisContext() as B;
    bodies.set(url, body);
  }
  return body as B;
}

function instanceOf(url: string, importing: Instances, importer?: Instance): Instance {
  const module = modules.get(url)!;
  const instances = module.shared ? outside : importing;
  const known = instances.get(url);
  if (known) {
    return known;
  }
  if (module.kind !== 'module') {
    return commonInstance(url, module, instances);
  }
  const body = bodyOf<Body>(url, module.code, requirePackages ? COMPILED_HEAD : HEAD, '}})');
  const exports: Namespace = Object.create(null, { [Symbol.toStringTag]: { value: 'Module' } });
  const { promise: finished, resolve: finish, reject: fail } = Promise.withResolvers<void>();
  const instance: Instance = { exports, finished, done: false, followers: [] };
  instances.set(url, instance);
  owners.set(exports, instance);
  if (importer) {
    // Its body starts to run below, and may already lead back to the importer.
    importer.waitingFor = instance;
  }

  const load: Import = (specifier, details) => {
    const target = module.imports.get(specifier);
    if (target === undefined || !modules.has(target)) {
      const loaded = importPackage(target ?? specifier, url);
      return loaded instanceof Promise ? loaded.then(names => checked(names, specifier, details)) : checked(loaded, specifier, details);
    }
    const imported = instanceOf(target, instances, instance);
    if (imported.done) {
      return checked(imported.exports, specifier, details);
    }
    // In a cycle somebody has to continue first, with the exports that are there so far.
    instance.waitingFor = undefined;
    for (let each: Instance | undefined = imported; each; each = each.waitingFor) {
      if (each === instance) {
        return imported.exports;
      }
    }
    instance.waitingFor = imported;
    return imported.finished.then(() => {
      instance.waitingFor = undefined;
      return checked(imported.exports, specifier, details);
    });
  };

  const loadLater = async (specifier: unknown, options?: ImportCallOptions): Promise<Namespace> => {
    const name = String(specifier);
    if (requirePackages && !module.imports.has(name) && !/^(\.|\/|\w+:)/.test(name)) {
      return importPackage(name, url);
    }
    const target = module.imports.get(name) ?? resolve(name, url);
    // There is one copy for each slot, whatever comes after the path.
    const [address] = target.split(/[?#]/);
    if (modules.has(address)) {
      return evaluated(instanceOf(address, instances));
    }
    if (/^file:.*\.[mc]?tsx?$/.test(address) && !address.includes('/node_modules/') && existsSync(fileURLToPath(address))) {
      throw new Error(`${fileURLToPath(address)} is imported by a computed path, so it was not compiled. `
        + 'Add a pattern that matches it to "include" in spectrum.config.json.');
    }
    return runPackage(() => import(target, options));
  };

  const path = fileURLToPath(url);
  const meta = {
    url, filename: path, dirname: dirname(path), main: false,
    resolve: (specifier: string) => module.imports.get(specifier) ?? resolve(specifier, url)
  };
  // Whoever imports the module reports the error.
  finished.catch(() => {});
  const extra: Parameters<Body> extends [any, any, any, any, any, ...infer Extra] ? Extra : never = requirePackages
    ? [requireFrom(url, module, instances), { exports, id: path, filename: path, loaded: false }, path, meta.dirname]
    : [];
  body(exports, meta, load, loadLater, source => exportAll(instance, source), ...extra).then(() => {
    instance.done = true;
    complete(exports);
    instance.followers.splice(0).forEach(follower => exportAll(follower, exports));
    finish();
  }, fail);
  return instance;
}

/** Gives a module that has run the order and names that it would have in Node. */
function complete(exports: Namespace): void {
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
function commonInstance(url: string, { kind, code, imports, path }: CompiledModule, instances: Instances): Instance {
  const common: CommonModule = { exports: {}, id: path, filename: path, loaded: false };
  const exports: Namespace = Object.create(null, { [Symbol.toStringTag]: { value: 'Module' } });
  const instance: Instance = { exports, finished: Promise.resolve(), done: false, followers: [], common };
  instances.set(url, instance);
  if (kind === 'json') {
    common.exports = JSON.parse(code);
  } else {
    const body = bodyOf<CommonBody>(url, code, COMMON_HEAD, '})');
    try {
      body.call(common.exports, common.exports, requireFrom(url, { imports }, instances), common, path, dirname(path));
    } catch (error) {
      // As in Node, the next import tries again.
      instances.delete(url);
      throw error;
    }
  }
  common.loaded = true;
  instance.done = true;
  const value = common.exports;
  const isObject = kind === 'commonJs' && value !== null && ['object', 'function'].includes(typeof value);
  // Like Node, except where imports stand for `require`: then a file that was compiled from a module keeps its own default.
  const keepsDefault = requirePackages && isObject && Boolean((value as Namespace).__esModule);
  for (const name of isObject ? Object.keys(value as object) : []) {
    if (name !== 'default') {
      Object.defineProperty(exports, name, { enumerable: true, get: () => (value as Namespace)[name] });
    }
  }
  Object.defineProperty(exports, 'default', { enumerable: true, get: () => (keepsDefault ? (value as Namespace).default : value) });
  return instance;
}

function requireFrom(url: string, { imports }: Pick<CompiledModule, 'imports'>, instances: Instances): Require {
  let native: NodeJS.Require | undefined;
  const nodes = () => (native ??= createRequire(url));
  const require = (specifier: string) => {
    const target = imports.get(specifier);
    if (target === undefined || !modules.has(target)) {
      return runPackage(() => nodes()(target === undefined ? specifier : fileURLToPath(target)));
    }
    const { common, done, exports } = instanceOf(target, instances);
    if (!common && !done) {
      throw new Error(`require('${specifier}') leads to a module with \`import\` or \`export\`, which cannot be loaded at once. Use \`import\` for it.`);
    }
    return common ? common.exports : exports;
  };
  return Object.defineProperties(require, {
    resolve: { get: () => nodes().resolve },
    cache: { get: () => nodes().cache },
    // No file of the project is what was started. In a module this must also differ from a `module` that is not there.
    main: { value: null }
  }) as unknown as Require;
}

const resolve = (specifier: string, from: string): string => import.meta.resolve(FROM + JSON.stringify([specifier, from]));

/** Packages and Node's own modules exist once per process. */
function importPackage(specifier: string, from: string): Namespace | Promise<Namespace> {
  // Modules of one folder find the same packages.
  const key = `${specifier}\0${isBuiltin(specifier) ? '' : from.slice(0, from.lastIndexOf('/'))}`;
  const known = packages.get(key) ?? (requirePackages ? requirePackage(specifier, from) : undefined);
  if (known) {
    packages.set(key, known);
    return known;
  }
  return runPackage(() => import(FROM + JSON.stringify([specifier, from]))).then((names: Namespace) => {
    packages.set(key, names);
    return names;
  });
}

const required = new WeakMap<object, Namespace>();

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
  let names = required.get(exports);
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
    required.set(exports, names);
  }
  return names;
}

function checked(exports: Namespace, specifier: string, details?: { importedNames?: string[] }): Namespace {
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
      complete(exports);
    }
    followers.forEach(follower => exportAll(follower, exports));
  }
}
