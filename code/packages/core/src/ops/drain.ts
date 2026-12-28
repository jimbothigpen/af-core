/**
 * Connection draining on SIGTERM.
 *
 * Next.js closes the listener and the connections that are idle at that moment,
 * then waits for the rest. A connection that is busy at that moment would stay
 * keep-alive afterwards, and a proxy could go on sending calls to a replica
 * that is being replaced. From SIGTERM on, every response therefore carries
 * `Connection: close`. Closing the server and exiting stay with Next.js.
 */

import { subscribe } from 'node:diagnostics_channel';
import type { Server, ServerResponse } from 'node:http';

interface HttpExchange {
  response: ServerResponse;
  server: Server;
}

let installed = false;

/**
 * Install the process-wide SIGTERM connection drain once.
 *
 * Subsequent calls are no-ops.
 */
export function installDrain(): void {
  if (installed) return;
  installed = true;

  let draining = false;
  const open = new Set<ServerResponse>();

  // Node then writes `Connection: close` and ends the socket after the response.
  const closeAfter = (response: ServerResponse) => {
    if (!response.headersSent) response.shouldKeepAlive = false;
  };

  subscribe('http.server.request.start', (message) => {
    const { response } = message as HttpExchange;
    open.add(response);
    response.once('close', () => open.delete(response));
    if (draining) closeAfter(response);
  });

  // A response whose headers left before SIGTERM leaves its connection idle.
  subscribe('http.server.response.finish', (message) => {
    const { server } = message as HttpExchange;
    if (draining) setImmediate(() => server.closeIdleConnections());
  });

  process.once('SIGTERM', () => {
    draining = true;
    open.forEach(closeAfter);
  });
}
