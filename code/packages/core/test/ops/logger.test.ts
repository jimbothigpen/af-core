import { describe, expect, it } from 'vitest';
import {
  REDACTED,
  createLogger,
  isSensitiveKey,
  redactSensitiveFields,
  redactSensitiveText,
} from '../../src/ops/logger.js';

function capture() {
  const lines: string[] = [];
  return { lines, sink: (line: string) => lines.push(line) };
}

const fixedNow = () => new Date('2026-01-02T03:04:05.000Z');

describe('createLogger', () => {
  it('emits a single-line JSON record with the stable keys', () => {
    const { lines, sink } = capture();
    const log = createLogger('af-rsch', { sink, now: fixedNow });
    log.info('started', { port: 3000 });
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(record).toMatchObject({
      ts: '2026-01-02T03:04:05.000Z',
      level: 'info',
      service: 'af-rsch',
      msg: 'started',
      port: 3000,
    });
    expect(lines[0]!.includes('\n')).toBe(false);
  });

  it('respects the configured level threshold', () => {
    const { lines, sink } = capture();
    const log = createLogger('af-wiki', { sink, level: 'warn', now: fixedNow });
    log.debug('d');
    log.info('i');
    log.warn('w');
    log.error('e');
    expect(lines.map((line) => (JSON.parse(line) as { msg: string }).msg)).toEqual(['w', 'e']);
    expect(log.level).toBe('warn');
  });

  it('accepts string levels and falls back for invalid values', () => {
    const { sink } = capture();
    expect(createLogger('svc', { sink, level: 'DEBUG' }).level).toBe('debug');
    expect(createLogger('svc', { sink, level: 'verbose' }).level).toBe('info');
  });

  it('merges base and child fields, with call fields winning', () => {
    const { lines, sink } = capture();
    const log = createLogger('af-mmry', { sink, now: fixedNow, fields: { version: '1.0.0' } });
    const child = log.child({ requestId: 'abc', version: '2.0.0' });
    child.info('request', { route: '/api/health', version: '3.0.0' });
    const record = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(record.version).toBe('3.0.0');
    expect(record.requestId).toBe('abc');
    expect(record.route).toBe('/api/health');
    expect(child.service).toBe('af-mmry');
  });

  it('redacts sensitive keys automatically', () => {
    const { lines, sink } = capture();
    const log = createLogger('af-keys', { sink, now: fixedNow });
    log.info('auth', {
      password: 'hunter2',
      apiKey: 'abc',
      authorization: 'Bearer xyz',
      cookie: 'af_keys_session=1',
      access_token: 'tok',
      clientSecret: 'shh',
      headers: { 'set-cookie': 'a=b', 'x-csrf-token': 't' },
      user: { name: 'ada', passwordHash: 'scrypt$…' },
    });
    const record = JSON.parse(lines[0]!) as Record<string, any>;
    expect(record.password).toBe(REDACTED);
    expect(record.apiKey).toBe(REDACTED);
    expect(record.authorization).toBe(REDACTED);
    expect(record.cookie).toBe(REDACTED);
    expect(record.access_token).toBe(REDACTED);
    expect(record.clientSecret).toBe(REDACTED);
    expect(record.headers['set-cookie']).toBe(REDACTED);
    expect(record.headers['x-csrf-token']).toBe(REDACTED);
    expect(record.user.name).toBe('ada');
    expect(record.user.passwordHash).toBe(REDACTED);
    expect(lines[0]!.includes('hunter2')).toBe(false);
  });

  it('redacts secret-looking values in non-sensitive keys', () => {
    const { lines, sink } = capture();
    const log = createLogger('af-fntn', { sink, now: fixedNow });
    log.info('keys', { sample: 'af_live_abcdefgh12345', other: 'sk-1234567890abcdef', tok: 'eyJa.b.c' });
    const record = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(record.sample).toBe(REDACTED);
    expect(record.other).toBe(REDACTED);
    expect(record.tok).toBe(REDACTED);
  });

  it('serializes errors and handles cyclic objects', () => {
    const { lines, sink } = capture();
    const log = createLogger('af-schd', { sink, now: fixedNow });
    const cyclic: Record<string, unknown> = { name: 'loop' };
    cyclic.self = cyclic;
    log.error('boom', { error: new Error('failed with af_live_secretvalue123'), cyclic, when: new Date(0) });
    const record = JSON.parse(lines[0]!) as Record<string, any>;
    expect(record.error.name).toBe('Error');
    expect(record.error.message).toContain(REDACTED);
    expect(record.cyclic.self).toBe(REDACTED);
    expect(record.when).toBe('1970-01-01T00:00:00.000Z');
  });

  it('does not let fields override the reserved keys', () => {
    const { lines, sink } = capture();
    const log = createLogger('af-rsch', { sink, now: fixedNow });
    log.info('real message', { msg: 'fake', level: 'error', service: 'other', ts: 'x' });
    const record = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(record.msg).toBe('real message');
    expect(record.level).toBe('info');
    expect(record.service).toBe('af-rsch');
    expect(record.ts).toBe('2026-01-02T03:04:05.000Z');
  });

  it('writes to process.stdout by default', () => {
    const original = process.stdout.write.bind(process.stdout);
    let captured = '';
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    try {
      createLogger('af-default', { now: fixedNow }).info('hello');
    } finally {
      process.stdout.write = original;
    }
    expect(captured.trim()).toBe(
      '{"ts":"2026-01-02T03:04:05.000Z","level":"info","service":"af-default","msg":"hello"}',
    );
  });
});

