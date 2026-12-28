import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import BetterSqlite from 'better-sqlite3';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
const workspaceRoot = resolve(packageRoot, '../..');
const repoRoot = resolve(workspaceRoot, '..');
const docsDir = join(repoRoot, 'docs');
const adoptionDir = join(docsDir, 'adoption');
const adoptionIndexPath = join(docsDir, 'ADOPTION.md');

interface CodeSample {
  id: string;
  ext: '.ts' | '.tsx';
  code: string;
}

function extractTypeScriptSamples(markdownPath: string, label: string): CodeSample[] {
  const lines = readFileSync(markdownPath, 'utf8').split(/\r?\n/);
  const samples: CodeSample[] = [];
  let inBlock = false;
  let lang = '';
  let startLine = 0;
  let buffer: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!inBlock && line.startsWith('```')) {
      lang = line.slice(3).trim();
      if (lang === 'ts' || lang === 'tsx' || lang === 'typescript') {
        inBlock = true;
        startLine = i + 1;
        buffer = [];
      }
      continue;
    }

    if (inBlock && line.startsWith('```')) {
      inBlock = false;
      samples.push({
        id: `${label}-L${startLine}`,
        ext: lang === 'tsx' ? '.tsx' : '.ts',
        code: buffer.join('\n'),
      });
      continue;
    }

    if (inBlock) {
      buffer.push(line);
    }
  }

  return samples;
}

