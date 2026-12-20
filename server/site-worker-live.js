// The site VPS connects outward to the console over TLS. No inbound camera,
// Ollama, or worker port is opened on the dedicated server.
import { WebSocket } from 'ws';
import { db } from './db.js';
import { setWorkerEventSink } from './events.js';
import { chat } from './openrouter.js';
import { analyzeNow } from './analyzer.js';
import { follow } from './stream.js';

export function workerLive({ origin, siteId, token, active }) {
  let ws = null, wanted = new Map(), requests = 0;
  const stop = () => { for (const un of wanted.values()) un(); wanted.clear(); };
  const connect = () => {
    if (!active()) { ws?.close(); return; }
    if (ws && ws.readyState < 2) return;
    const sock = ws = new WebSocket(origin.replace(/^https:/, 'wss:') + '/site-edge-live', { headers: { Authorization: 'Bearer ' + token, 'X-DFS-Site': siteId }, maxPayload: 4 * 1024 * 1024, handshakeTimeout: 10000 });
    sock.on('error', () => sock.terminate());
    sock.on('close', () => { if (ws === sock) { stop(); ws = null; } });
    sock.on('message', async raw => {
      let m; try { m = JSON.parse(raw); } catch { return; }
      if (m.type === 'request') {
        const reply = (result, error) => { if (sock.readyState === 1) sock.send(JSON.stringify({ type: 'reply', id: m.id, result, error })); };
        if (!active() || requests >= 3) return reply(null, 'Dedicated site worker is unavailable or busy');
        const p = m.payload || {}, cam = p.camId && db.cameras.find(c => c.id === p.camId && c.siteId === siteId);
        if (p.camId && !cam) return reply(null, 'Camera not found on this site');
        requests++;
        try {
          if (m.operation === 'chat') {
            if (!Array.isArray(p.messages)) throw new Error('Invalid AI request');
            const result = await chat({ siteId, camId: cam?.id, messages: p.messages, images: (p.images || []).map(x => Buffer.from(x, 'base64')), maxTokens: p.maxTokens, json: p.json, temperature: p.temperature, think: p.think });
            reply(result);
          } else if (m.operation === 'analyze' && cam) {
            const result = await analyzeNow(cam);
            reply({ ...result, failed: (result.failed || []).map(x => ({ ruleId: x.rule?.id || null, name: x.rule?.name || '', error: x.error.message })) });
          } else reply(null, 'Unsupported site operation');
        } catch (e) { reply(null, e.message); } finally { requests--; }
        return;
      }
      if (m.type !== 'subscribe' || !Array.isArray(m.keys) || !active()) return;
      const keys = new Set(m.keys.filter(k => {
        if (typeof k !== 'string') return false;
        const [id, p, extra] = k.split(':');
        return !extra && ['sub', 'main', 'ai'].includes(p) && db.cameras.some(c => c.id === id && c.siteId === siteId && c.enabled !== false);
      }).slice(0, db.cameras.length * 3));
      for (const [key, un] of wanted) if (!keys.has(key)) { un(); wanted.delete(key); }
      for (const key of keys) if (!wanted.has(key)) {
        const [id, profile] = key.split(':'), b = Buffer.from(key);
        wanted.set(key, follow(id, profile, jpeg => {
          if (sock.readyState !== 1 || sock.bufferedAmount > 2e6 || jpeg.length > 1900000 || !active()) return;
          sock.send(Buffer.concat([Buffer.from([b.length]), b, jpeg]), { binary: true });
        }, s => { if (sock.readyState === 1) sock.send(JSON.stringify({ type: 'status', key, status: s.status, error: s.error })); }));
      }
    });
  };
  setWorkerEventSink((type, data) => {
    if (!active() || ws?.readyState !== 1 || ws.bufferedAmount > 2e6 || !['motion', 'people', 'track', 'observation'].includes(type)) return;
    const msg = JSON.stringify({ type: 'event', event: type, data: type === 'observation' ? { ...data, frame: '' } : data });
    if (msg.length < 1000000) ws.send(msg);
  });
  setInterval(connect, 3000).unref(); connect();
}
