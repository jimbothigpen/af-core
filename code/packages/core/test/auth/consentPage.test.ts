// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { renderOAuthConsentPage, type OAuthConsentPageOptions } from '../../src/auth/index.js';
import { catalogue } from '../../src/contract/index.js';

function options(overrides: Partial<OAuthConsentPageOptions> = {}): OAuthConsentPageOptions {
  return {
    clientName: 'Example Client',
    redirectUri: 'https://client.example.com:8443/callback?x=1',
    action: '/oauth/authorize',
    hidden: { client_id: 'c1', state: 's1', resource: '', nonce: null, code_challenge: undefined, csrf: 't0k' },
    scopes: [
      { name: 'tasks:read', label: 'Read tasks', description: 'View your task list.' },
      { name: 'wiki:write' },
    ],
    ...overrides,
  };
}

const targets: OAuthConsentPageOptions['targets'] = [
  {
    name: 'identity',
    legend: 'Act as',
    options: [
      { value: 'me', label: 'Myself', note: 'Your own account' },
      { value: 'agent-1', label: 'Agent one' },
    ],
  },
];

async function render(overrides: Partial<OAuthConsentPageOptions> = {}) {
  const response = renderOAuthConsentPage(options(overrides));
  const html = await response.text();
  return { response, html, doc: new DOMParser().parseFromString(html, 'text/html') };
}

function posted(doc: Document): [string, string][] {
  const form = doc.querySelector('form')!;
  return [...new FormData(form)].map(([name, value]) => [name, String(value)]);
}

function decisions(doc: Document): string[] {
  return [...doc.querySelectorAll<HTMLButtonElement>('button[type="submit"][name="decision"]')].map((b) => b.value);
}

describe('renderOAuthConsentPage', () => {
  it('posts the hidden fields, the first target and every scope, without script', async () => {
    const { doc } = await render({ targets });
    const form = doc.querySelector('form')!;
    expect(form.getAttribute('method')).toBe('post');
    expect(form.getAttribute('action')).toBe('/oauth/authorize');
    expect(posted(doc)).toEqual([
      ['client_id', 'c1'],
      ['state', 's1'],
      ['csrf', 't0k'],
      ['identity', 'me'],
      ['scope', 'tasks:read'],
      ['scope', 'wiki:write'],
    ]);
    expect(decisions(doc)).toEqual(['deny', 'approve']);
    expect(doc.querySelector('script')).toBeNull();
  });

  it('posts only what the user leaves selected', async () => {
    const { doc } = await render({ targets });
    doc.querySelector<HTMLInputElement>('input[value="agent-1"]')!.checked = true;
    doc.querySelector<HTMLInputElement>('input[value="tasks:read"]')!.checked = false;
    expect(posted(doc).slice(3)).toEqual([
      ['identity', 'agent-1'],
      ['scope', 'wiki:write'],
    ]);
  });

  it('shows the client, signed-in user, labels, notes and error', async () => {
    const { doc } = await render({ targets, user: { name: 'Ada Lovelace' }, error: 'Try again.' });
    expect(doc.title).toBe('Authorize Example Client');
    expect(doc.querySelector('h1')!.textContent).toBe('Authorize Example Client');
    expect(doc.querySelector('[role="alert"]')!.textContent).toBe('Try again.');
    for (const text of ['Signed in as Ada Lovelace', 'Act as', 'Myself', 'Your own account', 'Read tasks', 'View your task list.', 'wiki:write']) {
      expect(doc.body.textContent).toContain(text);
    }
    expect((await render({ title: 'Connect' })).doc.title).toBe('Connect');
  });

  it('escapes hostile values in text and attributes', async () => {
    const evil = `"'><script>alert(1)</script><img src=x onerror=alert(1)>&amp;`;
    const { doc, html } = await render({
      clientName: evil,
      action: evil,
      hidden: { [evil]: evil },
      targets: [{ name: evil, legend: evil, options: [{ value: evil, label: evil, note: evil }] }],
      scopes: [{ name: evil, label: evil, description: evil }],
      user: { name: evil },
      error: evil,
      title: evil,
      styles: 'body{}</style><script>alert(1)</script>',
    });
    expect(doc.querySelectorAll('script, img')).toHaveLength(0);
    for (const element of doc.querySelectorAll('*')) {
      expect([...element.attributes].filter((a) => a.name.startsWith('on'))).toEqual([]);
    }
    // The supplied CSS stays raw text inside <style> and cannot close it.
    expect(html.match(/<\/style/g)).toHaveLength(1);
    expect(html.replace(/<style>[\s\S]*?<\/style>/, '')).not.toContain('<script');
    expect(doc.title).toBe(evil);
    expect(doc.querySelector('form')!.getAttribute('action')).toBe(evil);
    expect(posted(doc)).toEqual([[evil, evil], [evil, evil], ['scope', evil]]);
  });

  it('includes the CSS the service supplies', async () => {
    const { doc } = await render({ styles: 'main > form { color: red; }' });
    expect([...doc.querySelectorAll('style')].map((s) => s.textContent).join('\n')).toContain('main > form { color: red; }');
  });

  it('sends uncacheable HTML with security headers that allow the redirect after the post', async () => {
    const { response } = await render();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('same-origin');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    const csp = response.headers.get('content-security-policy')!;
    expect(csp).toContain("form-action 'self' https://client.example.com:8443;");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it.each([
    ['com.example.app:/callback', "form-action 'self' com.example.app:;"],
    ['http://127.0.0.1:5000/cb', "form-action 'self' http://127.0.0.1:5000;"],
    ['javascript:alert(1)', "form-action 'self';"],
    ['data:text/html,x', "form-action 'self';"],
    ['not a url', "form-action 'self';"],
    ['https://a;sandbox,b/cb', "form-action 'self';"],
  ])('limits form-action for redirect URI %s', async (redirectUri, directive) => {
    const { response } = await render({ redirectUri });
    expect(response.headers.get('content-security-policy')).toContain(directive);
  });

  it.each([
    ['no scopes', { scopes: [] }],
    ['targets with no options', { targets: [{ name: 'identity', legend: 'Act as', options: [] }] }],
    ['an empty target list', { targets: [] }],
  ])('offers no approve button with %s, and says so', async (_case, overrides) => {
    const { doc } = await render(overrides);
    expect(decisions(doc)).toEqual(['deny']);
    expect(doc.body.textContent).toContain('cannot be approved');
  });

  it('counts for the ui-oauth-consent catalogue entry', () => {
    const entry = catalogue.find((item) => item.id === 'ui-oauth-consent')!;
    expect(entry.exports['@agent-fabric/core/auth']).toEqual(['renderOAuthConsentPage']);
  });
});
