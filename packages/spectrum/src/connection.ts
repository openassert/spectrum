// The line to the Rust process: one JSON message per line over a loopback socket.
import { connect } from 'node:net';
import type { Socket } from 'node:net';

export interface Connection {
  socket: Socket;
  send(message: object): void;
  /** Delivers what was sent, then exits. */
  end(): void;
}

/** For processes that only stop when the parent says so. Terminals and CI servers signal all of them at once. */
export function ignoreSignals(): void {
  process.on('SIGINT', () => {});
  process.on('SIGTERM', () => {});
}

/** Text that was cut inside of an emoji has half a character at its end, which other JSON parsers reject. */
const wellFormed = (json: string): string => (
  // An escaped backslash may stand before the letters `ud8`.
  json.includes('\\ud') ? json.replace(/\\\\|\\ud[89a-f][0-9a-f]{2}/g, found => (found === '\\\\' ? found : '\\ufffd')) : json
);

export function connectToParent<Command>(execute: (command: Command) => void): Connection {
  const { SPECTRUM_PORT, SPECTRUM_TOKEN: token, SPECTRUM_HOST, SPECTRUM_EPOCH } = process.env;
  // Project code sees the environment. It has no business with ours.
  Object.keys(process.env).filter(name => name.startsWith('SPECTRUM_')).forEach(name => delete process.env[name]);

  const socket = connect({ host: '127.0.0.1', port: Number(SPECTRUM_PORT), noDelay: true });
  const send = (message: object) => {
    socket.write(`${wellFormed(JSON.stringify(message))}\n`);
  };
  send({ t: 'hello', token, host: Number(SPECTRUM_HOST), epoch: Number(SPECTRUM_EPOCH) });

  /** The start of a line whose end has not arrived. */
  let parts: string[] = [];
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    const lines = chunk.split('\n');
    parts.push(lines[0]);
    if (lines.length > 1) {
      lines[0] = parts.join('');
      parts = [lines.pop()!];
      lines.forEach(line => execute(JSON.parse(line) as Command));
    }
  });
  // Without the parent there is nobody to report to, and nobody who could end what this process started.
  const quit = () => {
    try {
      process.kill(-process.pid, 'SIGKILL');
    } catch {
      // Windows has no groups.
      process.kill(process.pid, 'SIGKILL');
    }
  };
  socket.on('close', quit);
  socket.on('error', quit);
  return {
    socket,
    send,
    end: () => {
      socket.removeAllListeners('close');
      socket.end(() => process.exit(0));
    }
  };
}
