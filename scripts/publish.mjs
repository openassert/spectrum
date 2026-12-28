// Uploads the release packages in npm/ to npm, where they wait until a maintainer approves them.
//   node scripts/publish.mjs           only checks and shows what would be uploaded
//   node scripts/publish.mjs --stage   uploads
// The packages come from the "Build all platforms" workflow. See docs/releasing.md.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { dryRun } from './dry-run.mjs';
import { readTarballs } from './tarballs.mjs';

const { values: options } = parseArgs({ options: { stage: { type: 'boolean' } } });
const { name, version } = JSON.parse(readFileSync(new URL('../packages/spectrum/package.json', import.meta.url), 'utf8'));
const packages = readTarballs(fileURLToPath(new URL('../npm', import.meta.url)));

const main = packages.find(({ manifest }) => manifest.name === name);
if (!main) {
  throw new Error(`npm/ has no tarball of ${name}`);
}
const platforms = packages.filter(entry => entry !== main);
const found = platforms.map(({ manifest }) => manifest.name).sort();
const expected = Object.keys(main.manifest.optionalDependencies).sort();
if (found.join() !== expected.join()) {
  throw new Error(`${name} needs ${expected.join(', ')}, but npm/ has ${found.join(', ')}`);
}
for (const { path, manifest } of packages) {
  if (manifest.version !== version) {
    throw new Error(`${path} has version ${manifest.version} instead of ${version}`);
  }
  if (manifest.private) {
    throw new Error(`${path} is a local build. Only packages from the "Build all platforms" workflow can be published.`);
  }
}

// The main package comes last, so that the binaries it asks for are there before it.
const release = [...platforms, main].map(({ path, manifest }) => ({
  manifest,
  args: ['stage', 'publish', path, '--access', 'public', '--tag', version.includes('-') ? 'next' : 'latest']
}));
if (options.stage) {
  for (const { args } of release) {
    execFileSync('npm', args, { stdio: 'inherit' });
  }
  console.log(`\nUploaded ${packages.length} packages. Nothing is public until you approve them on npmjs.com, ${name} last.`);
} else {
  dryRun(release);
}
