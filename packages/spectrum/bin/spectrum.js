#!/usr/bin/env node
// Finds the native binary for this platform and hands over to it.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const file = process.platform === 'win32' ? 'spectrum.exe' : 'spectrum';
const platform = `@openassert/spectrum-${process.platform}-${process.arch}`;

function findBinary() {
  if (process.env.SPECTRUM_BINARY) {
    return process.env.SPECTRUM_BINARY;
  }
  try {
    return createRequire(import.meta.url).resolve(`${platform}/${file}`);
  } catch {
    // A checkout of the repository has a local build instead of a platform package. In an
    // installation the same path would lead to an unrelated package that is called `target`.
    if (import.meta.url.includes('/node_modules/')) {
      return undefined;
    }
    const local = fileURLToPath(new URL(`../../../target/release/${file}`, import.meta.url));
    return existsSync(local) ? local : undefined;
  }
}

const binary = findBinary();
if (!binary) {
  console.error(`spectrum has no binary for ${process.platform}-${process.arch}.\n`
    + `The optional dependency "${platform}" is missing. Reinstall without skipping optional dependencies.`);
  process.exit(2);
}

const child = spawn(binary, process.argv.slice(2), {
  stdio: 'inherit',
  env: {
    ...process.env,
    SPECTRUM_RUNTIME: fileURLToPath(new URL('../dist', import.meta.url)),
    SPECTRUM_NODE: process.env.SPECTRUM_NODE ?? process.execPath
  }
});
// The terminal sends Ctrl-C to both processes. The binary decides when to stop.
process.on('SIGINT', () => {});
process.on('SIGTERM', () => child.kill('SIGTERM'));
child.on('error', error => {
  console.error(`Cannot start ${binary}: ${error.message}`);
  process.exit(2);
});
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
