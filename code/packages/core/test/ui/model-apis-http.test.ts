import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import { modelRolesApi, providersApi } from '../../src/ui/modelApis.js';

it('sends every client operation to a local fake server without contacting a model', async () => {
const requests: { method: string; path: string; body: unknown }[] = [];
const slot = { enabled: true, targets: [{ providerId: 'local', modelKey: 'fake' }], failOpen: false };
const server = createServer(async (req, res) => {
let body = '';
for await (const chunk of req) body += chunk;
requests.push({ method: req.method!, path: req.url!, body: body ? JSON.parse(body) : undefined });
res.setHeader('content-type', 'application/json');
if (req.method !== 'GET' && !req.url?.endsWith('/test')) { res.writeHead(204).end(); return; }
res.end(JSON.stringify(req.url?.endsWith('/test') ? { ok: false, message: 'Fake refused' } : req.url === '/providers' ? [] : { definitions: [], roles: {} }));
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
try {
const address = server.address();
if (!address || typeof address === 'string') throw new Error('Missing local port');
const base = `http://127.0.0.1:${address.port}`;
const providers = providersApi(`${base}/providers/`);
expect(await providers.list()).toEqual([]);
await providers.create({ type: 'openai', name: 'Fake', config: { apiKey: 'fake-secret' } });
await providers.update('p/a', { name: 'Fake', config: { apiKey: '********' } });
await providers.addModel('p', { key: 'fake', name: 'Fake', type: 'tts' });
await providers.removeModel('p', { key: 'fake', type: 'tts' });
await providers.remove('p');
const roles = modelRolesApi(`${base}/roles/`);
expect(await roles.load()).toEqual({ definitions: [], roles: {} });
await roles.save({ agent: slot }, { changed: ['agent'] });
expect(await roles.test('agent', slot)).toEqual({ ok: false, message: 'Fake refused' });
expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
'GET /providers', 'POST /providers', 'PATCH /providers/p%2Fa', 'POST /providers/p/models', 'DELETE /providers/p/models', 'DELETE /providers/p', 'GET /roles', 'PUT /roles', 'POST /roles/test',
]);
expect(requests[2]?.body).toEqual({ name: 'Fake', config: { apiKey: '********' } });
expect(requests[7]?.body).toEqual({ roles: { agent: slot } });
expect(requests[8]?.body).toEqual({ role: 'agent', targets: slot.targets });
} finally {
await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
});
