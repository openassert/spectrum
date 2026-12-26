// Builds installable tarballs in npm/.
//   node scripts/package.mjs                                        the binary for this platform and @openassert/spectrum
//   node scripts/package.mjs --platform linux-x64 --binary <path>   only the binary for that platform
//   node scripts/package.mjs --main                                 only @openassert/spectrum, for all binaries in npm/
// npm refuses to publish these tarballs, because they are marked as private. Only --release leaves that mark out.
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { notices } from './notices.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const output = join(root, 'npm');
const source = join(root, 'packages/spectrum');
const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
const { version, repository } = manifest;
const crateVersion = readFileSync(join(root, 'crates/spectrum/Cargo.toml'), 'utf8').match(/^version = "(.+)"$/m)?.[1];
if (crateVersion !== version) {
  throw new Error(`The npm package has version ${version}, but the Rust crate has ${crateVersion}. Run "pnpm set-version <version>".`);
}
const { values: options } = parseArgs({ options: { platform: { type: 'string' }, binary: { type: 'string' }, main: { type: 'boolean' }, release: { type: 'boolean' } } });
const target = options.platform ?? `${process.platform}-${process.arch}`;
const [os, cpu] = target.split('-');
const binary = os === 'win32' ? 'spectrum.exe' : 'spectrum';

/** How npm names the tarball of a scoped package. */
const tarball = name => `${name.slice(1).replace('/', '-')}-${version}.tgz`;

function pack(name, content, fill) {
  const folder = mkdtempSync(join(tmpdir(), 'spectrum-pack-'));
  try {
    const published = { ...content, private: options.release ? undefined : true };
    writeFileSync(join(folder, 'package.json'), `${JSON.stringify(published, null, 2)}\n`);
    copyFileSync(join(root, 'LICENSE'), join(folder, 'LICENSE'));
    fill(folder);
    execFileSync('npm', ['pack', '--silent', '--pack-destination', output], { cwd: folder, shell: process.platform === 'win32' });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  return join(output, tarball(name));
}

function packBinary() {
  const name = `${manifest.name}-${target}`;
  const thirdParty = notices(target);
  return pack(name, {
    name,
    version,
    description: `The spectrum binary for ${target}`,
    license: manifest.license,
    homepage: manifest.homepage,
    repository: { type: repository.type, url: repository.url },
    bugs: manifest.bugs,
    os: [os],
    cpu: [cpu],
    files: [binary, ...Object.keys(thirdParty)],
    publishConfig: manifest.publishConfig
  }, folder => {
    copyFileSync(resolve(options.binary ?? join(root, 'target/release', binary)), join(folder, binary));
    chmodSync(join(folder, binary), 0o755);
    Object.entries(thirdParty).forEach(([file, text]) => writeFileSync(join(folder, file), text));
    writeFileSync(join(folder, 'README.md'), `# ${name}\n\nThe ${target} binary of [${manifest.name}](https://www.npmjs.com/package/${manifest.name}). `
      + 'Install that package instead, it brings the right binary for your platform.\n');
  });
}

/**
 * The README for the npm page. Relative paths do not work there, and the page stays white for visitors
 * who prefer dark mode, so it only gets the images for a light background.
 */
function npmReadme() {
  const github = manifest.homepage.replace('#readme', '');
  const readme = readFileSync(join(root, 'README.md'), 'utf8')
    .replace(/<picture>\s*<source[^>]*>\s*(<img[^>]*>)\s*<\/picture>/g, '$1')
    .replaceAll('src="docs/', `src="${github.replace('github.com', 'raw.githubusercontent.com')}/main/docs/`)
    .replaceAll('](docs/', `](${github}/blob/main/docs/`);
  if (/<picture|["(]docs\//.test(readme)) {
    throw new Error('README.md has an image or link that would not work on npm');
  }
  return readme;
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
  }, folder => {
    ['bin', 'dist'].forEach(name => cpSync(join(source, name), join(folder, name), { recursive: true }));
    writeFileSync(join(folder, 'README.md'), npmReadme());
  });
}

mkdirSync(output, { recursive: true });
if (!options.main) {
  console.log(packBinary());
}
if (!options.platform) {
  console.log(packMain());
}
