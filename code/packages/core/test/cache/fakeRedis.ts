import type { Redis } from 'ioredis';

/** Minimal in-process stand-in for the two rate-limit scripts, with an outage switch. */
export function fakeRedis() {
  const counts = new Map<string, number>();
  const state = { down: false, calls: 0 };
  const client = {
    async eval(script: string, _numKeys: number, key: string, limit: string, windowMs?: string) {
      state.calls += 1;
      if (state.down) throw new Error('Connection is closed');
      const current = counts.get(key) ?? 0;
      const ttl = Number(windowMs ?? 60_000);
      if (!script.includes('INCR')) return current === 0 ? [0, -2, 1] : [current, ttl, current < Number(limit) ? 1 : 0];
      if (current >= Number(limit)) return [current, ttl, 0];
      counts.set(key, current + 1);
      return [current + 1, ttl, 1];
    },
  } as unknown as Redis;
  return { client, state, counts };
}
