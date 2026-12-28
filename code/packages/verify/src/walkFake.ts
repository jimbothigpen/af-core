/**
 * The local fake server of `af-verify --only walk`: an OpenAI-compatible model
 * server (chat, embeddings, rerank, SystemOne, speech) and a small MCP server.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export const FAKE_TOOL_NAME = 'walk_ping';
/** The chat model the fake server lists. */
export const FAKE_CHAT_MODEL = 'walk-chat';

export interface FakeServer {
  url: string;
  close(): Promise<void>;
}

interface ChatBody {
  stream?: boolean;
  model?: string;
  tools?: { function?: { name?: string } }[];
  messages?: { role?: string; content?: unknown }[];
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => String((part as { text?: unknown }).text ?? '')).join(' ');
}

/** The assistant's request "Set <key> to <value>" becomes one `propose_config_diff` call. */
function chatAnswer(body: ChatBody): { content: string | null; tool?: { name: string; arguments: string } } {
  const messages = body.messages ?? [];
  const last = messages.at(-1);
  const system = textOf(messages.find((message) => message.role === 'system')?.content);
  const proposes = body.tools?.some((tool) => tool.function?.name === 'propose_config_diff');
  const asked = /Set (\S+) to (\S+)/.exec(textOf(last?.content));
  if (proposes && last?.role === 'user' && asked) {
    return {
      content: null,
      tool: {
        name: 'propose_config_diff',
        arguments: JSON.stringify({ summary: 'Change a setting', diffs: [{ key: asked[1], after: asked[2], action: 'set' }] }),
      },
    };
  }
  if (/hadPii/.test(system)) {
    return { content: JSON.stringify({ hadPii: true, redactedText: 'Send the report to [email] today.', entityTypes: ['email'] }) };
  }
  return { content: 'OK' };
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

function sendChat(response: ServerResponse, body: ChatBody): void {
  const { content, tool } = chatAnswer(body);
  const call = tool ? [{ index: 0, id: 'call_walk', type: 'function', function: tool }] : undefined;
  const finish = tool ? 'tool_calls' : 'stop';
  const base = { id: 'walk', created: 0, model: body.model ?? 'walk' };
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
  if (!body.stream) {
    sendJson(response, 200, {
      ...base,
      object: 'chat.completion',
      choices: [{ index: 0, finish_reason: finish, message: { role: 'assistant', content, ...(call ? { tool_calls: call } : {}) } }],
      usage,
    });
    return;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const chunk = (delta: unknown, reason: string | null) =>
    response.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`);
  chunk({ role: 'assistant', ...(call ? { tool_calls: call } : { content }) }, null);
  chunk({}, finish);
  response.end('data: [DONE]\n\n');
}

function mcpAnswer(message: { id?: unknown; method?: string; params?: { protocolVersion?: string } }): unknown {
  const result = (value: unknown) => ({ jsonrpc: '2.0', id: message.id, result: value });
  if (message.method === 'initialize') {
    return result({
      protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'walk-fake', version: '1.0.0' },
    });
  }
  if (message.method === 'tools/list') {
    return result({
      tools: [{ name: FAKE_TOOL_NAME, description: 'Answers pong.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }],
    });
  }
  if (message.method === 'ping') return result({});
  if (message.method === 'tools/call') return result({ content: [{ type: 'text', text: 'pong' }] });
  return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } };
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const path = (request.url ?? '/').split('?')[0]!;
  const raw = await readBody(request);
  const body = (request.headers['content-type']?.includes('json') && raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
  if (path === '/mcp') {
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'method_not_allowed' });
    if (body.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    return sendJson(response, 200, mcpAnswer(body));
  }
  if (path.endsWith('/models')) {
    return sendJson(response, 200, { object: 'list', data: [{ id: FAKE_CHAT_MODEL, object: 'model' }] });
  }
  if (path.endsWith('/chat/completions')) return sendChat(response, body as ChatBody);
  if (path.endsWith('/embeddings')) {
    const inputs = Array.isArray(body.input) ? body.input.length : 1;
    return sendJson(response, 200, {
      object: 'list',
      model: body.model,
      data: Array.from({ length: inputs }, (_, index) => ({ object: 'embedding', index, embedding: [0.1, 0.2, 0.3] })),
      usage: { prompt_tokens: 1, total_tokens: 1 },
    });
  }
  if (path.endsWith('/rerank')) {
    const documents = Array.isArray(body.documents) ? body.documents.length : 0;
    return sendJson(response, 200, {
      results: Array.from({ length: documents }, (_, index) => ({ index, relevance_score: 1 / (index + 1) })),
    });
  }
  if (path.endsWith('/systemone')) {
    const questions = Object.keys((body.questions ?? {}) as Record<string, unknown>);
    return sendJson(response, 200, { answers: Object.fromEntries(questions.map((key) => [key, { type: 'noul', noul: 0.9 }])) });
  }
  if (path.endsWith('/audio/transcriptions')) return sendJson(response, 200, { text: 'walk' });
  if (path.endsWith('/audio/speech')) {
    response.writeHead(200, { 'content-type': 'audio/mpeg' });
    response.end(Buffer.from('ID3walk'));
    return;
  }
  sendJson(response, 404, { error: 'not_found' });
}

/** Starts the fake server; `host` is the name under which the walked service reaches this machine. */
export async function startFakeServer(options: { host?: string } = {}): Promise<FakeServer> {
  const host = options.host ?? '127.0.0.1';
  const server = createServer((request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(400);
      response.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host === 'localhost' ? '127.0.0.1' : host, resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://${host}:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
