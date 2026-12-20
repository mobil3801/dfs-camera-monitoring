// One console for every site (README "Site servers"): what a signed-in user asks about a site that runs on its own
// server is sent on to that server, and its answer comes back as if this console had given it. This is the only
// place that does: the API calls and stored pictures and clips (forward, mounted in index.js ahead of the console's
// own routes), the video sockets (remoteFrames, remoteLive), the events the site server tells (startForwarding) and
// the cameras of those sites in what a page starts with (withRemoteSites).
//
// Who asks is decided here, by the console's own sign-in check; the site server is told with the console's signed
// word (hub.js) and checks the user's permissions and camera scope itself, with the same code as this console. A
// request never carries the user's cookie on, and an answer never sets one.
import { WebSocket } from 'ws';
import { db } from './db.js';
import { SITE_SERVER } from './config.js';
import { requireAuth, sameOrigin, clientOf, bad } from './auth.js';
import { whoOf, SYSTEM } from './hub.js';
import { request, socketTo, ask, serverOfSite, serverOfCam, reachable } from './servers.js';
import { relayed, forgetRelayed } from './events.js';

// What stays with the console whatever site is selected: sign-in and accounts, the Admin Panel, the sites and
// servers themselves, the page's own start and event stream (which this module adds the site servers' part to).
const CONSOLE_ONLY = /^\/api\/(admin|me|auth|session|login|logout|setup|version|events|bootstrap|client-report|sites|pos|hub)(\/|$)/;
// The storage folder of a site server is set by its install: it is shown, not moved from here.
const NOT_REMOTE = /^\/api\/storage\/(browse|check|move)$/;
const CAM_PATH = /^\/(?:api\/cameras|frames|clips)\/([^/?]+)/;

