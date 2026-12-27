import { spawn, spawnSync, type ChildProcessByStdio } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { EventsError } from '@modelcontextprotocol/server/ext/events';
import { z } from 'zod';
import {
  createMcpHandler,
  defineMcpEvent,
  type McpAuthContext,
} from '../../src/mcp/index.js';
import { parseEventCliArgs } from '../../src/mcp/eventCli.js';

type Handler = (request: Request) => Promise<Response>;

const CLI_TS_PATH = fileURLToPath(new URL('../../src/mcp/eventCli.ts', import.meta.url));
let cliBundleDir = '';
let cliBundlePath = '';

async function readBody(req: http.IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

async function startHttpServer(handler: Handler): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const sockets = new Set<import('node:net').Socket>();
  const server = http.createServer(async (req, res) => {
    const addr = server.address() as { port: number };
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${addr.port}`).toString();
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const v of value) headers.append(key, v);
      } else {
        headers.set(key, value);
      }
    }
    const method = req.method ?? 'GET';
    const body = method === 'GET' || method === 'HEAD' ? undefined : await readBody(req);
    const webRequest = new Request(url, {
      method,
      headers,
      body: body as BodyInit | undefined,
    });
    const webResponse = await handler(webRequest);
    res.statusCode = webResponse.status;
    webResponse.headers.forEach((value, key) => {
      res.setHeader(key, value);
    });
    if (!webResponse.body) {
      res.end();
      return;
    }
    res.flushHeaders();
    const reader = webResponse.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (res.writableEnded || res.destroyed) break;
        res.write(value);
      }
    } catch {
      // Stream closed by client or server.
    } finally {
      if (!res.writableEnded) res.end();
    }
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/api/mcp`,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function makeEventHandler(options: {
  store: Array<{ id: string; channel: string; message: string }>;
  tokens: Record<string, { subject: string; scopes: string[] }>;
  onCheck?: (cursor: string | null) => void;
}) {
  return createMcpHandler({
    name: 'event-cli-test-svc',
    version: '1.0.0',
    authenticate: (req): McpAuthContext | null => {
      const auth = req.headers.get('authorization');
      if (!auth?.startsWith('Bearer ')) return null;
      const token = auth.slice('Bearer '.length);
      const entry = options.tokens[token];
      if (!entry) return null;
      return {
        subject: entry.subject,
        scopes: entry.scopes,
        authMethod: 'api_key',
        tenantId: 't1',
      };
    },
    tools: [],
    eventOptions: { checkIntervalMs: 20 },
    events: [
      defineMcpEvent({
        name: 'ops.incident',
        description: 'Operational incident',
        inputSchema: z.object({ channel: z.string() }).strict(),
        payloadSchema: z.object({ message: z.string() }).strict(),
        scopes: ['events:ops'],
        check: (_ctx, args, cursor) => {
          options.onCheck?.(cursor);
          const start = cursor === null ? 0 : Number(cursor);
          const slice = options.store.slice(start);
          const matched = slice.filter((item) => item.channel === args.channel);
          return {
            events: matched.map((item) => ({
              eventId: item.id,
              data: { message: item.message },
            })),
            cursor: String(start + slice.length),
            nextPollMs: 20,
          };
        },
      }),
    ],
  });
}

function spawnCli(
  args: string[],
  env: Record<string, string | undefined> = {},
): {
  child: ChildProcessByStdio<null, Readable, Readable>;
  stdoutLines: () => string[];
  stderrText: () => string;
  closed: Promise<[number | null, NodeJS.Signals | null]>;
} {
  const child = spawn(process.execPath, [cliBundlePath, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      ...env,
    },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const closed = once(child, 'close') as Promise<[number | null, NodeJS.Signals | null]>;
  return {
    child,
    stdoutLines: () =>
      stdout
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
    stderrText: () => stderr,
    closed,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000, onTimeout?: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      const extra = onTimeout ? `: ${onTimeout()}` : '';
      throw new Error(`Timed out waiting after ${timeoutMs}ms${extra}`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('af-mcp-events CLI', () => {
  const cleanups: Array<() => Promise<void>> = [];

  beforeAll(() => {
    cliBundleDir = mkdtempSync(join(tmpdir(), 'af-mcp-events-bundle-'));
    cliBundlePath = join(cliBundleDir, 'eventCli.mjs');
    const build = spawnSync(
      fileURLToPath(import.meta.resolve('esbuild/bin/esbuild')),
      [CLI_TS_PATH, '--bundle', '--platform=node', '--format=esm', `--outfile=${cliBundlePath}`],
      { encoding: 'utf8' },
    );
    expect(build.status, build.stderr).toBe(0);
  });

  afterAll(() => {
    if (cliBundleDir) {
      rmSync(cliBundleDir, { recursive: true, force: true });
    }
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => {});
    }
  });

  it('prints one JSON line per event on stdout, persists cursor across SIGTERM, and exits 0', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'af-mcp-events-test-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const cursorFile = join(dir, 'cursor.json');

    const store: Array<{ id: string; channel: string; message: string }> = [];
    let subscribed = false;
    const server = await startHttpServer(
      makeEventHandler({
        store,
        tokens: { 'secret-k1': { subject: 'svc-a', scopes: ['events:ops'] } },
        onCheck: () => {
          subscribed = true;
        },
      }),
    );
    cleanups.push(() => server.close());

    const first = spawnCli(
      [
        '--url',
        server.url,
        '--event',
        'ops.incident',
        '--args',
        JSON.stringify({ channel: 'prod' }),
        '--cursor-file',
        cursorFile,
      ],
      { AF_MCP_KEY: 'secret-k1' },
    );

    const pushTimer = setInterval(() => {
      if (subscribed && store.length === 0) {
        store.push({ id: 'e1', channel: 'prod', message: 'first' });
      }
    }, 50);
    cleanups.push(async () => clearInterval(pushTimer));

    await waitFor(
      () => first.stdoutLines().length >= 1,
      5_000,
      () => `exit=${first.child.exitCode} sig=${first.child.signalCode} stderr=${first.stderrText()}`,
    );
    clearInterval(pushTimer);
    first.child.kill('SIGTERM');
    const [code1, sig1] = await first.closed;
    expect(sig1, first.stderrText()).toBeNull();
    expect(code1, first.stderrText()).toBe(0);

    expect(first.stdoutLines()).toHaveLength(1);
    const ev1 = JSON.parse(first.stdoutLines()[0]!) as { eventId: string; data: { message: string } };
    expect(ev1.eventId).toBe('e1');
    expect(ev1.data).toEqual({ message: 'first' });

    store.push({ id: 'e2', channel: 'prod', message: 'second' });
    const keyFile = join(dir, 'key.txt');
    await writeFile(keyFile, 'secret-k1\n', { mode: 0o600 });

    const second = spawnCli([
      '--url',
      server.url,
      '--event',
      'ops.incident',
      '--args',
      JSON.stringify({ channel: 'prod' }),
      '--cursor-file',
      cursorFile,
      '--key-file',
      keyFile,
    ]);

    await waitFor(
      () => second.stdoutLines().length >= 1,
      5_000,
      () => `exit=${second.child.exitCode} sig=${second.child.signalCode} stderr=${second.stderrText()}`,
    );
    second.child.kill('SIGTERM');
    const [code2, sig2] = await second.closed;
    expect(sig2, second.stderrText()).toBeNull();
    expect(code2, second.stderrText()).toBe(0);

    expect(second.stdoutLines()).toHaveLength(1);
    const ev2 = JSON.parse(second.stdoutLines()[0]!) as { eventId: string; data: { message: string } };
    expect(ev2.eventId).toBe('e2');
    expect(ev2.data).toEqual({ message: 'second' });
  });

  it('exits non-zero when subscription is refused (bad key, missing scope, or unknown event)', async () => {
    const store: Array<{ id: string; channel: string; message: string }> = [];
    const server = await startHttpServer(
      makeEventHandler({
        store,
        tokens: {
          'no-scope': { subject: 'svc-b', scopes: [] },
          'valid-k': { subject: 'svc-a', scopes: ['events:ops'] },
        },
      }),
    );
    cleanups.push(() => server.close());

    // 1. Bad key -> 401
    const badKey = spawnCli(
      ['--url', server.url, '--event', 'ops.incident', '--args', '{"channel":"prod"}'],
      { AF_MCP_KEY: 'wrong-key' },
    );
    const [badKeyCode] = await badKey.closed;
    expect(badKeyCode).not.toBe(0);
    expect(badKey.stdoutLines()).toEqual([]);
    expect(badKey.stderrText().length).toBeGreaterThan(0);

    // 2. Missing scope -> forbidden
    const noScope = spawnCli(
      ['--url', server.url, '--event', 'ops.incident', '--args', '{"channel":"prod"}'],
      { AF_MCP_KEY: 'no-scope' },
    );
    const [noScopeCode] = await noScope.closed;
    expect(noScopeCode).not.toBe(0);
    expect(noScope.stdoutLines()).toEqual([]);
    expect(noScope.stderrText().length).toBeGreaterThan(0);

    // 3. Unknown event -> refused
    const unknownEvent = spawnCli(
      ['--url', server.url, '--event', 'does.not.exist'],
      { AF_MCP_KEY: 'valid-k' },
    );
    const [unknownCode] = await unknownEvent.closed;
    expect(unknownCode).not.toBe(0);
    expect(unknownEvent.stdoutLines()).toEqual([]);
    expect(unknownEvent.stderrText().length).toBeGreaterThan(0);
  });

  it('never accepts the key as a CLI argument and rejects invalid --args JSON', async () => {
    const keyArg = spawnCli([
      '--url',
      'http://127.0.0.1:1/api/mcp',
      '--event',
      'ops.incident',
      '--key',
      'secret',
    ]);
    const [keyCode] = await keyArg.closed;
    expect(keyCode).not.toBe(0);
    expect(keyArg.stdoutLines()).toEqual([]);
    expect(keyArg.stderrText().length).toBeGreaterThan(0);

    const badArgs = spawnCli([
      '--url',
      'http://127.0.0.1:1/api/mcp',
      '--event',
      'ops.incident',
      '--args',
      '[1,2,3]',
    ]);
    const [badArgsCode] = await badArgs.closed;
    expect(badArgsCode).not.toBe(0);
    expect(badArgs.stdoutLines()).toEqual([]);
    expect(badArgs.stderrText().length).toBeGreaterThan(0);

    const parsed = parseEventCliArgs([
      '--url',
      'https://example.com/api/mcp',
      '--event',
      'ops.incident',
      '--args',
      '{"channel":"prod"}',
      '--cursor-file',
      '/tmp/cursor.json',
      '--key-file',
      '/tmp/key.txt',
    ]);
    expect(parsed).toEqual({
      help: false,
      url: 'https://example.com/api/mcp',
      event: 'ops.incident',
      args: { channel: 'prod' },
      cursorFile: '/tmp/cursor.json',
      keyFile: '/tmp/key.txt',
    });
  });

  it('keeps running when the server answers 404 temporarily and delivers the next event', async () => {
    const store: Array<{ id: string; channel: string; message: string }> = [];
    const mcpHandler = makeEventHandler({
      store,
      tokens: { 'valid-k': { subject: 'svc-a', scopes: ['events:ops'] } },
      onCheck: (cursor) => {
        if (cursor !== null && store.length === 0) {
          store.push({ id: 'e1', channel: 'prod', message: 'after-404' });
        }
      },
    });
    let remaining404 = 2;
    const server = await startHttpServer(async (req) => {
      if (remaining404 > 0) {
        remaining404 -= 1;
        return new Response('Not Found', { status: 404 });
      }
      return mcpHandler(req);
    });
    cleanups.push(() => server.close());

    const cli = spawnCli(
      ['--url', server.url, '--event', 'ops.incident', '--args', '{"channel":"prod"}'],
      { AF_MCP_KEY: 'valid-k' },
    );

    await waitFor(
      () => cli.stdoutLines().length >= 1,
      8_000,
      () => `remaining404=${remaining404} exit=${cli.child.exitCode} sig=${cli.child.signalCode} stderr=${cli.stderrText()}`,
    );
    expect(cli.child.exitCode).toBeNull();
    cli.child.kill('SIGTERM');
    const [code, sig] = await cli.closed;
    expect(sig, cli.stderrText()).toBeNull();
    expect(code, cli.stderrText()).toBe(0);

    expect(cli.stdoutLines()).toHaveLength(1);
    const ev = JSON.parse(cli.stdoutLines()[0]!) as { eventId: string; data: { message: string } };
    expect(ev.eventId).toBe('e1');
    expect(ev.data).toEqual({ message: 'after-404' });
  }, 15_000);

  it('keeps running when check() throws EventsError(resourceExhausted) first and delivers a later event', async () => {
    const store: Array<{ id: string; channel: string; message: string }> = [];
    let checkCount = 0;
    const server = await startHttpServer(
      makeEventHandler({
        store,
        tokens: { 'valid-k': { subject: 'svc-a', scopes: ['events:ops'] } },
        onCheck: (cursor) => {
          checkCount += 1;
          if (checkCount === 1) {
            throw new EventsError('resourceExhausted', 'temporarily busy');
          }
          if (cursor !== null && store.length === 0) {
            store.push({ id: 'e-recover', channel: 'prod', message: 'after-exhausted' });
          }
        },
      }),
    );
    cleanups.push(() => server.close());

    const cli = spawnCli(
      ['--url', server.url, '--event', 'ops.incident', '--args', '{"channel":"prod"}'],
      { AF_MCP_KEY: 'valid-k' },
    );

    await waitFor(
      () => cli.stdoutLines().length >= 1,
      8_000,
      () => `checkCount=${checkCount} exit=${cli.child.exitCode} sig=${cli.child.signalCode} stderr=${cli.stderrText()}`,
    );
    expect(checkCount).toBeGreaterThanOrEqual(2);
    expect(cli.child.exitCode).toBeNull();
    cli.child.kill('SIGTERM');
    const [code, sig] = await cli.closed;
    expect(sig, cli.stderrText()).toBeNull();
    expect(code, cli.stderrText()).toBe(0);

    expect(cli.stdoutLines()).toHaveLength(1);
    const ev = JSON.parse(cli.stdoutLines()[0]!) as { eventId: string; data: { message: string } };
    expect(ev.eventId).toBe('e-recover');
    expect(ev.data).toEqual({ message: 'after-exhausted' });
  }, 15_000);

  it('stops on SIGTERM while its reader stands still', async () => {
    const store: Array<{ id: string; channel: string; message: string }> = [];
    let subscribed = false;
    const server = await startHttpServer(
      makeEventHandler({
        store,
        tokens: { 'secret-k1': { subject: 'svc-a', scopes: ['events:ops'] } },
        onCheck: () => {
          subscribed = true;
        },
      }),
    );
    cleanups.push(() => server.close());
    const cli = spawnCli(
      ['--url', server.url, '--event', 'ops.incident', '--args', JSON.stringify({ channel: 'prod' })],
      { AF_MCP_KEY: 'secret-k1' },
    );
    await waitFor(() => subscribed, 5_000, () => cli.stderrText());
    cli.child.stdout.pause();
    store.push({ id: 'big', channel: 'prod', message: 'x'.repeat(2_000_000) });
    await waitFor(() => cli.child.stdout.readableLength > 0, 5_000, () => cli.stderrText());

    const exited = new Promise<number | null>((resolve) => cli.child.once('exit', resolve));
    cli.child.kill('SIGTERM');
    expect(await exited).toBe(0);
    cli.child.stdout.resume();
  }, 15_000);

  it('exits 0 with empty stderr on EPIPE and does not store cursor for an unwritten event', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'af-mcp-events-epipe-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const cursorFile = join(dir, 'cursor.json');

    const store: Array<{ id: string; channel: string; message: string }> = [];
    let subscribed = false;
    const server = await startHttpServer(
      makeEventHandler({
        store,
        tokens: { 'secret-k1': { subject: 'svc-a', scopes: ['events:ops'] } },
        onCheck: () => {
          subscribed = true;
        },
      }),
    );
    cleanups.push(() => server.close());

    const first = spawnCli(
      [
        '--url',
        server.url,
        '--event',
        'ops.incident',
        '--args',
        JSON.stringify({ channel: 'prod' }),
        '--cursor-file',
        cursorFile,
      ],
      { AF_MCP_KEY: 'secret-k1' },
    );

    const pushTimer = setInterval(() => {
      if (subscribed && store.length === 0) {
        store.push({ id: 'e1', channel: 'prod', message: 'before-close' });
      }
    }, 50);
    cleanups.push(async () => clearInterval(pushTimer));

    await waitFor(
      () => first.stdoutLines().length >= 1,
      5_000,
      () => `exit=${first.child.exitCode} sig=${first.child.signalCode} stderr=${first.stderrText()}`,
    );
    clearInterval(pushTimer);

    let cursorSaved = false;
    await waitFor(
      () => {
        void readFile(cursorFile, 'utf8')
          .then((raw) => {
            const parsed = JSON.parse(raw) as { cursor: string | null };
            if (parsed.cursor === '1') cursorSaved = true;
          })
          .catch(() => {});
        return cursorSaved;
      },
      5_000,
      () => `cursorFile not updated`,
    );

    first.child.stdout.destroy();
    store.push({ id: 'e2', channel: 'prod', message: 'after-close' });

    const [code1, sig1] = await first.closed;
    expect(sig1, first.stderrText()).toBeNull();
    expect(code1, first.stderrText()).toBe(0);
    expect(first.stderrText()).toBe('');

    const second = spawnCli(
      [
        '--url',
        server.url,
        '--event',
        'ops.incident',
        '--args',
        JSON.stringify({ channel: 'prod' }),
        '--cursor-file',
        cursorFile,
      ],
      { AF_MCP_KEY: 'secret-k1' },
    );

    await waitFor(
      () => second.stdoutLines().length >= 1,
      5_000,
      () => `exit=${second.child.exitCode} sig=${second.child.signalCode} stderr=${second.stderrText()}`,
    );
    second.child.kill('SIGTERM');
    const [code2, sig2] = await second.closed;
    expect(sig2, second.stderrText()).toBeNull();
    expect(code2, second.stderrText()).toBe(0);

    expect(second.stdoutLines()).toHaveLength(1);
    const ev2 = JSON.parse(second.stdoutLines()[0]!) as { eventId: string; data: { message: string } };
    expect(ev2.eventId).toBe('e2');
    expect(ev2.data).toEqual({ message: 'after-close' });
  }, 15_000);
});
