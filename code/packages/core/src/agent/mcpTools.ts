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

function extractText(result: {
  content?: Array<{ type: string; text?: string; [key: string]: unknown }>;
  structuredContent?: unknown;
}): unknown {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const text = (result.content ?? [])
    .filter((item) => item.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text)
    .join('\n');
  return text;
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
      execute: async (args: Record<string, unknown>, _context: AgentToolContext) => {
        try {
          const result = await client.callTool({ name: tool.name, arguments: args });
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