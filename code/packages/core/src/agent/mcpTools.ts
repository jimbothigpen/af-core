/**
 * External MCP client tool adapter for `@agent-fabric/core/agent`.
 *
 * `loadMcpTools` converts the tools advertised by a connected MCP client into
 * {@link AgentTool} definitions the runner can execute. Arguments arrive as a
 * JSON object; the MCP server owns validation, so the adapter accepts an
 * arbitrary object and forwards it verbatim.
 */

import { z } from 'zod';
import { PublicError } from '../ops/errors.js';
import type { AgentTool, AgentToolContext, McpToolClient } from './types.js';

/** A JSON object schema for MCP tool arguments (validation happens server-side). */
export const MCP_TOOL_INPUT_SCHEMA = z.record(z.string(), z.unknown());

export interface LoadMcpToolsOptions {
  /** Prefix added to each tool name (avoids collisions with local tools). */
  prefix?: string;
  /** Optional allow-list of remote tool names. */
  include?: readonly string[];
  /** Called for each tool-call failure (never rethrown by default). */
  onError?: (error: Error, toolName: string) => void;
}

function formatBinaryPart(
  kind: 'image' | 'audio',
  item: Record<string, unknown>,
): string {
  const mimeType = typeof item.mimeType === 'string' && item.mimeType !== '' ? item.mimeType : 'unknown';
  const bytes = typeof item.data === 'string' ? Buffer.from(item.data, 'base64').byteLength : 0;
  return `[${kind} ${mimeType}, ${bytes} bytes]`;
}

function formatContentPart(item: { type: string; text?: string; [key: string]: unknown }): string | null {
  if (item.type === 'text') {
    return typeof item.text === 'string' ? item.text : null;
  }
  if (item.type === 'image' || item.type === 'audio') {
    return formatBinaryPart(item.type, item);
  }
  if (item.type === 'resource' || item.type === 'resource_link') {
    const resource = item.resource as { uri?: unknown } | undefined;
    const uri =
      typeof resource?.uri === 'string' && resource.uri !== ''
        ? resource.uri
        : typeof item.uri === 'string' && item.uri !== ''
          ? item.uri
          : 'unknown';
    return `[resource ${uri}]`;
  }
  return `[${item.type}]`;
}

function extractText(result: {
  content?: Array<{ type: string; text?: string; [key: string]: unknown }>;
  structuredContent?: unknown;
}): unknown {
  if (result.structuredContent !== undefined) return result.structuredContent;
  return (result.content ?? [])
    .map(formatContentPart)
    .filter((part): part is string => part !== null)
    .join('\n');
}

/**
 * Loads MCP tools as agent tools.
 *
 * @example
 * ```ts
 * const client = new Client({ name: 'af-rsch', version: '1.0.0' });
 * await client.connect(transport);
 * const tools = await loadMcpTools(client, { prefix: 'mcp__' });
 * ```
 */
export async function loadMcpTools(
  client: McpToolClient,
  options: LoadMcpToolsOptions = {},
): Promise<AgentTool[]> {
  const { tools } = await client.listTools();
  const include = options.include ? new Set(options.include) : undefined;
  const prefix = options.prefix ?? '';

  return tools
    .filter((tool) => !include || include.has(tool.name))
    .map((tool) => ({
      name: `${prefix}${tool.name}`,
      description: tool.description ?? `MCP tool ${tool.name}`,
      inputSchema: MCP_TOOL_INPUT_SCHEMA,
      ...(tool.inputSchema !== undefined ? { parametersJsonSchema: tool.inputSchema } : {}),
      execute: async (args: Record<string, unknown>, context: AgentToolContext) => {
        try {
          const result = await client.callTool({ name: tool.name, arguments: args }, { signal: context.signal });
          if (result.isError) {
            const message = extractText(result);
            const text = typeof message === 'string' && message !== '' ? message : `MCP tool ${tool.name} returned an error`;
            throw new PublicError(502, 'mcp_tool_error', text);
          }
          return extractText(result);
        } catch (error) {
          const wrapped = error instanceof Error ? error : new Error(String(error));
          options.onError?.(wrapped, tool.name);
          // The remote tool wrote this text for its caller: the model needs it to correct the call.
          if (wrapped.name === 'McpToolError') throw new PublicError(502, 'mcp_tool_error', wrapped.message, { cause: wrapped });
          throw wrapped;
        }
      },
    }));
}