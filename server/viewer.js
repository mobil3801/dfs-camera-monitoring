// Recorders reached through the maker's own viewer app on this PC (brands.js `viewer`): a DVR on a closed P2P cloud,
// such as a Tigersecu DVR by its UID, cannot be reached by RTSP, but the maker's PC viewer logs in by the cloud ID
// and shows every channel in a grid. Each camera of such a recorder captures its tile of that window (stream.js
// 'window' source). This module installs the viewer (download checked by its code signature), starts it, logs in
// with the recorder's saved login, restores the window when it gets minimized, keeps it as big as its screen (each
// channel's tile, and so its picture for live view, the AI and faces, grows with the window: about 480 x 265 px on
// a 1920 x 1080 screen instead of 340 x 192 at the viewer's own size) and keeps the window title current.
// Windows only: the window helpers are scripts/viewer-window.ps1.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT } from './config.js';
import { db, saveDb, audit } from './db.js';
import { BRANDS } from './brands.js';
import { unzip } from './installer.js';
import { restartCamera } from './stream.js';
import { blankFor } from './wincap.js';

export const VIEWERS = {
  tigersecu: {
    label: 'TIGERSECU CMS',
    download: 'https://download.tigersecu.com/cms-win.zip', // Tigersecu's own CMS for Windows (also on the DVR's web page)
    exe: /^TIGERSECU CMS.*\.exe$/i,
    process: 'TIGERSECU CMS*',
    signer: 'Definitely Win', // the code-signing company of TIGERSECU CMS
    // Logged in: "<alias> - TIGERSECU_CMS for Windows 1.4.0.2"; the login screen has no " - " part.
    loggedIn: t => /\S - TIGERSECU_CMS/i.test(t),
    loginScreen: t => /^TIGERSECU_CMS/i.test(t),
    alias: t => t.replace(/ - TIGERSECU_CMS.*$/i, '')
  }
};

const SCRIPT = path.join(ROOT, 'scripts', 'viewer-window.ps1');
const dirOf = key => path.join(ROOT, 'bin', 'viewers', key);
const POLL_MS = 20000, LOGIN_RETRY_MS = 10 * 60 * 1000;
const status = new Map(); // recorder id -> { state, msg, title, at }
const BLANK_RESTART_MS = 60000; // a logged-in viewer that shows only black this long is restarted
const lastLogin = new Map(); // recorder id -> time of the last automatic login (one try per 10 minutes)
const lastRestart = new Map(); // recorder id -> time the viewer was last restarted for showing no picture
const locks = new Map(); // viewer key -> running connect()

export const viewerOf = rec => VIEWERS[BRANDS[rec?.brand]?.viewer] || null;
const keyOf = rec => BRANDS[rec.brand].viewer;
export const viewerStatus = id => status.get(id) || { state: 'idle', msg: '' };
const setStatus = (rec, state, msg, title = '') => { status.set(rec.id, { state, msg, title, at: Date.now() }); return status.get(rec.id); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// The stream.js source of one channel: its tile in the viewer's grid (crop in percent; 16 channels = 4 x 4).
export function viewerSource(rec, ch) {
  const cols = Math.ceil(Math.sqrt(rec.channels || 1)), rows = Math.ceil((rec.channels || 1) / cols), i = Math.max(0, ch - 1);
  return { type: 'window', url: rec.windowTitle || `${rec.name} - ${viewerOf(rec).label}`,
    crop: { x: (i % cols) * 100 / cols, y: Math.floor(i / cols) * 100 / rows, w: 100 / cols, h: 100 / rows } };
}

function ps(req) {
  return new Promise((resolve, reject) => {
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT], { windowsHide: true });
    let out = '', err = '';
    const timer = setTimeout(() => p.kill(), 30000);
    p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err += d; });
    p.on('error', e => { clearTimeout(timer); reject(e); });
    p.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error((err.split(/\r?\n/).find(l => l.trim()) || `window helper failed (${code})`).trim()));
      try { resolve(out.trim() ? JSON.parse(out) : null); } catch { reject(new Error('window helper gave no answer')); }
    });
    p.stdin.end(JSON.stringify(req));
  });
}
const windows = async v => [].concat(await ps({ action: 'state', process: v.process }) || []);

function findExe(dir, re) {
  if (!fs.existsSync(dir)) return null;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { const f = findExe(p, re); if (f) return f; } else if (re.test(e.name)) return p;
  }
  return null;
}

