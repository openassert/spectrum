// Entry point of every Node process.
import { readFileSync } from 'node:fs';
import { enableCompileCache, registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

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

const { FROM } = await import('./modules.js');
registerHooks({
  resolve(specifier, context, next) {
    let parentURL = context.parentURL;
    // The project's own modules are not known to Node, so their imports name where they come from.
    if (specifier.startsWith(FROM)) {
      [specifier, parentURL] = JSON.parse(specifier.slice(FROM.length));
    }
    if (parentURL !== undefined && ownNames.has(specifier)) {
      return { url: ownEntry, format: 'module', shortCircuit: true };
    }
    return next(specifier, { ...context, parentURL });
  }
});

const { start } = await import('./host.js');
start(manifest, modules);
