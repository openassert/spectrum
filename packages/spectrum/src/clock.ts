// Deadlines that do not punish a test for CPU work of its neighbours.
//
// All tests of a process share one event loop. If one of them computes for three seconds, the
// timers of all others are late by three seconds as well, so deadlines are moved by that time.
const TICK = 50;

let blocked = 0;
let expected = performance.now() + TICK;
export let longestBlock = 0;

function sample(): number {
  const late = performance.now() - expected;
  if (late > TICK) {
    blocked += late;
    longestBlock = Math.max(longestBlock, late);
    expected = performance.now() + TICK;
  }
  return blocked;
}

export function startClock(): void {
  expected = performance.now() + TICK;
  setInterval(() => {
    sample();
    expected = performance.now() + TICK;
  }, TICK).unref();
}

export class Deadline {
  private readonly startedAt = performance.now();
  private readonly blockedBefore = sample();
  private readonly onExpire: () => void;
  private limit: number;
  private timer?: NodeJS.Timeout;

  /** A limit of 0 never expires. */
  constructor(limit: number, onExpire: () => void) {
    this.limit = limit;
    this.onExpire = onExpire;
    this.arm();
  }

  private remaining(): number {
    return this.limit - (performance.now() - this.startedAt) + (sample() - this.blockedBefore);
  }

  private arm(): void {
    clearTimeout(this.timer);
    if (this.limit <= 0) {
      return;
    }
    this.timer = setTimeout(() => {
      // Give responses that arrived meanwhile a chance before deciding.
      setImmediate(() => {
        if (this.timer) {
          if (this.remaining() > 1) {
            this.arm();
          } else {
            this.onExpire();
          }
        }
      });
    }, Math.max(0, this.remaining()));
  }

  set(limit: number): void {
    this.limit = limit;
    this.arm();
  }

  clear(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
