/** The template's own part of the service standard: what every service copies unchanged. */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { GET as resourceMetadata } from '../src/app/.well-known/oauth-protected-resource/route';
import { MCP_TOOL_PREFIX, TEMPLATE_EVENTS, TEMPLATE_MCP_TOOLS, TEMPLATE_SCOPES } from '../src/lib/capabilities';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (file: string) => readFileSync(join(root, file), 'utf8');
const json = <T>(file: string) => JSON.parse(read(file)) as T;

interface Package {
  private?: boolean;
  license?: string;
  scripts: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  engines?: { node?: string };
}

describe('no required volume', () => {
  it('declares no volume and gives the user of the image a data directory to mount one on', () => {
    expect(read('Dockerfile')).not.toMatch(/^\s*VOLUME\b/m);
    expect(read('Dockerfile')).toMatch(/mkdir -p \/app\/data && chown node:node \/app\/data/);
    expect(read('Dockerfile')).toMatch(/DATA_DIR=\/app\b/);
    expect(read('compose.yaml')).not.toContain('af_template_data');
    expect(read('compose.yaml')).toContain('af_template_pg:/var/lib/postgresql/data');
  });
});

describe('repository files', () => {
  it.each([
    'test', 'entrypoint.sh', 'af-verify.json', 'compose.yaml', '.env.example', '.dockerignore', '.gitignore',
    'README.md', 'CHANGELOG.md', 'LICENSE', 'SECURITY.md', 'CONTRIBUTING.md', 'docs/ARCHITECTURE.md',
    'docs/CHARTER.md', '.github/workflows/ci.yml', 'shared-versions.json', 'Dockerfile',
  ])('has %s', (file) => {
    expect(existsSync(join(root, file))).toBe(true);
  });

  it('writes its configuration files as .mjs and has no Prettier configuration', () => {
    const files = readdirSync(root);
    expect(files.filter((file) => /\.config\.(?!mjs$)\w+$/.test(file))).toEqual([]);
    expect(files.filter((file) => /prettier|^\.eslintrc/.test(file))).toEqual([]);
  });

  it('is MIT licensed', () => {
    expect(read('LICENSE')).toMatch(/^MIT License/);
  });
});

describe('package.json', () => {
  const pkg = json<Package>('package.json');

  it('is private and MIT, with the common scripts', () => {
    expect(pkg.private).toBe(true);
    expect(pkg.license).toBe('MIT');
    for (const script of ['build', 'dev', 'icons', 'lint', 'start', 'test', 'typecheck', 'verify']) {
      expect(pkg.scripts[script], script).toBeTruthy();
    }
    expect(pkg.scripts.test).toMatch(/^vitest /);
  });

  it('has the shared version ranges', () => {
    const shared = json<{ engines: { node: string }; packages: Record<string, string>; optionalPackages: Record<string, string> }>(
      'shared-versions.json',
    );
    expect(Object.keys(shared.packages).sort()).toEqual(['eslint', 'next', 'react', 'tailwindcss', 'typescript', 'vitest']);
    expect(Object.keys(shared.optionalPackages).sort()).toEqual(['drizzle-orm', 'pg', 'zod']);
    const declared = { ...pkg.devDependencies, ...pkg.dependencies };
    for (const [name, range] of Object.entries({ ...shared.packages, ...shared.optionalPackages })) {
      expect(declared[name], name).toBe(range);
    }
    expect(pkg.engines?.node).toBe(shared.engines.node);
  });

  it('runs nothing outside the service directory', () => {
    expect(Object.values(pkg.scripts).filter((script) => script.includes('../'))).toEqual([]);
  });
});

