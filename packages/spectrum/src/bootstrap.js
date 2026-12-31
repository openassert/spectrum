// Entry point of every Node process.
import { readFileSync } from 'node:fs';
import { createRequire, enableCompileCache, registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Next to the manifest, in the project. Node's default is a folder in the system's temporary
// directory, which other users of the machine may be able to create first and fill with their code.
enableCompileCache(process.env.NODE_COMPILE_CACHE || join(dirname(process.env.SPECTRUM_MANIFEST), 'compile-cache'));

const manifest = JSON.parse(readFileSync(process.env.SPECTRUM_MANIFEST, 'utf8'));
// Formatters extend Cucumber's own classes, so in their process its name leads to the real package.
const real = process.env.SPECTRUM_ROLE === 'reporters' && manifest.config.cucumber?.format.length > 0 ? '@cucumber/cucumber' : undefined;
const modules = new Map();
for (const [path, module] of Object.entries(manifest.modules)) {
  const imports = new Map(Object.entries(module.imports)
    .filter(([name]) => name !== real)
    .map(([name, target]) => [name, pathToFileURL(target).href]));
  modules.set(pathToFileURL(path).href, { ...module, path, imports });
}

// Packages that extend another runner have to work with this one, just like the project's own code.
const own = { '@openassert/spectrum': './index.js', '@openassert/spectrum/cucumber': './cucumber.js' };
const ownEntries = new Map(Object.entries(manifest.config.alias)
  .filter(([name, target]) => target in own && name !== real)
  .map(([name, target]) => [name, new URL(own[target], import.meta.url).href]));

function required(specifier, from) {
  try {
    return pathToFileURL(createRequire(from).resolve(specifier)).href;
  } catch {
    return undefined;
  }
}

const { FROM, sourceFor } = await import('./modules.js');

/** Only few projects need this, and it would slow down every package. */
let serving = false;
function serve() {
  serving = true;
  registerHooks({
    load(url, context, next) {
      const own = sourceFor(url);
      return own ? { ...own, shortCircuit: true } : next(url, context);
    }
  });
}

function find(specifier, context, next) {
  let { parentURL } = context;
  // The project's own modules are not known to Node, so their imports name where they come from.
  const fromProject = specifier.startsWith(FROM);
  if (fromProject) {
    [specifier, parentURL] = JSON.parse(specifier.slice(FROM.length));
  }
  const url = parentURL === undefined ? undefined : ownEntries.get(specifier);
  if (url) {
    return { url, format: 'module', shortCircuit: true };
  }
  // Files that Node loads itself, such as those from packages, still import like the rest of the project.
  const target = fromProject ? undefined : modules.get(parentURL)?.imports.get(specifier);
  if (target) {
    // `require` takes paths, not addresses.
    return next(context.conditions?.includes('require') ? fileURLToPath(target) : target, context);
  }
  try {
    const found = next(specifier, { ...context, parentURL });
    // The compiler does not pass on `with { type: 'json' }`, and there is no other way to import such a file.
    return fromProject && found.url.endsWith('.json') ? { ...found, importAttributes: { ...found.importAttributes, type: 'json' } } : found;
  } catch (error) {
    // TypeScript and bundlers also accept what `require` finds, such as a folder with an index file.
    const found = fromProject ? required(specifier, parentURL) : undefined;
    if (found === undefined) {
      throw error;
    }
    return next(found, { ...context, parentURL });
  }
}

registerHooks({
  resolve(specifier, context, next) {
    const found = find(specifier, context, next);
    if (!serving && !specifier.startsWith(FROM) && modules.has(found.url.split(/[?#]/)[0])) {
      serve();
    }
    return found;
  }
});

const { start } = await import('./host.js');
start(manifest, modules);
