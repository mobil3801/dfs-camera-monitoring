// Entry point: HTTP API + static UI + WebSocket video multiplexer + AI analyzer + face recognition + alert clips.
import './instance.js'; // first: refuses to start a second copy on the same data folder
import http from 'node:http';
import express from 'express';
import { WebSocketServer } from 'ws';
import { PORT, HOST, PUBLIC_DIR, APP_NAME, STORAGE_DIR } from './config.js';
import { db, flushAll } from './db.js';
import { api, frames, clips } from './api.js';
import { isAuthed } from './auth.js';
import { follow, stopAll } from './stream.js';
import { startAnalyzer } from './analyzer.js';
import { startRelay, stopRelay, bridge, relayStatus } from './relay.js';
import { startViewers } from './viewer.js';
import { startFaces } from './faces.js';
import { purgeGoneSites } from './purge.js';
import { startLogging } from './storage.js';
import { startClips } from './clips.js';
import { startRecording } from './recorder.js';

startLogging(); // console output also goes to <storage>/logs
const app = express();
app.disable('x-powered-by');
app.use('/api', api);
app.use('/frames', frames);
app.use('/clips', clips);
app.use(express.static(PUBLIC_DIR, { index: 'index.html' }));
app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: err.message }); });

const server = http.createServer(app);

// One WebSocket per browser carries every tile's JPEG frames (avoids the 6-connections-per-host limit
// that breaks MJPEG grids). Client -> {op:'sub', items:[{camId, profile, pb}]}; server -> binary
// [1 byte key length][key][jpeg] and JSON {type:'status', key, status, error}.
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
wss.on('connection', (ws, req) => {
  if (!isAuthed(req)) { ws.close(4401, 'Login required'); return; }
  const subs = new Map(); // key -> unsubscribe
  const send = (key, jpeg) => {
    if (ws.readyState !== 1 || ws.bufferedAmount > 3e6) return; // drop frames for slow clients
    const k = Buffer.from(key);
    ws.send(Buffer.concat([Buffer.from([k.length]), k, jpeg]), { binary: true });
  };
  const status = s => ws.readyState === 1 && ws.send(JSON.stringify({ type: 'status', ...s }));
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.op !== 'sub' || !Array.isArray(m.items)) return;
    const want = new Map();
    for (const it of m.items.slice(0, 64)) {
      if (!db.cameras.some(c => c.id === it.camId)) continue;
      const profile = ['sub', 'main', 'pb'].includes(it.profile) ? it.profile : 'sub';
      const pb = profile === 'pb' ? Number(it.pb) || 0 : 0;
      want.set(`${it.camId}|${profile}|${pb}`, { ...it, profile, pb });
    }
    for (const [k, un] of subs) if (!want.has(k)) { un(); subs.delete(k); }
    for (const [k, it] of want) if (!subs.has(k)) {
      const clientKey = it.key || k;
      subs.set(k, follow(it.camId, it.profile, it.pb, jpeg => send(clientKey, jpeg), s => status({ ...s, key: clientKey })));
    }
  });
  ws.on('close', () => { for (const un of subs.values()) un(); subs.clear(); });
});

// /live bridges one tile to the go2rtc relay (relay.js) for smooth H.264/H.265 playback.
const live = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
live.on('connection', (ws, req) => bridge(ws, new URL(req.url, 'http://x')));

// Both WebSocket endpoints share the HTTP server, so upgrades are routed by path and checked for login here.
server.on('upgrade', (req, socket, head) => {
  const { pathname } = new URL(req.url, 'http://x');
  const target = pathname === '/ws' ? wss : pathname === '/live' && relayStatus().ready ? live : null;
  if (!target) return socket.destroy();
  if (target === live && !isAuthed(req)) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
  target.handleUpgrade(req, socket, head, ws => target.emit('connection', ws, req));
});

server.on('error', err => {
  console.error(err.code === 'EADDRINUSE'
    ? `Port ${PORT} is already in use by another program. Stop it, or start this app with another port (PORT=8090).`
    : `Server error: ${err.message}`);
  process.exit(1);
});
server.listen(PORT, HOST, () => {
  console.log(`${APP_NAME} running on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}, storage in ${STORAGE_DIR}`);
  purgeGoneSites(); // data of sites deleted before deleting took it along
  startAnalyzer();
  startClips();
  startRecording();
  startRelay();
  startViewers();
  startFaces();
});
const shutdown = () => { stopRelay(); stopAll(); flushAll(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
