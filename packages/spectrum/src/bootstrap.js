// Entry point of every Node process. Serves the modules the Rust side compiled, and gives each
// slot its own copy of project modules by carrying the slot in the module URL.
import { readFileSync } from 'node:fs';
import { enableCompileCache, registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Next to the manifest, in the project. Node's default is a folder in the system's temporary
// directory, which other users of the machine may be able to create first and fill with their code.
enableCompileCache(process.env.NODE_COMPILE_CACHE || join(dirname(process.env.SPECTRUM_MANIFEST), 'compile-cache'));

const manifest = JSON.parse(readFileSync(process.env.SPECTRUM_MANIFEST, 'utf8'));
const modules = new Map();
for (const [path, module] of Object.entries(manifest.modules)) {
  const imports = new Map(Object.entries(module.imports).map(([name, target]) => [name, pathToFileURL(target).href]));
  modules.set(pathToFileURL(path).href, { ...module, path, imports });
}

// Packages that extend another runner have to work with this one, just like the project's own code.
const ownNames = new Set(Object.entries(manifest.config.alias).filter(([, target]) => target === '@openassert/spectrum').map(([name]) => name));
const ownEntry = new URL('./index.js', import.meta.url).href;

const split = url => {
  const at = url.indexOf('?');
  return at < 0 ? [url, ''] : [url.slice(0, at), url.slice(at)];
};

/** A project module imported something by a path the compiler could not know. */
function computed(resolved, slot) {
  const [url] = split(resolved.url);
  const module = modules.get(url);
  if (module) {
    return { url: module.shared ? url : url + slot, format: 'module', shortCircuit: true };
  }
  if (/^file:.*\.[mc]?tsx?$/.test(url) && !url.includes('/node_modules/')) {
    throw new Error(`${fileURLToPath(url)} is imported by a computed path, so it was not compiled. `
      + 'Add a pattern that matches it to "include" in spectrum.config.json.');
  }
  return resolved;
}

registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === undefined) {
      return next(specifier, context);
    }
    const [parent, slot] = split(context.parentURL);
    const target = modules.get(parent)?.imports.get(specifier);
    if (target === undefined && ownNames.has(specifier)) {
      return { url: ownEntry, format: 'module', shortCircuit: true };
    }
    if (target === undefined) {
      const resolved = next(specifier, context);
      return modules.has(parent) ? computed(resolved, slot) : resolved;
    }
    const module = modules.get(target);
    if (!module) {
      return next(target, context);
    }
    // The slot carries over to imports, so a whole module graph stays within its slot.
    return { url: module.shared ? target : target + slot, format: 'module', shortCircuit: true };
  },
  load(url, context, next) {
    const module = modules.get(split(url)[0]);
    if (!module || context.importAttributes?.type === 'json') {
      return next(url, context);
    }
    return { format: 'module', source: module.code, shortCircuit: true };
  }
});

const { start } = await import('./host.js');
start(manifest, modules);
