/**
 * Server-rendered OAuth authorization consent page: an HTML form that works with
 * no client JavaScript.
 *
 * Presentational only. The service validates the authorization request before
 * rendering and owns the POST: it checks CSRF and PKCE and narrows the posted
 * `scope` values (and any target) to what the client and user may have.
 */

import { applySecurityHeaders } from '../ops/securityHeaders.js';
import { userLabel, type UserLabelInput } from '../ui/user-label.js';

export interface OAuthConsentPageScope {
  /** Scope identifier; posted as a `scope` value. */
  name: string;
  /** Human-readable name. Defaults to `name`. */
  label?: string;
  /** What granting the scope allows. */
  description?: string;
}

export interface OAuthConsentPageTarget {
  /** Form field name the chosen value is posted as. */
  name: string;
  legend: string;
  /** Radio buttons; the first is checked. */
  options: readonly { value: string; label: string; note?: string }[];
}

export interface OAuthConsentPageOptions {
  /** Name of the OAuth client requesting access. */
  clientName: string;
  /** The validated redirect URI; the page's `form-action` allows it. */
  redirectUri: string;
  /** Path the form posts to. */
  action: string;
  /** Hidden form fields; empty values are left out. */
  hidden: Readonly<Record<string, string | null | undefined>>;
  targets?: readonly OAuthConsentPageTarget[];
  scopes: readonly OAuthConsentPageScope[];
  /** The signed-in user who is granting access. */
  user?: UserLabelInput | null;
  error?: string;
  /** Page title and heading. Defaults to `Authorize <clientName>`. */
  title?: string;
  /** Trusted CSS text added after the page's own, for example core's `styles.css`. */
  styles?: string;
}

const PAGE_STYLES = `
body{margin:0;padding:1rem;font-family:var(--af-font-sans,system-ui,sans-serif);line-height:1.5}
main{max-width:28rem;margin:2rem auto;padding:1.5rem;border:1px solid var(--af-border,#8886);border-radius:var(--af-radius,.75rem);overflow-wrap:anywhere}
h1{margin:0;font-size:1.125rem}
fieldset{margin:1rem 0;padding:.25rem .75rem;border:1px solid var(--af-border,#8886);border-radius:var(--af-radius,.75rem);min-width:0}
legend{font-weight:600}
label{display:flex;gap:.5rem;align-items:baseline;padding:.375rem 0}
small{display:block;opacity:.8}
[role=alert]{color:var(--af-status-danger,#b91c1c)}
.actions{display:flex;justify-content:flex-end;gap:.5rem}
button{font:inherit;padding:.5rem 1rem;border:1px solid var(--af-border-strong,#8888);border-radius:var(--af-radius,.75rem);background:transparent;color:inherit;cursor:pointer}
button[value=approve]{background:var(--af-accent-filled,#0369a1);border-color:transparent;color:#fff}
`;

const ENTITIES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ENTITIES[char]!);
}

const REFUSED_REDIRECT_SCHEMES = new Set(['about:', 'blob:', 'data:', 'file:', 'javascript:', 'vbscript:']);

/**
 * CSP sources for the redirect that answers the form post: browsers apply
 * `form-action` to it too. An app's own scheme has no origin, so the scheme is
 * the source.
 */
function redirectSources(redirectUri: string): string[] {
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    return [];
  }
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    // A host name may hold `;` or `,`, which would end the directive or the policy.
    return /[;,]/.test(url.origin) ? [] : [url.origin];
  }
  return REFUSED_REDIRECT_SCHEMES.has(url.protocol) ? [] : [url.protocol];
}

function choice(type: 'radio' | 'checkbox', name: string, value: string, checked: boolean, label: string, note?: string): string {
  return `<label><input type="${type}" name="${escapeHtml(name)}" value="${escapeHtml(value)}"${checked ? ' checked' : ''}><span>${escapeHtml(label)}${note ? `<small>${escapeHtml(note)}</small>` : ''}</span></label>`;
}

function fieldset(legend: string, choices: readonly string[]): string {
  return `<fieldset><legend>${escapeHtml(legend)}</legend>${choices.join('')}</fieldset>`;
}

/**
 * Answers an authorization request with the consent page. The form posts the
 * hidden fields, one value per target, a `scope` value for each checked scope,
 * and `decision` (`approve` or `deny`). No approve button is offered when there
 * is no scope, or `targets` is given without an option to choose.
 */
export function renderOAuthConsentPage(options: OAuthConsentPageOptions): Response {
  const { clientName, redirectUri, action, hidden, targets, scopes, user, error, styles } = options;
  const title = escapeHtml(options.title ?? `Authorize ${clientName}`);
  const signedInAs = userLabel(user);

  const noTarget = targets !== undefined && (targets.length === 0 || targets.some((t) => t.options.length === 0));
  const blockers = [
    ...(noTarget ? ['There is no option to choose, so this request cannot be approved.'] : []),
    ...(scopes.length === 0 ? ['No permissions were requested, so this request cannot be approved.'] : []),
  ];

  const body = [
    `<h1>${title}</h1>`,
    signedInAs ? `<p>Signed in as ${escapeHtml(signedInAs)}</p>` : '',
    error ? `<p role="alert">${escapeHtml(error)}</p>` : '',
    `<form method="post" action="${escapeHtml(action)}">`,
    ...Object.entries(hidden).map(([name, value]) =>
      value ? `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">` : '',
    ),
    ...(targets ?? [])
      .filter((target) => target.options.length > 0)
      .map((target) =>
        fieldset(
          target.legend,
          target.options.map((o, i) => choice('radio', target.name, o.value, i === 0, o.label, o.note)),
        ),
      ),
    scopes.length > 0
      ? `<p>${escapeHtml(clientName)} is requesting these permissions:</p>` +
        fieldset(
          'Permissions',
          scopes.map((s) => choice('checkbox', 'scope', s.name, true, s.label ?? s.name, s.description)),
        )
      : '',
    ...blockers.map((message) => `<p>${message}</p>`),
    // Deny comes first, so a form submitted with the Enter key denies.
    '<div class="actions"><button type="submit" name="decision" value="deny">Deny</button>',
    blockers.length === 0 ? '<button type="submit" name="decision" value="approve">Approve</button>' : '',
    '</div></form>',
  ].join('');

  // `<style>` is raw text, so entities do not apply; `<\/` is the same CSS and closes no element.
  const css = `${PAGE_STYLES}${styles ?? ''}`.replaceAll('</', '<\\/');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>${css}</style></head><body><main>${body}</main></body></html>`;

  return applySecurityHeaders(
    new Response(html, {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    }),
    { formAction: ["'self'", ...redirectSources(redirectUri)], referrerPolicy: 'same-origin' },
  );
}
