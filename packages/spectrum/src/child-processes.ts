// Programs that a test starts have to see the environment of that test.
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';

import { currentScope } from './context.ts';

type Start = (...args: any[]) => any;

const isOptions = (value: unknown) => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Adds `process.env` as it looks to the caller, unless the call names an environment. */
function withEnvironment(args: any[]): any[] {
  if (!currentScope()) {
    return args;
  }
  const [command, ...rest] = args;
  const position = rest.findIndex(isOptions);
  if (position >= 0) {
    return [command, ...rest.with(position, { ...rest[position], env: rest[position].env ?? { ...process.env } })];
  }
  // All of them take (command, arguments?, options?, callback?), some without the arguments.
  return [command, ...rest.filter(Array.isArray), { env: { ...process.env } }, ...rest.filter(value => typeof value === 'function')];
}

/** Node may pass on the environment of the whole process without looking at `process.env`. */
export function isolateChildProcesses(): void {
  const functions = childProcess as unknown as Record<string, Start>;
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    const original = functions[name];
    const start: Start = (...args) => original(...withEnvironment(args));
    const promised = (original as unknown as Record<symbol, Start | undefined>)[promisify.custom];
    if (promised) {
      Object.defineProperty(start, promisify.custom, { value: (...args: any[]) => promised(...withEnvironment(args)) });
    }
    functions[name] = start;
  }
  syncBuiltinESMExports();
}
