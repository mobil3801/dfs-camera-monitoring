// Server-Sent Events bus to the browser, plus outbound alert notifications (webhook, Telegram). Everything the AI
// finds is made once on the server and sent from here to every connected browser; browsers only listen.
import { db, observations, siteSettings } from './db.js';
import { sevRank, BUILD, VERSION } from './config.js';
import { fmtFull } from '../public/js/time.js';
import { alertButtons, noteSent } from './telegram.js';

// One entry per open event stream: { res, live }. live() (auth.js authOf) says who the stream belongs to now, or null
// once their session ended.
const clients = new Set();
// Who gets which event: a permission (any one of them), and the camera or site the record belongs to must be in
// the user's scope. An event type that is not listed here goes to nobody. config (null): every signed-in user; it
// only says that something was set up differently ({ siteId, what, by }: api.js), and the page then asks for what
// it may see.
const EVENT_PERMS = {
  config: null, alert: ['alerts.view'], 'alert-update': ['alerts.view', 'recordings.view'], 'alert-test': ['notifications.configure'], rule: ['ai.view'],
  face: ['watchlist.view'], track: ['live.view'], people: ['live.view'], observation: ['events.view', 'live.view'], motion: ['events.view', 'live.view'], plate: ['events.view'],
  // A site server's state changed (servers.js: its install's steps, its health): Admin Panel → Site servers.
  server: ['servers.view']
};

export function sseHandler(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  // hello: the code this server runs, the same answer as /api/version. A new version starts with a restart, which
  // ends every stream; each browser connects again and gets this, and a page that was loaded with other code loads
  // the new one (public/js/update.js).
  res.write(`retry: 3000\n\nevent: hello\ndata: ${JSON.stringify({ build: BUILD, version: VERSION })}\n\n`);
  const client = { res, live: req.auth.live };
  clients.add(client);
  // The newest AI result of each camera, so a browser that opens (or reconnects) later shows the same marks and
  // counts as the ones already open, without waiting for the camera's next look and without a new AI call.
  const a = req.auth, seen = new Set(), since = Date.now() - REPLAY_MS;
  for (const o of observations.items) {
    if (o.t < since) break; // newest first
    if (seen.has(o.camId)) continue;
    seen.add(o.camId);
    if (mayGet(a, 'observation', o)) res.write(frame('observation', o));
  }
  for (const o of farObs.values()) if (o.t >= since && mayGet(a, 'observation', o)) res.write(frame('observation', o)); // the same of the sites on their own servers
  // ... and the cameras that are in a motion event or being looked at right now (motionState): the others are idle.
  for (const m of camStates.values()) if (mayGet(a, 'motion', m)) res.write(frame('motion', m));
  // The ping is an event the page can see: a page that gets none for a while knows its stream is dead (a phone back
  // from sleep, a changed network) and connects again (app.js startEvents). It also notices a session that ended:
  // the stream closes, and the page's next request shows the sign-in.
  const ping = setInterval(() => (client.live() ? res.write('event: ping\ndata: {}\n\n') : res.end()), 25000);
  req.on('close', () => { clearInterval(ping); clients.delete(client); });
}

// How many browsers (tabs, devices) are listening now. They only receive: none of them starts or stops any AI work.
export const clientCount = () => clients.size;
const REPLAY_MS = 600e3; // a camera's newest observation is sent to a browser that connects while it is this recent
const frame = (type, data) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
// May this user (a: auth.js) get this event?
function mayGet(a, type, data) {
  const perms = EVENT_PERMS[type];
  if (perms === null) return true;
  // A person's record (face) names the camera that saw them last; a site's own record (a rule, a test alert) has only its site.
  const camId = data.camId ?? data.lastCamId;
  return a.can(...perms) && (camId ? a.scope.rec({ camId, siteId: data.siteId ?? db.cameras.find(x => x.id === camId)?.siteId }) : a.scope.site(data.siteId));
}

// One result, made once on the server, to every browser that may see it: all of them get the same record.
export function broadcast(type, data) {
  if (EVENT_PERMS[type] === undefined) return;
  const msg = frame(type, data);
  for (const c of clients) {
    const a = c.live();
    if (!a) { c.res.end(); continue; }
    if (!mayGet(a, type, data)) continue;
    // A browser that no longer reads its stream (a frozen tab, a dead link the proxy still holds): its events would
    // pile up in memory without end. It is cut off, and connects again when it is back (app.js checkStream).
    if (c.res.writableLength > STALLED_BYTES) { c.res.destroy(); continue; }
    c.res.write(msg);
  }
}
const STALLED_BYTES = 4e6;

// An event a site server told this console (forward.js listens to each one's stream; README "Site servers"): sent on
// to the console's browsers like one of its own. data carries its siteId. What a browser that connects later is
// told is kept for these too: each camera's newest observation (farObs) and its state (camStates below). A site
// server's stream starts with the same replay, so an observation heard before is not told twice.
const farObs = new Map(); // camId -> the newest observation of a camera on a site server
export function relayed(type, data) {
  if (type === 'observation') { if (farObs.get(data.camId)?.t >= data.t) return; farObs.set(data.camId, data); }
  if (type === 'motion') { if (data.on || data.busy) camStates.set(data.camId, data); else camStates.delete(data.camId); }
  broadcast(type, data);
}
// The stream of a site's server ended: its cameras are in no known state until it is heard again.
export function forgetRelayed(siteId) {
  if (!siteId) return;
  for (const [camId, m] of camStates) if (m.siteId === siteId) { camStates.delete(camId); broadcast('motion', { camId, siteId, on: false, t: m.t, busy: false }); }
}

