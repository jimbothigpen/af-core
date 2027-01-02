/** `agent-surfaces`: both agents behind the Assistant, and the protocol and A2A addresses, from core. */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentSurfacesCheck, checkAgentSurfaces } from '../src/agentSurfaces.js';
import { main } from '../src/cli.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const ADDRESSES = {
  assistant: 'api/assistant/[...path]',
  chatCompletions: 'api/v1/chat/completions',
  models: 'api/v1/models',
  agui: 'api/ag-ui',
  a2a: 'api/a2a',
  agentCard: '.well-known/agent-card.json',
} as const;
type Address = keyof typeof ADDRESSES;

const file = (address: Address): string => `src/app/${ADDRESSES[address]}/route.ts`;

const LIB = `import { createServiceAgents } from '@agent-fabric/core/agent';
const agents = createServiceAgents({});
export const handle = (address: keyof typeof agents, request: Request) => agents[address](request);
`;
const mounted = (address: Address): string =>
  `import { handle } from '@/lib/assistant';\nexport const POST = (request: Request) => handle('${address}', request);\n`;

const withAgents = (): Record<string, string> => ({
  'src/lib/assistant.ts': LIB,
  ...Object.fromEntries((Object.keys(ADDRESSES) as Address[]).map((address) => [file(address), mounted(address)])),
});

const DIRECT: Record<Address, [module: string, maker: string]> = {
  assistant: ['agent', 'createAssistantEntryRoutes'],
  chatCompletions: ['protocol', 'createChatCompletionsHandler'],
  models: ['protocol', 'createModelsHandler'],
  agui: ['protocol', 'createAgUiHandler'],
  a2a: ['a2a', 'createA2aHandler'],
  agentCard: ['a2a', 'createAgentCardHandler'],
};
const direct = (module: string, maker: string): string =>
  `import { ${maker} } from '@agent-fabric/core/${module}';\nexport const POST = ${maker}({});\n`;
const withCore = (): Record<string, string> =>
  Object.fromEntries((Object.keys(DIRECT) as Address[]).map((address) => [file(address), direct(...DIRECT[address])]));

const MANIFEST = JSON.stringify({ name: 'af-x', dependencies: { '@agent-fabric/core': '^0.4.0', next: '^16' } });

function service(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'af-surfaces-'));
  dirs.push(dir);
  for (const [name, text] of Object.entries({ 'package.json': MANIFEST, ...files })) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

const without = (files: Record<string, string>, key: string): Record<string, string> =>
  Object.fromEntries(Object.entries(files).filter(([name]) => name !== key));

const found = (files: Record<string, string>): string[] => checkAgentSurfaces(service(files));
const errors = (files: Record<string, string>): string => found(files).join('\n');
const ids = (files: Record<string, string>): string[] =>
  found(files).map((error) => /^no (\w+) /.exec(error)?.[1] ?? error);

const config = (exceptions: unknown[]): Record<string, string> =>
  ({ 'af-verify.json': JSON.stringify({ agentSurfaces: { exceptions } }) });
const approved = { id: 'agui', reason: 'No streaming clients.', approvedBy: 'operator 2027-01-01' };

