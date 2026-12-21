// Entry point: HTTP API + static UI + WebSocket video multiplexer + AI analyzer + face recognition + alert clips + POS feed.
import './instance.js'; // first: refuses to start a second copy on the same data folder
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import express from 'express';
import { WebSocketServer } from 'ws';
import { PORT, HOST, APP_NAME, STORAGE_DIR, SITE_SERVER, TLS_FILES } from './config.js';
import { db, faceDb, flushAll, remoteCams } from './db.js';
import { api, frames, clips } from './api.js';
import { web } from './web.js';
import { authOf } from './auth.js';
import { announceSetup } from './accounts.js';
import { follow, stopAll } from './stream.js';
import { startRunner } from './runner.js';
import { startAnalyzer } from './analyzer.js';
import { startRelay, stopRelay, bridge, relayStatus } from './relay.js';
import { startFaces } from './faces.js';
import { purgeGoneSites } from './purge.js';
import { startLogging, strayFolders } from './storage.js';
import { startClips } from './clips.js';
import { startAlerts } from './alerts.js';
import { startTelegram } from './telegram.js';
import { startMetrics, gauge } from './metrics.js';
import { startCameraHealth } from './camera-health.js';
import { startPos } from './pos.js';
import { startServers } from './servers.js';
import { forward, remoteFrames, remoteLive, startForwarding } from './forward.js';
import { startMoves } from './site-move.js';

startLogging(); // console output also goes to <storage>/logs
startRunner(); // the helper process that starts the one-off ffmpegs, while this process is still small (runner.js)
const app = express();
app.disable('x-powered-by');
// For every answer: a browser never guesses a file's type, the console is not shown inside another site's page, and
// other sites are not told which page a link came from.
app.use((req, res, next) => { res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'same-origin' }); next(); });
app.use(forward); // what belongs to a site that runs on its own server is answered by that server (forward.js)
app.use('/api', api);
app.use('/frames', frames);
app.use('/clips', clips);
if (!SITE_SERVER) app.use(web); // the console's own files, each under the running build's address (web.js); a site server has no pages
// A request the client got wrong (malformed or oversized JSON: the body parser sets 400 or 413) is answered as such;
// only a fault of the server is logged and answered 500.
app.use((err, req, res, next) => { const code = err.status >= 400 && err.status < 500 ? err.status : 500; if (code === 500) console.error(err); res.status(code).json({ error: err.message }); });

// A site server answers https with the certificate its install made (config.js TLS_FILES); the console's server
// stands behind Caddy, which does that for it.
const server = TLS_FILES ? https.createServer({ cert: fs.readFileSync(TLS_FILES.cert), key: fs.readFileSync(TLS_FILES.key) }, app) : http.createServer(app);

// One WebSocket per browser carries every tile's JPEG frames (avoids the 6-connections-per-host limit
// that breaks MJPEG grids). Client -> {op:'sub', items:[{camId, profile}]}; server -> binary
// [1 byte key length][key][jpeg] and JSON {type:'status', key, status, error}.
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
wss.on('connection', (ws, req) => {
  // A frame the socket cannot read (too large, not masked: anyone can send one, signed in or not) is an 'error' on
  // it; with nobody listening that would end the whole server.
  ws.on('error', () => ws.terminate());
  // Live video is for signed-in users with live.view, each for the cameras in their scope (auth.js). The check is
  // repeated while the socket is open, so a session that ended or lost the permission stops getting frames.
  const auth = authOf(req), allowed = () => { const a = auth?.live(); return a?.can('live.view') ? a : null; };
  if (!allowed()) { ws.close(4401, 'Login required'); return; }
  const subs = new Map(); // key -> unsubscribe
  const far = remoteFrames(ws); // the tiles of cameras on site servers come from there (forward.js)
  const watch = setInterval(() => { const a = allowed(); if (!a) return ws.close(4401, 'Login required'); for (const [k, un] of subs) if (!a.scope.cam(k.split('|')[0])) { un(); subs.delete(k); } far.check(a); }, 15000);
  const send = (key, jpeg) => {
    if (ws.readyState !== 1 || ws.bufferedAmount > 3e6) return; // drop frames for slow clients
    const k = Buffer.from(key);
    ws.send(Buffer.concat([Buffer.from([k.length]), k, jpeg]), { binary: true });
  };
  const status = s => ws.readyState === 1 && ws.send(JSON.stringify({ type: 'status', ...s }));
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    const a = allowed();
    if (!a || m?.op !== 'sub' || !Array.isArray(m.items)) return; // anything else a client sends is ignored, never an error
    const want = new Map(), farWant = [];
    for (const it of m.items.slice(0, 64)) {
      if (!it || typeof it !== 'object' || !a.scope.cam(it.camId)) continue;
      // key: the client's own name for the tile. It goes back in front of every frame behind one length byte
      // (send above), so only a short string is taken.
      const tile = { camId: it.camId, profile: it.profile === 'main' ? 'main' : 'sub', key: typeof it.key === 'string' ? it.key.slice(0, 80) : '' };
      if (remoteCams.has(it.camId)) farWant.push(tile);
      else if (db.cameras.some(c => c.id === it.camId)) want.set(`${tile.camId}|${tile.profile}`, tile);
    }
    far.sub(a, farWant);
    for (const [k, un] of subs) if (!want.has(k)) { un(); subs.delete(k); }
    for (const [k, it] of want) if (!subs.has(k)) {
      const clientKey = it.key || k;
      subs.set(k, follow(it.camId, it.profile, jpeg => send(clientKey, jpeg), s => status({ ...s, key: clientKey })));
    }
  });
  ws.on('close', () => { clearInterval(watch); for (const un of subs.values()) un(); subs.clear(); far.close(); });
});

