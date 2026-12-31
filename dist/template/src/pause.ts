// A pause that also ends in a hidden tab, where a browser can stop timers for a minute. Messages still arrive there.
const waiting = new Set<() => void>();

/** src/main.ts calls this for every price message, about once a second. */
export function beat() { waiting.forEach(check => check()); }

/** Resolves after `ms`, or with the first price message after that. */
export function pause(ms: number) {
  const endsAt = performance.now() + ms;
  return new Promise<void>(done => {
    const end = () => { clearTimeout(timer); waiting.delete(check); done(); };
    const check = () => { if (performance.now() >= endsAt) end(); };
    const timer = setTimeout(end, ms);
    waiting.add(check);
  });
}

/** Settles like `promise`, or throws `message` after `ms`. */
export function within<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return Promise.race([promise, pause(ms).then(() => { throw new Error(message); })]);
}
