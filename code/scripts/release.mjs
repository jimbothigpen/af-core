// Release logic used by .github/workflows/release.yml. Run from code/.
import { execFileSync } from 'node:child_process';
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

function isPublished({ name, version }) {
  try {
    execFileSync('npm', ['view', `${name}@${version}`, 'version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function unpublishedPackages(root, repo) {
  return discoverPackages(root, repo).filter((pkg) => {
    if (!isPublished(pkg)) return true;
    console.log(`Skipping ${pkg.name}@${pkg.version} (already on npm)`);
    return false;
  });
}

export function check() {}

export function publish(root, env) {
  for (const pkg of unpublishedPackages(root, env.GITHUB_REPOSITORY)) {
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
