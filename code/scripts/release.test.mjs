import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, 'release.mjs');
const workflow = path.join(here, '..', '..', '.github', 'workflows', 'release.yml');

// Stands in for npm: answers `view` from FAKE_NPM_STATE and logs every call.
const FAKE_NPM = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_NPM_LOG, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');
if (args[0] !== 'view') process.exit(0);
const state = JSON.parse(process.env.FAKE_NPM_STATE)[args[1]] ?? 'E404';
if (state === 'published') {
  console.log(JSON.stringify(args[1].slice(args[1].lastIndexOf('@') + 1)));
} else if (state === 'empty') {
  process.exit(0);
} else if (state === 'garbage') {
  console.log('<html>bad gateway</html>');
  process.exit(1);
} else {
  console.log(JSON.stringify({ error: { code: state, summary: 'fake ' + state } }));
  process.exit(1);
}
`;

function fixture(t, packages) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  const repo = path.join(dir, 'repo');
  const root = path.join(repo, 'code');
  fs.mkdirSync(bin);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(bin, 'npm'), FAKE_NPM, { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ private: true, workspaces: ['packages/*'] }));
  for (const [name, fields] of Object.entries(packages)) {
    const pkgDir = path.join(root, 'packages', name);
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: `@example/${name}`, ...fields }));
  }

  const env = {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    HOME: dir,
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-q', '-m', 'on main');
  const onMain = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', onMain);
  git('commit', '-q', '--allow-empty', '-m', 'not on main');
  const offMain = git('rev-parse', 'HEAD');

  const log = path.join(dir, 'npm.log');
  return {
    root,
    onMain,
    offMain,
    git,
    run(command, { tag = 'v1.2.0', sha = onMain, state = {}, extra = {} } = {}) {
      fs.writeFileSync(log, '');
      const result = spawnSync(process.execPath, [script, command], {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...env,
          RELEASE_TAG: tag,
          GITHUB_SHA: sha,
          FAKE_NPM_LOG: log,
          FAKE_NPM_STATE: JSON.stringify(state),
          ...extra,
        },
      });
      const calls = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
      return {
        status: result.status,
        output: result.stdout + result.stderr,
        published: calls.filter((call) => call.args[0] === 'publish').map((call) => path.basename(call.cwd)),
        calls,
      };
    },
  };
}

const two = { alpha: { version: '1.2.0' }, beta: { version: '1.2.0' } };

test('check passes when the tag matches and the commit is on main', (t) => {
  const result = fixture(t, two).run('check');
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(result.published, []);
});

test('check refuses a tag that differs from a version to be published', (t) => {
  const result = fixture(t, { alpha: { version: '1.2.0' }, beta: { version: '1.1.0' } }).run('check');
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /@example\/beta@1\.1\.0/);
});

test('check refuses a tag without the v prefix', (t) => {
  const result = fixture(t, two).run('check', { tag: '1.2.0' });
  assert.equal(result.status, 1, result.output);
});

test('check refuses a missing tag', (t) => {
  const result = fixture(t, two).run('check', { tag: '' });
  assert.equal(result.status, 1, result.output);
});

test('check refuses a tag that differs from an already published package', (t) => {
  const result = fixture(t, { alpha: { version: '1.2.0' }, beta: { version: '0.1.0' } })
    .run('check', { state: { '@example/beta@0.1.0': 'published' } });
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /does not match @example\/beta@0\.1\.0/);
});

for (const command of ['check', 'publish']) {
  test(`${command} fails when every package is already published`, (t) => {
    const state = { '@example/alpha@1.2.0': 'published', '@example/beta@1.2.0': 'published' };
    const result = fixture(t, two).run(command, { state });
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /nothing to publish/);
    assert.deepEqual(result.published, []);
  });
}

test('check ignores private packages', (t) => {
  const result = fixture(t, { alpha: { version: '1.2.0' }, internal: { version: '9.0.0', private: true } }).run('check');
  assert.equal(result.status, 0, result.output);
});

test('check refuses a commit that is not contained in origin/main', (t) => {
  const repo = fixture(t, two);
  const result = repo.run('check', { sha: repo.offMain });
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /not contained in origin\/main/);
});

test('check stops when origin/main is missing', (t) => {
  const repo = fixture(t, two);
  repo.git('update-ref', '-d', 'refs/remotes/origin/main');
  const result = repo.run('check');
  assert.equal(result.status, 1, result.output);
});

test('check stops when the commit is unknown or not given', (t) => {
  const repo = fixture(t, two);
  for (const sha of ['0'.repeat(40), '']) {
    const result = repo.run('check', { sha });
    assert.equal(result.status, 1, result.output);
  }
});

for (const state of ['E401', 'E403', 'E500', 'ECONNREFUSED', 'garbage', 'empty']) {
  for (const command of ['check', 'publish']) {
    test(`${command} stops on a ${state} answer from npm view and publishes nothing`, (t) => {
      // The failure is on the second package: the first must not be published either.
      const result = fixture(t, two).run(command, { state: { '@example/beta@1.2.0': state } });
      assert.equal(result.status, 1, result.output);
      assert.deepEqual(result.published, []);
    });
  }
}

test('publish skips published packages and publishes the rest', (t) => {
  const result = fixture(t, two).run('publish', { state: { '@example/alpha@1.2.0': 'published' } });
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(result.published, ['beta']);
});

test('a repository.url mismatch stops the check', (t) => {
  const result = fixture(t, two).run('check', { extra: { GITHUB_REPOSITORY: 'example/other' } });
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /repository\.url mismatch/);
});

test('release.yml runs the check before the publish step, in the npm-release environment', () => {
  const yml = fs.readFileSync(workflow, 'utf8');
  assert.match(yml, /^ {4}environment: npm-release$/m);
  assert.match(yml, /^ {10}fetch-depth: 0$/m);
  const checkAt = yml.indexOf('node scripts/release.mjs check');
  const publishAt = yml.indexOf('node scripts/release.mjs publish');
  assert.ok(checkAt > 0 && publishAt > checkAt);
});

test('publish only reads a skipped package, so its latest tag cannot move', (t) => {
  const result = fixture(t, two).run('publish', { state: { '@example/alpha@1.2.0': 'published' } });
  assert.equal(result.status, 0, result.output);
  const changing = result.calls.filter((call) => call.args[0] !== 'view');
  assert.deepEqual(changing.map((call) => [call.args[0], path.basename(call.cwd)]), [['publish', 'beta']]);
});

test('release.yml builds before it tests, because some tests load the built packages', () => {
  const yml = fs.readFileSync(workflow, 'utf8');
  const buildAt = yml.indexOf('run: npm run build');
  assert.ok(buildAt > 0 && yml.indexOf('run: npm test') > buildAt);
});

test('models builds the workspace core before its tests, so that they also run without a full build', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(here, '..', 'packages', 'models', 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.pretest, 'npm run build --prefix ../core');
});

test('core, verify and models carry one version number', () => {
  const versions = ['core', 'verify', 'models'].map((name) =>
    JSON.parse(fs.readFileSync(path.join(here, '..', 'packages', name, 'package.json'), 'utf8')).version);
  assert.equal(new Set(versions).size, 1, versions.join(', '));
});

test('dist /ops PublicError is recognized across dist /auth entrypoint in createOidcHandlers', async () => {
  const coreDir = path.join(here, '..', 'packages', 'core');
  const distOps = path.join(coreDir, 'dist', 'ops', 'index.js');
  const distAuth = path.join(coreDir, 'dist', 'auth', 'index.js');
  if (!fs.existsSync(distOps) || !fs.existsSync(distAuth)) {
    const built = spawnSync('npm', ['run', 'build'], { cwd: coreDir, encoding: 'utf8' });
    assert.equal(built.status, 0, built.stderr || built.stdout);
  }
  const { PublicError } = await import(distOps);
  const { createOidcClient, createOidcHandlers, createSessionManager } = await import(distAuth);
  const crypto = await import('node:crypto');
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };
  const b64u = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
  let capturedNonce = '';
  const fakeFetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/.well-known/openid-configuration')) {
      return new Response(JSON.stringify({
        issuer: 'https://idp.example.test',
        authorization_endpoint: 'https://idp.example.test/authorize',
        token_endpoint: 'https://idp.example.test/token',
        jwks_uri: 'https://idp.example.test/jwks',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/jwks')) {
      return new Response(JSON.stringify({ keys: [jwk] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${b64u({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${b64u({
      iss: 'https://idp.example.test', aud: 'cid', sub: 'u1', nonce: capturedNonce, iat: now - 5, exp: now + 300,
    })}`;
    const sig = crypto.sign('sha256', Buffer.from(unsigned), privateKey).toString('base64url');
    return new Response(JSON.stringify({ access_token: 'tok', token_type: 'Bearer', id_token: `${unsigned}.${sig}` }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  const client = createOidcClient({
    issuer: 'https://idp.example.test', clientId: 'cid', clientSecret: 'sec',
    redirectUri: 'https://app.example.test/cb', fetch: fakeFetch,
  });
  const sessions = createSessionManager({ service: 'dist-test', secret: 's'.repeat(32) });
  const handlers = createOidcHandlers({
    client, sessions, txSecret: 'tx-secret-value',
    onUser: () => { throw new PublicError(409, 'taken', 'Name taken'); },
  });
  const loginRes = await handlers.login(new Request('https://app.example.test/login'));
  const authUrl = new URL(loginRes.headers.get('location'));
  capturedNonce = authUrl.searchParams.get('nonce');
  const txCookie = loginRes.headers.getSetCookie()[0].split(';')[0];
  const cbRes = await handlers.callback(new Request(
    `https://app.example.test/cb?code=c1&state=${encodeURIComponent(authUrl.searchParams.get('state'))}`,
    { headers: { cookie: txCookie } },
  ));
  assert.equal(cbRes.status, 409);
  assert.deepEqual(await cbRes.json(), { error: 'taken', message: 'Name taken' });
});

