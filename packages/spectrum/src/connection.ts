// The line to the Rust process: one JSON message per line over a loopback socket.
import { connect } from 'node:net';
import type { Socket } from 'node:net';

export interface Connection {
  socket: Socket;
  send(message: object): void;
  /** Delivers what was sent, then exits. */
  end(): void;
}

export function connectToParent<Command>(execute: (command: Command) => void): Connection {
  const { SPECTRUM_PORT, SPECTRUM_TOKEN: token, SPECTRUM_HOST, SPECTRUM_EPOCH } = process.env;
  // Project code sees the environment. It has no business with ours.
  Object.keys(process.env).filter(name => name.startsWith('SPECTRUM_')).forEach(name => delete process.env[name]);

  const socket = connect({ host: '127.0.0.1', port: Number(SPECTRUM_PORT), noDelay: true });
  const send = (message: object) => {
    socket.write(`${JSON.stringify(message)}\n`);
  };
  send({ t: 'hello', token, host: Number(SPECTRUM_HOST), epoch: Number(SPECTRUM_EPOCH) });

  let buffered = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    const lines = (buffered + chunk).split('\n');
    buffered = lines.pop()!;
    lines.forEach(line => execute(JSON.parse(line) as Command));
  });
  // Without the parent there is nobody to report to.
  const quit = () => process.kill(process.pid, 'SIGKILL');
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
