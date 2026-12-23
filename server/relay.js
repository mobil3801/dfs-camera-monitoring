// Live-view relay. When go2rtc is installed, it passes each camera's own H.264/H.265 stream to the browser
// (fMP4 over WebSocket, played with Media Source Extensions): full frame rate at the recorder's bitrate,
// several times less upload than JPEG frames. The ffmpeg JPEG pipelines (stream.js) stay for the AI,
// snapshots, non-RTSP sources and any browser or codec MSE cannot play.
// go2rtc listens on 127.0.0.1 only; browsers reach it through /live, which checks the app's login.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { FFMPEG as ffmpegPath } from './config.js';
import { WebSocket } from 'ws';
import { db } from './db.js';
import { ROOT, DATA_DIR } from './config.js';
import { sourceFor } from './stream.js';
import { processName } from './instance.js';
import { initFromStream } from './fmp4.js';

const EXE = process.platform === 'win32' ? 'go2rtc.exe' : 'go2rtc';
const CONFIG = path.join(DATA_DIR, 'go2rtc.yaml');
const PID_FILE = path.join(DATA_DIR, 'go2rtc.pid');
let bin = null, proc = null, port = 0, streams = {}, ready = false, restartTimer = null, stopped = false, lastError = '', syncing = false;

function findBinary() {
  const candidates = [process.env.GO2RTC_BIN, path.join(ROOT, 'bin', EXE)];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) if (dir) candidates.push(path.join(dir, EXE));
  return candidates.find(p => p && fs.existsSync(p)) || null;
}

// The relay name of a camera stream, or null when the stream cannot go through go2rtc (no RTSP, UDP transport).
export function relayName(cam, profile) {
  if (!cam || cam.enabled === false || !['sub', 'main'].includes(profile)) return null;
  try {
    const src = sourceFor(cam, profile);
    // Only a real RTSP address: go2rtc reads other kinds of source too (a command to run), and none is a camera's.
    return src.type === 'rtsp' && src.transport !== 'udp' && /^rtsps?:\/\//i.test(src.url || '') ? `${cam.id}_${profile}` : null;
  } catch { return null; }
}

function desiredStreams() {
  const streams = {};
  for (const cam of db.cameras) for (const profile of ['sub', 'main']) {
    const name = relayName(cam, profile);
    if (name) streams[name] = [sourceFor(cam, profile).url];
  }
  return streams;
}

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

// A go2rtc left behind by a hard-killed server would keep DVR sessions open: stop it if it is still ours.
function killStale() {
  let pid;
  try { pid = Number(fs.readFileSync(PID_FILE, 'utf8')); } catch { return; }
  try { if (/go2rtc/i.test(processName(pid))) process.kill(pid); } catch { /* already gone */ }
}