// The site server a request belongs to, or undefined: by the site it names (?siteId=, which every call of the pages
// carries: core.js), else by a camera of such a site in its address.
function targetOf(req) {
  const url = new URL(req.originalUrl, 'http://x'), p = url.pathname;
  if (!/^\/(api|frames|clips)\//.test(p) || CONSOLE_ONLY.test(p)) return undefined;
  const cam = CAM_PATH.exec(p);
  return serverOfSite(url.searchParams.get('siteId') || '') || (cam ? serverOfCam(decodeURIComponent(cam[1])) : undefined);
}
// A browser's request headers that mean something to the site server. Never its cookie.
const SENT = ['content-type', 'content-length', 'accept', 'range', 'if-none-match', 'if-modified-since', 'if-range', 'x-client', 'user-agent'];
// A site server's answer headers that are not this console's to repeat.
const NOT_BACK = new Set(['set-cookie', 'connection', 'keep-alive', 'transfer-encoding', 'x-frame-options', 'x-content-type-options', 'referrer-policy']);
const down = s => `${s.name}, the server this site runs on, cannot be reached from the console right now. Its own detection and alerts go on if it is running; Admin Panel → Site servers shows its state.`;

export function forward(req, res, next) {
  if (SITE_SERVER) return next();
  let s; try { s = targetOf(req); } catch { return next(); }
  if (!s) return next();
  sameOrigin(req, res, () => requireAuth(req, res, () => {
    const url = new URL(req.originalUrl, 'http://x');
    if (NOT_REMOTE.test(url.pathname) && req.method !== 'GET') return bad(res, 'This site runs on its own server, where its storage folder was set when the server was installed. It cannot be moved from here.', 409);
    let up;
    try { up = request(s, req.method, url.pathname + url.search, whoOf(req.auth, clientOf(req)), Object.fromEntries(SENT.filter(h => req.headers[h] !== undefined).map(h => [h, req.headers[h]]))); }
    catch (e) { return bad(res, e.message, 502); }
    up.setTimeout(180e3, () => up.destroy(new Error('no answer in time')));
    up.on('error', () => { if (res.headersSent) res.destroy(); else bad(res, down(s), 502); });
    up.on('response', r => {
      res.writeHead(r.statusCode, Object.fromEntries(Object.entries(r.headers).filter(([k]) => !NOT_BACK.has(k))));
      r.pipe(res);
    });
    res.on('close', () => up.destroy());
    req.pipe(up);
  }));
}

// What a page starts with (api.js /bootstrap: b, made for this console's own sites), with the part of the sites on
// their own servers: their cameras and recorders, and, when the selected site is one of them, its rules, settings
// and AI state. Each site server answers for the same user, so everyone gets what they may see there and no more.
// A site server that does not answer leaves its part out: its site is in the list with no cameras.
export async function withRemoteSites(req, b) {
  const who = whoOf(req.auth, clientOf(req));
  b.sites = b.sites.map(x => ({ ...x })); // copies: what is added below is for the page, not for the database
  await Promise.all(b.sites.map(async site => {
    const s = serverOfSite(site.id);
    if (!s) return;
    Object.assign(site, { server: { id: s.id, name: s.name, address: s.address || s.host, reachable: reachable(s) } });
    if (!reachable(s)) return;
    try {
      const r = await ask(s, 'GET', `/api/bootstrap?siteId=${encodeURIComponent(site.id)}`, undefined, { who, timeoutMs: 6000 });
      b.cameras.push(...r.cameras.filter(c => c.siteId === site.id));
      b.recorders.push(...r.recorders.filter(x => x.siteId === site.id));
      if (b.siteId === site.id) Object.assign(b, { rules: r.rules, settings: r.settings, ai: r.ai, counts: r.counts, relay: r.relay });
    } catch { site.server.reachable = false; }
  }));
  return b;
}

// ---------- video ----------
// The JPEG tiles of cameras on site servers, for one browser socket (index.js /ws): one socket to each site server
// that has some of them, which sends its frames in the same form as this console does, so they are passed on as
// they are. sub(a, items): the tiles wanted now ([{ camId, profile, key }], the user's scope already checked);
// check(a): again every 15 s, with who the user is now, which also opens a socket anew that a site server closed.
export function remoteFrames(ws) {
  const ups = new Map(); // server id -> { sock, msg }
  let last = [];
  const sub = (a, items) => {
    last = items;
    const by = new Map();
    for (const it of items) { const s = serverOfCam(it.camId); if (s) by.set(s, [...(by.get(s) || []), it]); }
    for (const [id, u] of ups) if (![...by.keys()].some(s => s.id === id)) { ups.delete(id); u.sock.terminate(); }
    for (const [s, list] of by) {
      const msg = JSON.stringify({ op: 'sub', items: list });
      let u = ups.get(s.id);
      if (u) { if (u.msg !== msg) { u.msg = msg; if (u.sock.readyState === 1) u.sock.send(msg); } continue; }
      try { u = { msg, sock: new WebSocket(...socketTo(s, '/ws', whoOf(a))) }; } catch { continue; }
      ups.set(s.id, u);
      u.sock.on('open', () => u.sock.send(u.msg));
      u.sock.on('message', (data, binary) => { if (ws.readyState === 1 && ws.bufferedAmount < 3e6) ws.send(data, { binary }); });
      u.sock.on('error', () => { /* 'close' follows */ });
      u.sock.on('close', () => {
        if (ups.get(s.id) !== u) return;
        ups.delete(s.id);
        if (ws.readyState === 1) for (const it of list) ws.send(JSON.stringify({ type: 'status', key: it.key || `${it.camId}|${it.profile}`, status: 'error', error: down(s) }));
      });
    }
  };
  return { sub, check: a => sub(a, last.filter(it => a.scope.cam(it.camId))), close: () => { last = []; for (const u of ups.values()) u.sock.terminate(); ups.clear(); } };
}
// One smooth tile of a camera on a site server (index.js /live): the browser's socket joined to the site server's.
export function remoteLive(client, req, a) {
  const url = new URL(req.url, 'http://x'), s = serverOfCam(url.searchParams.get('cam'));
  let up; try { up = new WebSocket(...socketTo(s, '/live' + url.search, whoOf(a))); } catch { return client.close(4404, 'Relay not running'); }
  const pending = [];
  up.on('open', () => { for (const m of pending.splice(0)) up.send(m.data, { binary: m.binary }); });
  up.on('message', (data, binary) => {
    if (client.readyState !== 1) return;
    if (binary && client.bufferedAmount > 8e6) return client.close(4408, 'Connection too slow'); // a gap would corrupt the video (relay.js bridge)
    client.send(data, { binary });
  });
  client.on('message', (data, binary) => { if (up.readyState === 1) up.send(data, { binary }); else pending.push({ data, binary }); });
  const end = () => { up.terminate(); if (client.readyState <= 1) client.close(); };
  up.on('close', end); up.on('error', end);
  client.on('close', end); client.on('error', end);
}

// ---------- events ----------
// The console listens to the event stream of every site server as itself and tells its own browsers what it hears
// (events.js relayed), each event under its site, so every browser gets a site server's alerts, AI results and
// changes the same way as this console's own, and only what its user may see.
const streams = new Map(); // server id -> the open request
function listen(s) {
  let buf = '', req;
  const closed = () => { if (streams.get(s.id) === req) { streams.delete(s.id); forgetRelayed(s.siteId); } };
  try { req = request(s, 'GET', '/api/events', SYSTEM, { accept: 'text/event-stream' }); } catch { return; }
  streams.set(s.id, req);
  req.setTimeout(70e3, () => req.destroy()); // a ping comes every 25 s (events.js)
  req.on('error', closed); req.on('close', closed);
  req.on('response', res => {
    if (res.statusCode !== 200) { res.resume(); req.destroy(); return closed(); }
    res.setEncoding('utf8');
    res.on('data', d => {
      buf += d;
      for (let i; (i = buf.indexOf('\n\n')) >= 0;) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const type = /^event: (.+)$/m.exec(block)?.[1], data = /^data: (.+)$/m.exec(block)?.[1];
        if (!type || !data || type === 'hello' || type === 'ping') continue;
        try { relayed(type, { ...JSON.parse(data), siteId: s.siteId }); } catch { /* not an event */ }
      }
      if (buf.length > 4e6) req.destroy(); // not an event stream
    });
    res.on('close', closed);
  });
  req.end();
}
export function startForwarding() {
  if (SITE_SERVER) return;
  setInterval(() => {
    for (const s of db.servers) if (s.siteId && reachable(s) && !streams.has(s.id) && serverOfSite(s.siteId) === s) listen(s);
    for (const [id, req] of streams) if (!db.servers.some(s => s.id === id && s.siteId)) req.destroy();
  }, 5000).unref();
}
