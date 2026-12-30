import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { scanForSecrets, scrubCheck } from '../src/scrub.js';
import { main as cliMain } from '../src/cli.js';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'af-verify-scrub-'));
}

describe('af-verify scrub', () => {
  it('skips work by default, even when explicitly supplied outside git', () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'work'));
    writeFileSync(join(dir, 'work', 'ops.md'), ['10', '9', '9', '9'].join('.'));
    expect(scanForSecrets([dir, join(dir, 'work')])).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('respects gitignore, info/exclude, negation and tracked files', () => {
    const dir = tempDir();
    expect(spawnSync('git', ['init', dir]).status).toBe(0);
    mkdirSync(join(dir, 'private'));
    mkdirSync(join(dir, 'ignored'));
    const secret = ['10', '9', '9', '9'].join('.');
    writeFileSync(join(dir, '.git', 'info', 'exclude'), '/private/\n');
    writeFileSync(join(dir, '.gitignore'), 'ignored/\n*.md\n!public.md\n');
    writeFileSync(join(dir, 'private', 'ops.md'), secret);
    writeFileSync(join(dir, 'ignored', 'ops.ts'), secret);
    writeFileSync(join(dir, 'notes.md'), secret);
    writeFileSync(join(dir, 'public.md'), secret);
    writeFileSync(join(dir, 'tracked.md'), secret);
    expect(spawnSync('git', ['-C', dir, 'add', '-f', 'tracked.md']).status).toBe(0);
    expect(scanForSecrets([dir]).map((finding) => finding.file).sort()).toEqual(['public.md', 'tracked.md']);
    expect(scanForSecrets([join(dir, 'private')])).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });
  it('flags private LAN IPs', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'config.ts'), 'const host = "192.168.1.42";\nconst other = "10.0.0.5";\n'); // af-verify-scrub-ignore (fixture)
    const findings = scanForSecrets([dir]);
    expect(findings.map((finding) => finding.kind)).toContain('private-lan-ip');
    expect(findings).toHaveLength(2);
    rmSync(dir, { recursive: true, force: true });
  });

  it('allows loopback and reserved examples', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'ok.ts'), 'const a = "127.0.0.1";\nconst b = "0.0.0.0";\nconst c = "example.test";\n');
    expect(scanForSecrets([dir])).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('flags internal domains', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'README.md'), 'Deploy to wiki.internal and db.corp.\n'); // af-verify-scrub-ignore (fixture)
    const kinds = scanForSecrets([dir]).map((finding) => finding.kind);
    expect(kinds).toContain('internal-domain');
    rmSync(dir, { recursive: true, force: true });
  });

  it('allows the Docker host alias and JS property access to `.internal`', () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, 'hosts.ts'),
      [
        'const alias = "host.docker.internal";',
        'const doc = await fetchDocument(); doc.internal;',
        'const groups = session.linkGroups.internal;',
        'const flag = doc.internal === true;',
        'const joined = [doc.internal, linkGroups.internal].length;',
        '',
      ].join('\n'),
    );
    expect(scanForSecrets([dir])).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('still flags real internal hostnames, domains, and wildcards', () => {
    const dir = tempDir();
    const hosts = ['https://api.internal', 'db.internal:5432', 'svc.internal', 'wiki.corp.internal', '*.local', '*.lan', '*.home.arpa']; // af-verify-scrub-ignore (fixture)
    writeFileSync(join(dir, 'hosts.ts'), `${hosts.map((host) => `const h = "${host}";`).join('\n')}\n`);
    const matches = scanForSecrets([dir])
      .filter((finding) => finding.kind === 'internal-domain')
      .map((finding) => finding.match);
    const expected = hosts.map((host) => host.replace(/^https?:\/\//, '').replace(/:\d+$/, ''));
    expect(matches).toEqual(expected);
    rmSync(dir, { recursive: true, force: true });
  });

  it('flags `.internal` reached through prose context', () => {
    const dir = tempDir();
    const host = ['doc', 'internal'].join('.');
    writeFileSync(join(dir, 'notes.md'), `Reach the docs at ${host} for details.\n`);
    const matches = scanForSecrets([dir]).map((finding) => finding.match);
    expect(matches).toEqual([host]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('flags private filesystem paths but allows generic user paths', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'a.ts'), 'const p = "/home/alice/secret";\n'); // af-verify-scrub-ignore (fixture)
    writeFileSync(join(dir, 'b.ts'), 'const q = "/home/user/project";\n');
    const findings = scanForSecrets([dir]);
    expect(findings.some((finding) => finding.kind === 'private-filesystem-path' && finding.match.includes('alice'))).toBe(true);
    expect(findings.some((finding) => finding.match.includes('/home/user/'))).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it('flags credential-shaped strings', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'keys.ts'), 'const k = "sk-abcdefghijklmnopqrstuvwx";\n'); // af-verify-scrub-ignore (fixture)
    expect(scanForSecrets([dir]).map((finding) => finding.kind)).toContain('credential');
    rmSync(dir, { recursive: true, force: true });
  });

  it('allows the public author identity and repository URL', () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        author: 'Jeremy Jones <jimbothigpen@gmail.com>',
        repository: { type: 'git', url: 'https://github.com/jimbothigpen/af-core.git' },
      }),
    );
    expect(scanForSecrets([dir])).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('flags non-public email addresses', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'notes.md'), 'contact someone@personal-mail.net\n'); // af-verify-scrub-ignore (fixture)
    expect(scanForSecrets([dir]).map((finding) => finding.kind)).toContain('email-address');
    rmSync(dir, { recursive: true, force: true });
  });

  it('flags Tailscale CGNAT addresses but not adjacent public ranges', () => {
    const dir = tempDir();
    const cgnat = ['100', '64', '0', '1'].join('.');
    const high = ['100', '127', '255', '254'].join('.');
    const outsideLow = ['100', '63', '0', '1'].join('.');
    const outsideHigh = ['100', '128', '0', '1'].join('.');
    writeFileSync(join(dir, 'ts.ts'), `const a = "${cgnat}";\nconst b = "${high}";\nconst c = "${outsideLow}";\nconst d = "${outsideHigh}";\n`);
    const matches = scanForSecrets([dir])
      .filter((finding) => finding.kind === 'tailscale-cgnat-ip')
      .map((finding) => finding.match);
    expect(matches).toContain(cgnat);
    expect(matches).toContain(high);
    expect(matches).not.toContain(outsideLow);
    expect(matches).not.toContain(outsideHigh);
    rmSync(dir, { recursive: true, force: true });
  });

  it('flags Tailscale MagicDNS .ts.net hostnames', () => {
    const dir = tempDir();
    const host = ['wiki', 'tailnet', 'ts', 'net'].join('.');
    writeFileSync(join(dir, 'hosts.ts'), `const h = "${host}";\n`);
    expect(scanForSecrets([dir]).map((finding) => finding.kind)).toContain('tailscale-hostname');
    rmSync(dir, { recursive: true, force: true });
  });

  it('flags GitLab personal access tokens (glpat-)', () => {
    const dir = tempDir();
    const token = ['glpat', 'abcdefghijklmnopqrstuv'].join('-');
    writeFileSync(join(dir, 'gitlab.ts'), `const t = "${token}";\n`);
    expect(scanForSecrets([dir]).map((finding) => finding.kind)).toContain('credential');
    rmSync(dir, { recursive: true, force: true });
  });

  it('flags standalone real OS/service usernames', () => {
    const dir = tempDir();
    const osUser = ['build', 'user'].join('');
    const serviceUser = ['sys', 'adm'].join('');
    writeFileSync(join(dir, 'users.ts'), `const a = "${osUser}";\nconst b = "${serviceUser}";\n`);
    const findings = scanForSecrets([dir]).filter((finding) => finding.kind === 'os-username');
    expect(findings.map((finding) => finding.match)).toEqual([osUser, serviceUser]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('flags a real OS username in a private filesystem path', () => {
    const dir = tempDir();
    const osUser = ['build', 'user'].join('');
    writeFileSync(join(dir, 'path.ts'), `const p = "/home/${osUser}/project";\n`);
    const findings = scanForSecrets([dir]);
    expect(findings.some((finding) => finding.kind === 'os-username')).toBe(true);
    expect(findings.some((finding) => finding.kind === 'private-filesystem-path')).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it('ignores third-party maintainer emails in lockfiles but still flags source files', () => {
    const dir = tempDir();
    const maintainer = ['i', 'izs.me'].join('@');
    const lockfile = {
      name: 'fixture',
      lockfileVersion: 3,
      packages: {
        'node_modules/foo': {
          version: '1.0.0',
          resolved: 'https://registry.npmjs.org/foo/-/foo-1.0.0.tgz',
          maintainers: [{ name: 'isaacs', email: maintainer }],
        },
      },
    };
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lockfile, null, 2));
    writeFileSync(join(dir, 'yarn.lock'), `# yarn lockfile v1\n# contact ${maintainer}\n`);
    writeFileSync(join(dir, 'pnpm-lock.yaml'), `lockfileVersion: '9.0'\n# contact ${maintainer}\n`);
    expect(scanForSecrets([dir])).toEqual([]);

    writeFileSync(join(dir, 'notes.md'), `contact ${maintainer}\n`);
    const kinds = scanForSecrets([dir]).map((finding) => finding.kind);
    expect(kinds).toContain('email-address');
    rmSync(dir, { recursive: true, force: true });
  });

  it('skips node_modules and dist', () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'node_modules'));
    mkdirSync(join(dir, 'dist'));
    writeFileSync(join(dir, 'node_modules', 'x.ts'), 'const h = "192.168.9.9";\n'); // af-verify-scrub-ignore (fixture)
    writeFileSync(join(dir, 'dist', 'y.js'), 'const h = "192.168.9.9";\n'); // af-verify-scrub-ignore (fixture)
    writeFileSync(join(dir, 'src.ts'), 'const ok = 1;\n');
    expect(scanForSecrets([dir])).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('reports file and line numbers', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'multi.ts'), 'line1\nline2\nconst h = "10.1.2.3";\n'); // af-verify-scrub-ignore (fixture)
    const [finding] = scanForSecrets([dir]);
    expect(finding?.line).toBe(3);
    expect(finding?.file).toBe('multi.ts');
    rmSync(dir, { recursive: true, force: true });
  });

  it('honours a bare ignore marker in test/ files, but requires a reason (>=8 chars) in non-test files', () => {
    const dir = tempDir();
    try {
      const marker = ['af-verify', 'scrub', 'ignore'].join('-');
      const ip = ['10', '1', '2', '3'].join('.');
      mkdirSync(join(dir, 'test'));
      mkdirSync(join(dir, 'src'));
      writeFileSync(join(dir, 'test', 'ignored.test.ts'), `const h = "${ip}"; // ${marker}\n`);
      writeFileSync(join(dir, 'src', 'bare.ts'), `const h = "${ip}"; // ${marker}\n`);
      writeFileSync(join(dir, 'src', 'short.ts'), `const h = "${ip}"; // ${marker}: ok\n`);
      writeFileSync(join(dir, 'src', 'reasoned.ts'), `const h = "${ip}"; // ${marker}: deliberate SSRF blocklist\n`);
      expect(scanForSecrets([dir]).map((finding) => finding.file).sort()).toEqual([
        'src/bare.ts',
        'src/short.ts',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scans Dockerfile, Containerfile, .npmrc and entrypoint scripts with any suffix', () => {
    const dir = tempDir();
    try {
      const secret = ['10', '9', '9', '9'].join('.');
      const token = ['glpat', 'abcdefghijklmnopqrstuv'].join('-');
      const files = [
        ['Dockerfile', `ENV HOST=${secret}\n`],
        ['Dockerfile.dev', `ENV HOST=${secret}\n`],
        ['Containerfile', `ENV HOST=${secret}\n`],
        ['Containerfile.prod', `ENV HOST=${secret}\n`],
        ['.npmrc', `//registry.example.test/:_authToken=${token}\n`],
        ['.npmrc.dev', `//registry.example.test/:_authToken=${token}\n`],
        ['entrypoint', `#!/bin/sh\nHOST=${secret}\n`],
        ['entrypoint-dev', `#!/bin/sh\nHOST=${secret}\n`],
        ['entrypoint.sh', `#!/bin/sh\nHOST=${secret}\n`],
      ] as const;
      for (const [name, content] of files) {
        writeFileSync(join(dir, name), content);
      }
      const foundFiles = scanForSecrets([dir]).map((finding) => finding.file).sort();
      expect(foundFiles).toEqual(files.map(([name]) => name).sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps node_modules and dist out even for Dockerfile, Containerfile, .npmrc and entrypoint', () => {
    const dir = tempDir();
    try {
      const secret = ['10', '9', '9', '9'].join('.');
      mkdirSync(join(dir, 'node_modules'));
      mkdirSync(join(dir, 'dist'));
      writeFileSync(join(dir, 'node_modules', 'Dockerfile'), `ENV HOST=${secret}\n`);
      writeFileSync(join(dir, 'node_modules', '.npmrc'), `token=${secret}\n`);
      writeFileSync(join(dir, 'dist', 'Containerfile'), `ENV HOST=${secret}\n`);
      writeFileSync(join(dir, 'dist', 'entrypoint'), `HOST=${secret}\n`);
      expect(scanForSecrets([dir])).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('flags af_live_ keys, service keys, whsec_ secrets, private key headers, and user:password@ URLs', () => {
    const dir = tempDir();
    try {
      const random = 'Zk3vQ9'.repeat(7);
      const afKey = ['af', 'live', random].join('_');
      const svcKey = ['rsch', 'live', random].join('_');
      const prefixedSvcKey = ['af', 'wiki', 'live', random].join('_');
      const whsec = ['whsec', random].join('_');
      const pemHeader = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
      const rsaHeader = ['-----BEGIN', 'RSA', 'PRIVATE KEY-----'].join(' ');
      const dbUrl = ['postgres://admin', 's3cr3tPass'].join(':') + ['@db', 'prod-host.net:5432/app'].join('.');

      writeFileSync(
        join(dir, 'secrets.ts'),
        [
          `const a = "${afKey}";`,
          `const b = "${svcKey}";`,
          `const c = "${prefixedSvcKey}";`,
          `const d = "${whsec}";`,
          `const e = "${pemHeader}";`,
          `const f = "${rsaHeader}";`,
          `const g = "${dbUrl}";`,
          '',
        ].join('\n'),
      );

      const findings = scanForSecrets([dir]);
      const matches = findings.map((finding) => finding.match);
      expect(matches).toContain(afKey);
      expect(matches).toContain(svcKey);
      expect(matches).toContain(prefixedSvcKey);
      expect(matches).toContain(whsec);
      expect(matches).toContain(pemHeader);
      expect(matches).toContain(rsaHeader);
      expect(matches).toContain(dbUrl);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('allows obvious placeholders (xxx, example, <...>, your-) for keys, secrets, headers, and URLs', () => {
    const dir = tempDir();
    try {
      const samples = [
        ['af', 'live', 'xxxxxxxxxxxx'].join('_'),
        ['af', 'live', 'example12345'].join('_'),
        ['af', 'live', 'centralkey12345'].join('_'),
        ['postgres://postgres', 'postgres@db:5432/app'].join(':'),
        ['postgres://app', 'Zk3vQ9@db.prod.test:5432/app'].join(':'),
        ['af', 'live', '<token>'].join('_'),
        ['af', 'live', 'your-key-here'].join('_'),
        ['example', 'live', '1234567890'].join('_'),
        ['svc', 'live', 'your-service-key'].join('_'),
        ['svc', 'live', 'xxx_12345678'].join('_'),
        ['<service>', 'live', '<key>'].join('_'),
        ['whsec', 'xxxxxxxxxxxx'].join('_'),
        ['whsec', 'example12345'].join('_'),
        ['whsec', '<secret>'].join('_'),
        ['whsec', 'your-webhook-secret'].join('_'),
        ['postgres://your-user', 'your-pass@localhost:5432/db'].join(':'),
        ['postgres://user', 'xxx@localhost:5432/db'].join(':'),
        ['https://<user>', '<password>@localhost:8200'].join(':'),
        ['https://user', 'pass@db.example.com:5432/app'].join(':'),
        ['-----BEGIN', 'EXAMPLE', 'PRIVATE KEY-----'].join(' '),
        ['-----BEGIN', '<TYPE>', 'PRIVATE KEY-----'].join(' '),
      ];
      writeFileSync(
        join(dir, 'placeholders.md'),
        samples.map((sample) => `example: \`${sample}\``).join('\n') + '\n',
      );
      expect(scanForSecrets([dir])).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails when --scrub-dir does not exist or cannot be read', async () => {
    const dir = tempDir();
    try {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', version: '0.0.0' }));
      const missing = join(dir, 'no-such-dir');

      expect(() => scanForSecrets([missing])).toThrow();
      const checkResult = await scrubCheck([missing])({ cwd: dir, timeoutMs: 5000, verbose: false });
      expect(checkResult.ok).toBe(false);

      const exitCode = await cliMain(['--only', 'scrub', '--scrub-dir', missing, dir]);
      expect(exitCode).toBe(1);

      if (process.getuid?.() !== 0) {
        const locked = join(dir, 'locked');
        mkdirSync(locked);
        chmodSync(locked, 0o000);
        try {
          expect(() => scanForSecrets([locked])).toThrow();
          const lockedExit = await cliMain(['--only', 'scrub', '--scrub-dir', locked, dir]);
          expect(lockedExit).toBe(1);
        } finally {
          chmodSync(locked, 0o755);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('flags private keys in .pem, .key, .txt, config/sql files, and files without ending', () => {
    const dir = tempDir();
    try {
      const pemHeader = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
      const files = [
        'a.pem',
        'a.key',
        'a.txt',
        'db.conf',
        'app.ini',
        'seed.sql',
        'service.cfg',
        'app.properties',
        'id_rsa',
      ];
      for (const name of files) {
        writeFileSync(join(dir, name), `${pemHeader}\n`);
      }
      const foundFiles = scanForSecrets([dir]).map((finding) => finding.file).sort();
      expect(foundFiles).toEqual([...files].sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips binary files with a zero byte in the first 8 kB, even without an ending', () => {
    const dir = tempDir();
    try {
      const pemHeader = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
      writeFileSync(
        join(dir, 'binary-no-ext'),
        Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]), Buffer.from(`\n${pemHeader}\n`)]),
      );
      expect(scanForSecrets([dir])).toEqual([]);

      writeFileSync(
        join(dir, 'text-with-late-null'),
        Buffer.concat([Buffer.alloc(8192, 'a'), Buffer.from([0x00]), Buffer.from(`\n${pemHeader}\n`)]),
      );
      expect(scanForSecrets([dir]).map((finding) => finding.file)).toEqual(['text-with-late-null']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scans unlisted text extensions such as .tf, .xml, and .zsh while skipping binary extensions', () => {
    const dir = tempDir();
    try {
      const ip = ['10', '9', '9', '9'].join('.');
      const token = ['glpat', 'abcdefghijklmnopqrstuv'].join('-');
      writeFileSync(join(dir, 'main.tf'), `variable "host" { default = "${ip}" }\n`);
      writeFileSync(join(dir, 'config.xml'), `<config><token>${token}</token></config>\n`);
      writeFileSync(join(dir, 'init.zsh'), `export HOST=${ip}\n`);
      writeFileSync(join(dir, 'logo.png'), `not-really-png ${ip}\n`);
      expect(scanForSecrets([dir]).map((finding) => finding.file).sort()).toEqual([
        'config.xml',
        'init.zsh',
        'main.tf',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scans git-tracked files under build/, out/, and work/ while skipping untracked gitignored files there', () => {
    const dir = tempDir();
    try {
      expect(spawnSync('git', ['init', dir]).status).toBe(0);
      const ip = ['10', '9', '9', '9'].join('.');
      mkdirSync(join(dir, 'build'));
      mkdirSync(join(dir, 'out'));
      writeFileSync(join(dir, '.gitignore'), 'build/\nout/\n');
      writeFileSync(join(dir, 'build', 'tracked.ts'), `export const host = "${ip}";\n`);
      writeFileSync(join(dir, 'build', 'untracked.ts'), `export const host = "${ip}";\n`);
      writeFileSync(join(dir, 'out', 'tracked.js'), `export const host = "${ip}";\n`);
      expect(spawnSync('git', ['-C', dir, 'add', '-f', 'build/tracked.ts', 'out/tracked.js']).status).toBe(0);
      expect(scanForSecrets([dir]).map((finding) => finding.file).sort()).toEqual([
        'build/tracked.ts',
        'out/tracked.js',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('flags real secrets that contain xxx, your-, or example as substrings', () => {
    const dir = tempDir();
    try {
      const realWithXxx = ['af', 'live', 'a1b2c3xxx4d5e6f7g8h9i0j1k2l3m4n5o6'].join('_');
      const realWithYour = ['sk', 'your-RealKey99887766554433221100'].join('-');
      const realWithExample = ['sk', 'example99887766554433221100'].join('-');
      const realUrlWithXxx = ['postgres://admin', 'myxxxsecret99'].join(':') + ['@db', 'prod-host.net:5432/app'].join('.');
      const realUrlWithYour = ['postgres://admin', 'your-real-p4ss'].join(':') + ['@db', 'prod-host.net:5432/app'].join('.');
      writeFileSync(
        join(dir, 'real.ts'),
        [
          `const a = "${realWithXxx}";`,
          `const b = "${realWithYour}";`,
          `const c = "${realWithExample}";`,
          `const d = "${realUrlWithXxx}";`,
          `const e = "${realUrlWithYour}";`,
          '',
        ].join('\n'),
      );
      const matches = scanForSecrets([dir]).map((finding) => finding.match);
      expect(matches).toContain(realWithXxx);
      expect(matches).toContain(realWithYour);
      expect(matches).toContain(realWithExample);
      expect(matches).toContain(realUrlWithXxx);
      expect(matches).toContain(realUrlWithYour);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['.gitignore', '.dockerignore'])('allows env-file ignore patterns in %s', (name) => {
    const dir = tempDir();
    try {
      mkdirSync(join(dir, 'service'));
      const content = [
        '# local overrides, copy .env.example to .env.local', // af-verify-scrub-ignore (fixture)
        'node_modules',
        '.env',
        '.env.local', // af-verify-scrub-ignore (fixture)
        '.env.*.local',
        '.env*.local',
        '.env.development.local', // af-verify-scrub-ignore (fixture)
        '.env.test.local', // af-verify-scrub-ignore (fixture)
        '.env.production.local', // af-verify-scrub-ignore (fixture)
        '!.env.local', // af-verify-scrub-ignore (fixture)
        '/.env.local', // af-verify-scrub-ignore (fixture)
        '**/.env.local', // af-verify-scrub-ignore (fixture)
        '**/*.env.local', // af-verify-scrub-ignore (fixture)
        '',
      ].join('\n');
      writeFileSync(join(dir, name), content);
      writeFileSync(join(dir, 'service', name), content);
      expect(scanForSecrets([dir])).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['.gitignore', '.dockerignore'])('still flags internal hostnames in %s', (name) => {
    const dir = tempDir();
    try {
      const lines = [
        '# mirror of db.internal', // af-verify-scrub-ignore (fixture)
        'printer.local', // af-verify-scrub-ignore (fixture)
        'env.local', // af-verify-scrub-ignore (fixture)
        'api.env.local', // af-verify-scrub-ignore (fixture)
        'https://build.env.local', // af-verify-scrub-ignore (fixture)
        '.env.internal', // af-verify-scrub-ignore (fixture)
        '*.local', // af-verify-scrub-ignore (fixture)
        '.env.local # from nas.lan', // af-verify-scrub-ignore (fixture)
      ];
      writeFileSync(join(dir, name), `${lines.join('\n')}\n`);
      const findings = scanForSecrets([dir]);
      expect(findings.map((finding) => finding.line)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      expect(findings.every((finding) => finding.kind === 'internal-domain')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
