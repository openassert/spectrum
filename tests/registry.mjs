// A registry on this machine that serves tarballs the way npm does, for packages that are not published yet.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { basename } from 'node:path';

import { readTarballs } from '../scripts/tarballs.mjs';

/** Serves the tarballs of a folder until the test ends, and returns the address and the versions it has. */
export async function registry(t, folder) {
  const packages = readTarballs(folder).map(entry => ({ ...entry, content: readFileSync(entry.path) }));
  const server = http.createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname).slice(1);
    const tarball = packages.find(entry => path === `tarballs/${basename(entry.path)}`);
    if (tarball) {
      response.end(tarball.content);
      return;
    }
    const entry = packages.find(({ manifest }) => manifest.name === path);
    response.writeHead(entry ? 200 : 404, { 'content-type': 'application/json' });
    response.end(JSON.stringify(entry ? describe(entry) : { error: 'Not found' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = `http://127.0.0.1:${server.address().port}`;

  function describe({ path, manifest, content }) {
    const { name, version } = manifest;
    return {
      name,
      'dist-tags': { latest: version },
      // Package managers can refuse versions that are only a few hours old.
      time: { [version]: '2026-01-01T00:00:00.000Z' },
      versions: {
        [version]: {
          ...manifest,
          dist: {
            tarball: `${address}/tarballs/${basename(path)}`,
            integrity: `sha512-${createHash('sha512').update(content).digest('base64')}`
          }
        }
      }
    };
  }
  return { address, versions: Object.fromEntries(packages.map(({ manifest }) => [manifest.name, manifest.version])) };
}
