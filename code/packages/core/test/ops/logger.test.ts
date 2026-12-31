import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  REDACTED,
  containsSecret,
  createLogger,
  createRedactingTransform,
  isSensitiveKey,
  redactPaths,
  redactSensitiveFields,
  redactSensitiveText,
  redactText,
  scanTextForSecrets,
  stripInternalPaths,
} from '../../src/ops/index.js';

function capture() {
  const lines: string[] = [];
  return { lines, sink: (line: string) => lines.push(line) };
}

const fixedNow = () => new Date('2026-01-02T03:04:05.000Z');

describe('createLogger', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('takes the level from LOG_LEVEL when the option is unset', () => {
    vi.stubEnv('LOG_LEVEL', 'error');
    expect(createLogger('af-rsch').level).toBe('error');
    vi.stubEnv('LOG_LEVEL', 'DEBUG');
    expect(createLogger('af-rsch').level).toBe('debug');
  });

  it('lets the level option override LOG_LEVEL', () => {
    vi.stubEnv('LOG_LEVEL', 'error');
    expect(createLogger('af-rsch', { level: 'debug' }).level).toBe('debug');
  });

  it('falls back to info for an empty or unknown LOG_LEVEL', () => {
    for (const value of ['', 'loud']) {
      vi.stubEnv('LOG_LEVEL', value);
      expect(createLogger('af-rsch').level).toBe('info');
    }
  });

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
    expect(record.cyclic.self).toBe('[Circular]');
    expect(record.when).toBe('1970-01-01T00:00:00.000Z');
  });

  it('handles cyclic arrays and BigInt values without throwing', () => {
    const { lines, sink } = capture();
    const log = createLogger('af-schd', { sink, now: fixedNow });
    const cyclicArr: unknown[] = ['a'];
    cyclicArr.push(cyclicArr);
    log.info('values', { cyclicArr, big: 900719925474099312345n });
    const record = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(record.cyclicArr).toEqual(['a', '[Circular]']);
    expect(record.big).toBe('900719925474099312345');
  });

  it('redacts connection-string keys and URLs with passwords', () => {
    const { lines, sink } = capture();
    const log = createLogger('af-db', { sink, now: fixedNow });
    log.info('connect', {
      dsn: 'postgres://u:p@host/db',
      connectionString: 'postgres://u:p@host/db',
      databaseUrl: 'postgres://u:p@host/db',
      database_url: 'postgres://u:p@host/db',
      note: 'connecting to postgres://admin:s3cr3t@db.example.com:5432/app',
    });
    const record = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(record.dsn).toBe(REDACTED);
    expect(record.connectionString).toBe(REDACTED);
    expect(record.databaseUrl).toBe(REDACTED);
    expect(record.database_url).toBe(REDACTED);
    expect(record.note).toBe(`connecting to postgres://admin:${REDACTED}@db.example.com:5432/app`);
    expect(lines[0]!).not.toContain('s3cr3t');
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
    for (const key of [
      'password',
      'passwordHash',
      'apiKey',
      'api_key',
      'Authorization',
      'set-cookie',
      'x-csrf-token',
      'refreshToken',
      'refresh_token',
      'secret',
      'clientSecret',
      'client_secret',
      'accessToken',
      'access_token',
      'privateKey',
      'private_key',
      'private-key',
      'private key',
      'sessionId',
      'session_id',
      'passphrase',
      'encryptionKey',
      'encryption_key',
      'signingKey',
      'signing_key',
      'signing-key',
      'signingkey',
      'jwtSigningKey',
      'dsn',
      'connectionString',
      'databaseUrl',
      'database_url',
    ])
      expect(isSensitiveKey(key)).toBe(true);
    for (const key of ['user', 'email', 'route', 'status', 'version', 'durationMs', 'requestId', 'keyId', 'taskId', 'signingAlgorithm'])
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
  it.each(['sk-my-master-key', 'af_live_test-key-one', 'Bearer xyz'])(
    'redacts whole field value %s',
    (value) => {
      expect(redactSensitiveFields({ note: value })).toEqual({ note: REDACTED });
    },
  );

  it('does not mutate the input', () => {
    const input = { password: 'x', nested: { token: 'y' } };
    const out = redactSensitiveFields(input);
    expect(input.password).toBe('x');
    expect(out).toEqual({ password: REDACTED, nested: { token: REDACTED } });
  });
});

