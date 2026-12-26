// Sets the version everywhere: pnpm set-version 0.1.0
// The npm packages for the platforms take theirs from packages/spectrum/package.json when they are packed.
import { readFileSync, writeFileSync } from 'node:fs';

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+(-[a-z]+\.\d+)?$/.test(version ?? '')) {
  console.error('Usage: pnpm set-version <version>, for example 0.1.0 or 0.1.0-beta.1');
  process.exit(1);
}

const places = {
  'packages/spectrum/package.json': /(?<=^ {2}"version": ")[^"]+/m,
  'crates/spectrum/Cargo.toml': /(?<=^version = ")[^"]+/m,
  'Cargo.lock': /(?<=^name = "spectrum"\r?\nversion = ")[^"]+/m
};
const changes = Object.entries(places).map(([path, pattern]) => {
  const file = new URL(`../${path}`, import.meta.url);
  const content = readFileSync(file, 'utf8');
  if (!pattern.test(content)) {
    throw new Error(`${path} has no version to replace`);
  }
  return { path, file, content: content.replace(pattern, version) };
});
for (const { path, file, content } of changes) {
  writeFileSync(file, content);
  console.log(`${path}: ${version}`);
}
