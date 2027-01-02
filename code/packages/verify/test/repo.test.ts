import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseArgs } from '../src/args.js';
import { main } from '../src/cli.js';
import { checkRepo, type RepoReport } from '../src/repo.js';

const template = fileURLToPath(new URL('../../../template', import.meta.url));
const cleanups: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A copy of the template: the service that keeps every rule. */
function service(): string {
  const dir = mkdtempSync(join(tmpdir(), 'af-verify-repo-'));
  cleanups.push(dir);
  cpSync(template, dir, {
    recursive: true,
    filter: (source) => !/[\\/](node_modules|\.next)([\\/]|$)/.test(source.slice(template.length)),
  });
  return dir;
}

const put = (dir: string, file: string, content: string): void => {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), content);
};
const edit = (dir: string, file: string, from: string | RegExp, to: string): void => {
  const before = readFileSync(join(dir, file), 'utf8');
  const after = before.replace(from, to);
  expect(after).not.toBe(before);
  writeFileSync(join(dir, file), after);
};
const remove = (dir: string, file: string): void => rmSync(join(dir, file), { recursive: true });
const json = (dir: string, file: string, change: (value: any) => void): void => {
  const value = JSON.parse(readFileSync(join(dir, file), 'utf8'));
  change(value);
  writeFileSync(join(dir, file), JSON.stringify(value, null, 2));
};
/** A Go repository whose Node service lives in web/: repository files stay at the root. */
function mixed(): { root: string; web: string } {
  const root = mkdtempSync(join(tmpdir(), 'af-verify-repo-mixed-'));
  cleanups.push(root);
  const web = join(root, 'web');
  cpSync(template, web, {
    recursive: true,
    filter: (source) => !/[\\/](node_modules|\.next)([\\/]|$)/.test(source.slice(template.length)),
  });
  for (const entry of [
    'README.md', 'CHANGELOG.md', 'LICENSE', 'SECURITY.md', 'CONTRIBUTING.md', '.env.example',
    '.dockerignore', 'compose.yaml', 'entrypoint.sh', 'af-verify.json', 'docs', '.github',
  ]) {
    renameSync(join(web, entry), join(root, entry));
  }
  put(root, 'go.mod', 'module example.com/mixed\n\ngo 1.23\n');
  put(root, 'main.go', 'package main\n\nfunc main() {}\n');
  return { root, web };
}
/** A mixed-language repository whose root is a non-Node component with its own image and CI. */
function nonNodeComponent(): { root: string; web: string } {
  const { root, web } = mixed();
  renameSync(join(web, 'Dockerfile'), join(root, 'Dockerfile'));
  put(root, 'Dockerfile', [
    '# syntax=docker/dockerfile:1.7',
    'FROM golang:1.24-bookworm AS build',
    'WORKDIR /src',
    'COPY . .',
    'RUN go build -o /out/scheduler ./cmd/scheduler',
    '',
    'FROM gcr.io/distroless/static-debian12:nonroot',
    'COPY --from=build /out/scheduler /scheduler',
    'LABEL org.opencontainers.image.version="$BUILD_VERSION" \\',
    '      org.opencontainers.image.revision="$GIT_COMMIT" \\',
    '      org.opencontainers.image.source="$SOURCE_URL"',
    'EXPOSE 8080',
    'ENTRYPOINT ["/scheduler"]',
    '',
  ].join('\n'));
  put(root, '.github/workflows/ci.yml', [
    'name: ci',
    'on:',
    '  push:',
    "    branches: [main, 'batch/**']",
    '  pull_request:',
    'jobs:',
    '  check:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/checkout@v4',
    '      - uses: actions/setup-go@v5',
    '        with:',
    "          go-version: '1.24'",
    '      - run: go test ./...',
    '      - uses: actions/setup-node@v4',
    '        with:',
    '          node-version: 26.14.0',
    '          cache: npm',
    '          cache-dependency-path: web/package-lock.json',
    '      - run: npm ci',
    '        working-directory: web',
    '      - run: npm run lint',
    '        working-directory: web',
    '      - run: npm run typecheck',
    '        working-directory: web',
    '      - run: npm run build',
    '        working-directory: web',
    '      - run: npm test',
    '        working-directory: web',
    '      - run: npm run verify',
    '        working-directory: web',
    '',
  ].join('\n'));
  return { root, web };
}
const found = (report: RepoReport): string[] => report.findings.map((f) => `${f.rule} ${f.file}`);

