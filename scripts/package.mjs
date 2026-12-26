// Builds installable tarballs in npm/: @openassert/spectrum itself and the binary for this platform.
// For a release, run it on every platform with the other platform tarballs already in npm/.
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const output = join(root, 'npm');
const source = join(root, 'packages/spectrum');
const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
const { version } = manifest;
const platform = `@openassert/spectrum-${process.platform}-${process.arch}`;
const binary = process.platform === 'win32' ? 'spectrum.exe' : 'spectrum';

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

mkdirSync(output, { recursive: true });
const packed = [pack(platform, {
  name: platform,
  version,
  private: manifest.private,
  description: `The spectrum binary for ${process.platform}-${process.arch}`,
  os: [process.platform],
  cpu: [process.arch],
  files: [binary],
  publishConfig: manifest.publishConfig
}, folder => {
  copyFileSync(join(root, 'target/release', binary), join(folder, binary));
  chmodSync(join(folder, binary), 0o755);
})];

const suffix = `-${version}.tgz`;
const platforms = readdirSync(output)
  .filter(file => file.startsWith('openassert-spectrum-') && file.endsWith(suffix) && file !== tarball(manifest.name))
  .map(file => file.slice(0, -suffix.length).replace('openassert-', '@openassert/'));
const { devDependencies: _, scripts: __, ...published } = manifest;
packed.push(pack(manifest.name, {
  ...published, optionalDependencies: Object.fromEntries(platforms.map(name => [name, version]))
}, folder => ['bin', 'dist'].forEach(name => cpSync(join(source, name), join(folder, name), { recursive: true }))));

console.log(packed.join('\n'));
