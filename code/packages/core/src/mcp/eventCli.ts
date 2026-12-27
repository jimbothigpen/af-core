/**
 * `af-mcp-events` — CLI subscriber for MCP Events (`@agent-fabric/core`).
 *
 * Prints one JSON line per event to stdout and all diagnostics/errors to
 * stderr. The Bearer key is read only from `--key-file` or `AF_MCP_KEY` /
 * `AF_MCP_TOKEN` in the environment, never from a CLI argument.
 * Exits 0 on SIGTERM and non-zero when the subscription is refused.
 */

import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  ProtocolError,
  ProtocolErrorCode,
  SdkHttpError,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import { EventsError } from '@modelcontextprotocol/client/ext/events';
import { subscribeMcpEvents, type McpEventHeaders } from './eventClient.js';
import { createFileCursorStore } from './eventCursorStore.js';

export interface EventCliOptions {
  help: boolean;
  url: string;
  event: string;
  args?: Record<string, unknown>;
  cursorFile?: string;
  keyFile?: string;
}

const USAGE = `Usage: af-mcp-events --url <url> --event <name> [options]

Options:
  --url <url>            Target MCP endpoint URL (required)
  --event <name>         Event name to subscribe to (required)
  --args <json>          Subscription arguments as a JSON object
  --cursor-file <path>   Path to persist subscription cursor
  --key-file <path>      Path to file containing Bearer key
  -h, --help             Show this help message on stderr

Environment:
  AF_MCP_KEY             Bearer key (fallback: AF_MCP_TOKEN)
`;

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isBrokenPipeError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED';
}

/**
 * Parses and validates `af-mcp-events` CLI arguments.
 * Rejects unknown flags (including `--key` / `--token`) and positional args.
 */
export function parseEventCliArgs(argv: readonly string[]): EventCliOptions {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        url: { type: 'string' },
        event: { type: 'string' },
        args: { type: 'string' },
        'cursor-file': { type: 'string' },
        'key-file': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    const message = formatError(error);
    if (message.includes('--key') || message.includes('--token') || message.includes('--api-key')) {
      throw new Error(
        `${message}. The key must come from --key-file or AF_MCP_KEY / AF_MCP_TOKEN, never from an argument.`,
      );
    }
    throw error;
  }

  const { values } = parsed;
  if (values.help) {
    return { help: true, url: '', event: '' };
  }

  const urlRaw = values.url?.trim();
  if (!urlRaw) {
    throw new Error('--url is required');
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(urlRaw);
  } catch {
    throw new Error(`Invalid --url: ${urlRaw}`);
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(`--url must use http: or https: protocol: ${urlRaw}`);
  }

  const event = values.event?.trim();
  if (!event) {
    throw new Error('--event is required');
  }

  let argsObj: Record<string, unknown> | undefined;
  if (values.args !== undefined) {
    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(values.args);
    } catch {
      throw new Error('--args must be valid JSON');
    }
    if (typeof rawParsed !== 'object' || rawParsed === null || Array.isArray(rawParsed)) {
      throw new Error('--args must be a JSON object');
    }
    argsObj = rawParsed as Record<string, unknown>;
  }

  const cursorFile = values['cursor-file']?.trim();
  if (values['cursor-file'] !== undefined && !cursorFile) {
    throw new Error('--cursor-file must be a non-empty path');
  }

  const keyFile = values['key-file']?.trim();
  if (values['key-file'] !== undefined && !keyFile) {
    throw new Error('--key-file must be a non-empty path');
  }

  return {
    help: false,
    url: parsedUrl.toString(),
    event,
    ...(argsObj !== undefined ? { args: argsObj } : {}),
    ...(cursorFile !== undefined ? { cursorFile } : {}),
    ...(keyFile !== undefined ? { keyFile } : {}),
  };
}

/**
 * Returns true when an error represents a permanent subscription refusal
 * (e.g. 401/403 HTTP auth failure or JSON-RPC protocol rejection) rather than
 * a transient transport or server outage.
 */
