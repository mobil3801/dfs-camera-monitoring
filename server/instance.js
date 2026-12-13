// One server per data folder. A second copy on the same DATA_DIR would overwrite db.json with its own stale
// copy and stop the first copy's go2rtc, and a browser left on its page breaks when it is closed ("Failed to
// fetch" at sign-in). index.js imports this module first, so a second copy exits before db.js loads or writes.
// The lock is trusted only when its server answers with its own id: a lock left by a force-killed server
// (the updater, a power cut) whose PID now belongs to another node.exe must not stop the app from starting.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DATA_DIR, PORT, HOST } from './config.js';

const LOCK = path.join(DATA_DIR, 'server.pid');

// Random per process: GET /api/setup/whoami answers with it (api.js), so the lock check here and the
// permanent-address check (tunnel.js checkAddress) can tell that an address reaches this very server.
export const INSTANCE_ID = crypto.randomBytes(12).toString('hex');

// Name of a running process, or '' when there is none with that PID (shared with relay.js and tunnel.js).
export function processName(pid) {
  if (!pid) return '';
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'], { encoding: 'utf8', windowsHide: true });
      return /^"([^"]+)"/m.exec(out)?.[1] || '';
    }
    return fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
  } catch { return ''; }
}

function readLock() {
  try { return JSON.parse(fs.readFileSync(LOCK, 'utf8')); } catch { return null; }
}

// Is the server named in the lock still running? Its PID must be a node process that answers on its port with
// the id it recorded. A copy that is still starting does not listen yet, so it gets about 15 s to answer.
async function lockHolderRunning(lock) {
  if (!lock?.pid || lock.pid === process.pid) return false;
  const host = ['0.0.0.0', '::', ''].includes(HOST) ? '127.0.0.1' : HOST;
  for (let i = 0; i < 6; i++) {
    if (!/node/i.test(processName(lock.pid))) return false;
    try {
      const r = await fetch(`http://${host}:${lock.port || PORT}/api/setup/whoami`, { signal: AbortSignal.timeout(2000) });
      const j = await r.json();
      return !lock.id || j?.id === lock.id; // a lock from before ids were recorded: any answer counts
    } catch { /* not listening (yet) */ }
    await new Promise(r => setTimeout(r, 2500));
  }
  return false;
}

fs.mkdirSync(DATA_DIR, { recursive: true });
const other = readLock();
if (await lockHolderRunning(other)) {
  console.error(`DFS Camera Monitoring is already running (PID ${other.pid}) with the data folder ${DATA_DIR}.`);
  console.error(`Open http://localhost:${other.port || PORT} instead, or stop that copy before starting a new one.`);
  process.exit(1);
}
fs.writeFileSync(LOCK, JSON.stringify({ pid: process.pid, port: PORT, id: INSTANCE_ID }));
process.on('exit', () => { if (readLock()?.pid === process.pid) fs.rmSync(LOCK, { force: true }); });
