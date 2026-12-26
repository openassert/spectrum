import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

/** The packages in a folder of tarballs, with the package.json of each. */
export function readTarballs(folder) {
  return readdirSync(folder).filter(file => file.endsWith('.tgz')).map(file => ({
    path: join(folder, file),
    // A relative path, because some versions of tar take the C: of a Windows path for a host name.
    manifest: JSON.parse(execFileSync('tar', ['-xzOf', file, 'package/package.json'], { cwd: folder, encoding: 'utf8' }))
  }));
}