it('the template passes', () => {
  expect(checkRepo(template)).toEqual({ findings: [], excepted: [], errors: [] });
  expect(checkRepo(service()).findings).toEqual([]);
});

describe('rule 1: repository', () => {
  it('names a missing file and a file under another name', () => {
    const dir = service();
    remove(dir, 'docs/CHARTER.md');
    renameSync(join(dir, 'compose.yaml'), join(dir, 'docker-compose.yml'));
    renameSync(join(dir, 'test'), join(dir, 'tests'));
    const report = checkRepo(dir);
    expect(found(report)).toEqual(['1 test/', '1 compose.yaml', '1 docs/CHARTER.md']);
    expect(report.findings[1]).toMatchObject({ present: 'docker-compose.yml', wanted: 'compose.yaml' });
    expect(report.findings[2]).toMatchObject({ present: 'missing' });
  });

  it('names configuration that is not .mjs, service-owned lint and Prettier configuration, and another license', () => {
    const dir = service();
    renameSync(join(dir, 'vitest.config.mjs'), join(dir, 'vitest.config.ts'));
    put(dir, '.prettierrc', '{}');
    put(dir, '.eslintrc.json', '{}');
    edit(dir, 'eslint.config.mjs', 'const config = [', "const config = [\n  { rules: { 'no-console': 'off' } },");
    put(dir, 'LICENSE', 'Apache License\n');
    expect(found(checkRepo(dir)).sort()).toEqual(
      ['1 .eslintrc.json', '1 .prettierrc', '1 LICENSE', '1 eslint.config.mjs', '1 vitest.config.mjs', '1 vitest.config.ts'].sort(),
    );
  });
});

describe('rule 2: packages', () => {
  it('names another range, engines, a public package and another license', () => {
    const dir = service();
    json(dir, 'package.json', (pkg) => {
      pkg.dependencies.zod = '^3.0.0';
      pkg.devDependencies.typescript = '5.9.3';
      pkg.engines.node = '>=20';
      delete pkg.private;
      pkg.license = 'ISC';
    });
    const report = checkRepo(dir);
    expect(found(report)).toEqual(Array(5).fill('2 package.json'));
    expect(report.findings).toContainEqual({ rule: 2, file: 'package.json', present: 'zod ^3.0.0', wanted: 'zod ^4.6.7' });
    expect(report.findings).toContainEqual({ rule: 2, file: 'package.json', present: 'engines.node >=20', wanted: 'engines.node >=22.18.0' });
  });

  it('accepts a service without the optional packages', () => {
    const dir = service();
    json(dir, 'package.json', (pkg) => {
      delete pkg.dependencies.pg;
      delete pkg.dependencies.zod;
    });
    expect(checkRepo(dir).findings).toEqual([]);
  });
});

describe('rule 3: scripts', () => {
  it('names a missing script and tests not run by vitest', () => {
    const dir = service();
    json(dir, 'package.json', (pkg) => {
      delete pkg.scripts.icons;
      pkg.scripts.test = 'node --test';
    });
    const report = checkRepo(dir);
    expect(found(report)).toEqual(['3 package.json', '3 package.json']);
    expect(report.findings[0]).toMatchObject({ present: 'no script "icons"' });
    expect(report.findings[1]).toMatchObject({ present: 'test: node --test' });
  });
});

