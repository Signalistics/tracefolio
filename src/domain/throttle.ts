// Domain rule: how often a sign-in may be tried, and how many password checks run at once. Kept in
// memory, one throttle per server (the app handler makes it): a restart forgets it, which costs an
// attacker a restart they cannot cause.
//
// Failures are counted per name-and-address pair (`pair:` keys, 5 a window) and per address (`addr:`
// keys, 20 a window; an IPv6 address counts by its /64), never per name alone, so nobody can lock a
// person out by guessing at their name from elsewhere. A window starts at its first failure and lasts
// 15 minutes; a key at its limit is refused for the rest of it.
import { sha256Hex } from "./secrets";

const WINDOW_MS = 15 * 60 * 1000;
const LIMITS: Record<string, number> = { pair: 5, addr: 20 };
// argon2 is the expensive part of a sign-in; more than this at once only starves the rest of the server.
const MAX_CHECKS = 4;
// Past this many keys, expired windows are swept out when a new one starts.
const SWEEP_AT = 10_000;

export type Throttle = {
  allowAttempt: (key: string, now: number) => boolean;
  recordFailure: (key: string, now: number) => void;
  // Takes back one failure counted in the key's open window (an attempt counted before its check, that then succeeded).
  forgive: (key: string, now: number) => void;
  clear: (key: string) => void;
  // Runs `check` once fewer than MAX_CHECKS are running; the rest wait in arrival order. Nobody is
  // refused for waiting. A finished check hands its turn straight to the next in line.
  queueCheck: <T>(check: () => Promise<T>) => Promise<T>;
};

type Window = { start: number; failures: number };

function limitOf(key: string): number {
  const limit = LIMITS[key.slice(0, key.indexOf(":"))];
  if (limit === undefined) throw new Error(`a throttle key starts with pair: or addr:, got ${JSON.stringify(key)}`);
  return limit;
}

// The longest address part a key carries; anything longer is cut, so no key grows with its input.
const MAX_ADDRESS = 128;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const HEXTET = /^[0-9a-f]{1,4}$/;

// The eight 16-bit groups of an IPv6 address (lower case, no brackets or zone id), or null when it is
// not one. An IPv4 tail ("::ffff:192.0.2.1") counts as the last two groups.
function hextets(text: string): number[] | null {
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const groups = (half: string): number[] | null => {
    if (half === "") return [];
    const out: number[] = [];
    const parts = half.split(":");
    for (const [i, part] of parts.entries()) {
      const v4 = i === parts.length - 1 ? IPV4.exec(part) : null;
      if (v4 !== null) {
        const bytes = v4.slice(1).map(Number);
        if (bytes.some((b) => b > 255)) return null;
        out.push((bytes[0]! << 8) | bytes[1]!, (bytes[2]! << 8) | bytes[3]!);
      } else if (HEXTET.test(part)) {
        out.push(parseInt(part, 16));
      } else {
        return null;
      }
    }
    return out;
  };
  const head = groups(halves[0]!);
  const tail = halves.length === 2 ? groups(halves[1]!) : [];
  if (head === null || tail === null) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const missing = 8 - head.length - tail.length;
  return missing >= 1 ? [...head, ...Array<number>(missing).fill(0), ...tail] : null;
}

// The part of a client address its sign-in limits count by. One person can hold a whole IPv6 /64 and
// pick any address in it, so IPv6 counts by its /64; an IPv4-mapped address ("::ffff:a.b.c.d") is the
// IPv4 address it maps; IPv4 counts in full. Anything else is kept as given. Only the throttle's keys
// use this: the address stored on a session is the one the request came from.
function throttleAddress(address: string): string {
  const bare = address.replace(/^\[(.*)\]$/, "$1").replace(/%.*$/, "").toLowerCase();
  const groups = bare.includes(":") ? hextets(bare) : null;
  if (groups === null) return address.slice(0, MAX_ADDRESS);
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return [groups[6]! >> 8, groups[6]! & 0xff, groups[7]! >> 8, groups[7]! & 0xff].join(".");
  }
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(":")}::/64`;
}

// The two keys a sign-in attempt counts against. The name is hashed so a key has a fixed size
// whatever was typed; the caller passes it in its stored (lower-case) form. The address is the part
// its limits count by (throttleAddress).
export function signinKeys(name: string, address: string): { pair: string; addr: string } {
  const counted = throttleAddress(address);
  return { pair: `pair:${sha256Hex(name)}:${counted}`, addr: `addr:${counted}` };
}

export function createThrottle(): Throttle {
  const windows = new Map<string, Window>();
  let running = 0;
  const waiting: (() => void)[] = [];

  // The key's window if it is still open; an expired one is forgotten.
  const open = (key: string, now: number): Window | null => {
    const w = windows.get(key);
    if (w === undefined) return null;
    if (now - w.start < WINDOW_MS) return w;
    windows.delete(key);
    return null;
  };

  const sweep = (now: number): void => {
    if (windows.size < SWEEP_AT) return;
    for (const key of [...windows.keys()]) open(key, now);
  };

  return {
    allowAttempt: (key, now) => {
      const limit = limitOf(key);
      const w = open(key, now);
      return w === null || w.failures < limit;
    },
    recordFailure: (key, now) => {
      limitOf(key);
      const w = open(key, now);
      if (w !== null) {
        w.failures++;
        return;
      }
      sweep(now);
      windows.set(key, { start: now, failures: 1 });
    },
    forgive: (key, now) => {
      const w = open(key, now);
      if (w !== null && w.failures > 0) w.failures--;
    },
    clear: (key) => {
      windows.delete(key);
    },
    queueCheck: async (check) => {
      if (running < MAX_CHECKS) running++;
      else await new Promise<void>((resolve) => waiting.push(resolve));
      try {
        return await check();
      } finally {
        const next = waiting.shift();
        if (next) next();
        else running--;
      }
    },
  };
}