describe('redactText', () => {
  it.each([
    ['letters', 'a'.repeat(200000)],
    ['dotted letters', 'a.'.repeat(100000)],
    ['long bearer', 'Bearer ' + 'a'.repeat(200000)],
  ])('redacts %s within one second', (_name, text) => {
    const start = performance.now();
    redactText(text!);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it('redacts quoted key material after a PEM header without footer', () => {
    expect(redactText('x -----BEGIN PRIVATE KEY-----\n> MIIEvQIBADANBgkqhkiG9w0BAQ')).toBe(`x ${REDACTED}`); // af-verify-scrub-ignore
  });

  it('redacts a short GitHub fine-grained token', () => {
    expect(redactText('github_pat_FAKE1234')).toBe(REDACTED);
  });

  it('aliases redactSensitiveText to redactText', () => {
    expect(redactSensitiveText).toBe(redactText);
  });

  it('redacts user:password in URLs inside strings', () => {
    expect(redactText('postgres://alice:s3cr3t@db.example.com:5432/app')).toBe(
      `postgres://alice:${REDACTED}@db.example.com:5432/app`,
    );
    expect(redactText('redis://:secretpass@redis.example.com:6379/0')).toBe(`redis://:${REDACTED}@redis.example.com:6379/0`);
    expect(redactText('https://user:pass123@example.com/path?a=1')).toBe(
      `https://user:${REDACTED}@example.com/path?a=1`,
    );
    expect(redactText('postgres://alice@db.example.com:5432/app')).toBe('postgres://alice@db.example.com:5432/app');
    expect(redactText('https://example.com/path')).toBe('https://example.com/path');
  });

  it('leaves ordinary text unchanged', () => {
    for (const text of ['sk-learn-notes', 'go_live_checklist', 'bearer of news']) {
      expect(redactText(text)).toBe(text);
    }
  });

  it('redacts PEM blocks including Proc-Type/DEK-Info without footer', () => {
    const partial = '-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,1234\nRkFLRUtFWUJPRFk='; // af-verify-scrub-ignore
    expect(redactText(partial)).toBe(REDACTED);
  });

  it('redacts Bearer tokens after Authorization or when token-shaped, leaving prose unchanged', () => {
    expect(redactText('Authorization: Bearer short')).toBe(`Authorization: Bearer ${REDACTED}`);
    expect(redactText('Bearer abc.def.ghi')).toBe(`Bearer ${REDACTED}`);
    expect(redactText('Created key with Bearer sk-secret-token-value')).toBe(`Created key with Bearer ${REDACTED}`);
    expect(redactText('Bearer af_live_abcdefgh12345')).toBe(`Bearer ${REDACTED}`);
    expect(redactText('Bearer abcdefghijklmnopqrst')).toBe(`Bearer ${REDACTED}`);
    expect(redactText('Bearer tok12345678')).toBe(`Bearer ${REDACTED}`);
    for (const prose of ['bearer of news', 'the bearer token.', 'bearer tokens expire', 'flagbearer a-b']) {
      expect(redactText(prose)).toBe(prose);
    }
  });

  it('redacts prefixed keys (sk-, pk-, live_) when generated', () => {
    expect(redactText('pk-FAKE1234567890')).toBe(REDACTED);
    expect(redactText('sk-FAKE1234567890')).toBe(REDACTED);
    expect(redactText('live_FAKE12345678')).toBe(REDACTED);
  });

  it('redacts whole tokens (GitHub, JWT, enc:v1)', () => {
    expect(redactText('gho_FAKE1234567890')).toBe(REDACTED);
    expect(redactText('ghu_FAKE1234567890')).toBe(REDACTED);
    expect(redactText('ghs_FAKE1234567890')).toBe(REDACTED);
    expect(redactText('ghr_FAKE1234567890')).toBe(REDACTED);
    expect(redactText('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig_123')).toBe(REDACTED);
    expect(redactText('enc:v1:iv:tag:cipher')).toBe(REDACTED);
    expect(redactText('enc:v2:iv:tag:cipher')).toBe(REDACTED);
  });

  it('redacts labelled values (password=, passwd=, secret=, token=, api_key=)', () => {
    expect(redactText('password=hunter2, user=ada')).toBe(`password=${REDACTED}, user=ada`);
    expect(redactText('CLIENT_SECRET="my secret"')).toBe(`CLIENT_SECRET=${REDACTED}`);
    expect(redactText("accessToken='tok123'")).toBe(`accessToken=${REDACTED}`);
    expect(redactText('passwd=abc&other=1')).toBe(`passwd=${REDACTED}&other=1`);
    expect(redactText('api_key=my_secret_123, user=ada')).toBe(`api_key=${REDACTED}, user=ada`);
  });

  it('redacts F28 secret forms in text while keeping non-secret IDs and ordinary password prose', () => {
    expect(redactText('{"user":"ada","password":"hunter2","requestId":"req-1","keyId":"key-1"}')).toBe(
      `{"user":"ada","password":"${REDACTED}","requestId":"req-1","keyId":"key-1"}`,
    );
    expect(redactText('x-api-key: secret-key-123, host: example.com')).toBe(
      `x-api-key: ${REDACTED}, host: example.com`,
    );
    expect(redactText('X-Api-Key: "secret-key-123"')).toBe(`X-Api-Key: ${REDACTED}`);
    expect(redactText('webhook secret whsec_FAKE1234567890')).toBe(`webhook secret ${REDACTED}`);
    expect(redactText('token is af_live_test-key-one')).toBe(`token is ${REDACTED}`);
    expect(redactText('-----BEGIN PRIVATE KEY-----\nRkFLRUtFWQ==\n-----END PRIVATE KEY-----')).toBe(REDACTED); // af-verify-scrub-ignore
    const prose = 'Please enter your password to continue.';
    expect(redactText(prose)).toBe(prose);
    expect(redactSensitiveFields({ requestId: 'req-1', keyId: 'key-1', taskId: 'task-1', note: prose })).toEqual({
      requestId: 'req-1',
      keyId: 'key-1',
      taskId: 'task-1',
      note: prose,
    });
  });

  it('redacts JSON with escaped quotes inside strings while keeping harmless text beside it', () => {
    expect(redactText('{\\"password\\":\\"hunter2\\",\\"user\\":\\"ada\\"}')).toBe(
      `{\\"password\\":\\"${REDACTED}\\",\\"user\\":\\"ada\\"}`,
    );
    const nested = JSON.stringify({ payload: JSON.stringify({ password: 'hunter2', user: 'ada' }) });
    expect(redactText(nested)).toBe(`{"payload":"{\\"password\\":\\"${REDACTED}\\",\\"user\\":\\"ada\\"}"}`);
    expect(redactText('{\\"password\\":\\"a\\\\\\"b\\",\\"user\\":\\"ada\\"}')).toBe(
      `{\\"password\\":\\"${REDACTED}\\",\\"user\\":\\"ada\\"}`,
    );
  });

  it('redacts session_id and signing_key in labelled and JSON forms while keeping harmless text', () => {
    expect(redactText('session_id=sess_secret123, user=ada')).toBe(`session_id=${REDACTED}, user=ada`);
    expect(redactText('session-id="sess-abc", route=/ok')).toBe(`session-id=${REDACTED}, route=/ok`);
    expect(redactText('sessionid=xyz&other=1')).toBe(`sessionid=${REDACTED}&other=1`);
    expect(redactText('signing_key=my_signing_secret, user=ada')).toBe(`signing_key=${REDACTED}, user=ada`);
    expect(redactText('signingKey="sk_value", user=ada')).toBe(`signingKey=${REDACTED}, user=ada`);
    expect(redactText('{"signingKey":"sk_value","user":"ada"}')).toBe(
      `{"signingKey":"${REDACTED}","user":"ada"}`,
    );
    expect(redactText('{"signing_key":"sk_value","user":"ada"}')).toBe(
      `{"signing_key":"${REDACTED}","user":"ada"}`,
    );
    expect(redactText('{\\"signing-key\\":\\"sk_value\\",\\"user\\":\\"ada\\"}')).toBe(
      `{\\"signing-key\\":\\"${REDACTED}\\",\\"user\\":\\"ada\\"}`,
    );
  });

  it('redacts Slack, GitLab, AWS, Google, npm, Hugging Face, Vault and OpenBao tokens while keeping harmless lookalikes', () => {
    const inventedTokens = [
      ['xoxb', '1234567890', 'abcdefgh'].join('-'),
      ['xapp', '1', 'A12345678', 'abcdef'].join('-'),
      ['glpat', 'TestToken1234567890'].join('-'),
      ['AKIA', 'IOSFODNN7EXAMPLE'].join(''),
      ['ASIA', '1234567890ABCDEF'].join(''),
      ['AIza', 'SyDummyKeyValue1234567890abcdefghij'].join(''),
      ['npm', 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5'].join('_'),
      ['hf', 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5'].join('_'),
      ['hvs', 'CAESIJ1234567890abcdefgh'].join('.'),
      ['s', '1234567890abcdefghijklmn'].join('.'),
    ];
    for (const token of inventedTokens) {
      expect(redactText(token)).toBe(REDACTED);
      expect(redactText(`[${token}]`)).toBe(`[${REDACTED}]`);
      expect(redactText(`"${token}"`)).toBe(`"${REDACTED}"`);
    }

    const unchanged = [
      'npm_lifecycle_event',
      'hf_hub_download',
      'glpat-docs',
      'see xapp-dev',
      'AKIA is a prefix',
      'this.s.someVeryLongPropertyNames',
      'https://s.example.com/abc',
    ];
    for (const text of unchanged) {
      expect(redactText(text)).toBe(text);
    }
  });

  it('cleans a 100 kB line of quotes and backslashes in under 200 ms', () => {
    const lines = [
      '\\"'.repeat(50_000),
      '\\'.repeat(50_000) + '"'.repeat(50_000),
      '\\"password\\":\\"' + '\\"'.repeat(50_000),
      '\\"password\\":\\"' + '\\'.repeat(100_000),
    ];
    for (const line of lines) {
      const start = performance.now();
      redactText(line);
      expect(performance.now() - start).toBeLessThan(200);
    }
  });

  it('redacts gho_, ghs_, Slack xox*, and key=value secret patterns', () => {
    expect(redactText('gho_FAKE1234567890')).toBe(REDACTED);
    expect(redactText('ghs_FAKE_1234567890')).toBe(REDACTED);
    expect(redactText('xoxp-1234567890-abcdefgh')).toBe(REDACTED);
    expect(redactText('xoxs-1234567890-abcdefgh')).toBe(REDACTED);
    expect(redactText('xoxc-1234567890-abcdefgh')).toBe(REDACTED);
    expect(redactText('secret_key=my_secret_value, ok=1')).toBe(`secret_key=${REDACTED}, ok=1`);
    expect(redactText('access_key="my_access_key"')).toBe(`access_key=${REDACTED}`);
    expect(redactText('auth_token=tok_value_123')).toBe(`auth_token=${REDACTED}`);
  });
});

describe('containsSecret and scanTextForSecrets', () => {
  it('detects secrets across supported patterns without false positives', () => {
    const secrets = [
      'token=gho_FAKE1234567890',
      'ghs_FAKE1234567890',
      'xoxb-1234567890-abcdefgh',
      'Authorization: Bearer abcdefghijklmnop',
      'sk-FAKE1234567890',
      'password=hunter2',
      'secret_key=my_secret_value',
      '{"password":"hunter2"}',
      'x-api-key: secret-key-123',
      'postgres://alice:s3cr3t@db.example.com:5432/app',
      '-----BEGIN ' + 'PRIVATE KEY-----\nRkFLRUtFWQ==\n-----END ' + 'PRIVATE KEY-----',
    ];
    for (const sample of secrets) {
      expect(containsSecret(sample)).toBe(true);
      const scan = scanTextForSecrets(sample);
      expect(scan.hasSecrets).toBe(true);
      expect(scan.findings.length).toBeGreaterThan(0);
      expect(scan.redacted).toBe(redactText(sample));
      for (const finding of scan.findings) {
        expect(finding.length).toBeGreaterThan(0);
        expect(finding.index).toBeGreaterThanOrEqual(0);
      }
    }

    const clean = [
      '',
      'hello world',
      'sk-learn-notes',
      'go_live_checklist',
      'bearer of news',
      'Please enter your password to continue.',
      `password=${REDACTED}`,
      `{"password":"${REDACTED}"}`,
    ];
    for (const sample of clean) {
      expect(containsSecret(sample)).toBe(false);
      const scan = scanTextForSecrets(sample);
      expect(scan.hasSecrets).toBe(false);
      expect(scan.findings).toEqual([]);
      expect(scan.redacted).toBe(sample);
    }
  });
});

  const strictRefused = [
    'A'.repeat(64),
    'Z'.repeat(40),
    'af_live_',
    'hvs.x',
    'Bearer abc',
    'PRIVATE KEY',
  ];
  for (const sample of strictRefused) {
    expect(containsSecret(sample)).toBe(false);
    expect(containsSecret(sample, { strict: true })).toBe(true);
    const scan = scanTextForSecrets(sample, { strict: true });
    expect(scan.hasSecrets).toBe(true);
    expect(scan.redacted).toBe(redactText(sample, { strict: true }));
  }

  const strictAccepted = [
    '7f8b6a1234567890abcdef1234567890abcdef1234',
    '7f8b6a1234567890abcdef1234567890abcdef12345678',
    '/var/tmp/af-worker/af-worker-5/scratch/run-20261231T163933Z-0d50bb59',
    'C:\\Users\\developer\\projects\\some\\path',
    'hello world',
  ];
  for (const sample of strictAccepted) {
    expect(containsSecret(sample, { strict: true })).toBe(false);
    const scan = scanTextForSecrets(sample, { strict: true });
    expect(scan.hasSecrets).toBe(false);
    expect(scan.redacted).toBe(sample);
  }


describe('stripInternalPaths', () => {
  it('aliases redactPaths to stripInternalPaths', () => {
    expect(redactPaths).toBe(stripInternalPaths);
  });

  it('strips internal Unix, Windows, file://, and custom prefix paths while preserving API routes', () => {
    expect(stripInternalPaths('read /' + 'Users/alice/repo/src/index.ts failed')).toBe('read [PATH] failed');
    expect(stripInternalPaths('at /' + 'home/bob/app/dist/server.js:42:10')).toBe('at [PATH]');
    expect(stripInternalPaths('open file:///opt/af/core/src/ops/logger.ts:12:5')).toBe('open [PATH]');
    expect(stripInternalPaths('win C:\\Users\\alice\\repo\\src\\index.ts')).toBe('win [PATH]');
    expect(
      stripInternalPaths('custom /srv/custom/app/file.ts', {
        prefixes: ['/srv/custom'],
        replacement: '<redacted-path>',
      }),
    ).toBe('custom <redacted-path>');

    const apiText = 'GET https://example.com/api/v1/users/123 -> /api/health 200';
    expect(stripInternalPaths(apiText)).toBe(apiText);
  });

  it('optionally strips V8 stack trace frames', () => {
    const err = [
      'Error: something failed at /app/src/handler.ts',
      '    at handleRequest (/app/src/handler.ts:12:5)',
      '    at processTicksAndRejections (node:internal/process/task_queues:95:5)',
    ].join('\n');

    expect(stripInternalPaths(err)).toBe(
      [
        'Error: something failed at [PATH]',
        '    at handleRequest ([PATH])',
        '    at processTicksAndRejections (node:internal/process/task_queues:95:5)',
      ].join('\n'),
    );

    expect(stripInternalPaths(err, { stripStackFrames: true })).toBe('Error: something failed at [PATH]');
  });
});

describe('createRedactingTransform', () => {
  async function runTransform(chunks: string[], options?: Parameters<typeof createRedactingTransform>[0]): Promise<string> {
    const transform = createRedactingTransform(options);
    const source = Readable.from(chunks);
    const out: string[] = [];
    for await (const chunk of source.pipe(transform)) {
      out.push(String(chunk));
    }
    return out.join('');
  }

  it('redacts secrets split across chunk boundaries and multi-line PEM blocks', async () => {
    const res = await runTransform(['line1 token=gho_FAKE', '1234567890\nline2 xoxb-1234', '567890-abcdefgh\n']);
    expect(res).toBe(`line1 token=${REDACTED}\nline2 ${REDACTED}\n`);

    const pemRes = await runTransform([
      'before\n-----BEGIN ' + 'PRIVATE KEY-----\nRkFL',
      'RUtFWQ==\n-----END ' + 'PRIVATE KEY-----\nafter',
    ]);
    expect(pemRes).toBe(`before\n${REDACTED}\nafter`);
  });

  it('supports stripPaths option', async () => {
    const res = await runTransform(['err at /' + 'Users/alice/app/index.ts:1:1 ', 'with ghs_FAKE1234567890'], {
      stripPaths: true,
    });
    expect(res).toBe(`err at [PATH] with ${REDACTED}`);
  });
});