describe('rule 4: image', () => {
  it.each([
    ['another base image', /FROM node:\S+/, 'FROM node:22-slim', 'node:22-slim'],
    ['root user', 'USER node', 'USER root', 'USER root'],
    ['another port', 'EXPOSE 3000', 'EXPOSE 8080', 'EXPOSE 8080'],
    ['another health address', '/api/health', '/healthz', 'HEALTHCHECK'],
    ['a missing label', /org\.opencontainers\.image\.source="\$SOURCE_URL"/, 'x="y"', 'no label org.opencontainers.image.source'],
  ])('names %s', (_title, from, to, present) => {
    const dir = service();
    edit(dir, 'Dockerfile', from, to);
    const report = checkRepo(dir);
    expect(found(report)).toEqual(['4 Dockerfile']);
    expect(report.findings[0]!.present).toContain(present);
  });

  it('does not take user, port or labels from a build stage', () => {
    const dir = service();
    edit(dir, 'Dockerfile', /^USER node\nEXPOSE 3000$/m, '');
    edit(dir, 'Dockerfile', 'COPY . .', 'USER node\nEXPOSE 3000\nCOPY . .');
    expect(found(checkRepo(dir))).toEqual(['4 Dockerfile', '4 Dockerfile']);
  });

  it('names a missing Dockerfile', () => {
    const dir = service();
    remove(dir, 'Dockerfile');
    expect(found(checkRepo(dir))).toEqual(['4 Dockerfile']);
  });
});