// A camera's state, as its AI worker has it (analyzer.js), told to the browsers when it changes:
// { camId, on, t, busy }. on: in a motion event since t, else idle since t (0: it had no event yet). busy: a look
// at it is in flight; a camera can be in an event with none (it waits for its interval), and idle with one (the
// still look). The live tiles show it (video.js aiTag). The cameras that are in an event or being looked at are
// kept here, so a browser that connects later is told too: every other camera is idle, with no look in flight.
const camStates = new Map(); // camId -> its newest 'motion' record
export function motionState(camId, on, t, busy) {
  const was = camStates.get(camId);
  if (was ? was.on === on && was.t === t && was.busy === busy : !on && !busy) return; // nothing new to tell
  const m = { camId, on, t, busy };
  if (on || busy) camStates.set(camId, m); else camStates.delete(camId);
  broadcast('motion', m);
}

// Fan an alert out to the external channels of its site's notification settings. Never throws.
// only: the channels a rule's text asked for ({ telegram, webhook }); they are used whatever the minimum severity.
// A check (alert.check: analyzer.js checkDue) is "[CHECK]" and reaches Telegram without a ring. A stored alert's
// Telegram message has the buttons to mark it (telegram.js alertButtons), and its clip follows (telegram.js sendClip).
// Resolves to what was tried: [{ channel: 'webhook' | 'telegram', ok, error }] (the test alert shows it).
export async function notifyAlert(alert, cam, site, jpeg, only = null) {
  const n = siteSettings(alert.siteId).notifications;
  const text = `[${alert.check ? 'CHECK' : alert.severity.toUpperCase()}] ${alert.title}\n${site?.name || ''} · ${cam?.name || ''}\n${fmtFull(alert.time)}\n${alert.summary || ''}`;
  const stored = db.alerts.includes(alert), extra = { ...(alert.check && { disable_notification: true }), ...(stored && { reply_markup: alertButtons(alert) }) };
  // The message Telegram stored is kept on the alert (telegram.js noteSent): its buttons and clip go with it.
  const kept = r => { if (r.ok && stored) r.clone().json().then(j => noteSent(alert, n.telegramChatId, j), () => {}); return r; };
  return sendNotice(alert.siteId, { text, jpeg, severity: only ? null : alert.severity, only, extra, kept, type: 'alert', body: { alert, camera: cam && { id: cam.id, name: cam.name }, site: site && { id: site.id, name: site.name } } });
}
// One message to a site's notification channels (Settings → Notifications): its webhook (JSON: type, text and what
// body adds) and its Telegram chat (text, with the picture when there is one: extra, Telegram's message options; kept
// gets Telegram's answer). severity: nothing is sent under the channels' minimum severity (null: sent anyway). only:
// these channels alone ({ webhook, telegram }). The alerts' notices (notifyAlert) and the camera health service's
// (camera-health.js) go this way. Returns each channel's outcome: [{ channel, ok, error }].
export async function sendNotice(siteId, { text, jpeg = null, severity = null, only = null, extra = {}, kept = r => r, type, body = {} }) {
  const n = siteSettings(siteId).notifications;
  if (severity && sevRank(severity) < sevRank(n.minSeverity)) return [];
  const jobs = [], channels = [];
  const send = (channel, job) => { channels.push(channel); jobs.push(job); };
  if (n.webhookUrl && (!only || only.webhook)) send('webhook', fetch(n.webhookUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10000),
    body: JSON.stringify({ type, text, ...body })
  }));
  if (n.telegramToken && n.telegramChatId && (!only || only.telegram)) {
    const base = `https://api.telegram.org/bot${n.telegramToken}`;
    if (jpeg) {
      const fd = new FormData();
      fd.append('chat_id', n.telegramChatId); fd.append('caption', text.slice(0, 1000));
      for (const [k, v] of Object.entries(extra)) fd.append(k, typeof v === 'string' ? v : JSON.stringify(v));
      fd.append('photo', new Blob([jpeg], { type: 'image/jpeg' }), 'alert.jpg');
      send('telegram', fetch(`${base}/sendPhoto`, { method: 'POST', body: fd, signal: AbortSignal.timeout(15000) }).then(kept));
    } else {
      send('telegram', fetch(`${base}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: n.telegramChatId, text, ...extra }), signal: AbortSignal.timeout(15000) }).then(kept));
    }
  }
  const results = (await Promise.allSettled(jobs)).map((r, i) => ({ channel: channels[i], ok: r.status === 'fulfilled' && r.value.ok, error: r.status === 'rejected' ? r.reason?.message || 'failed' : r.value.ok ? '' : `HTTP ${r.value.status}` }));
  results.filter(r => !r.ok).forEach(r => console.warn('[notify] delivery failed:', r.channel, r.error));
  return results;
}