export function isSubscriptionRefusedError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null && !seen.has(current); depth++) {
    seen.add(current);
    if (SdkHttpError.isInstance(current)) {
      // Any other status can be temporary: a reverse proxy answers 404 while a service restarts.
      return current.status === 401 || current.status === 403;
    }
    if (UnauthorizedError.isInstance(current)) {
      return true;
    }
    if (current instanceof EventsError && current.kind === 'resourceExhausted') {
      return false;
    }
    if (ProtocolError.isInstance(current)) {
      return current.code !== ProtocolErrorCode.InternalError;
    }
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

async function resolveKeyHeaders(keyFile?: string): Promise<McpEventHeaders | undefined> {
  if (keyFile !== undefined) {
    const initial = (await readFile(keyFile, 'utf8')).trim();
    if (!initial) {
      throw new Error(`Key file is empty: ${keyFile}`);
    }
    return async () => {
      const token = (await readFile(keyFile, 'utf8')).trim();
      if (!token) {
        throw new Error(`Key file is empty: ${keyFile}`);
      }
      return { authorization: `Bearer ${token}` };
    };
  }
  const envKey = (process.env.AF_MCP_KEY ?? process.env.AF_MCP_TOKEN)?.trim();
  if (envKey) {
    return { authorization: `Bearer ${envKey}` };
  }
  return undefined;
}

/**
 * Runs the `af-mcp-events` CLI with the given arguments and returns the exit code.
 */
export async function runEventCli(argv: readonly string[]): Promise<number> {
  let options: EventCliOptions;
  try {
    options = parseEventCliArgs(argv);
  } catch (error) {
    process.stderr.write(`af-mcp-events: ${formatError(error)}\n${USAGE}`);
    return 2;
  }

  if (options.help) {
    process.stderr.write(USAGE);
    return 0;
  }

  let headers: McpEventHeaders | undefined;
  try {
    headers = await resolveKeyHeaders(options.keyFile);
  } catch (error) {
    process.stderr.write(`af-mcp-events: ${formatError(error)}\n`);
    return 2;
  }

  const controller = new AbortController();
  let refused = false;
  let terminatedBySignal = false;
  let closedPipe = false;
  let writeFailed = false;

  const onSignal = () => {
    terminatedBySignal = true;
    controller.abort();
  };
  const onStdoutError = (err: unknown) => {
    if (isBrokenPipeError(err)) {
      closedPipe = true;
      controller.abort();
      return;
    }
    writeFailed = true;
    process.stderr.write(`af-mcp-events: ${formatError(err)}\n`);
    controller.abort(err);
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  process.stdout.on('error', onStdoutError);

  const writeStdoutLine = (line: string): Promise<void> => {
    if (closedPipe || process.stdout.destroyed || process.stdout.writableEnded) {
      closedPipe = true;
      controller.abort();
      return Promise.reject(new Error('stdout closed'));
    }
    return new Promise<void>((resolve, reject) => {
      // A reader that stands still must not hold up SIGTERM.
      const onAbort = () => reject(new Error('stopped'));
      controller.signal.addEventListener('abort', onAbort, { once: true });
      process.stdout.write(line, (err) => {
        controller.signal.removeEventListener('abort', onAbort);
        if (!err) {
          resolve();
          return;
        }
        if (isBrokenPipeError(err)) {
          closedPipe = true;
          controller.abort();
        }
        reject(err);
      });
    });
  };

  const cursorStore = options.cursorFile
    ? createFileCursorStore({
        path: options.cursorFile,
        onError: (err) => {
          process.stderr.write(`af-mcp-events: cursor error: ${formatError(err)}\n`);
        },
      })
    : undefined;

  try {
    await subscribeMcpEvents({
      url: options.url,
      event: options.event,
      ...(options.args !== undefined ? { args: options.args } : {}),
      ...(headers !== undefined ? { headers } : {}),
      ...(cursorStore !== undefined ? { cursorStore } : {}),
      signal: controller.signal,
      onEvent: (ev) => writeStdoutLine(`${JSON.stringify(ev)}\n`),
      onGap: (cursor) => {
        process.stderr.write(`af-mcp-events: event gap at cursor ${cursor ?? 'null'}\n`);
      },
      onError: (err) => {
        process.stderr.write(`af-mcp-events: ${formatError(err)}\n`);
        if (isSubscriptionRefusedError(err)) {
          refused = true;
          controller.abort(err);
        }
      },
    });
  } finally {
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    process.stdout.off('error', onStdoutError);
  }

  if (closedPipe) {
    return 0;
  }
  if ((refused || writeFailed) && !terminatedBySignal) {
    return 1;
  }
  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  runEventCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
      if (process.stdout.writableLength > 0) process.exit(); // output nobody reads would keep the process alive
    })
    .catch((error) => {
      process.stderr.write(`af-mcp-events: fatal: ${formatError(error)}\n`);
      process.exitCode = 1;
    });
}
