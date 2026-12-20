// One outbound WebSocket per dedicated site VPS. The controller only requests
// JPEG streams while users watch them, rather than uploading every camera 24/7.
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { broadcast, motionState } from './events.js';
import { db } from './db.js';
import { edgeEntry, edgeAssigned, tokenMatches } from './site-servers.js';

const peers = new Map(), subscriptions = new Map(), latest = new Map(), pending = new Map();
export function edgeRequest(siteId, operation, payload) {
  const ws = peers.get(siteId);
  if (!edgeAssigned(siteId) || ws?.readyState !== 1) return Promise.reject(new Error('Dedicated VPS not connected'));
  if ([...pending.values()].filter(p => p.siteId === siteId).length >= 8) return Promise.reject(new Error('Dedicated VPS is busy'));
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('Dedicated VPS request timed out')); }, 120000);
    pending.set(id, { siteId, ws, resolve, reject, timer });
    ws.send(JSON.stringify({ type: 'request', id, operation, payload }), e => { if (e) { clearTimeout(timer); pending.delete(id); reject(e); } });
  });
}
const keyOf = (id, profile) => id + ':' + profile;
const siteOf = id => db.cameras.find(c => c.id === id)?.siteId;
const allowed = (site, key) => {
  const [id, profile, extra] = key.split(':');
  return !extra && ['main', 'sub', 'ai'].includes(profile) && siteOf(id) === site;
};
function sendWant(site) {
  const ws = peers.get(site);
  if (ws?.readyState !== 1) return;
  ws.send(JSON.stringify({ type: 'subscribe', keys: [...subscriptions.keys()].filter(k => allowed(site, k)) }));
}
export function edgeLiveUpgrade(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url, 'http://x').pathname !== '/site-edge-live') return;
    const site = String(req.headers['x-dfs-site'] || ''), token = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '')?.[1];
    if (!edgeAssigned(site) || !tokenMatches(edgeEntry(site), token)) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
    wss.handleUpgrade(req, socket, head, ws => {
      peers.get(site)?.close(4001, 'New worker connection'); peers.set(site, ws);
      ws.on('error', () => ws.terminate());
      const watch = setInterval(() => {
        if (!edgeAssigned(site) || !tokenMatches(edgeEntry(site), token)) ws.close(4401, 'Assignment revoked');
        else if (ws.readyState === 1) ws.ping();
      }, 15000);
      ws.on('close', () => {
        clearInterval(watch);
        if (peers.get(site) !== ws) return;
        peers.delete(site);
        for (const [id, p] of pending) if (p.ws === ws) { clearTimeout(p.timer); p.reject(new Error('Dedicated VPS disconnected')); pending.delete(id); }
        for (const [k, set] of subscriptions) if (allowed(site, k)) {
          latest.delete(k);
          for (const s of set) s.status?.({ key: k, status: 'error', error: 'Site VPS disconnected' });
        }
      });
      ws.on('message', (raw, binary) => {
        if (!edgeAssigned(site) || !tokenMatches(edgeEntry(site), token)) return;
        if (binary) {
          const n = raw[0], key = raw.subarray(1, n + 1).toString(), jpeg = raw.subarray(n + 1);
          if (!allowed(site, key) || !subscriptions.has(key) || jpeg.length < 4 || jpeg[0] !== 255 || jpeg[1] !== 216) return;
          latest.set(key, { jpeg, t: Date.now() });
          for (const s of subscriptions.get(key)) s.frame?.(jpeg);
        } else {
          let m; try { m = JSON.parse(raw); } catch { return; }
          if (m.type === 'reply') {
            const p = pending.get(m.id); if (!p || p.ws !== ws || p.siteId !== site) return;
            clearTimeout(p.timer); pending.delete(m.id); if (m.error) p.reject(new Error(String(m.error).slice(0, 500))); else p.resolve(m.result);
            return;
          }
          if (m.type === 'event' && ['motion', 'people', 'track', 'observation'].includes(m.event) && m.data && siteOf(m.data.camId) === site) {
            if (m.event === 'motion') motionState(m.data.camId, !!m.data.on, +m.data.t || 0, !!m.data.busy);
            else broadcast(m.event, { ...m.data, siteId: site });
            return;
          }
          if (m.type !== 'status' || typeof m.key !== 'string' || !allowed(site, m.key) || !subscriptions.has(m.key)) return;
          const status = { key: m.key, status: String(m.status || '').slice(0, 30), error: String(m.error || '').slice(0, 500) };
          for (const s of subscriptions.get(m.key)) s.status?.(status);
        }
      });
      sendWant(site);
    });
  });
}
export function edgeFollow(id, profile, frame, status) {
  const site = siteOf(id), key = keyOf(id, profile), s = { frame, status };
  if (!subscriptions.has(key)) subscriptions.set(key, new Set());
  subscriptions.get(key).add(s);
  status?.({ key, status: 'starting', error: peers.has(site) ? '' : 'Waiting for site VPS connection' });
  sendWant(site);
  return () => {
    const set = subscriptions.get(key); set?.delete(s);
    if (!set?.size) { subscriptions.delete(key); latest.delete(key); }
    sendWant(site);
  };
}
export const edgeCameraStatus = id => {
  for (const profile of ['main', 'sub', 'ai']) {
    const v = latest.get(keyOf(id, profile));
    if (v && Date.now() - v.t < 10000) return { status: 'live', lastFrameAt: v.t };
  }
  return peers.has(siteOf(id)) ? { status: 'idle' } : { status: 'error', error: 'Dedicated site VPS disconnected' };
};
export function edgeSnapshot(id, profile, maxAgeMs) {
  const key = keyOf(id, profile), saved = latest.get(key);
  if (saved && Date.now() - saved.t < maxAgeMs) return Promise.resolve(saved.jpeg);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { un(); reject(new Error('No frame from dedicated site VPS')); }, 18000);
    const un = edgeFollow(id, profile, jpeg => { clearTimeout(timer); un(); resolve(jpeg); });
  });
}