describe('isSensitiveKey', () => {
  it('matches common secret field names', () => {
    for (const key of ['password', 'passwordHash', 'apiKey', 'api_key', 'Authorization', 'set-cookie', 'x-csrf-token', 'refreshToken', 'secret', 'clientSecret'])
      expect(isSensitiveKey(key)).toBe(true);
    for (const key of ['user', 'email', 'route', 'status', 'version', 'durationMs'])
      expect(isSensitiveKey(key)).toBe(false);
  });
});

describe('redactSensitiveText', () => {
  it('masks bearer tokens and api keys inside free text', () => {
    const out = redactSensitiveText('Authorization: Bearer abc.def.ghi key=af_live_abcdefgh12345 sk-1234567890');
    expect(out).not.toContain('abc.def.ghi');
    expect(out).not.toContain('af_live_abcdefgh12345');
    expect(out).not.toContain('sk-1234567890');
    expect(out).toContain(REDACTED);
  });
});

describe('redactSensitiveText whole tokens', () => {
  const pem = (label: string, end = true) =>
    [`-----BEGIN ${label}-----`, 'RkFLRUtFWUJPRFk=', ...(end ? [`-----END ${label}-----`] : [])].join('\n');

  it.each([
    'run the disk-usage-report',
    'olive_garden_menu',
    'open the task-management-board',
    'the risk_assessment_sk-breakdown12 sheet',
    'alive_and_kicking and deliver_to_customer',
    'désk-reservation-list',
    'the flagbearer position',
    'highp_precision_shader',
    'my_github_pattern_matcher',
  ])('leaves %s unchanged', (text) => {
    expect(redactSensitiveText(text)).toBe(text);
    expect(redactSensitiveFields({ note: text })).toEqual({ note: text });
  });

  it.each([
    ['sk-FAKE1234567890'],
    ['af_live_FAKE12345678'],
    ['live_FAKE12345678'],
    ['AF_live_FAKE12345678'],
    ['ghp_FAKE1234567890'],
    ['github_pat_FAKE1234567_FAKE7654321'],
  ])('redacts %s wherever it is a whole token', (secret) => {
    expect(redactSensitiveText(secret)).toBe(REDACTED);
    expect(redactSensitiveText(`key=${secret}, next`)).toBe(`key=${REDACTED}, next`);
    expect(redactSensitiveText(`"${secret}"\n(${secret}).`)).toBe(`"${REDACTED}"\n(${REDACTED}).`);
    expect(redactSensitiveText(`キー${secret}`)).toBe(`キー${REDACTED}`);
    expect(redactSensitiveFields({ note: secret })).toEqual({ note: REDACTED });
  });

  it.each(['\\n', '\\r', '\\t'])('redacts a token straight after a literal %s escape', (escape) => {
    expect(redactSensitiveText(`a${escape}sk-FAKE1234567890`)).toBe(`a${escape}${REDACTED}`);
  });

  it.each(['PRIVATE KEY', 'RSA PRIVATE KEY', 'EC PRIVATE KEY', 'OPENSSH PRIVATE KEY', 'ENCRYPTED PRIVATE KEY'])(
    'redacts a whole %s PEM block inside text',
    (label) => {
      expect(redactSensitiveText(`before\n${pem(label)}\nafter`)).toBe(`before\n${REDACTED}\nafter`);
    },
  );

  it('redacts each PEM block separately', () => {
    expect(redactSensitiveText(`${pem('PRIVATE KEY')} mid ${pem('RSA PRIVATE KEY')}`)).toBe(
      `${REDACTED} mid ${REDACTED}`,
    );
  });

  it('redacts a PEM block with escaped newlines', () => {
    const escaped = JSON.stringify({ k: pem('PRIVATE KEY') });
    expect(redactSensitiveText(escaped)).toBe(`{"k":"${REDACTED}"}`);
  });

  it('redacts to the end of the text when a PEM block is cut off', () => {
    expect(redactSensitiveText(`key: ${pem('PRIVATE KEY', false)}`)).toBe(`key: ${REDACTED}`);
  });

  it('leaves a public certificate unchanged', () => {
    const cert = pem('CERTIFICATE');
    expect(redactSensitiveText(cert)).toBe(cert);
  });
});

describe('redactSensitiveFields', () => {
  it('does not mutate the input', () => {
    const input = { password: 'x', nested: { token: 'y' } };
    const out = redactSensitiveFields(input);
    expect(input.password).toBe('x');
    expect(out).toEqual({ password: REDACTED, nested: { token: REDACTED } });
  });
});