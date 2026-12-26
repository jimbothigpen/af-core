import { z } from 'zod';

/** Canonical list of run files exchanged between af-orch and af-agnt's image. */
export const RUN_FILES = ['brief.json', 'token', 'proxy.json', 'rpc.in'] as const;

export type RunFileName = (typeof RUN_FILES)[number];

const HTTP_URL_RE = /^https?:\/\/[^/\s?#]+(?:[/?#]\S*)?$/;
const BASE_URL_V1_RE = /^https?:\/\/[^/\s?#]+(?:\/\S*)?\/v1$/;
const NO_SPACES_RE = /^\S+$/;

/** Resource and timeout limits inside `brief.json` (extensible with further keys). */
export const BriefLimitsSchema = z
  .object({
    pids: z.number().int().positive().optional(),
    headerTimeoutMs: z.number().int().positive().optional(),
  })
  .passthrough();

export type BriefLimits = z.infer<typeof BriefLimitsSchema>;

/** Schema for `brief.json`. */
export const BriefFileSchema = z.object({
  brief: z.string().min(1),
  limits: BriefLimitsSchema.optional(),
  ttlSeconds: z.number().int().positive().optional(),
}).passthrough();

export type BriefFile = z.infer<typeof BriefFileSchema>;

/** Schema for `proxy.json`. */
export const ProxyFileSchema = z
  .object({
    url: z.string().regex(HTTP_URL_RE, 'url must be an http or https address'),
    baseUrl: z.string().regex(BASE_URL_V1_RE, 'baseUrl must be an http or https address ending in /v1').optional(),
    model: z.string().regex(NO_SPACES_RE, 'model must be non-empty text without spaces').optional(),
  })
  .passthrough()
  .refine((data) => (data.baseUrl === undefined) === (data.model === undefined), {
    message: 'baseUrl and model must only be provided together',
  });

export type ProxyFile = z.infer<typeof ProxyFileSchema>;

/** Schema for `token`. */
export const TokenFileSchema = z.string().regex(NO_SPACES_RE, 'token must be non-empty text without spaces');

export type TokenFile = z.infer<typeof TokenFileSchema>;

export interface RunFilesJsonSchema {
  'brief.json': Record<string, unknown>;
  token: Record<string, unknown>;
  'proxy.json': Record<string, unknown>;
}

/**
 * Return standalone JSON Schema (Draft 2020-12) definitions for the validated
 * run files so images without npm packages can validate them directly.
 */
export function runFilesJsonSchema(): RunFilesJsonSchema {
  const proxyJson = z.toJSONSchema(ProxyFileSchema) as Record<string, unknown>;

  return {
    'brief.json': z.toJSONSchema(BriefFileSchema) as Record<string, unknown>,
    token: z.toJSONSchema(TokenFileSchema) as Record<string, unknown>,
    'proxy.json': {
      ...proxyJson,
      dependentRequired: {
        baseUrl: ['model'],
        model: ['baseUrl'],
      },
    },
  };
}