describe('rule 9: addresses', () => {
  it('names /api/api-keys and singular addresses', () => {
    const dir = service();
    put(dir, 'src/app/api/api-keys/route.ts', 'export {};\n');
    put(dir, 'src/app/api/widget/[id]/route.ts', 'export {};\n');
    put(dir, 'src/lib/client.ts', "// keys\nexport const url = '/api/api-keys';\n");
    const report = checkRepo(dir);
    expect(found(report).sort()).toEqual(
      ['9 src/app/api/api-keys/route.ts', '9 src/app/api/widget/[id]/route.ts', '9 src/lib/client.ts'],
    );
    expect(report.findings).toContainEqual({ rule: 9, file: 'src/lib/client.ts', present: '/api/api-keys (line 2)', wanted: '/api/keys' });
  });

  it('accepts plural addresses, route groups and core addresses', () => {
    const dir = service();
    put(dir, 'src/app/api/(admin)/widgets/[id]/rotate/route.ts', 'export {};\n');
    put(dir, 'src/app/api/audit/route.ts', 'export {};\n');
    put(dir, 'src/app/api/user/preferences/route.ts', 'export {};\n');
    expect(checkRepo(dir).findings).toEqual([]);
  });

  it('accepts /api/a2a only without further segments, and rejects /api/stream', () => {
    const dir = service();
    put(dir, 'src/app/api/a2a/route.ts', 'export {};\n');
    put(dir, 'src/app/api/a2a/other/route.ts', 'export {};\n');
    put(dir, 'src/app/api/stream/route.ts', 'export {};\n');
    expect(found(checkRepo(dir)).sort()).toEqual([
      '9 src/app/api/a2a/other/route.ts',
      '9 src/app/api/stream/route.ts',
    ]);
  });
  it('accepts the protocol addresses that use the core handlers', () => {
    const dir = service();
    const core = (name: string) => `import { ${name} } from '@agent-fabric/core/protocol';\nexport const h = ${name};\n`;
    put(dir, 'src/app/api/v1/chat/completions/route.ts', core('createChatCompletionsHandler'));
    put(dir, 'src/app/api/v1/models/route.ts', core('createModelsHandler'));
    put(dir, 'src/lib/agui.ts', core('createAgUiHandler'));
    put(dir, 'src/app/api/ag-ui/route.ts', "export { h as GET, h as POST } from '@/lib/agui';\n");
    put(dir, 'src/app/api/ag-ui/[mode]/route.ts', "import { h } from '../../../../lib/agui.js';\nexport const GET = h;\nexport const POST = h;\n");
    expect(checkRepo(dir).findings).toEqual([]);
  });

  const agentsImport = "import { createServiceAgents } from '@agent-fabric/core/agent';\n";
  const lib = `${agentsImport}const agents = createServiceAgents({} as never);
export const listModels = (request: Request) => agents.models(request);
export const other = () => new Response();
export async function handle(address: 'models' | 'agentCard', request: Request) {
  return agents[address](request);
}
`;
  const models = 'src/app/api/v1/models/route.ts';

  it.each([
    ['directly', `${agentsImport}const agents = createServiceAgents({} as never);\nexport const GET = agents.models;\n`],
    ['destructured', `${agentsImport}export const { models: GET } = createServiceAgents({} as never);\n`],
    ['through a function of a local module', "export { listModels as GET } from '@/lib/agents';\n"],
    ['by name through a local module', "import { handle } from '@/lib/agents';\nexport async function GET(r: Request) {\n  return handle('models', r);\n}\n"],
  ])('accepts a handler of createServiceAgents taken %s', (_, route) => {
    const dir = service();
    put(dir, 'src/lib/agents.ts', lib);
    put(dir, models, route);
    expect(checkRepo(dir).findings).toEqual([]);
  });

  it.each([
    ['nullish assignment', 'built ??= buildAgents();'],
    ['guarded assignment', 'if (!built) built = buildAgents();'],
  ])('accepts agents held by a let with %s', (_, assignment) => {
    const dir = service();
    put(dir, 'src/lib/agents.ts', `${agentsImport}
async function buildAgents() { return { agents: createServiceAgents({}) }; }
let built;
export async function handle(address, request) {
  ${assignment}
  const { agents } = await built;
  return agents[address](request);
}
`);
    put(dir, models, "import { handle } from '@/lib/agents';\nexport const GET = (r) => handle('models', r);\n");
    expect(checkRepo(dir).findings).toEqual([]);
  });

  it.each([
    ['shadowed assignment', '{ let built; built ??= buildAgents(); }', 'return agents.models(request);'],
    ['unused agents', 'built ??= buildAgents();', 'return new Response();'],
    ['different holder', 'other ??= buildAgents();', 'return agents.models(request);'],
  ])('flags lazy agents with %s', (_, assignment, response) => {
    const dir = service();
    put(dir, models, `${agentsImport}
async function buildAgents() { return { agents: createServiceAgents({}) }; }
let built;
let other;
export async function GET(request) {
  ${assignment}
  const { agents } = await built;
  ${response}
}
`);
    expect(found(checkRepo(dir))).toEqual([`9 ${models}`]);
  });

  it.each([
    ['only imports createServiceAgents', `${agentsImport}export async function GET() {\n  return new Response();\n}\n`],
    ['only imports the protocol handler', "import { createModelsHandler } from '@agent-fabric/core/protocol';\nexport async function GET() {\n  return new Response();\n}\n"],
    ['creates the agents but answers itself', `${agentsImport}createServiceAgents({} as never);\nexport async function GET() {\n  return new Response();\n}\n`],
    ['only imports the local module', "import { listModels } from '@/lib/agents';\nexport async function GET() {\n  return new Response();\n}\n"],
    ['uses something else of the local module', "export { other as GET } from '@/lib/agents';\n"],
    ['takes another address', "import { handle } from '@/lib/agents';\nexport const GET = (r: Request) => handle('agentCard', r);\n"],
    ['takes a createServiceAgents of its own', "const createServiceAgents = () => ({ models: () => new Response() });\nexport const GET = createServiceAgents().models;\n"],
    ['answers one of its methods itself', "export { listModels as GET } from '@/lib/agents';\nexport async function POST() {\n  return new Response();\n}\n"],
  ])('flags a route that %s', (_, route) => {
    const dir = service();
    put(dir, 'src/lib/agents.ts', lib);
    put(dir, models, route);
    expect(found(checkRepo(dir))).toEqual([`9 ${models}`]);
  });

  it('accepts /api/a2a with own skills and methods from createServiceAgents, also for GET', () => {
    const dir = service();
    put(dir, 'src/app/api/a2a/route.ts', `${agentsImport}const agents = createServiceAgents({ a2a: { methods: { GetTask: { handler: () => null } } } } as never);
export const GET = agents.a2a;
export const POST = agents.a2a;
`);
    expect(found(checkRepo(dir))).toEqual([]);
  });

  it('flags /api/ag-ui/{mode} served by createServiceAgents, which does not serve it', () => {
    const dir = service();
    put(dir, 'src/app/api/ag-ui/[mode]/route.ts', `${agentsImport}export const POST = createServiceAgents({} as never).agui;\n`);
    expect(found(checkRepo(dir))).toEqual(['9 src/app/api/ag-ui/[mode]/route.ts']);
  });

  it('flags own implementations of the protocol addresses', () => {
    const dir = service();
    put(dir, 'src/app/api/v1/chat/completions/route.ts', 'export async function POST() {}\n');
    put(dir, 'src/app/api/v1/models/route.ts', "import { createModelsHandler } from '@/lib/own';\nexport const GET = createModelsHandler;\n");
    put(dir, 'src/lib/own.ts', 'export const createModelsHandler = () => new Response();\n');
    put(dir, 'src/app/api/ag-ui/route.ts', "// createAgUiHandler from '@agent-fabric/core/protocol'\nexport async function POST() {}\n");
    put(dir, 'src/app/api/ag-ui/[mode]/route.ts', "import { createModelsHandler } from '@agent-fabric/core/protocol';\nexport const GET = createModelsHandler;\n");
    const report = checkRepo(dir);
    expect(found(report).sort()).toEqual([
      '9 src/app/api/ag-ui/[mode]/route.ts',
      '9 src/app/api/ag-ui/route.ts',
      '9 src/app/api/v1/chat/completions/route.ts',
      '9 src/app/api/v1/models/route.ts',
    ]);
    expect(report.findings).toContainEqual({ rule: 9, file: 'src/app/api/v1/models/route.ts', present: 'own /api/v1/models', wanted: 'createModelsHandler of @agent-fabric/core/protocol' });
  });
});

