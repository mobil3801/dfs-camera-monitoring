// One version bump per git push, made by the pre-commit hook (scripts/hooks/pre-commit; README "Automatic updates").
// The version lives in package.json alone (server/config.js VERSION reads it). When a commit is made and the version
// is not yet higher than the one already pushed (the branch's upstream; for a branch that was never pushed, the
// remote's main branch), the patch number goes up by one in package.json and package-lock.json and both go into the
// commit. Later commits before the push leave it alone, so every push carries exactly one new version. A version
// raised by hand (a new minor or major) is higher already and is kept as it is.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const tryGit = (...args) => { try { return git(...args); } catch { return ''; } };
const parts = v => String(v).split('.').map(n => parseInt(n, 10) || 0);
const higher = (a, b) => { const x = parts(a), y = parts(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };

const base = ['@{u}', 'origin/HEAD', 'origin/main'].find(r => tryGit('rev-parse', '--verify', '--quiet', r));
if (!base) process.exit(0); // nothing was pushed anywhere yet: nothing to compare with
let pushed;
try { pushed = JSON.parse(git('show', `${base}:package.json`)).version; } catch { process.exit(0); }

const pkg = fs.readFileSync('package.json', 'utf8'), { name, version } = JSON.parse(pkg);
if (higher(version, pushed)) process.exit(0); // this push has its new version already

const [major, minor, patch] = parts(pushed), next = `${major}.${minor}.${patch + 1}`;
// Only the version's own characters change, so the files keep their formatting.
fs.writeFileSync('package.json', pkg.replace(/("version":\s*")[^"]+/, `$1${next}`));
const files = ['package.json'];
if (fs.existsSync('package-lock.json')) {
  const own = new RegExp(`("name":\\s*"${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}",\\s*"version":\\s*")[^"]+`, 'g'); // the top entry and packages[""]
  fs.writeFileSync('package-lock.json', fs.readFileSync('package-lock.json', 'utf8').replace(own, `$1${next}`));
  files.push('package-lock.json');
}
git('add', '--', ...files);
console.log(`Version ${version} -> ${next} (first commit since the last push)`);
