// Release logic used by .github/workflows/release.yml. Run from code/.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function discoverPackages(root, repo) {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const patterns = Array.isArray(rootPkg.workspaces)
    ? rootPkg.workspaces
    : (rootPkg.workspaces?.packages || []);
  if (!patterns.length) throw new Error('missing workspaces in root package.json');

  const dirs = new Set();
  for (const pat of patterns) {
    if (pat.endsWith('/*')) {
      const base = pat.slice(0, -2);
      if (fs.existsSync(path.join(root, base))) {
        for (const entry of fs.readdirSync(path.join(root, base), { withFileTypes: true })) {
          if (entry.isDirectory()) dirs.add(path.join(base, entry.name));
        }
      }
    } else if (fs.existsSync(path.join(root, pat))) {
      dirs.add(pat);
    }
  }

  const packages = [];
  for (const dir of [...dirs].sort()) {
    const pkgPath = path.join(dir, 'package.json');
    if (!fs.existsSync(path.join(root, pkgPath))) continue;
    const pkg = JSON.parse(fs.readFileSync(path.join(root, pkgPath), 'utf8'));
    if (pkg.private === true) continue;
    if (!pkg.name || !pkg.version) throw new Error(`missing name/version in ${pkgPath}`);
    if (repo) {
      const repository = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
      if (repository !== `git+https://github.com/${repo}.git`) {
        throw new Error(`repository.url mismatch in ${pkgPath}`);
      }
    }
    packages.push({ name: pkg.name, version: pkg.version, dir: path.join(root, dir) });
  }
  return packages;
}

// Only an E404 answer means "not published". Any other failure stops the job.
function isPublished({ name, version }) {
  const spec = `${name}@${version}`;
  const result = spawnSync('npm', ['view', spec, 'version', '--json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  if (result.error) throw new Error(`npm view ${spec} did not run: ${result.error.message}`);

  let answer;
  try {
    answer = JSON.parse(result.stdout);
  } catch {
    answer = undefined;
  }
  if (result.status === 0 && answer === version) return true;
  if (result.status !== 0 && answer?.error?.code === 'E404') return false;
  const reason = answer?.error?.code ?? `exit ${result.status}, unexpected output`;
  throw new Error(`npm view ${spec} failed: ${reason}`);
}

// Asks the registry about every package before returning, so that one failed
// lookup stops the job before anything is published.
function unpublishedPackages(root, repo) {
  return discoverPackages(root, repo).filter((pkg) => {
    if (!isPublished(pkg)) return true;
    console.log(`Skipping ${pkg.name}@${pkg.version} (already on npm)`);
    return false;
  });
}

function packagesToPublish(root, repo) {
  const packages = unpublishedPackages(root, repo);
  if (!packages.length) throw new Error('nothing to publish: every package is already on npm');
  return packages;
}

function checkCommitOnMain(root, sha) {
  if (!sha) throw new Error('GITHUB_SHA is not set');
  const result = spawnSync('git', ['merge-base', '--is-ancestor', sha, 'refs/remotes/origin/main'], {
    cwd: root,
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  if (result.status === 1) throw new Error(`commit ${sha} is not contained in origin/main`);
  if (result.status !== 0) throw new Error(`cannot tell whether commit ${sha} is contained in origin/main`);
}

function checkTagVersions(tag, packages) {
  if (!tag?.startsWith('v')) throw new Error(`release tag "${tag ?? ''}" does not start with "v"`);
  const wrong = packages.filter((pkg) => pkg.version !== tag.slice(1));
  if (wrong.length) {
    const list = wrong.map((pkg) => `${pkg.name}@${pkg.version}`).join(', ');
    throw new Error(`release tag ${tag} does not match ${list}`);
  }
}

export function check(root, env) {
  checkCommitOnMain(root, env.GITHUB_SHA);
  checkTagVersions(env.RELEASE_TAG, discoverPackages(root, env.GITHUB_REPOSITORY));
  packagesToPublish(root, env.GITHUB_REPOSITORY);
  console.log(`Release checks passed for ${env.RELEASE_TAG}`);
}

export function publish(root, env) {
  for (const pkg of packagesToPublish(root, env.GITHUB_REPOSITORY)) {
    const tag = pkg.version.includes('-') ? 'next' : 'latest';
    console.log(`Publishing ${pkg.name}@${pkg.version} (tag=${tag})`);
    execFileSync('npm', ['publish', '--access', 'public', '--tag', tag], {
      cwd: pkg.dir,
      stdio: 'inherit',
    });
  }
}

function main([command]) {
  const commands = { check, publish };
  if (!Object.hasOwn(commands, command)) {
    console.error('usage: node scripts/release.mjs <check|publish>');
    process.exit(2);
  }
  try {
    commands[command](process.cwd(), process.env);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
