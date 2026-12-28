import { spawnSync } from 'node:child_process';

// npm checks the workflow's credentials before it checks whether the version already exists.
// Keep checking the other packages so npm can validate each trusted publisher.
export function dryRun(packages, run = spawnSync) {
  let published = 0;
  const unauthenticated = [];
  for (const { manifest: { name, version }, args } of packages) {
    const { error, status, stderr } = run('npm', [...args, '--dry-run'], {
      stdio: ['inherit', 'inherit', 'pipe'], encoding: 'utf8'
    });
    if (error) throw error;
    if (status === 0) {
      process.stderr.write(stderr);
      continue;
    }

    const duplicate = `npm error You cannot publish over the previously published versions: ${version}.`;
    const lines = stderr.split(/\r?\n/);
    const errors = lines.filter(line => line.startsWith('npm error ') && !line.startsWith('npm error A complete log'));
    if (status !== 1 || errors.length !== 1 || errors[0] !== duplicate) {
      process.stderr.write(stderr);
      throw new Error(`Dry run failed for ${name}@${version}`);
    }
    process.stderr.write(lines.filter(line => !line.startsWith('npm error ')).join('\n'));
    console.log(`${name}@${version} is already published.`);
    if (stderr.includes('This command requires you to be logged in')) unauthenticated.push(name);
    published++;
  }

  if (unauthenticated.length) {
    throw new Error(`npm could not authenticate for ${unauthenticated.join(', ')}`);
  }
  if (published && published !== packages.length) {
    throw new Error(`Only ${published} of ${packages.length} packages are already published. Check the release before staging.`);
  }
  const result = published ? 'are already published' : 'are ready';
  console.log(`\nDry run: ${packages.length} packages ${result}, nothing was uploaded.`);
}
