// Loads the modules that the Rust side compiled. V8 compiles each of them once per process, as a
// function. That function runs once per slot, so slots share the code but none of the state.
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname } from 'node:path';
import { Script } from 'node:vm';

export interface CompiledModule {
  path: string;
  /** A function body, in the form that Vite's module runner uses as well. */
  code: string;
  map: string;
  /** Import specifier to URL. Anything missing here is left to Node. */
  imports: Map<string, string>;
  shared: boolean;
}

type Namespace = Record<string, unknown>;
type Import = (specifier: string, details?: { importedNames?: string[] }) => Namespace | Promise<Namespace>;
type Body = (
  exports: Namespace, meta: object, load: Import, loadLater: (specifier: unknown, options?: ImportCallOptions) => Promise<Namespace>,
  exportAll: (source: Namespace) => void
) => Promise<void>;

/** One evaluated copy of a module. */
interface Instance {
  exports: Namespace;
  finished: Promise<void>;
  done: boolean;
  /** The import that keeps it from continuing. */
  waitingFor?: Instance;
  /** Modules with an `export *` from this one, as long as it may still get more names. */
  followers: Instance[];
}

export type Instances = Map<string, Instance>;

const PARAMETERS = '__vite_ssr_exports__, __vite_ssr_import_meta__, __vite_ssr_import__, __vite_ssr_dynamic_import__, __vite_ssr_exportAll__';
const HEAD = `(async function (${PARAMETERS}) {"use strict";`;
/** Tells the resolve hook in `bootstrap.js` which module an import comes from. */
export const FROM = 'spectrum-from:';

let modules = new Map<string, CompiledModule>();
let runPackage = <T>(load: () => T): T => load();
const bodies = new Map<string, Body>();
const owners = new WeakMap<Namespace, Instance>();
const packages = new Map<string, Namespace>();
/** What belongs to no slot: shared modules, and everything in processes without slots. */
const outside: Instances = new Map();

export function configureModules(options: { modules: Map<string, CompiledModule>; runPackage?: typeof runPackage }): void {
  modules = options.modules;
  runPackage = options.runPackage ?? runPackage;
}

/** Imports a file by its path, into a slot or outside of all slots. */
export async function importFile(path: string, instances: Instances = outside): Promise<Namespace> {
  const url = pathToFileURL(path).href;
  return modules.has(url) ? evaluated(instanceOf(url, instances)) : await import(url);
}

const evaluated = ({ exports, finished }: Instance): Promise<Namespace> => finished.then(() => exports);

function bodyOf(url: string, { code }: CompiledModule): Body {
  let body = bodies.get(url);
  if (!body) {
    body = new Script(`${HEAD}${code}\n})`, { filename: url, columnOffset: -HEAD.length }).runInThisContext() as Body;
    bodies.set(url, body);
  }
  return body;
}

function instanceOf(url: string, importing: Instances, importer?: Instance): Instance {
  const module = modules.get(url)!;
  const instances = module.shared ? outside : importing;
  const known = instances.get(url);
  if (known) {
    return known;
  }
  const body = bodyOf(url, module);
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
    const target = module.imports.get(name) ?? resolve(name, url);
    if (modules.has(target)) {
      return evaluated(instanceOf(target, instances));
    }
    if (/^file:.*\.[mc]?tsx?$/.test(target) && !target.includes('/node_modules/')) {
      throw new Error(`${fileURLToPath(target)} is imported by a computed path, so it was not compiled. `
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
  body(exports, meta, load, loadLater, source => exportAll(instance, source)).then(() => {
    instance.done = true;
    instance.followers.splice(0).forEach(follower => exportAll(follower, exports));
    finish();
  }, fail);
  return instance;
}

const resolve = (specifier: string, from: string): string => import.meta.resolve(FROM + JSON.stringify([specifier, from]));

/** Packages and Node's own modules exist once per process. */
function importPackage(specifier: string, from: string): Namespace | Promise<Namespace> {
  // Modules of one folder find the same packages.
  const key = `${specifier}\0${specifier.startsWith('node:') ? '' : from.slice(0, from.lastIndexOf('/'))}`;
  return packages.get(key) ?? runPackage(() => import(FROM + JSON.stringify([specifier, from]))).then((names: Namespace) => {
    packages.set(key, names);
    return names;
  });
}

function checked(exports: Namespace, specifier: string, details?: { importedNames?: string[] }): Namespace {
  const missing = details?.importedNames?.find(name => !(name in exports));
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
    followers.forEach(follower => exportAll(follower, exports));
  }
}