async function start() {
  if (stopped) return;
  streams = desiredStreams();
  port = await freePort();
  // JSON is valid YAML. Only the local API is enabled: no RTSP/WebRTC listeners, nothing exposed on the network.
  fs.writeFileSync(CONFIG, JSON.stringify({
    api: { listen: `127.0.0.1:${port}` }, rtsp: { listen: '' }, webrtc: { listen: '' }, srtp: { listen: '' },
    ffmpeg: { bin: ffmpegPath }, log: { level: 'warn' }, streams
  }, null, 1));
  ready = false;
  const p = proc = spawn(bin, ['-config', CONFIG], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  try { fs.writeFileSync(PID_FILE, String(p.pid || '')); } catch { /* only used to stop a leftover go2rtc */ }
  let err = '';
  p.stderr.on('data', d => { err = (err + d).slice(-2000); });
  p.on('error', e => { lastError = e.message; });
  p.on('close', code => {
    if (proc !== p) return;
    proc = null; ready = false;
    if (stopped) return;
    lastError = err.trim().split(/\r?\n/).pop() || `go2rtc exited (${code})`;
    console.warn('go2rtc stopped:', lastError);
    clearTimeout(restartTimer); restartTimer = setTimeout(launch, 5000);
  });
  // Wait up to 10 s for its API; a slow start (a busy machine) keeps being checked every 5 s.
  const pingOk = async () => { try { return (await fetch(`http://127.0.0.1:${port}/api`, { signal: AbortSignal.timeout(1000) })).ok; } catch { return false; } };
  for (let i = 0; i < 40 && proc === p && !ready; i++) { await new Promise(r => setTimeout(r, 250)); ready = await pingOk(); }
  if (ready) { lastError = ''; return; }
  lastError ||= 'go2rtc is starting slowly';
  (async () => {
    while (proc === p && !ready && !stopped) {
      await new Promise(r => setTimeout(r, 5000));
      if (proc === p && await pingOk()) { ready = true; lastError = ''; console.log(`Live relay (go2rtc) ready on 127.0.0.1:${port}`); }
    }
  })();
}

// start() with its errors kept (a failed write of go2rtc.yaml must not crash the server): try again in 30 s.
function launch() {
  clearTimeout(restartTimer);
  return start().catch(e => {
    lastError = e.message; console.warn('go2rtc failed:', e.message);
    if (!stopped) restartTimer = setTimeout(launch, 30000);
  });
}

function restart() {
  const p = proc; proc = null; ready = false;
  if (p) p.kill();
  launch();
}

// Apply camera changes through go2rtc's API, one stream at a time, so viewers of other cameras keep playing.
// A stream whose URL changed is removed and added again (its viewers reconnect). Any API failure restarts go2rtc.
async function syncStreams() {
  const want = desiredStreams();
  const names = new Set([...Object.keys(streams), ...Object.keys(want)]);
  const changed = [...names].filter(n => JSON.stringify(streams[n]) !== JSON.stringify(want[n]));
  if (!changed.length || !ready) return; // not ready yet: applied once its API answers
  const call = async (method, q) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/streams?${new URLSearchParams(q)}`, { method, signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error(`go2rtc ${method} ${r.status}`);
  };
  try {
    for (const name of changed) {
      if (streams[name]) { await call('DELETE', { src: name }); delete streams[name]; }
      if (want[name]) { await call('PUT', { name, src: want[name][0] }); streams[name] = want[name]; }
    }
  } catch (e) { lastError = e.message; restart(); }
}

// Start go2rtc if it is installed, and bring its streams in line with the cameras every 5 s.
export function startRelay() {
  bin = findBinary();
  if (!bin) { console.log('go2rtc not found: live view uses JPEG frames (see README, "Smooth live video").'); return; }
  killStale();
  launch().then(() => console.log(ready ? `Live relay (go2rtc) ready on 127.0.0.1:${port}` : `go2rtc not ready yet: ${lastError}`));
  setInterval(() => {
    if (stopped || syncing || !proc) return;
    syncing = true;
    syncStreams().catch(e => { lastError = e.message; }).finally(() => { syncing = false; });
  }, 5000).unref();
}

export function stopRelay() {
  stopped = true; clearTimeout(restartTimer);
  if (proc) { proc.kill(); proc = null; }
  try { fs.unlinkSync(PID_FILE); } catch { /* none */ }
}

export const relayStatus = () => ({ installed: !!bin, ready, error: lastError });
// go2rtc's process number while it runs (the CPU split counts it: metrics.js).
export const relayPid = () => proc?.pid || 0;

// Browser <-> go2rtc WebSocket bridge for /live?cam=<id>&profile=sub|main. The browser speaks go2rtc's MSE
// protocol ({type:'mse'} request, mime reply, binary fMP4 segments). Messages pass through unchanged, except the
// init segment (the first binary one): it waits for the first media segment and goes out with that keyframe's
// own parameter sets and picture size when the recorder announced others (fmp4.js: Safari shows the picture
// small in a green frame otherwise).
const corrected = new Set(); // relay names whose init segment was corrected: said once in the log
export function bridge(client, url) {
  const cam = db.cameras.find(c => c.id === url.searchParams.get('cam'));
  const name = relayName(cam, url.searchParams.get('profile'));
  if (!ready || !name) { client.close(4404, ready ? 'Not a relay stream' : 'Relay not running'); return; }
  const up = new WebSocket(`ws://127.0.0.1:${port}/api/ws?src=${encodeURIComponent(name)}`);
  const pending = [];
  let init = null, started = false;
  up.on('open', () => { for (const m of pending.splice(0)) up.send(m.data, { binary: m.binary }); });
  up.on('message', (data, binary) => {
    if (client.readyState !== 1) return;
    if (binary && client.bufferedAmount > 8e6) return client.close(4408, 'Connection too slow'); // a gap would corrupt MSE
    if (binary && !started) {
      if (!init) { init = data; return; }
      started = true;
      const fixed = initFromStream(init, data);
      if (fixed !== init && !corrected.has(name)) { corrected.add(name); console.log(`Live relay: ${cam.name} (${url.searchParams.get('profile')}) is announced by its recorder with another picture size than its video has; the video's own is sent to browsers.`); }
      client.send(fixed, { binary: true });
    }
    client.send(data, { binary });
  });
  client.on('message', (data, binary) => { if (up.readyState === 1) up.send(data, { binary }); else pending.push({ data, binary }); });
  const end = () => { up.terminate(); if (client.readyState <= 1) client.close(); };
  up.on('close', end); up.on('error', end);
  client.on('close', () => up.terminate());
  client.on('error', () => up.terminate());
}
