// Administrator-triggered installation uses the app's own source bundle, not
// mutable remote shell scripts, and verifies the target SSH host's public key.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT } from './config.js';

const maxOutput = 16000;
function execute(file, args, { input, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', finished = false;
    const finish = (err, result) => { if (finished) return; finished = true; clearTimeout(timer); err ? reject(err) : resolve(result); };
    const timer = setTimeout(() => { p.kill('SIGKILL'); finish(new Error('Command timed out')); }, timeout);
    p.stdout.on('data', d => { output = (output + d).slice(-maxOutput); });
    p.stderr.on('data', d => { output = (output + d).slice(-maxOutput); });
    p.on('error', e => finish(e));
    p.on('close', code => finish(code ? new Error('Remote command exited with code ' + code) : null, output));
    p.stdin.on('error', () => {}); p.stdin.end(input);
  });
}
async function withSsh(config, action) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-site-'));
  try {
    const identity = path.join(dir, 'identity'), known = path.join(dir, 'known_hosts');
    fs.writeFileSync(identity, config.key.trim() + '\n', { mode: 0o600 });
    const host = config.port === 22 ? config.host : '[' + config.host + ']:' + config.port;
    fs.writeFileSync(known, host + ' ' + config.hostKey + '\n', { mode: 0o600 });
    const args = ['-F', '/dev/null', '-T', '-p', String(config.port), '-i', identity, '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none',
      '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'UserKnownHostsFile=' + known,
      '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '--', config.user + '@' + config.host];
    return await action(args, dir);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const probe = "test \"$(id -u)\" = 0 && test \"$(uname -s)\" = Linux && command -v bash >/dev/null && command -v tar >/dev/null && command -v flock >/dev/null && printf 'Linux %s\\n' \"$(uname -m)\" && nproc && head -1 /proc/meminfo";
export const testSiteSsh = config => withSsh(config, async args => {
  const answer = await execute('ssh', [...args, probe]);
  return answer.trim().slice(0, 1000);
});
export async function installSiteSsh(config, siteId, token) {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(siteId) || !/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid site enrollment');
  return withSsh(config, async (args, dir) => {
    await execute('ssh', [...args, probe]);
    // Only tracked application directories, never the controller's data or
    // environment. Both archives are written in a mode-0700 temporary folder.
    const env = path.join(dir, 'site-edge.env'), archive = path.join(dir, 'source.tgz');
    fs.writeFileSync(env, [`DFS_EDGE_SITE=${siteId}`, `DFS_EDGE_ORIGIN=${config.origin}`, `DFS_EDGE_MODEL=${config.model}`, `DFS_EDGE_TOKEN=${token}`].join('\n') + '\n', { mode: 0o600 });
    await execute('tar', ['-czf', archive, '-C', ROOT, 'package.json', 'package-lock.json', 'Dockerfile', 'README.md', 'server', 'public', 'scripts', '-C', dir, 'site-edge.env']);
    const remote = "set -eu; umask 077; d=$(mktemp -d); trap 'rm -rf \"$d\"' EXIT; tar -xzf - -C \"$d\"; bash \"$d/scripts/install-site-edge.sh\"";
    await execute('ssh', [...args, 'bash -c ' + "'" + remote.replaceAll("'", "'\\''") + "'"], { input: fs.readFileSync(archive), timeout: 60 * 60 * 1000 });
  });
}
