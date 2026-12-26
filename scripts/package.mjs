// Builds installable tarballs in npm/.
//   node scripts/package.mjs                                        the binary for this platform and @openassert/spectrum
//   node scripts/package.mjs --platform linux-x64 --binary <path>   only the binary for that platform
//   node scripts/package.mjs --main                                 only @openassert/spectrum, for all binaries in npm/
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('..', import.meta.url));
const output = join(root, 'npm');
const source = join(root, 'packages/spectrum');
const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
const { version } = manifest;
const { values: options } = parseArgs({ options: { platform: { type: 'string' }, binary: { type: 'string' }, main: { type: 'boolean' } } });
const target = options.platform ?? `${process.platform}-${process.arch}`;
const [os, cpu] = target.split('-');
const binary = os === 'win32' ? 'spectrum.exe' : 'spectrum';

/** How npm names the tarball of a scoped package. */
const tarball = name => `${name.slice(1).replace('/', '-')}-${version}.tgz`;

function pack(name, content, fill) {
  const folder = mkdtempSync(join(tmpdir(), 'spectrum-pack-'));
  try {
    writeFileSync(join(folder, 'package.json'), `${JSON.stringify(content, null, 2)}\n`);
    fill(folder);
    execFileSync('npm', ['pack', '--silent', '--pack-destination', output], { cwd: folder, shell: process.platform === 'win32' });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  return join(output, tarball(name));
}

function packBinary() {
  const name = `${manifest.name}-${target}`;
  return pack(name, {
    name,
    version,
    private: manifest.private,
    description: `The spectrum binary for ${target}`,
    os: [os],
    cpu: [cpu],
    files: [binary],
    publishConfig: manifest.publishConfig
  }, folder => {
    copyFileSync(resolve(options.binary ?? join(root, 'target/release', binary)), join(folder, binary));
    chmodSync(join(folder, binary), 0o755);
  });
}

/** Names every binary in npm/ as an optional dependency, so that installing it brings the right one. */
function packMain() {
  const [prefix, suffix] = [tarball(manifest.name).slice(0, -`${version}.tgz`.length), `-${version}.tgz`];
  const platforms = readdirSync(output)
    .filter(file => file.startsWith(prefix) && file.endsWith(suffix) && file !== tarball(manifest.name))
    .map(file => `${manifest.name}-${file.slice(prefix.length, -suffix.length)}`);
  const { devDependencies: _, scripts: __, ...published } = manifest;
  return pack(manifest.name, {
    ...published, optionalDependencies: Object.fromEntries(platforms.map(name => [name, version]))
  }, folder => ['bin', 'dist'].forEach(name => cpSync(join(source, name), join(folder, name), { recursive: true })));
}

mkdirSync(output, { recursive: true });
if (!options.main) {
  console.log(packBinary());
}
if (!options.platform) {
  console.log(packMain());
}
