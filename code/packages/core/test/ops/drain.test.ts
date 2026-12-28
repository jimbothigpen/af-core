import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const drainModuleUrl = pathToFileURL(
  path.resolve(import.meta.dirname, '../../src/ops/drain.ts'),
).href;

function runChild(script: string): string {
  return execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
    encoding: 'utf8',
    timeout: 10_000,
  });
}

describe('installDrain', () => {
  it('sets Connection: close on a busy keep-alive request at SIGTERM', () => {
    const output = runChild(`
      import { createServer } from 'node:http';
      import { connect } from 'node:net';
      import { installDrain } from ${JSON.stringify(drainModuleUrl)};

      installDrain();
      let finish;
      const server = createServer((_req, res) => {
        finish = () => res.end('ok');
        process.kill(process.pid, 'SIGTERM');
        setTimeout(() => finish(), 50);
      });
      process.on('SIGTERM', () => server.close());
      server.keepAliveTimeout = 60_000;
      server.listen(0, '127.0.0.1', () => {
        const socket = connect(server.address().port, '127.0.0.1');
        let raw = '';
        socket.on('data', (chunk) => {
          raw += chunk.toString('utf8');
        });
        socket.on('end', () => {
          console.log(raw);
          console.log('connection closed');
        });
        socket.write('GET / HTTP/1.1\\r\\nHost: localhost\\r\\nConnection: keep-alive\\r\\n\\r\\n');
      });
    `);

    expect(output.toLowerCase()).toContain('connection: close');
    expect(output).toContain('connection closed');
  });

  it('closes a connection that becomes idle after SIGTERM', () => {
    const output = runChild(`
      import { createServer } from 'node:http';
      import { connect } from 'node:net';
      import { installDrain } from ${JSON.stringify(drainModuleUrl)};

      installDrain();
      let finish;
      const server = createServer((_req, res) => {
        res.write('first');
        finish = () => res.end('last');
      });
      process.on('SIGTERM', () => server.close());
      server.keepAliveTimeout = 60_000;
      server.listen(0, '127.0.0.1', () => {
        const socket = connect(server.address().port, '127.0.0.1');
        socket.once('data', () => {
          process.kill(process.pid, 'SIGTERM');
          setTimeout(() => finish(), 50);
        });
        socket.on('end', () => console.log('connection closed'));
        socket.write('GET / HTTP/1.1\\r\\nHost: localhost\\r\\nConnection: keep-alive\\r\\n\\r\\n');
      });
    `);

    expect(output).toContain('connection closed');
  });

  it('registers only once when called twice', () => {
    const output = runChild(`
      import { installDrain } from ${JSON.stringify(drainModuleUrl)};

      const before = process.listenerCount('SIGTERM');
      installDrain();
      installDrain();
      const after = process.listenerCount('SIGTERM');
      console.log('added=' + (after - before));
    `);

    expect(output.trim()).toBe('added=1');
  });
});
