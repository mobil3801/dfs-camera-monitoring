// One server per data folder. A second copy on the same DATA_DIR would overwrite db.json with its own stale
// copy and stop the first copy's go2rtc, and a browser left on its page breaks when it is closed ("Failed to
// fetch" at sign-in). index.js imports this module first, so a second copy exits before db.js loads or writes.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DATA_DIR, PORT } from './config.js';

const LOCK = path.join(DATA_DIR, 'server.pid');

// Name of a running process, or '' when there is none with that PID (shared with relay.js).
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

fs.mkdirSync(DATA_DIR, { recursive: true });
const other = readLock();
if (other?.pid && other.pid !== process.pid && /node/i.test(processName(other.pid))) {
  console.error(`DFS Camera Monitoring is already running (PID ${other.pid}) with the data folder ${DATA_DIR}.`);
  console.error(`Open http://localhost:${other.port || PORT} instead, or stop that copy before starting a new one.`);
  process.exit(1);
}
fs.writeFileSync(LOCK, JSON.stringify({ pid: process.pid, port: PORT }));
process.on('exit', () => { if (readLock()?.pid === process.pid) fs.rmSync(LOCK, { force: true }); });