test('template and verify pin playwright-core to the shared browser version', () => {
  const codeDir = path.dirname(here);
  const template = JSON.parse(fs.readFileSync(path.join(codeDir, 'template/package.json'), 'utf8'));
  const verify = JSON.parse(fs.readFileSync(path.join(codeDir, 'packages/verify/package.json'), 'utf8'));
  assert.equal(template.devDependencies['playwright-core'], '1.60.0');
  assert.equal(verify.peerDependencies['playwright-core'], '1.60.0');
});

test('verify pins @agent-fabric/core to the workspace version with no nested lockfile copy', () => {
  const codeDir = path.dirname(here);
  const verifyPkg = JSON.parse(fs.readFileSync(path.join(codeDir, 'packages/verify/package.json'), 'utf8'));
  const corePkg = JSON.parse(fs.readFileSync(path.join(codeDir, 'packages/core/package.json'), 'utf8'));
  assert.equal(verifyPkg.dependencies['@agent-fabric/core'], corePkg.version);
  const lock = JSON.parse(fs.readFileSync(path.join(codeDir, 'package-lock.json'), 'utf8'));
  const nested = Object.keys(lock.packages ?? {}).filter(
    (key) => /\/node_modules\/@agent-fabric\//.test(key),
  );
  assert.deepEqual(nested, []);
});
