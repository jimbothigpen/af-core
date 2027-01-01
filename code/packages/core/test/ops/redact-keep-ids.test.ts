import { describe, expect, it } from 'vitest';
import { containsSecret, createLogger, redactSensitiveFields, redactText, REDACTED, scanTextForSecrets } from '../../src/ops/index.js';

const keep = { keepIds: true };
const id = 'a1'.repeat(24);
const prefixed = ['sk', 'reservation2026A'].join('-');
const b64 = (text: string) => Buffer.from(text).toString('base64');

describe('keepIds redaction', () => {
  it('removes Bearer values of any length, also embedded ones, in any case', () => {
    const cases: Array<[string, string]> = [
      ['Bearer a', `Bearer ${REDACTED}`],
      ['x Bearer abc', `x Bearer ${REDACTED}`],
      ['x-Bearer abc', `x-Bearer ${REDACTED}`],
      ['x_Bearer abc', `x_Bearer ${REDACTED}`],
      ['xBearer abc', `xBearer ${REDACTED}`],
      ['bEARER abc', `bEARER ${REDACTED}`],
      ['BEARER \t abc', `BEARER ${REDACTED}`],
      ['Authorization: Bearer abc', `Authorization: Bearer ${REDACTED}`],
      ['Bearer "abc" sent', `Bearer "${REDACTED}" sent`],
      ['Bearer Bearer abc', `Bearer ${REDACTED}`],
      ['Bearer x-Bearer abc', `Bearer ${REDACTED}`],
      ['got Bearer ab|c:d%e, retry', `got Bearer ${REDACTED}, retry`],
      ['{"h":"Bearer abc"}', `{"h":"Bearer ${REDACTED}"}`],
    ];
    for (const [input, output] of cases) {
      expect(redactText(input, keep), input).toBe(output);
      expect(redactText(output, keep), output).toBe(output);
    }
  });

  it('removes Basic credentials of any length, also embedded ones, in any case', () => {
    const pair = b64('user:pw');
    const shortest = b64(':');
    const cases: Array<[string, string]> = [
      [`Basic ${shortest}`, `Basic ${REDACTED}`],
      [`x Basic ${pair}`, `x Basic ${REDACTED}`],
      [`x-Basic ${pair}`, `x-Basic ${REDACTED}`],
      [`bASIC \t ${pair}`, `bASIC ${REDACTED}`],
      [`sent Basic ${b64('a:b')}.`, `sent Basic ${REDACTED}.`],
      [`Basic ${b64('user:pw').replace(/=+$/, '')}, retry`, `Basic ${REDACTED}, retry`],
      [`Basic "${pair}"`, `Basic "${REDACTED}"`],
      [`Basic Basic ${pair}`, `Basic ${REDACTED}`],
      [`basic x-Basic ${pair}`, `basic ${REDACTED}`],
      [`Bearer Basic ${pair}`, `Bearer ${REDACTED} ${REDACTED}`],
      ['Authorization: Basic Bearer abc', `Authorization: Basic Bearer ${REDACTED}`],
      // Named by the header, so removed whatever it holds.
      ['Authorization: Basic abc', `Authorization: Basic ${REDACTED}`],
      ['{"proxy-authorization":"Basic abc"}', `{"proxy-authorization":"Basic ${REDACTED}"}`],
    ];
    for (const [input, output] of cases) {
      expect(redactText(input, keep), input).toBe(output);
      expect(redactText(output, keep), output).toBe(output);
      expect(containsSecret(input, keep), input).toBe(true);
    }
    expect(redactSensitiveFields({ note: `Basic ${pair}` }, keep)).toEqual({ note: `Basic ${REDACTED}` });
    expect(redactText(`Basic ${pair}`)).toBe(`Basic ${pair}`);
  });

  it('leaves the word basic in prose alone', () => {
    for (const text of [
      'Basic usage of the basic settings',
      'a basic understanding, a basic configuration and basic internationalization',
      'BASIC authentication is not supported; use basic rules: none',
      'basic 2026 plan with basic test-case ids',
    ]) {
      expect(redactText(text, keep)).toBe(text);
    }
  });

  it('keeps ordinary ids that the long-string and key-prefix heuristics remove', () => {
    for (const text of [id, `reservation ${id} released`, prefixed]) {
      expect(redactText(text, keep)).toBe(text);
      expect(redactText(text, { ...keep, strict: true })).toBe(text);
      expect(redactSensitiveFields({ id: text }, { ...keep, strict: true })).toEqual({ id: text });
      expect(containsSecret(text, { ...keep, strict: true })).toBe(false);
      expect(scanTextForSecrets(text, { ...keep, strict: true }).findings).toEqual([]);
    }
  });

  it('still removes what the surrounding text names as a secret', () => {
    expect(redactText('password=abc', keep)).toBe(`password=${REDACTED}`);
    expect(redactText('x-api-key: abc', keep)).toBe(`x-api-key: ${REDACTED}`);
    const at = '@'; // split so the repository scrub does not read a credential here
    expect(redactText(`db://user:pw${at}host`, keep)).toBe(`db://user:${REDACTED}${at}host`);
    expect(redactSensitiveFields({ token: 'abc', note: 'Bearer abc' }, keep)).toEqual({ token: REDACTED, note: `Bearer ${REDACTED}` });
  });

  it('applies to a logger that asks for it', () => {
    const lines: string[] = [];
    const log = createLogger('af-test', { keepIds: true, sink: (line) => lines.push(line) });
    log.child({ reservation: prefixed }).info('x-Bearer abc', { id });
    expect(JSON.parse(lines[0]!)).toMatchObject({ msg: `x-Bearer ${REDACTED}`, reservation: prefixed, id });
  });

  it('leaves the default behaviour unchanged', () => {
    expect(redactText('x Bearer abc')).toBe('x Bearer abc');
    expect(redactText(prefixed)).toBe(REDACTED);
    expect(redactText(id, { strict: true })).toBe(REDACTED);
    expect(redactSensitiveFields({ id: prefixed })).toEqual({ id: REDACTED });
    expect(redactSensitiveFields('Bearer abc')).toBe(REDACTED);
    const lines: string[] = [];
    createLogger('af-test', { sink: (line) => lines.push(line) }).info('x Bearer abc', { id: prefixed });
    expect(JSON.parse(lines[0]!)).toMatchObject({ msg: 'x Bearer abc', id: REDACTED });
  });
});