describe('image', () => {
  const dockerfile = read('Dockerfile');

  it('pins every base image by digest', () => {
    const stages = [...dockerfile.matchAll(/^FROM \S+ AS (\S+)/gm)].map((match) => match[1]);
    const images = [...dockerfile.matchAll(/^FROM (\S+)/gm)].map((match) => match[1]!);
    const external = images.filter((image) => !stages.includes(image));
    expect(external.length).toBeGreaterThan(0);
    for (const image of external) expect(image).toMatch(/^node:[\w.-]+@sha256:[0-9a-f]{64}$/);
  });

  it('runs as node on port 3000 with a health check and the three labels', () => {
    expect(dockerfile).toMatch(/^USER node$/m);
    expect(dockerfile).toMatch(/^EXPOSE 3000$/m);
    expect(dockerfile).toMatch(/^HEALTHCHECK [\s\S]*?\/api\/health/m);
    for (const label of ['version', 'revision', 'source']) {
      expect(dockerfile).toContain(`org.opencontainers.image.${label}=`);
    }
  });

  it('checks liveness on /api/health and never readiness', () => {
    const start = dockerfile.search(/^HEALTHCHECK\b/m);
    expect(start).toBeGreaterThanOrEqual(0);
    let healthcheck = '';
    for (const line of dockerfile.slice(start).split('\n')) {
      healthcheck += `${line}\n`;
      if (!line.trimEnd().endsWith('\\')) break;
    }
    expect(healthcheck).toMatch(/\/api\/health(?![\w/-])/);
    expect(healthcheck).not.toMatch(/\/api\/ready(?![\w/-])/);
    expect(healthcheck).toMatch(/--interval=\d+s\b/);
    expect(healthcheck).toMatch(/--timeout=\d+s\b/);
    expect(healthcheck).toMatch(/--start-period=\d+s\b/);
    expect(healthcheck).toMatch(/--retries=\d+\b/);
  });

  it('builds from the service directory alone', () => {
    expect(dockerfile).not.toMatch(/code\/|packages\/|--workspace/);
  });

  it('keeps secrets and local output out of the build context', () => {
    const ignored = read('.dockerignore').split('\n');
    for (const entry of ['.git', 'node_modules', '.next', '.env', '.env.*']) expect(ignored).toContain(entry);
  });
});

describe('compose.yaml and CI', () => {
  it('starts the service with PostgreSQL and Redis', () => {
    const compose = read('compose.yaml');
    for (const service of ['af-template', 'postgres', 'redis']) expect(compose).toMatch(new RegExp(`^  ${service}:$`, 'm'));
    expect(compose.match(/condition: service_healthy/g)).toHaveLength(2);
    expect(compose).toContain('AUTH_SESSION_SECRET: ${AUTH_SESSION_SECRET:?');
  });

  it('has one workflow that runs every check and names no service', () => {
    expect(readdirSync(join(root, '.github/workflows'))).toEqual(['ci.yml']);
    const workflow = read('.github/workflows/ci.yml');
    for (const step of ['npm ci', 'npm run lint', 'npm run typecheck', 'npm run build', 'npm test', 'npm run verify', 'docker build']) {
      expect(workflow).toContain(step);
    }
    expect(workflow).not.toContain('template');
  });
});

describe('rights', () => {
  it('are named <service>:<thing>:<verb>', async () => {
    const name = new RegExp(`^${MCP_TOOL_PREFIX}:(admin|[a-z][a-z-]*:(read|write|delete|run|approve))$`);
    vi.stubEnv('AF_OAUTH_AUTHORIZATION_SERVER', 'https://idp.example.test');
    const metadata = (await (await resourceMetadata(new Request('http://localhost/'))).json()) as { scopes_supported: string[] };
    const used = [
      ...metadata.scopes_supported,
      ...TEMPLATE_SCOPES.map((scope) => (typeof scope === 'string' ? scope : scope.name)),
      ...TEMPLATE_MCP_TOOLS.flatMap((tool) => tool.scopes ?? []),
      ...TEMPLATE_EVENTS.flatMap((event) => event.scopes),
    ];
    for (const scope of used) expect(scope).toMatch(name);
    vi.unstubAllEnvs();
  });
});
