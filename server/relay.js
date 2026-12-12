// Live-view relay. When go2rtc is installed, it passes each camera's own H.264/H.265 stream to the browser
// (fMP4 over WebSocket, played with Media Source Extensions): full frame rate at the recorder's bitrate,
// several times less upload than JPEG frames. The ffmpeg JPEG pipelines (stream.js) stay for the AI,
// snapshots, playback, non-RTSP sources and any browser or codec MSE cannot play.
// go2rtc listens on 127.0.0.1 only; browsers reach it through /live, which checks the app's login.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import { WebSocket } from 'ws';
import { db } from './db.js';
import { ROOT, DATA_DIR } from './config.js';
import { sourceFor } from './stream.js';

const EXE = process.platform === 'win32' ? 'go2rtc.exe' : 'go2rtc';
const CONFIG = path.join(DATA_DIR, 'go2rtc.yaml');
const PID_FILE = path.join(DATA_DIR, 'go2rtc.pid');
let bin = null, proc = null, port = 0, streamsJson = '', ready = false, restartTimer = null, stopped = false, lastError = '';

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
    return src.type === 'rtsp' && src.transport !== 'udp' ? `${cam.id}_${profile}` : null;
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
  if (!pid) return;
  try {
    const name = process.platform === 'win32'
      ? execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'], { encoding: 'utf8', windowsHide: true })
      : fs.readFileSync(`/proc/${pid}/comm`, 'utf8');
    if (/go2rtc/i.test(name)) process.kill(pid);
  } catch { /* already gone */ }
}

async function start() {
  if (stopped) return;
  const streams = desiredStreams();
  streamsJson = JSON.stringify(streams);
  port = await freePort();
  // JSON is valid YAML. Only the local API is enabled: no RTSP/WebRTC listeners, nothing exposed on the network.
  fs.writeFileSync(CONFIG, JSON.stringify({
    api: { listen: `127.0.0.1:${port}` }, rtsp: { listen: '' }, webrtc: { listen: '' }, srtp: { listen: '' },
    ffmpeg: { bin: ffmpegPath }, log: { level: 'warn' }, streams
  }, null, 1));
  ready = false;
  const p = proc = spawn(bin, ['-config', CONFIG], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  fs.writeFileSync(PID_FILE, String(p.pid || ''));
  let err = '';
  p.stderr.on('data', d => { err = (err + d).slice(-2000); });
  p.on('error', e => { lastError = e.message; });
  p.on('close', code => {
    if (proc !== p) return;
    proc = null; ready = false;
    if (stopped) return;
    lastError = err.trim().split(/\r?\n/).pop() || `go2rtc exited (${code})`;
    console.warn('go2rtc stopped:', lastError);
    clearTimeout(restartTimer); restartTimer = setTimeout(start, 5000);
  });
  for (let i = 0; i < 40 && proc === p && !ready; i++) {
    await new Promise(r => setTimeout(r, 250));
    try { ready = (await fetch(`http://127.0.0.1:${port}/api`, { signal: AbortSignal.timeout(1000) })).ok; } catch { /* starting */ }
  }
  if (ready) lastError = '';
}

function restart() {
  const p = proc; proc = null; ready = false;
  if (p) p.kill();
  clearTimeout(restartTimer);
  start().catch(e => { lastError = e.message; });
}

// Start go2rtc if it is installed, and restart it whenever the cameras' stream URLs change.
export function startRelay() {
  bin = findBinary();
  if (!bin) { console.log('go2rtc not found: live view uses JPEG frames (see README, "Smooth live video").'); return; }
  killStale();
  start().then(() => console.log(ready ? `Live relay (go2rtc) ready on 127.0.0.1:${port}` : `go2rtc did not start: ${lastError}`))
    .catch(e => { lastError = e.message; console.warn('go2rtc failed:', e.message); });
  setInterval(() => { if (!stopped && JSON.stringify(desiredStreams()) !== streamsJson) restart(); }, 5000).unref();
}

export function stopRelay() {
  stopped = true; clearTimeout(restartTimer);
  if (proc) { proc.kill(); proc = null; }
  try { fs.unlinkSync(PID_FILE); } catch { /* none */ }
}

export const relayStatus = () => ({ installed: !!bin, ready, error: lastError });

// Browser <-> go2rtc WebSocket bridge for /live?cam=<id>&profile=sub|main. Messages pass through unchanged:
// the browser speaks go2rtc's MSE protocol ({type:'mse'} request, mime reply, binary fMP4 segments).
export function bridge(client, url) {
  const cam = db.cameras.find(c => c.id === url.searchParams.get('cam'));
  const name = relayName(cam, url.searchParams.get('profile'));
  if (!ready || !name) { client.close(4404, ready ? 'Not a relay stream' : 'Relay not running'); return; }
  const up = new WebSocket(`ws://127.0.0.1:${port}/api/ws?src=${encodeURIComponent(name)}`);
  const pending = [];
  up.on('open', () => { for (const m of pending.splice(0)) up.send(m.data, { binary: m.binary }); });
  up.on('message', (data, binary) => {
    if (client.readyState !== 1) return;
    if (binary && client.bufferedAmount > 8e6) return client.close(4408, 'Connection too slow'); // a gap would corrupt MSE
    client.send(data, { binary });
  });
  client.on('message', (data, binary) => { if (up.readyState === 1) up.send(data, { binary }); else pending.push({ data, binary }); });
  const end = () => { up.terminate(); if (client.readyState <= 1) client.close(); };
  up.on('close', end); up.on('error', end);
  client.on('close', () => up.terminate());
  client.on('error', () => up.terminate());
}
