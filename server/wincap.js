// Window capture for 'window' camera sources (stream.js), Windows only. One helper per window title
// (scripts/window-capture.ps1) captures the whole window through PrintWindow, so other windows may cover it, and
// every camera that shows a tile of that window shares its frames: a 16-channel viewer is captured once, not 16
// times. Each subscriber gets the frames at its own rate; the helper runs at the highest rate asked for.
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT } from './config.js';
import { darkShare } from './motion.js';

const SCRIPT = path.join(ROOT, 'scripts', 'window-capture.ps1');
const MAX_FPS = 15;
const IDLE_MS = 5000; // keep a helper this long after its last subscriber left (a settings restart re-subscribes)
// A window that is all black (a viewer that is logged in but draws nothing) is checked every BLANK_CHECK_MS; after
// BLANK_AFTER_MS of it the cameras get an error instead of black frames, until a picture is back.
const BLANK_CHECK_MS = 5000, BLANK_AFTER_MS = 20000;
const STATES = {
  missing: 'Window not found: open the viewer app and check the exact window title.',
  minimized: 'The window is minimized: restore it (other windows may cover it).',
  blank: 'The viewer window is open but shows no picture (all black): close the viewer and log in again.'
};
const hubs = new Map(); // title -> hub

function hubFor(title) {
  let h = hubs.get(title);
  if (!h) hubs.set(title, h = { title, subs: new Set(), proc: null, fps: 0, error: '', idleTimer: null, restartTimer: null, retry: 0, checkedAt: 0, blackSince: 0, blank: false });
  clearTimeout(h.idleTimer);
  return h;
}
// How long the window with this title has shown nothing but black (ms), 0 while it has a picture (viewer.js).
export const blankFor = title => { const h = hubs.get(title); return h?.blank ? Date.now() - h.blackSince : 0; };

// Notes whether this frame is all black; true while the window counts as blank (its frames are then held back).
function blankCheck(h, jpeg, now) {
  if (now - h.checkedAt < BLANK_CHECK_MS) return h.blank;
  h.checkedAt = now;
  let dark = false;
  try { dark = darkShare(jpeg) >= 99.5; } catch { /* an undecodable frame says nothing */ }
  if (!dark) { h.blackSince = 0; if (h.blank) { h.blank = false; h.error = ''; } }
  else if (!h.blackSince) h.blackSince = now;
  else if (!h.blank && now - h.blackSince >= BLANK_AFTER_MS) { h.blank = true; setError(h, STATES.blank); }
  return h.blank;
}

const wantedFps = h => Math.min(MAX_FPS, Math.ceil(Math.max(1, ...[...h.subs].map(s => s.fps))));

function setError(h, msg) {
  h.error = msg;
  for (const s of h.subs) s.onError?.(msg);
}

function start(h) {
  if (h.proc || !h.subs.size) return;
  h.fps = wantedFps(h);
  const p = h.proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT], { windowsHide: true });
  let buf = Buffer.alloc(0), err = '';
  p.stdout.on('data', d => {
    buf = buf.length ? Buffer.concat([buf, d]) : d;
    while (buf.length >= 4) {
      const n = buf.readInt32LE(0);
      if (buf.length < 4 + n) break;
      const jpeg = buf.subarray(4, 4 + n); buf = buf.subarray(4 + n);
      h.retry = 0;
      const now = Date.now();
      if (blankCheck(h, jpeg, now)) continue;
      // Each subscriber at its own rate (a little early is fine: the helper's timing jitters).
      for (const s of h.subs) if (now - s.last >= 800 / s.fps) { s.last = now; s.onFrame(jpeg); }
    }
  });
  p.stderr.on('data', d => {
    err = (err + d).slice(-4000);
    for (const line of String(d).split(/\r?\n/).map(l => l.trim()).filter(Boolean)) {
      if (line === 'ok') h.error = h.blank ? STATES.blank : '';
      else if (STATES[line]) setError(h, STATES[line]);
    }
  });
  p.stdin.on('error', () => {});
  p.on('error', e => setError(h, `Window capture could not start: ${e.message}`));
  p.on('close', () => {
    if (h.proc !== p) return;
    h.proc = null;
    if (!h.subs.size) return;
    const last = err.split(/\r?\n/).map(l => l.trim()).filter(l => l && !STATES[l] && l !== 'ok').slice(-1)[0];
    setError(h, `Window capture stopped${last ? `: ${last.slice(0, 200)}` : ''}; restarting.`);
    h.restartTimer = setTimeout(() => start(h), Math.min(30000, 2000 * 2 ** h.retry++));
  });
  p.stdin.write(JSON.stringify({ title: h.title, fps: h.fps }) + '\n');
}

function stop(h) {
  clearTimeout(h.restartTimer);
  if (h.proc) { const p = h.proc; h.proc = null; p.stdin.end(); setTimeout(() => p.kill(), 1000).unref(); }
  hubs.delete(h.title);
}

// Frames of the window with this exact title, at about fps per second. onFrame(jpeg) gets the whole window;
// onError(message) is called while it cannot be captured (missing, minimized). Returns unsubscribe.
export function watchWindow(title, fps, onFrame, onError) {
  if (process.platform !== 'win32') throw new Error('Window capture works only when this server runs on Windows.');
  const h = hubFor(title);
  const sub = { fps: Math.max(0.1, fps || 1), onFrame, onError, last: 0 };
  h.subs.add(sub);
  if (h.error) onError?.(h.error);
  if (!h.proc) start(h);
  else if (wantedFps(h) !== h.fps) h.proc.stdin.write(`fps ${h.fps = wantedFps(h)}\n`);
  return () => {
    if (!h.subs.delete(sub)) return;
    if (!h.subs.size) h.idleTimer = setTimeout(() => stop(h), IDLE_MS);
    else if (h.proc && wantedFps(h) !== h.fps) h.proc.stdin.write(`fps ${h.fps = wantedFps(h)}\n`);
  };
}

// One frame of the window (connection tests, snapshots): the next captured one, or an error after timeoutMs.
export function windowFrame(title, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let lastError = '';
    const unsub = watchWindow(title, MAX_FPS, jpeg => { clearTimeout(timer); unsub(); resolve(jpeg); }, e => { lastError = e; });
    const timer = setTimeout(() => { unsub(); reject(new Error(lastError || 'No picture from the window in time.')); }, timeoutMs);
  });
}