describe('rule 11: CI', () => {
  it('accepts extra workflows beside the unchanged one', () => {
    const dir = service();
    put(dir, '.github/workflows/worker-ci.yml', 'name: worker-ci\n');
    put(dir, '.github/workflows/release.yaml', 'name: release\n');
    expect(checkRepo(dir).findings).toEqual([]);
  });

  it('names a changed and a missing workflow, also beside an extra one', () => {
    const dir = service();
    put(dir, '.github/workflows/worker-ci.yml', 'name: worker-ci\n');
    edit(dir, '.github/workflows/ci.yml', 'npm run lint', 'npm run lint || true');
    expect(found(checkRepo(dir))).toEqual(['11 .github/workflows/ci.yml']);
    remove(dir, '.github/workflows/ci.yml');
    expect(found(checkRepo(dir))).toEqual(['11 .github/workflows/ci.yml']);
    remove(dir, '.github');
    expect(found(checkRepo(dir))).toEqual(['11 .github/workflows/ci.yml']);
  });
});

it('checks a service in another language by the points that name no Node tool', () => {
  const dir = service();
  for (const file of ['package.json', 'eslint.config.mjs', 'vitest.config.mjs', 'next.config.mjs']) remove(dir, file);
  edit(dir, 'Dockerfile', /FROM node:\S+/, 'FROM python:3.14-slim');
  expect(checkRepo(dir).findings).toEqual([]);
});

describe('exceptions in af-verify.json', () => {
  const approved = { id: 'rule-11', reason: 'r', coreLacks: 'c', approvedBy: 'operator', files: ['.github/workflows/ci.yml'] };
  const withExceptions = (exceptions: unknown[]): string => {
    const dir = service();
    edit(dir, '.github/workflows/ci.yml', 'npm run lint', 'npm run lint || true');
    json(dir, 'af-verify.json', (value) => { value.repo = { exceptions }; });
    return dir;
  };

  it('covers the named files of a rule', () => {
    const report = checkRepo(withExceptions([approved]));
    expect(report.findings).toEqual([]);
    expect(report.errors).toEqual([]);
    expect(report.excepted).toHaveLength(1);
  });

  it.each([
    ['without approval', { ...approved, approvedBy: '' }, 'requires approvedBy'],
    ['without files', { ...approved, files: undefined }, 'requires files'],
    ['for an unchecked rule', { ...approved, id: 'rule-5' }, 'unknown id "rule-5"'],
    ['for a file with no finding', { ...approved, files: [...approved.files, 'Dockerfile'] }, 'no finding in Dockerfile'],
  ])('is an error %s', (_title, exception, message) => {
    expect(checkRepo(withExceptions([exception])).errors.join('\n')).toContain(message);
  });
});