// Download and unpack the viewer into bin/viewers/<key> (kept across app updates). Its exe must carry a valid
// code signature from the viewer's maker, or it is deleted again.
async function install(key) {
  const v = VIEWERS[key], dir = dirOf(key);
  const res = await fetch(v.download, { signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`Downloading ${v.label} failed (HTTP ${res.status})`);
  for (const [name, data] of unzip(Buffer.from(await res.arrayBuffer()))) {
    const to = path.join(dir, name);
    fs.mkdirSync(path.dirname(to), { recursive: true }); fs.writeFileSync(to, data);
  }
  const exe = findExe(dir, v.exe);
  if (!exe) throw new Error(`${v.label}: no program found in the download`);
  const sig = await ps({ action: 'signature', path: exe, signer: v.signer });
  if (!sig?.ok) { fs.rmSync(dir, { recursive: true, force: true }); throw new Error(`${v.label} download is not signed by its maker (${sig?.status || 'no signature'}): not installed`); }
  audit(`${v.label} installed for cloud recorders`);
  return exe;
}

// This recorder's logged-in window: the one whose alias is the recorder's name; with no such window, the only
// logged-in window when this is the only recorder on that viewer.
function windowFor(rec, v, wins) {
  const logged = wins.filter(w => v.loggedIn(w.title));
  const mine = logged.find(w => v.alias(w.title) === rec.name);
  if (mine) return mine;
  const alone = !db.recorders.some(r => r.id !== rec.id && viewerOf(r) === v);
  return alone && logged.length === 1 ? logged[0] : null;
}

function useWindow(rec, title) {
  if (rec.windowTitle === title) return;
  const saved = db.recorders.find(r => r.id === rec.id);
  if (saved) { saved.windowTitle = title; saveDb(); db.cameras.filter(c => c.recorderId === rec.id).forEach(c => restartCamera(c.id)); }
  rec.windowTitle = title;
}

// Bring the recorder's viewer window up: find it, else start the viewer (installing it once) and log in with the
// saved login. Returns { state: 'connected' | 'login' | 'error', msg, title }. launch: false only reports.
export function connect(rec, { launch = true, force = false } = {}) {
  const key = keyOf(rec);
  const run = (locks.get(key) || Promise.resolve()).catch(() => {}).then(() => doConnect(rec, { launch, force }));
  locks.set(key, run);
  return run;
}

async function doConnect(rec, { launch, force }) {
  const v = viewerOf(rec);
  if (process.platform !== 'win32') return setStatus(rec, 'error', `${v.label} runs only on Windows: run this app on a Windows PC to use this recorder.`);
  try {
    let wins = await windows(v), w = windowFor(rec, v, wins);
    if (!w && launch && !wins.some(x => v.loginScreen(x.title))) {
      const exe = findExe(dirOf(keyOf(rec)), v.exe) || wins[0]?.path || await install(keyOf(rec));
      spawn(exe, [], { cwd: path.dirname(exe), detached: true, stdio: 'ignore', windowsHide: false }).unref();
      for (let i = 0; i < 15 && !wins.some(x => v.loginScreen(x.title)); i++) { await sleep(1000); wins = await windows(v); }
      w = windowFor(rec, v, wins);
    }
    if (!w) {
      const screen = wins.find(x => v.loginScreen(x.title));
      if (!screen) return setStatus(rec, 'error', `${v.label} did not open. Start it on this PC and log in to ${rec.host}.`);
      if (!rec.password) return setStatus(rec, 'login', `${v.label} is open at its login screen. Save the DVR password on this recorder and the app logs in by itself, or log in there (Host = ${rec.host}, Alias = ${rec.name}).`);
      if (!force && Date.now() - (lastLogin.get(rec.id) || 0) < LOGIN_RETRY_MS) return setStatus(rec, 'login', `Logging in to ${v.label} did not work: check the user and password on this recorder, then press Reconnect.`);
      if (screen.minimized) await ps({ action: 'show', hwnd: screen.hwnd });
      lastLogin.set(rec.id, Date.now());
      await ps({ action: 'login', hwnd: screen.hwnd, host: rec.host, port: rec.httpPort || 80, user: rec.username || 'admin', password: rec.password, alias: rec.name });
      for (let i = 0; i < 30 && !w; i++) { await sleep(1000); w = windowFor(rec, v, await windows(v)); }
      if (!w) return setStatus(rec, 'login', `${v.label} did not finish logging in to ${rec.host}: check the cloud ID, user and password, then press Reconnect.`);
    }
    // Logged in, but the window has shown nothing but black for a while (wincap.js blankFor): with a saved password
    // the viewer is closed, started and logged in again, at most once per 10 minutes; otherwise the status says
    // what to do. Its cameras report the same instead of black frames.
    if (blankFor(w.title) > BLANK_RESTART_MS) {
      if (rec.password && Date.now() - (lastRestart.get(rec.id) || 0) > LOGIN_RETRY_MS) {
        lastRestart.set(rec.id, Date.now()); lastLogin.delete(rec.id);
        audit(`${v.label} showed no picture: restarted`);
        await ps({ action: 'close', pid: w.pid, process: v.process }); await sleep(2000);
        return doConnect(rec, { launch: true, force: true });
      }
      return setStatus(rec, 'error', `${v.label} is logged in but shows no picture. Close it and log in again (Host = ${rec.host}, Alias = ${rec.name})${rec.password ? '' : '; save the DVR password on this recorder and the app does that by itself'}.`, w.title);
    }
    // A just-restored window grows on the next round: resizing it while it comes back from minimized can leave the
    // viewer drawing nothing. Its cameras restart after it grows, so their pipelines crop the new, bigger tiles.
    if (w.minimized) await ps({ action: 'show', hwnd: w.hwnd });
    else if (!w.full && (await ps({ action: 'fill', hwnd: w.hwnd }))?.full) db.cameras.filter(c => c.recorderId === rec.id).forEach(c => restartCamera(c.id));
    useWindow(rec, w.title);
    return setStatus(rec, 'connected', `${v.label} is logged in. Keep its window open and not minimized; other windows may cover it, and the app keeps it as big as the screen.`, w.title);
  } catch (e) { return setStatus(rec, 'error', e.message); }
}

// Every 20 s: keep the viewer of each cloud recorder with enabled cameras running, logged in and not minimized.
export function startViewers() {
  if (process.platform !== 'win32') return;
  const tick = async () => {
    for (const rec of db.recorders.filter(r => viewerOf(r) && db.cameras.some(c => c.recorderId === r.id && c.enabled !== false))) await connect(rec);
  };
  setTimeout(tick, 3000); setInterval(tick, POLL_MS).unref();
}
