import { beforeEach, describe, expect, it, vi } from 'vitest';

type RecordedRedis = { url?: string; options: Record<string, unknown> };

const mocks = vi.hoisted(() => {
return {
instances: [] as Array<{ args: unknown[] }>,
on: vi.fn(),
};
});

vi.mock('ioredis', () => {
class Redis {
on = mocks.on;
constructor(...args: unknown[]) {
mocks.instances.push({ args });
}
}
return { Redis, default: Redis };
});

import { createRedisClientFromEnv } from '../../src/cache/client.js';

function recorded(): RecordedRedis[] {
return mocks.instances.map(({ args }) => {
const first = args[0];
if (typeof first === 'string') {
return { url: first, options: (args[1] ?? {}) as Record<string, unknown> };
}
return { options: (first ?? args[1] ?? {}) as Record<string, unknown> };
});
}

function firstRecorded(): RecordedRedis {
const entry = recorded()[0];
if (!entry) throw new Error('expected a recorded Redis instance');
return entry;
}

describe('createRedisClientFromEnv', () => {
beforeEach(() => {
mocks.instances.length = 0;
mocks.on.mockClear();
});

it('returns null when no Redis env is configured', () => {
expect(createRedisClientFromEnv({})).toBeNull();
expect(recorded()).toHaveLength(0);
});

it('applies key prefix and resolved options to a standalone URL client', () => {
const client = createRedisClientFromEnv({
REDIS_URL: 'redis://redis.example.test:6379',
REDIS_KEY_PREFIX: 'ns:',
REDIS_ENABLE_CLIENT_KEY_PREFIX: 'true',
REDIS_USERNAME: 'user',
REDIS_PASSWORD: 'pw',
REDIS_DB: '2',
REDIS_TLS: 'true',
});
expect(client).not.toBeNull();
const entry = firstRecorded();
expect(entry.url).toBe('redis://redis.example.test:6379');
expect(entry.options).toMatchObject({
keyPrefix: 'ns:',
username: 'user',
password: 'pw',
db: 2,
tls: {},
});
});

it('leaves the default key prefix unwired for a sentinel client', () => {
const client = createRedisClientFromEnv({ REDIS_SENTINELS: 'a:26379,b' });
expect(client).not.toBeNull();
const entry = firstRecorded();
expect(entry.url).toBeUndefined();
expect(entry.options).toMatchObject({
keyPrefix: undefined,
sentinels: [{ host: 'a', port: 26379 }, { host: 'b', port: 26379 }],
name: 'mymaster',
});
});

it('resolves sentinel credentials when sentinel wins', () => {
const client = createRedisClientFromEnv({
REDIS_SENTINELS: 'a:26379',
REDIS_MASTER_NAME: 'primary',
REDIS_SENTINEL_USERNAME: 'su',
REDIS_SENTINEL_PASSWORD: 'sp',
});
expect(client).not.toBeNull();
const entry = firstRecorded();
expect(entry.options).toMatchObject({
name: 'primary',
sentinelUsername: 'su',
sentinelPassword: 'sp',
});
});

it('logs sentinel precedence over URL without leaking secrets', () => {
const log = vi.fn();
const client = createRedisClientFromEnv(
{
REDIS_URL: 'redis://:supersecret@redis.example.test',
REDIS_SENTINELS: 'a:26379',
},
{ log },
);
expect(client).not.toBeNull();
const entry = firstRecorded();
expect(entry.url).toBeUndefined();
expect(entry.options).toMatchObject({ sentinels: [{ host: 'a', port: 26379 }] });

expect(log).toHaveBeenCalledOnce();
const message = log.mock.calls[0]?.[0] as string;
expect(message).toMatch(/sentinel/i);
expect(message).not.toContain('supersecret');
expect(message).not.toContain('redis://');
expect(message).not.toContain('redis.example.test');
});

it('does not log precedence when only a URL is set', () => {
const log = vi.fn();
const client = createRedisClientFromEnv({ REDIS_URL: 'redis://redis.example.test' }, { log });
expect(client).not.toBeNull();
expect(log).not.toHaveBeenCalled();
expect(recorded()).toHaveLength(1);
});
});