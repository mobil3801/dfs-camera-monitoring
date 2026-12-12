// Cloudflare tunnel setup for PCs set up by the store PC installer, where scripts/run-tunnel.ps1 runs the tunnel.
// A named tunnel (permanent address) is a token from the Cloudflare dashboard plus the public hostname routed to
// this app. Both live only in data/tunnel.json: the token never reaches the browser or the installer.
// Saving or removing it stops cloudflared (PID in data/cloudflared.pid); run-tunnel.ps1 starts it again with the
// new setup within seconds, and falls back to a quick tunnel (and writes data/tunnel-error.txt) if it fails.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, PORT } from './config.js';
import { processName } from './instance.js';

const FILE = path.join(DATA_DIR, 'tunnel.json');
const read = name => { try { return fs.readFileSync(path.join(DATA_DIR, name), 'utf8').trim(); } catch { return ''; } };

// Random per process: an address that answers with it reaches this very server (see checkAddress).
export const INSTANCE_ID = crypto.randomBytes(12).toString('hex');

function load() { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return null; } }

// A dashboard tunnel token is base64 JSON {a: account, t: tunnel id, s: secret}. Returns the tunnel id, or null.
export function tunnelIdOf(token) {
  try {
    const j = JSON.parse(Buffer.from(String(token).trim(), 'base64').toString('utf8'));
    return typeof j.a === 'string' && typeof j.s === 'string' && /^[0-9a-f-]{36}$/i.test(j.t) ? j.t : null;
  } catch { return null; }
}
export const validHostname = h => /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(h) && !/\.trycloudflare\.com$/i.test(h);

const cloudflaredPid = () => { const pid = Number(read('cloudflared.pid')); return /cloudflared/i.test(processName(pid)) ? pid : 0; };
// The run-tunnel.ps1 loop itself: alive even in the seconds between stopping cloudflared and its next start.
const runnerAlive = () => /powershell|pwsh/i.test(processName(Number(read('tunnel-runner.pid'))));

// What the Settings page shows. runner: the installer's tunnel task is running on this PC.
export function tunnelStatus() {
  const cfg = load();
  return {
    url: read('tunnel-url.txt'),
    mode: cfg ? 'named' : 'quick',
    hostname: cfg?.hostname || '',
    tunnelId: cfg ? tunnelIdOf(cfg.token) : '',
    error: cfg ? read('tunnel-error.txt') : '',
    runner: runnerAlive()
  };
}

// Stop cloudflared so run-tunnel.ps1 starts it with the current setup. false when no tunnel task runs here.
function restart() {
  const pid = cloudflaredPid();
  if (!pid || !runnerAlive()) return false;
  try { process.kill(pid); } catch { return false; }
  return true;
}

// token '' keeps the saved one (only the hostname changes). Throws a plain-language Error on bad input.
export function saveNamedTunnel({ token, hostname }) {
  const old = load();
  const t = String(token || '').trim() || old?.token || '';
  const h = String(hostname || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!tunnelIdOf(t)) throw new Error('That is not a Cloudflare tunnel token. Copy the long token from the dashboard\'s "Install and run a connector" step (the text after --token, or after "service install").');
  if (!validHostname(h)) throw new Error('Enter the public hostname you routed to this app, like cameras.example.com.');
  fs.writeFileSync(FILE, JSON.stringify({ token: t, hostname: h }), { mode: 0o600 });
  fs.rmSync(path.join(DATA_DIR, 'tunnel-error.txt'), { force: true });
  return { ...tunnelStatus(), restarted: restart() };
}

export function removeNamedTunnel() {
  fs.rmSync(FILE, { force: true });
  fs.rmSync(path.join(DATA_DIR, 'tunnel-error.txt'), { force: true });
  return { ...tunnelStatus(), restarted: restart() };
}

// Does https://<hostname> reach this server? Catches a hostname routed to the wrong service or port.
export async function checkAddress() {
  const h = load()?.hostname;
  if (!h) return { ok: false, message: 'No permanent address is saved.' };
  try {
    const r = await fetch(`https://${h}/api/setup/whoami`, { signal: AbortSignal.timeout(10000), redirect: 'manual' });
    const j = r.headers.get('content-type')?.includes('json') ? await r.json() : null;
    if (j?.id === INSTANCE_ID) return { ok: true, message: `https://${h} reaches this app.` };
    if (r.status === 530) return { ok: false, message: `https://${h} answers, but the tunnel is not connected yet (Cloudflare error ${r.status}). Wait a minute and check again.` };
    return { ok: false, message: `https://${h} answers (HTTP ${r.status}) but not from this app. In the Cloudflare dashboard, route the hostname to the service http://localhost:${PORT}.` };
  } catch (e) {
    return { ok: false, message: `https://${h} cannot be reached (${e.cause?.code || e.message}). Check the DNS name in the Cloudflare dashboard, then wait a minute.` };
  }
}