function compileSamples(samples: readonly CodeSample[]): string[] {
  const tempDir = mkdtempSync(join(workspaceRoot, '.tmp-adoption-docs-'));
  try {
    const filePaths = samples.map((sample) => {
      const safeName = sample.id.replace(/[^a-zA-Z0-9._-]/g, '_');
      const filePath = join(tempDir, `${safeName}${sample.ext}`);
      writeFileSync(filePath, sample.code, 'utf8');
      return filePath;
    });

    const compilerOptions: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      jsx: ts.JsxEmit.ReactJSX,
      lib: ['lib.es2023.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      types: ['node'],
    };

    const program = ts.createProgram(filePaths, compilerOptions);
    const diagnostics = ts.getPreEmitDiagnostics(program);
    return diagnostics.map((diag) => {
      const message = ts.flattenDiagnosticMessageText(diag.messageText, '\n');
      if (!diag.file || diag.start === undefined) {
        return message;
      }
      const pos = diag.file.getLineAndCharacterOfPosition(diag.start);
      return `${basename(diag.file.fileName)}:${pos.line + 1}:${pos.character + 1}: ${message}`;
    });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

describe('adoption guide documentation', () => {
  it('publishes the service standard with stable check rule numbers', () => {
    const doc = readFileSync(join(adoptionDir, 'service-standard.md'), 'utf8');
    const rules = [...doc.matchAll(/^## (\d+)\. (.+)$/gm)];
    expect(rules.map((rule) => `${rule[1]}. ${rule[2]}`)).toEqual([
      '1. Repository',
      '2. Packages',
      '3. Scripts',
      '4. Image',
      '5. Deployment',
      '6. Rights',
      '7. Audit actions',
      '8. Redis names',
      '9. Addresses',
      '10. Logs',
      '11. CI',
      '12. Other languages and headless services',
      '13. API first',
    ]);
    expect(doc).toContain('operator approval');
    expect(doc).toContain('af_<service>_<setting in lower case>_v<n>');
    expect(doc).toContain('`mcp.tool.call`');
    expect(doc).toContain('`resource_id`');
    expect(readFileSync(adoptionIndexPath, 'utf8')).toContain('(./adoption/service-standard.md)');
  });

  it('uses the MCP environment default and a Redis-backed limiter', () => {
    const doc = readFileSync(join(adoptionDir, 'mcp.md'), 'utf8');
    const sample = extractTypeScriptSamples(join(adoptionDir, 'mcp.md'), 'mcp')[0]!.code;
    expect(sample).not.toMatch(/enabled\s*:/);
    expect(sample).toContain('createRateLimiter({ client: redis })');
    expect(doc).toContain('Without Redis, the limiter counts per process');
    expect(doc).toContain('[MCP Events guide](mcp-events.md)');
  });

  it('shows saved-setting role precedence and a guarded model provider', () => {
    const doc = readFileSync(join(adoptionDir, 'outgoing-models.md'), 'utf8');
    const samples = extractTypeScriptSamples(join(adoptionDir, 'outgoing-models.md'), 'models');
    const code = samples.map((sample) => sample.code).join('\n');
    expect(code).toContain('defineRoleCatalogue(');
    expect(code).not.toContain('defineServiceRoles');
    expect(doc).toContain('Saved settings win over environment variables');
    expect(code).toContain('createProviderInstance(');
    expect(code).toContain('fetchImpl: createGuardedFetch(');
    expect(doc).toContain('plain global `fetch`');
  });

  it('excludes new-secret replies from repeat protection', () => {
    const doc = readFileSync(join(adoptionDir, 'requests.md'), 'utf8');
    expect(doc).toContain('Do not wrap routes that return a new secret');
    expect(doc).toContain('idempotent');
    expect(doc).toContain('stores response bodies in clear text');
  });

  it('has docs/ADOPTION.md linking to every page in docs/adoption/', () => {
    const indexContent = readFileSync(adoptionIndexPath, 'utf8');
    const adoptionPages = readdirSync(adoptionDir)
      .filter((name) => name.endsWith('.md'))
      .sort();

    expect(adoptionPages.length).toBeGreaterThan(0);
    for (const page of adoptionPages) {
      expect(indexContent).toContain(`adoption/${page}`);
    }
  });

  it('compiles every TypeScript sample in docs/ADOPTION.md and docs/adoption/*.md', () => {
    const adoptionPages = readdirSync(adoptionDir)
      .filter((name) => name.endsWith('.md'))
      .sort();

    const samples: CodeSample[] = [
      ...extractTypeScriptSamples(adoptionIndexPath, 'ADOPTION'),
      ...adoptionPages.flatMap((page) =>
        extractTypeScriptSamples(join(adoptionDir, page), page.replace(/\.md$/, '')),
      ),
    ];

    expect(samples.length).toBeGreaterThan(0);
    expect(compileSamples(samples)).toEqual([]);
  });

  it('documents database conventions for PostgreSQL and SQLite with valid example tables', () => {
    const doc = readFileSync(join(adoptionDir, 'database.md'), 'utf8');
    const indexContent = readFileSync(adoptionIndexPath, 'utf8');
    expect(indexContent).toContain('adoption/database.md');

    // Rules 1-9 key terms
    expect(doc).toContain('snake_case');
    expect(doc).toContain('`af_`');
    expect(doc).toContain('<table>_<columns>_idx');
    expect(doc).toContain('_key');
    expect(doc).toContain('gen_random_uuid()');
    expect(doc).toContain('bigint');
    expect(doc).toContain('<thing>_id');
    expect(doc).toContain('timestamptz');
    expect(doc).toContain('created_at');
    expect(doc).toContain('updated_at');
    expect(doc).toContain("tenant_id text NOT NULL DEFAULT 'default'");
    expect(doc).toContain('jsonb');
    expect(doc).toContain('encrypted_');
    expect(doc).toContain('is_');
    expect(doc).toContain('has_');
    expect(doc).toContain('status');
    expect(doc).toContain('CHECK');
    expect(doc).toContain('runAdvisoryMigrations');

    // Extract SQL blocks (PostgreSQL and SQLite examples)
    const sqlBlocks = [...doc.matchAll(/```sql\r?\n([\s\S]*?)```/g)].map((m) => m[1]!);
    expect(sqlBlocks.length).toBeGreaterThanOrEqual(2);

    const pgSql = sqlBlocks.find((sql) => sql.includes('gen_random_uuid()'));
    const sqliteSql = sqlBlocks.find((sql) => !sql.includes('gen_random_uuid()') && sql.includes('CREATE TABLE'));
    expect(pgSql).toBeDefined();
    expect(sqliteSql).toBeDefined();

    // Verify PostgreSQL example follows conventions
    expect(pgSql).toContain('PRIMARY KEY DEFAULT gen_random_uuid()');
    expect(pgSql).toContain("tenant_id text NOT NULL DEFAULT 'default'");
    expect(pgSql).toContain('timestamptz');
    expect(pgSql).toContain('jsonb');
    expect(pgSql).toContain('boolean');
    expect(pgSql).toContain('CHECK');
    expect(pgSql).toContain('_idx');
    expect(pgSql).toContain('_key');

    // Verify SQLite example executes cleanly in SQLite
    const sqlite = new BetterSqlite(':memory:');
    try {
      sqlite.pragma('foreign_keys = ON');
      sqlite.exec(sqliteSql!);
    } finally {
      sqlite.close();
    }
  });

  it('fails compilation when a sample references a non-existent symbol', () => {
    const errors = compileSamples([
      {
        id: 'invalid-symbol',
        ext: '.ts',
        code: "import { doesNotExistInCore } from '@agent-fabric/core/ops';\nvoid doesNotExistInCore;\n",
      },
    ]);

    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join('\n')).toContain('doesNotExistInCore');
  });
});
