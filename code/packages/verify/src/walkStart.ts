/** How `--local` starts the walked service: `next start`, or `walk.start` of af-verify.json. */

import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer, type AddressInfo } from 'node:net';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

/** The program file of `walk.start`, or undefined without that entry. */
function ownStartFile(root: string): string | undefined {
  const path = join(root, 'af-verify.json');
  if (!existsSync(path)) return undefined;
  let config: { walk?: { start?: unknown } } | null;
  try {
    config = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`invalid af-verify.json: ${error instanceof Error ? error.message : String(error)}`);
  }
  const start = config?.walk?.start;
  if (start === undefined) return undefined;
  const wrong = (why: string) =>
    new Error(`af-verify.json: walk.start must be ["node", "<file in the repository>"]: ${why}`);
  if (!Array.isArray(start) || start.length !== 2 || typeof start[1] !== 'string') {
    throw wrong(`got ${JSON.stringify(start)}`);
  }
  if (start[0] !== 'node') throw wrong(`only "node" can start the service, got ${JSON.stringify(start[0])}`);
  const file = resolve(root, start[1]);
  if (!existsSync(file) || !statSync(file).isFile()) throw wrong(`no file ${start[1]}`);
  // The real paths, so that no link leads outside.
  const within = relative(realpathSync(root), realpathSync(file));
  if (within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) {
    throw wrong(`${start[1]} is outside the repository`);
  }
  return file;
}

/** Arguments for `node` that start the service in `root`. */
export function startArgs(root: string, port: number): string[] {
  const own = ownStartFile(root);
  if (own) return [own];
  const nextBin = createRequire(join(resolve(root), 'package.json')).resolve('next/dist/bin/next');
  return [nextBin, 'start', '-H', '127.0.0.1', '-p', String(port)];
}

export const NOT_READY = 'the service did not get ready:';

/** Collects what `child` prints; the returned function gives the finding with the last 10 lines. */
export function watchOutput(child: ChildProcess): (reason: string) => Promise<Error> {
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream!.on('data', (chunk: Buffer) => {
      output = (output + String(chunk)).slice(-4000);
    });
  }
  const closed = new Promise<void>((done) => child.once('close', () => done()));
  return async (reason) => {
    // An ended service may still have output on the way.
    if (child.exitCode !== null || child.signalCode !== null) {
      await Promise.race([closed, new Promise((done) => setTimeout(done, 1_000).unref())]);
    }
    const lines = output.replace(/\u001b\[[0-9;]*m/g, '').split('\n').map((line) => line.trimEnd()).filter(Boolean);
    return new Error(`${NOT_READY} ${reason}\n${lines.slice(-10).join('\n') || '(no output)'}`);
  };
}

export function freePort(): Promise<number> {
  return new Promise((done, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => done(port));
    });
  });
}

export const localBase = (port: number) => `http://127.0.0.1:${port}`;

/**
 * Settings of a locally started service: only what it needs, so that no database,
 * cache, model or provider of this shell is reached.
 */
export function localServiceEnv(port: number, dataDir: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: 'production',
    // SQLite and local blobs in its temporary DATA_DIR; no test switch is needed.
    PORT: String(port),
    HOSTNAME: '127.0.0.1',
    PUBLIC_URL: localBase(port),
    AF_TEMPLATE_AUTH_COOKIE_SECURE: 'false',
    AUTH_SESSION_SECRET: randomBytes(32).toString('hex'),
    APP_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    DATA_DIR: dataDir,
  };
}

/** Ends the started service and its children: SIGTERM to its process group, and SIGKILL after 5 s. */
export async function stopService(child: ChildProcess | undefined): Promise<void> {
  const pid = child?.pid;
  if (!child || pid === undefined) return;
  const signal = (name: NodeJS.Signals): void => {
    try {
      process.kill(-pid, name);
    } catch {
      try {
        child.kill(name);
      } catch {
        // Already gone.
      }
    }
  };
  const groupAlive = (): boolean => {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
  };
  const running = (): boolean => child.exitCode === null && child.signalCode === null;
  signal('SIGTERM');
  const deadline = Date.now() + 5_000;
  while ((running() || groupAlive()) && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 50));
  }
  if (running() || groupAlive()) {
    signal('SIGKILL');
    const killDeadline = Date.now() + 1_000;
    while ((running() || groupAlive()) && Date.now() < killDeadline) {
      await new Promise((done) => setTimeout(done, 25));
    }
  }
}