describe('command line', () => {
  it('parses --strict-repo', () => {
    expect(parseArgs(['--strict-repo']).options.strictRepo).toBe(true);
    expect(parseArgs(['--only', 'repo']).errors).toEqual([]);
  });

  it('prints rule, file, present and wanted, also without package.json', async () => {
    const dir = service();
    remove(dir, 'package.json');
    remove(dir, 'compose.yaml');
    let out = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { out += String(chunk); return true; });
    expect(await main(['--strict-repo', dir])).toBe(1);
    expect(out).toContain('FAIL rule 1 compose.yaml: present missing; wanted compose.yaml');
  });
});

describe('mixed-language repository', () => {
  it('reproduces missing repository files when the app subfolder is the only root', () => {
    const { web } = mixed();
    expect(found(checkRepo(web))).toEqual(expect.arrayContaining([
      '1 README.md',
      '1 LICENSE',
      '1 docs/ARCHITECTURE.md',
      '11 .github/workflows/ci.yml',
    ]));
  });

  it('passes repository rules at the repository root and code rules at the app root', async () => {
    const { root, web } = mixed();
    let out = '';
    let err = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { out += String(chunk); return true; });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => { err += String(chunk); return true; });
    expect(await main(['--only', 'repo', '--repo-root', root, web])).toBe(0);
    expect(err).toBe('');
    expect(out).not.toContain('FAIL');
  });

  it('still checks scripts in the app package.json when the repository root has none', async () => {
    const { root, web } = mixed();
    json(web, 'package.json', (pkg) => { delete pkg.scripts.icons; });
    let out = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { out += String(chunk); return true; });
    expect(await main(['--only', 'repo', '--repo-root', root, web])).toBe(1);
    expect(out).toContain('FAIL rule 3 package.json: present no script "icons"; wanted script "icons"');
  });

  it('passes with the repository root given to checkRepo', () => {
    const { root, web } = mixed();
    expect(checkRepo(web, { repoRoot: root })).toEqual({ findings: [], excepted: [], errors: [] });
  });

  it('reports a required file that is in neither root', () => {
    const { root, web } = mixed();
    remove(root, 'CHANGELOG.md');
    expect(found(checkRepo(web, { repoRoot: root }))).toEqual(['1 CHANGELOG.md']);
  });

  it('judges a non-Node component at the repository root by what applies to it', () => {
    const { root, web } = nonNodeComponent();
    expect(checkRepo(web, { repoRoot: root })).toEqual({ findings: [], excepted: [], errors: [] });
  });

  it('allows an adapted CI workflow when the repository root is not a Node service', () => {
    const { root, web } = mixed();
    edit(root, '.github/workflows/ci.yml', 'npm run lint', 'npm run lint || true');
    expect(checkRepo(web, { repoRoot: root }).findings).toEqual([]);
  });

  it('still rejects a wrong image of the Node service in the code root', () => {
    const { root, web } = mixed();
    edit(web, 'Dockerfile', /FROM node:\S+/, 'FROM node:22-slim');
    edit(web, 'Dockerfile', 'EXPOSE 3000', 'EXPOSE 8080');
    expect(found(checkRepo(web, { repoRoot: root }))).toEqual(['4 Dockerfile', '4 Dockerfile']);
  });

  it('ignores a package.json at the repository root and reads the app manifest', () => {
    const { root, web } = mixed();
    put(root, 'package.json', JSON.stringify({ name: 'mixed', private: true, license: 'MIT' }));
    expect(checkRepo(web, { repoRoot: root }).findings).toEqual([]);
  });

  it('finds the Dockerfile at the repository root when the app has none', () => {
    const { root, web } = mixed();
    renameSync(join(web, 'Dockerfile'), join(root, 'Dockerfile'));
    expect(checkRepo(web, { repoRoot: root }).findings).toEqual([]);
  });

  it('rejects a CI workflow that is only under the code root when --repo-root is given', () => {
    const { root, web } = mixed();
    mkdirSync(join(web, '.github/workflows'), { recursive: true });
    renameSync(join(root, '.github/workflows/ci.yml'), join(web, '.github/workflows/ci.yml'));
    expect(found(checkRepo(web, { repoRoot: root }))).toEqual(['11 .github/workflows/ci.yml']);
  });
});
