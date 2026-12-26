import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import {
  BriefFileSchema,
  ProxyFileSchema,
  RUN_FILES,
  TokenFileSchema,
  runFilesJsonSchema,
  type BriefFile,
  type ProxyFile,
  type TokenFile,
} from '../../src/agent/index.js';

describe('agent run files', () => {
  const ajv = new Ajv2020({ strict: false });

  const parityExamples = [
    { file: 'brief.json', label: 'extra top-level key', input: { brief: 'ok', extra: true }, valid: true },
    { file: 'proxy.json', label: 'extra top-level key', input: { url: 'http://x', extra: true }, valid: true },
    { file: 'proxy.json', label: 'lowercase http', input: { url: 'http://x' }, valid: true },
    { file: 'proxy.json', label: 'lowercase https', input: { url: 'https://x', baseUrl: 'https://x/v1', model: 'test' }, valid: true },
    { file: 'proxy.json', label: 'uppercase HTTP url', input: { url: 'HTTP://x' }, valid: false },
    { file: 'proxy.json', label: 'mixed-case HTTPS url', input: { url: 'Https://x' }, valid: false },
    { file: 'proxy.json', label: 'uppercase HTTP baseUrl', input: { url: 'http://x', baseUrl: 'HTTP://x/v1', model: 'test' }, valid: false },
    { file: 'proxy.json', label: 'uppercase HTTPS baseUrl', input: { url: 'http://x', baseUrl: 'HTTPS://x/v1', model: 'test' }, valid: false },
  ] as const;
  const schemas = { 'brief.json': BriefFileSchema, 'proxy.json': ProxyFileSchema };
  const jsonSchemas = runFilesJsonSchema();

  describe.each(['Zod', 'JSON Schema'] as const)('%s parity', (validator) => {
    it.each(parityExamples)('$file: $label', ({ file, input, valid }) => {
      const accepted = validator === 'Zod'
        ? schemas[file].safeParse(input).success
        : ajv.compile(jsonSchemas[file])(input);
      expect(accepted).toBe(valid);
      if (valid && validator === 'Zod') expect(schemas[file].parse(input)).toEqual(input);
    });
  });

  it('defines RUN_FILES in canonical order', () => {
    expect(RUN_FILES).toEqual(['brief.json', 'token', 'proxy.json', 'rpc.in']);
  });

  describe('brief.json', () => {
    const validMinimal: BriefFile = { brief: 'Summarize the repository.' };
    const validFull: BriefFile = {
      brief: 'Execute task',
      limits: { pids: 64, headerTimeoutMs: 5000, memoryMb: 512 },
      ttlSeconds: 300,
    };

    it('accepts valid brief.json examples in Zod and JSON Schema', () => {
      const validate = ajv.compile(runFilesJsonSchema()['brief.json']);

      expect(BriefFileSchema.parse(validMinimal)).toEqual(validMinimal);
      expect(BriefFileSchema.parse(validFull)).toEqual(validFull);
      expect(validate(validMinimal)).toBe(true);
      expect(validate(validFull)).toBe(true);
    });

    it.each([
      ['missing brief', {}],
      ['empty brief', { brief: '' }],
      ['non-positive limits.pids', { brief: 'ok', limits: { pids: 0 } }],
      ['non-integer limits.pids', { brief: 'ok', limits: { pids: 1.5 } }],
      ['non-positive limits.headerTimeoutMs', { brief: 'ok', limits: { headerTimeoutMs: -1 } }],
      ['non-integer limits.headerTimeoutMs', { brief: 'ok', limits: { headerTimeoutMs: 10.5 } }],
      ['non-positive ttlSeconds', { brief: 'ok', ttlSeconds: 0 }],
      ['non-integer ttlSeconds', { brief: 'ok', ttlSeconds: 2.5 }],
    ])('rejects invalid brief.json (%s) in both Zod and JSON Schema', (_label, invalid) => {
      const validate = ajv.compile(runFilesJsonSchema()['brief.json']);

      expect(BriefFileSchema.safeParse(invalid).success).toBe(false);
      expect(validate(invalid)).toBe(false);
    });
  });

  describe('proxy.json', () => {
    const validMinimal: ProxyFile = { url: 'http://127.0.0.1:8080' };
    const validFull: ProxyFile = {
      url: 'https://proxy.example.test:3128/egress',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o',
    };

    it('accepts valid proxy.json examples in Zod and JSON Schema', () => {
      const validate = ajv.compile(runFilesJsonSchema()['proxy.json']);

      expect(ProxyFileSchema.parse(validMinimal)).toEqual(validMinimal);
      expect(ProxyFileSchema.parse(validFull)).toEqual(validFull);
      expect(validate(validMinimal)).toBe(true);
      expect(validate(validFull)).toBe(true);
    });

    it.each([
      ['non-http/https url', { url: 'ftp://proxy.example.test:21' }],
      ['invalid url', { url: 'not-a-url' }],
      ['baseUrl not ending in /v1', { url: 'http://localhost:8080', baseUrl: 'https://api.example.com/v2', model: 'gpt-4o' }],
      ['baseUrl with trailing slash', { url: 'http://localhost:8080', baseUrl: 'https://api.example.com/v1/', model: 'gpt-4o' }],
      ['model with spaces', { url: 'http://localhost:8080', baseUrl: 'https://api.example.com/v1', model: 'gpt 4o' }],
      ['empty model', { url: 'http://localhost:8080', baseUrl: 'https://api.example.com/v1', model: '' }],
      ['baseUrl without model', { url: 'http://localhost:8080', baseUrl: 'https://api.example.com/v1' }],
      ['model without baseUrl', { url: 'http://localhost:8080', model: 'gpt-4o' }],
    ])('rejects invalid proxy.json (%s) in both Zod and JSON Schema', (_label, invalid) => {
      const validate = ajv.compile(runFilesJsonSchema()['proxy.json']);

      expect(ProxyFileSchema.safeParse(invalid).success).toBe(false);
      expect(validate(invalid)).toBe(false);
    });
  });

  describe('token', () => {
    const validToken: TokenFile = 'tok_abc123-xyz';

    it('accepts a valid token in Zod and JSON Schema', () => {
      const validate = ajv.compile(runFilesJsonSchema().token);

      expect(TokenFileSchema.parse(validToken)).toBe(validToken);
      expect(validate(validToken)).toBe(true);
    });

    it.each([
      ['token with space', 'bad token'],
      ['empty token', ''],
      ['token with tab', 'bad\ttoken'],
    ])('rejects invalid token (%s) in both Zod and JSON Schema', (_label, invalid) => {
      const validate = ajv.compile(runFilesJsonSchema().token);

      expect(TokenFileSchema.safeParse(invalid).success).toBe(false);
      expect(validate(invalid)).toBe(false);
    });
  });
});