// /live bridges one tile to the go2rtc relay (relay.js) for smooth H.264/H.265 playback.
const live = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
live.on('connection', (ws, req) => {
  ws.on('error', () => ws.terminate()); // as above (relay.js bridge listens too, once the tile is checked)
  const watch = setInterval(() => { if (!liveAllowed(req)) ws.close(4401, 'Login required'); }, 15000);
  ws.on('close', () => clearInterval(watch));
  const url = new URL(req.url, 'http://x');
  if (remoteCams.has(url.searchParams.get('cam'))) remoteLive(ws, req, authOf(req)); // a camera on a site server: that server's relay (forward.js)
  else bridge(ws, url);
});
// May this request watch the camera its address names (/live?cam=)?
const liveAllowed = req => { const a = authOf(req); return !!a?.can('live.view') && a.scope.cam(new URL(req.url, 'http://x').searchParams.get('cam')); };

// Open video sockets, for the System tab (metrics.js): JPEG frame sockets (one per browser tab) and relay tiles.
gauge('jpegSockets', () => wss.clients.size); gauge('relayTiles', () => live.clients.size);

// Both WebSocket endpoints share the HTTP server, so upgrades are routed by path and checked for login here.
server.on('upgrade', (req, socket, head) => {
  const { pathname, searchParams } = new URL(req.url, 'http://x');
  // A camera on a site server is played through that server's relay, whatever this console's own relay does.
  const target = pathname === '/ws' ? wss : pathname === '/live' && (remoteCams.has(searchParams.get('cam')) || relayStatus().ready) ? live : null;
  if (!target) return socket.destroy();
  if (target === live && !liveAllowed(req)) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
  target.handleUpgrade(req, socket, head, ws => target.emit('connection', ws, req));
});

server.on('error', err => {
  console.error(err.code === 'EADDRINUSE'
    ? `Port ${PORT} is already in use by another program. Stop it, or start this app with another port (PORT=8090).`
    : `Server error: ${err.message}`);
  process.exit(1);
});
server.listen(PORT, HOST, () => {
  console.log(`${APP_NAME} running on ${TLS_FILES ? 'https' : 'http'}://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}, storage in ${STORAGE_DIR}${SITE_SERVER ? ' (a site server: it answers its console only)' : ''}`);
  // What the storage holds, site by site: after an update or a move the log shows that the right data is in place.
  const of = (list, site) => list.filter(x => x.siteId === site.id).length;
  console.log(`[data] ${db.sites.map(s => `${s.name}: ${of(db.cameras, s)} cameras, ${of(db.rules, s)} rules, ${of(db.alerts, s)} alerts, ${of(faceDb.people, s)} enrolled people`).join('; ')}. User accounts: ${db.users.length}.`);
  if (!SITE_SERVER) announceSetup(); // says how the first administrator account is made, while there is none (a site server has no accounts)
  // Data of sites deleted before deleting took it along. Not beside a database that is new (no account) while people
  // are on file: db.json was lost or could not be read, its sites have new ids, and every record of the old ones
  // would go, which a restored db.json still needs. (A site's folder that names no site of this database is never
  // removed at a start: purge.js; storage.js says so in the log.)
  if (SITE_SERVER || db.users.length || !faceDb.people.length) purgeGoneSites(); // a site server never has accounts
  else console.warn('[data] The database is new but older data is on file: nothing of other sites was removed. Restore db.json, or delete the old data by hand.');
  const strays = strayFolders(db.sites.map(s => s.id));
  if (strays.length) console.warn(`[data] ${strays.length} folder${strays.length === 1 ? '' : 's'} in the storage folder's sites/ belong${strays.length === 1 ? 's' : ''} to no site of this database (${strays.slice(0, 5).join(', ')}): left as ${strays.length === 1 ? 'it is' : 'they are'}. Restore the database they came with, or delete them by hand.`);
  startMoves(); // before the cameras start: a site in the switch to its own server is read by neither until that is settled (site-move.js)
  startAlerts(); // first: the sweeps of the next two then take the files of the alerts that went
  startAnalyzer();
  startClips();
  startRelay();
  startFaces();
  startTelegram(); // reads the presses of the alert buttons on Telegram
  startMetrics();
  startCameraHealth();
  startPos();
  if (!SITE_SERVER) { startServers(); startForwarding(); } // the console's site servers: their health, and what they tell (README "Site servers")
});
// The camera streams end first, so that the recorders hear that their sessions are over (stream.js endProcess).
const shutdown = async () => { stopRelay(); await stopAll(); flushAll(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
