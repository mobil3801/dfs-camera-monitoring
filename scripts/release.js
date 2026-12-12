// Publish a new version to every store PC: npm run release [-- patch|minor|major] [--dry-run]
// 1. Checks: committed work on main, GitHub CLI signed in, the release key matching server/release-key.pub.pem.
// 2. Bumps the version (package.json + lockfile), commits "Release vX.Y.Z", tags it and pushes.
// 3. Builds the update package (zip of the app's code, server/installer.js appZip) and manifest.json signed with the
//    ECDSA P-384 release key, and uploads both to a GitHub Release in package.json "updates.repo".
// Store PCs install it at their next check (server/updater.js). --dry-run builds and verifies in dist/ only.
// First time on this PC: npm run release -- --init-key (creates the key pair; keep the private key safe and backed up:
// without it no PC accepts a new version, and with it anyone could publish one).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from '../server/config.js';
import { appZip } from '../server/installer.js';
import { signedText, verifyManifest, releaseRepo, currentVersion } from '../server/updater.js';

const args = process.argv.slice(2);
const KEY = process.env.DFS_RELEASE_KEY || path.join(os.homedir(), '.dfs-camera', 'release-key.pem');
const PUB = path.join(ROOT, 'server', 'release-key.pub.pem');
const DIST = path.join(ROOT, 'dist');
const say = m => console.log(m);
const fail = m => { console.error(`\nRelease stopped: ${m}`); process.exit(1); };
const sh = (cmd, a, opts = {}) => {
  const r = spawnSync(cmd, a, { cwd: ROOT, encoding: 'utf8', shell: process.platform === 'win32', ...opts });
  return { ok: r.status === 0, out: String(r.stdout || '').trim(), err: String(r.stderr || '').trim() };
};
const must = (cmd, a, what) => { const r = sh(cmd, a); if (!r.ok) fail(`${what} failed: ${r.err || r.out}`); return r.out; };

if (args.includes('--init-key')) {
  if (fs.existsSync(KEY)) fail(`a release key already exists at ${KEY}. Replacing it would stop every installed PC from accepting updates.`);
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-384' });
  fs.mkdirSync(path.dirname(KEY), { recursive: true });
  fs.writeFileSync(KEY, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  fs.writeFileSync(PUB, publicKey.export({ type: 'spki', format: 'pem' }));
  say(`Release key created.\n  Private (keep secret, back it up): ${KEY}\n  Public (commit it): server/release-key.pub.pem`);
  say('Commit the public key, then reinstall or update the store PCs once so they know it.');
  process.exit(0);
}

const dry = args.includes('--dry-run');
const bump = ['patch', 'minor', 'major'].find(b => args.includes(b)) || 'patch';
const repo = releaseRepo();

say(`[1/4] Checking${dry ? ' (dry run: nothing is pushed or published)' : ''}...`);
if (!fs.existsSync(KEY)) fail(`no release key at ${KEY}. Create one with: npm run release -- --init-key`);
if (!fs.existsSync(PUB)) fail('server/release-key.pub.pem is missing.');
const privateKey = crypto.createPrivateKey(fs.readFileSync(KEY));
if (crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).trim() !== fs.readFileSync(PUB, 'utf8').trim())
  fail(`the key at ${KEY} does not match server/release-key.pub.pem, so store PCs would refuse this release.`);
if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) fail('package.json "updates.repo" must name the releases repository, like owner/name.');
if (!dry) {
  if (must('git', ['status', '--porcelain'], 'git status')) fail('commit or stash your changes first: a release must match a commit.');
  if (must('git', ['branch', '--show-current'], 'git branch') !== 'main') fail('switch to the main branch first.');
  if (!sh('gh', ['auth', 'status']).ok) fail('the GitHub CLI is not signed in. Run: gh auth login');
}

const [ma, mi, pa] = currentVersion().split('.').map(Number);
const version = bump === 'major' ? `${ma + 1}.0.0` : bump === 'minor' ? `${ma}.${mi + 1}.0` : `${ma}.${mi}.${pa + 1}`;
say(`[2/4] Version ${currentVersion()} -> ${version}`);
if (!dry) {
  must('npm', ['version', version, '--no-git-tag-version'], 'Version bump');
  must('git', ['commit', '-am', `Release v${version}`], 'git commit');
  must('git', ['tag', '-a', `v${version}`, '-m', `Release v${version}`], 'git tag');
}

say('[3/4] Building and signing the update package...');
fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(DIST, { recursive: true });
const zip = appZip();
const manifest = { version, file: `dfs-camera-${version}.zip`, size: zip.length, sha256: crypto.createHash('sha256').update(zip).digest('hex'), createdAt: new Date().toISOString() };
manifest.sig = crypto.sign('sha384', Buffer.from(signedText(manifest)), privateKey).toString('base64');
if (!verifyManifest(manifest)) fail('the signed manifest does not verify with server/release-key.pub.pem.');
fs.writeFileSync(path.join(DIST, manifest.file), zip);
fs.writeFileSync(path.join(DIST, 'manifest.json'), JSON.stringify(manifest, null, 1));
say(`      ${manifest.file}: ${(zip.length / 1024).toFixed(0)} KB, SHA-256 ${manifest.sha256.slice(0, 16)}..., signature OK`);
if (dry) { say(`\nDry run done: dist/ holds the package. Nothing was committed, pushed or published.`); process.exit(0); }

say(`[4/4] Publishing to github.com/${repo}...`);
must('git', ['push', '--follow-tags'], 'git push');
const last = sh('git', ['describe', '--tags', '--abbrev=0', `v${version}^`]);
const notes = must('git', ['log', '--pretty=- %s', last.ok ? `${last.out}..v${version}^` : `v${version}^`, '-n', '30'], 'git log') || 'Maintenance release.';
const notesFile = path.join(DIST, 'notes.md');
fs.writeFileSync(notesFile, notes);
must('gh', ['release', 'create', `v${version}`, '--repo', repo, '--title', `v${version}`, '--notes-file', notesFile,
  path.join(DIST, manifest.file), path.join(DIST, 'manifest.json')], 'gh release create');
say(`\nPublished v${version}. Store PCs install it at their next check (03:00 or after a restart), or now from Settings > Updates.`);