describe('agent-surfaces', () => {
  it('passes a service that mounts createServiceAgents', () => {
    expect(errors(withAgents())).toBe('');
  });

  it('passes a service with its own A2A skills and methods, whose route also answers GET', () => {
    const lib = `import { A2aError } from '@agent-fabric/core/a2a';
import { createServiceAgents } from '@agent-fabric/core/agent';
const agents = createServiceAgents({
  a2a: {
    skills: [{ id: 'add-task', right: 'x:tasks:write', handler: () => 'added' }],
    methods: { GetTask: { right: 'x:tasks:read', handler: () => { throw new A2aError(-32001, 'No such task'); } } },
  },
});
export const handle = (address: keyof typeof agents, request: Request) => agents[address](request);
`;
    const route = mounted('a2a') + "export const GET = (request: Request) => handle('a2a', request);\n";
    expect(errors({ ...withAgents(), 'src/lib/assistant.ts': lib, [file('a2a')]: route })).toBe('');
  });

  const lazyLib = `import { createServiceAgents } from '@agent-fabric/core/agent';
async function buildAgents(env) {
  const manager = { load: async () => {} };
  const agents = createServiceAgents({ env });
  return { manager, agents };
}
let built;
export async function handle(address, request, env) {
  built ??= buildAgents(env);
  const { manager, agents } = await built;
  await manager.load();
  return agents[address](request);
}
`;
  it('passes agents held in a lazily assigned let', () => {
    expect(errors({ ...withAgents(), 'src/lib/assistant.ts': lazyLib })).toBe('');
  });

  it('rejects a shadowed lazy holder and an unused lazy result', () => {
    expect(ids({
      ...withAgents(),
      'src/lib/assistant.ts': lazyLib.replace('built ??= buildAgents(env);', '{ let built; built ??= buildAgents(env); }'),
    })).toHaveLength(7);
    expect(ids({
      ...withAgents(),
      'src/lib/assistant.ts': lazyLib.replace('return agents[address](request);', 'return new Response();'),
    })).toHaveLength(7);
  });

  it('passes a service that mounts the same handlers directly from core', () => {
    expect(errors(withCore())).toBe('');
  });

  it.each([
    ['assistant', ['settingsAgent', 'dataAgent']],
    ['chatCompletions', ['chatCompletions']],
    ['models', ['models']],
    ['agui', ['agui']],
    ['a2a', ['a2a']],
    ['agentCard', ['agentCard']],
  ] as const)('fails without the %s route', (address, missing) => {
    expect(ids(without(withAgents(), file(address)))).toEqual(missing);
  });

  it.each([
    ['createAssistantRoutes', 'dataAgent'],
    ['createDataAgentRoutes', 'settingsAgent'],
  ])('fails an Assistant with only %s', (maker, missing) => {
    expect(ids({ ...withCore(), [file('assistant')]: direct('agent', maker) })).toEqual([missing]);
  });

  it.each([
    ['createAssistantHandlers', 'createDataAgentHandlers'],
    ['createAssistantRoutes', 'createDataAgentRoutes'],
  ])('passes %s and %s in one route', (settings, data) => {
    const route = `import { ${settings}, ${data} } from '@agent-fabric/core/agent';\n` +
      `const a = ${settings}({});\nconst b = ${data}({});\nexport const POST = (r: Request) => (r ? a : b);\n`;
    expect(errors({ ...withCore(), [file('assistant')]: route })).toBe('');
  });

  it.each(Object.keys(DIRECT) as Address[])('fails an import without a use in the %s route', (address) => {
    const [module, maker] = DIRECT[address];
    const route = `import { ${maker} } from '@agent-fabric/core/${module}';\nexport const POST = () => new Response();\n`;
    expect(errors({ ...withCore(), [file(address)]: route })).toContain(`/${ADDRESSES[address].replace('[...path]', 'chat')}`);
  });

  it('fails imports and createServiceAgents that no route mounts', () => {
    const imports = Object.values(DIRECT).map(([module, maker]) => `import { ${maker} } from '@agent-fabric/core/${module}';`);
    expect(ids({ 'src/lib/assistant.ts': LIB, 'src/lib/unused.ts': imports.join('\n') })).toHaveLength(7);
  });

  it('fails an own route that shadows a catch-all', () => {
    const files = {
      ...without(withAgents(), file('models')),
      'src/app/api/[...path]/route.ts': mounted('models'),
    };
    expect(errors(files)).toBe('');
    expect(ids({ ...files, [file('models')]: 'export const GET = () => new Response();\n' })).toEqual(['models']);
  });

  it('does not count a handler of another package', () => {
    const route = "import { createModelsHandler } from './mine';\nexport const GET = createModelsHandler();\n";
    expect(ids({
      ...withCore(),
      [file('models')]: route,
      'src/app/api/v1/models/mine.ts': 'export const createModelsHandler = () => () => new Response();\n',
    })).toEqual(['models']);
  });

  it('passes a start program that answers each address with core', () => {
    const server = `import { createServiceAgents } from '@agent-fabric/core/agent';
const agents = createServiceAgents({});
export const serve = (path: string, r: Request) => {
  if (path.startsWith('/api/assistant/')) return agents.assistant(r);
  if (path === '/api/v1/chat/completions') return agents.chatCompletions(r);
  if (path === '/api/v1/models') return agents.models(r);
  if (path === '/api/ag-ui') return agents.agui(r);
  if (path === '/api/a2a') return agents.a2a(r);
  if (path === '/.well-known/agent-card.json') return agents.agentCard(r);
};
`;
    const start = { 'af-verify.json': JSON.stringify({ walk: { start: ['node', 'server.ts'] } }) };
    expect(errors({ ...start, 'server.ts': server })).toBe('');
    expect(ids({ ...start, 'server.ts': server.replace(/.*agents\.models.*\n/, '') })).toEqual(['models']);
    expect(ids({ ...start, 'server.ts': server.replace('return agents.models(r)', 'return undefined') })).toEqual(['models']);
  });

  it('accepts an approved exception only', () => {
    const files = without(withAgents(), file('agui'));
    expect(errors({ ...files, ...config([approved]) })).toBe('');
    expect(errors({ ...files, ...config([{ id: 'agui', reason: 'No.' }]) })).toContain('requires approvedBy');
    expect(errors({ ...files, 'af-verify.json': JSON.stringify({ alignment: { noPlace: { 'protocol-handlers': 'x' } } }) }))
      .toContain('no agui ');
  });

  it('fails an exception that is not needed or unknown', () => {
    expect(errors({ ...withAgents(), ...config([approved]) })).toContain('exception "agui" is not needed');
    expect(errors({ ...withAgents(), ...config([{ ...approved, id: 'mcp' }]) })).toContain('unknown id "mcp"');
  });

  it.each(['package.json', 'af-verify.json'])('refuses an invalid %s', (name) => {
    expect(errors({ ...withAgents(), [name]: '{' })).toContain(name);
  });

  it.each(['package.json', 'src/lib/assistant.ts'])('refuses an unreadable %s', async (name) => {
    const dir = service(withAgents());
    chmodSync(join(dir, name), 0o000);
    const result = await agentSurfacesCheck(dir)({} as never);
    expect(result).toMatchObject({ name: 'agent-surfaces', ok: false });
    expect(result.output).toContain('EACCES');
  });

  it('does not apply to a package without core or a web interface', () => {
    expect(errors({ 'package.json': JSON.stringify({ name: 'x', dependencies: { next: '^16' } }) })).toBe('');
    expect(errors({ 'package.json': JSON.stringify({ name: 'x', dependencies: { '@agent-fabric/core': '1' } }) })).toBe('');
  });

  it('passes the template', () => {
    expect(checkAgentSurfaces(fileURLToPath(new URL('../../../template', import.meta.url)))).toEqual([]);
  });

  it('runs by default', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const dir = service({});
    expect(await main([dir, '--only', 'agent-surfaces'])).toBe(1);
  });
});
