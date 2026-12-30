// The licences of the code that is compiled into the binaries. They have to accompany every copy.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const targets = {
  'linux-x64': 'x86_64-unknown-linux-musl',
  'linux-arm64': 'aarch64-unknown-linux-musl',
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'win32-x64': 'x86_64-pc-windows-msvc'
};

const stored = name => join(root, 'scripts/licenses', `${name}.txt`);

/** The crates that end up in the binary, without those that only run while it is built. */
function linkedCrates(target) {
  const { packages, resolve } = JSON.parse(execFileSync('cargo', [
    'metadata', '--locked', '--format-version', '1', '--filter-platform', target
  ], { cwd: root, encoding: 'utf8', maxBuffer: 2 ** 30, stdio: ['ignore', 'pipe', 'inherit'] }));
  const crates = new Map(packages.map(crate => [crate.id, crate]));
  const dependencies = new Map(resolve.nodes.map(({ id, deps }) => [
    id, deps.filter(({ dep_kinds: kinds }) => kinds.some(({ kind }) => kind === null)).map(({ pkg }) => pkg)
  ]));
  const own = packages.find(({ name, source }) => name === 'spectrum' && !source).id;
  const linked = new Set([own]);
  for (const id of linked) {
    dependencies.get(id)
      .filter(dependency => !crates.get(dependency).targets.some(({ kind }) => kind.includes('proc-macro')))
      .forEach(dependency => linked.add(dependency));
  }
  linked.delete(own);
  return [...linked].map(id => crates.get(id)).sort((a, b) => (a.name < b.name ? -1 : 1));
}

function licenseFiles({ name, version, manifest_path: manifest, repository }) {
  const folder = dirname(manifest);
  const files = readdirSync(folder, { withFileTypes: true })
    // Crates that offer the GPL also offer a permissive licence, which is the one that applies here.
    .filter(entry => entry.isFile() && /^(licen[cs]e|copying|copyright|notice|unlicense)/i.test(entry.name) && !/gpl/i.test(entry.name))
    .map(entry => join(folder, entry.name)).sort();
  if (files.length) {
    return files;
  }
  // Some crates leave the text in their repository.
  const file = stored((repository ?? '').replace(/^https:\/\/github\.com\/|(\.git)?\/?$/g, '').replace('/', '-'));
  if (!existsSync(file)) {
    throw new Error(`${name} ${version} contains no licence text. Add the one from ${repository} as ${file}`);
  }
  return [file];
}

/** The notices for the binary of a platform, as file names with their content. */
export function notices(platform) {
  const target = targets[platform];
  if (!target) {
    throw new Error(`No Rust target is known for ${platform}`);
  }
  const users = new Map();
  const add = (user, file) => {
    const text = readFileSync(file, 'utf8').replaceAll('\r\n', '\n').trim();
    if (!text) {
      throw new Error(`${file} is empty`);
    }
    users.set(text, [...users.get(text) ?? [], user]);
  };
  for (const crate of linkedCrates(target)) {
    licenseFiles(crate).forEach(file => add(`${crate.name} ${crate.version} (${crate.license})`, file));
  }
  add('Gherkin keywords from https://github.com/cucumber/gherkin (MIT)', stored('cucumber-gherkin'));
  if (target.endsWith('musl')) {
    add('musl libc (MIT)', stored('musl'));
  }
  const line = '='.repeat(80);
  const sysroot = execFileSync('rustc', ['--print', 'sysroot'], { cwd: root, encoding: 'utf8' }).trim();
  return {
    'THIRD-PARTY-NOTICES.txt': [
      'The spectrum binary contains the software below. Each licence text follows the names of the software it belongs to.\n'
      + 'The Rust standard library is in RUST-STANDARD-LIBRARY-NOTICES.html.',
      ...[...users].map(([text, names]) => `${line}\n${names.join('\n')}\n${line}\n\n${text}`)
    ].join('\n\n') + '\n',
    'RUST-STANDARD-LIBRARY-NOTICES.html': readFileSync(join(sysroot, 'share/doc/rust/COPYRIGHT-library.html'), 'utf8')
  };
}
