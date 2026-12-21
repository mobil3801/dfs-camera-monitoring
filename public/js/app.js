// App shell: sidebar, top bar, router, live events (SSE), Ask AI drawer, notifications. Staying on the server's
// version is update.js. The screens before the
// console (sign in, first setup) are auth.js.
import { $, $$, esc, ic, S, TAB, api, writing, reload, pickedSite, report, debounce, onAct, onForm, onChange, modal, closeModal, confirmBox, overlayOpen, toast, popover, siteOf, camOf, camsOfSite, frameUrl, alertItem, sevPill, pref, camOptions, can, canPage, fileStamp, fmtWD, fmtHMZ, ZONE_NAME, saveFile, aiOff } from './core.js';
import { showAuth, hasAuthLink } from './auth.js';
import { BUILD, watchUpdates, serverBuild, onWake, restoreScroll } from './update.js';
import { sync, noteObservation, noteTrack, notePeople, noteMotion } from './video.js';
import dashboard from './pages/dashboard.js';
import live from './pages/live.js';
import playback from './pages/playback.js';
import alerts from './pages/alerts.js';
import search from './pages/search.js';
import cases from './pages/cases.js';
import watchlist from './pages/watchlist.js';
import faces from './pages/faces.js';
import vehicles from './pages/vehicles.js';
import analytics from './pages/analytics.js';
import reports from './pages/reports.js';
import rules from './pages/rules.js';
import devices from './pages/devices.js';
import settings from './pages/settings.js';
import admin from './pages/admin.js';

const ROUTES = { dashboard, live, playback, alerts, search, cases, watchlist, faces, vehicles, analytics, reports, rules, devices, settings, admin };
const NAV = [
  ['Monitor', [['dashboard', 'Dashboard', 'dashboard'], ['live', 'Live View', 'live'], ['playback', 'Playback', 'playback'], ['alerts', 'Alerts', 'alerts']]],
  ['Investigate', [['search', 'AI Search', 'search'], ['cases', 'Case Management', 'cases'], ['watchlist', 'Watchlist', 'vehicles'], ['faces', 'Faces', 'user'], ['vehicles', 'Vehicles', 'vehicles'], ['analytics', 'Analytics', 'analytics'], ['reports', 'Reports', 'file']]],
  ['System', [['rules', 'Alert Rules', 'rules'], ['devices', 'DVR / NVR & Cameras', 'recorder'], ['settings', 'Settings', 'settings'], ['admin', 'Admin Panel', 'shield']]]
];
S.overlay = pref('overlay') ?? true;
let cleanup = null, current = '', drawing = 0, shown = 0; // drawing: the newest render's number; shown: the newest one that finished

// ---------- shell ----------
function drawShell() {
  $('#logo').innerHTML = ic('live');
  $('.collapse').innerHTML = ic('panel', 'sm');
  $('#navbtn').innerHTML = ic('menu');
  $('#ic-search').innerHTML = ic('search', 'sm');
  const me = S.me, label = me.name || me.username;
  $('#me').innerHTML = `<span class="av" title="${esc(me.roles.join(', ') || 'No role')}">${esc(label.split(/[\s._-]+/).map(w => w[0] || '').join('').slice(0, 2).toUpperCase())}</span><div><b title="${esc(me.username)} · ${esc(me.roles.join(', ') || 'No role')}">${esc(label)}</b><small><a href="#" data-act="account">My account</a> · <a href="#" data-act="logout">Sign out</a> · <span title="Version this server is running (build ${BUILD})">v${esc(S.version)}</span></small></div>`;
  drawSite(); drawNav(); drawBell();
}
function drawSite() {
  const cams = camsOfSite();
  const online = cams.filter(c => c.enabled !== false && c.live?.status !== 'error' && S.ai.cameras?.[c.id]?.status !== 'error').length;
  $('#sitebtn').innerHTML = `${ic('site', 'sm')}<span>${esc(siteOf(S.site)?.name || 'No site')}</span><em><i class="dot ${online ? '' : 'idle'}"></i>${online}/${cams.length}</em>`;
}
function drawNav() {
  const r = current.split('/')[0];
  // Only the pages the user may open (core.js PAGE_PERMS); a group with none of them is left out.
  $('#nav').innerHTML = NAV.map(([g, items]) => [g, items.filter(([k]) => canPage(k))]).filter(([, items]) => items.length).map(([g, items]) => `<h6>${g}</h6>` + items.map(([k, label, icon]) =>
    `<a href="#${k}" class="${k === r ? 'on' : ''}" title="${label}">${ic(icon)}<span>${label}</span>${k === 'alerts' && S.counts.openAlerts ? `<span class="bdg">${S.counts.openAlerts}</span>` : ''}</a>`).join('')).join('');
}
// The sidebar's clock: New York time, the zone of every date and time in the console, whatever this device's own
// clock is set to (time.js).
function drawClock() {
  $('#nyclock').innerHTML = `<small>${ZONE_NAME}</small><b><span>${fmtWD()} · </span>${fmtHMZ()}</b>`;
}
function drawBell() {
  const n = S.counts.openAlerts || 0;
  $('#bell').innerHTML = ic('bell') + (n ? `<b>${n > 99 ? '99+' : n}</b>` : '');
}
export function setTop({ title, crumb = '', center = '', actions = '' }) {
  $('#title').textContent = title; $('#crumb').textContent = crumb;
  $('#topcenter').innerHTML = center; $('#topactions').innerHTML = actions;
  document.title = `${title} · DFS Camera Monitoring`;
}

// ---------- router ----------
// A page loads what it shows and then writes it, so two renders can be under way at once (a page asked for while
// another still loads; the same page drawn again). Only the newest one's page stays: an older one that finishes takes
// its own listeners down again, and when it wrote over the newer page, that page is drawn once more.
export async function render() {
  const my = ++drawing;
  const hash = (location.hash || '#dashboard').slice(1);
  const [route, ...params] = hash.split('/');
  const page = ROUTES[route] || dashboard, open = !ROUTES[route] || canPage(route);
  if (typeof cleanup === 'function') cleanup();
  cleanup = null; current = hash; dirty = false;
  document.body.classList.remove('nav-open');
  drawNav(); drawSite();
  setTop({ title: page.title, crumb: '' });
  const view = $('#view');
  let done = null;
  try { if (open) done = await page.render(view, params.map(decodeURIComponent)); else view.innerHTML = `<div class="card empty">${ic('lock')}<p>Your account has no access to this page. Ask an administrator if you need it.</p></div>`; }
  catch (e) { if (my === drawing) view.innerHTML = `<div class="card note err">${esc(e.message)}</div>`; }
  if (my !== drawing) { if (typeof done === 'function') done(); if (shown > my) render(); return; }
  cleanup = done; shown = my;
  sync();
}
window.addEventListener('hashchange', () => { if (!$('#app').hidden) { $('#view').scrollTop = 0; render(); } });
export const refresh = async () => { const top = $('#view').scrollTop; await render(); $('#view').scrollTop = top; };

// ---------- live events ----------
// The server sends every site's events; the console shows the selected site's only (a record without a siteId, such
// as a camera's track, is drawn only where that camera is on screen).
const mine = d => !d.siteId || d.siteId === S.site;
// es: the one open stream. beat: when it last brought anything; the server pings every 25 s (server/events.js).
let es = null, beat = 0;
const STALE_MS = 70e3;
function startEvents() {
  es?.close();
  const s = es = new EventSource('/api/events');
  beat = Date.now();
  // A browser gives up on the stream when a proxy answers for a restarting server (502): connect again.
  s.onerror = () => { if (s.readyState === EventSource.CLOSED) setTimeout(() => { if (s === es) startEvents(); }, 5000); };
  const on = (type, fn) => s.addEventListener(type, ev => { beat = Date.now(); const d = JSON.parse(ev.data); if (mine(d)) fn(d); });
  on('ping', () => {});
  on('alert', a => {
    S.counts.openAlerts = (S.counts.openAlerts || 0) + 1; drawBell(); drawNav();
    if (!a.check) alertToast(a); // a check is quiet: listed under To check, with no toast or sound
    window.dispatchEvent(new CustomEvent('dfs:alert', { detail: a }));
  });
  on('rule', d => window.dispatchEvent(new CustomEvent('dfs:rule', { detail: d })));
  // An alert changed, here or on another console, a phone or Telegram: it may have been resolved or reopened.
  on('alert-update', d => { window.dispatchEvent(new CustomEvent('dfs:alert-update', { detail: d })); recount(); });
  on('alert-test', d => alertToast({ ...d, camId: '' }));
  on('face', d => window.dispatchEvent(new CustomEvent('dfs:face', { detail: d })));
  on('plate', d => window.dispatchEvent(new CustomEvent('dfs:plate', { detail: d })));
  // A site server's install or health (Admin Panel → Site servers), whatever site is selected.
  s.addEventListener('server', ev => window.dispatchEvent(new CustomEvent('dfs:server', { detail: JSON.parse(ev.data) })));
  on('track', noteTrack);
  on('people', notePeople);
  on('motion', noteMotion);
  // hello opens every stream; after it the server names the cameras that are in a motion event or being looked at
  // (the others are idle).
  on('hello', d => { noteMotion(); serverBuild(d.build); });
  on('observation', o => { noteObservation(o); window.dispatchEvent(new CustomEvent('dfs:obs', { detail: o })); });
  s.addEventListener('config', ev => syncConfig(JSON.parse(ev.data)));
}
// A stream that went quiet is dead without saying so: a phone back from sleep or on another network, a laptop
// that was closed. Looked at every few seconds and the moment the page is used again (update.js onWake). The new
// stream brings the server's build and each camera's newest AI result; the open alert count and status are asked for.
async function checkStream() {
  if (!es || Date.now() - beat < STALE_MS) return;
  startEvents();
  // Not under a form someone is filling in: its save is checked against the settings it was filled from (core.js
  // saveSettings), and loading newer ones would let it overwrite another device's change.
  try { if (editing()) await countOpen(); else { await reload(); drawShell(); } } catch { /* still offline: the next look tries again */ }
}
// The open alerts' count (bell, sidebar), asked from the server: what this page counted itself only ever goes up.
export async function countOpen() { const r = await api('/alerts?status=open&limit=1'); S.counts.openAlerts = r.total; drawBell(); drawNav(); }
const recount = debounce(() => countOpen().catch(() => { /* offline: the next change counts again */ }), 1500);
// Is someone in the middle of something on this page? A dialog is open, a field has the cursor, or a form of the
// page was changed and not saved yet (dirty: cleared when the page is drawn again or a settings save went through).
let dirty = false;
document.addEventListener('input', e => { if (e.target.closest?.('#view form, #modalroot')) dirty = true; }, true);
window.addEventListener('dfs:saved', () => { dirty = false; });
// An unsaved form counts in a background tab too (as in working below): its values must not be drawn over.
const editing = () => dirty || (!document.hidden && (overlayOpen() || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName)));
// Settings, cameras or rules were changed in another tab, browser or device (the server's 'config' event): this
// page loads them and draws itself again, so every browser shows what the server runs with. Someone who is editing
// finishes first: until then the page keeps the values it was filled from, and the server refuses a settings save
// made from them (core.js saveSettings).
let syncTimer = null;
function syncConfig(d) {
  if (d.by === TAB || syncTimer) return;
  if (editing()) toast('Settings were changed on another device. This page shows them when you finish here.', 'plain', 8000);
  syncTimer = setInterval(async () => {
    if (editing()) return;
    clearInterval(syncTimer); syncTimer = null;
    try { await reload(); drawShell(); await refresh(); } catch { /* offline: the next change or page shows them */ }
  }, 400);
}
// Would loading a new version of the page now (update.js) interrupt someone? Unsaved changes in a form and a save
// on its way count in a background tab too; a dialog, the Ask AI drawer, typing in the last half minute, fullscreen
// video and a playing alert clip count while the page is on screen.
let typed = 0;
document.addEventListener('keydown', () => { typed = Date.now(); }, true);
const working = () => dirty || writing() || (!document.hidden && (overlayOpen() || !!$('#drawer').firstChild
  || Date.now() - typed < 30000 || !!document.fullscreenElement || $$('video.clip').some(v => !v.paused && !v.ended)));
function alertToast(a) {
  const cam = camOf(a.camId);
  const el = document.createElement('div');
  el.className = 'toast ' + a.severity;
  el.innerHTML = `<div>${a.frame ? `<img src="${frameUrl(a.frame)}" alt="">` : ''}</div><div>${sevPill(a.severity)}<div style="margin:4px 0"><b style="font-weight:600">${esc(a.title)}</b></div><div class="muted small">${esc(siteOf(a.siteId)?.name || '')} · ${esc(cam?.name || '')}</div><div class="row" style="margin-top:6px"><button class="btn sm primary" data-act="toast-open" data-id="${a.id}">View</button><button class="btn sm" data-act="toast-x">Dismiss</button></div></div>`;
  $('#toasts').appendChild(el); setTimeout(() => el.remove(), 15000);
  if (a.notify?.browser !== false) alertSound(a.severity);
  // The desktop pop-up is silent: the alert sound above already plays at full volume, in the background too.
  if ((a.notify ? a.notify.browser : S.settings.notifications?.browser) && 'Notification' in window && Notification.permission === 'granted' && document.hidden)
    try { new Notification(a.title, { body: `${cam?.name || ''}: ${a.summary || ''}`, tag: a.id, silent: true }); } catch { /* Chrome on Android has no pop-ups from a page: the toast and the sound stay */ }
}

// Alert sound: the one sound every alert plays (also in a background tab), at full volume (a limiter keeps the
// chime at the top of the range without distorting; the device's own volume still applies). Browsers start audio
// only after a click or key press on the page, so the first one unlocks it. Info and warning alerts play a
// rising three-note chime; critical alerts play an urgent high-low call three times, then the chime. A rule
// that says "silent" / "do not notify" (notify.browser false) plays none.
let audio = null, out = null;
const unlockAudio = () => {
  try {
    if (!audio) {
      audio = new (window.AudioContext || window.webkitAudioContext)();
      out = audio.createDynamicsCompressor(); // limiter: loud and clean
      out.threshold.value = -6; out.knee.value = 0; out.ratio.value = 20; out.attack.value = 0.002; out.release.value = 0.1;
      const makeup = audio.createGain(); makeup.gain.value = 1.4; // makeup gain back to full level
      out.connect(makeup).connect(audio.destination);
    }
    if (audio.state === 'suspended') audio.resume();
  } catch { /* no Web Audio */ }
};
['pointerdown', 'keydown'].forEach(e => document.addEventListener(e, unlockAudio, { capture: true }));
// One bell-like note: a sine with a soft octave overtone, quick attack and a ringing decay.
function note(freq, t, len = 0.9, peak = 0.9) {
  for (const [mult, amp, type] of [[1, 1, 'sine'], [2, 0.35, 'sine'], [3, 0.12, 'triangle']]) {
    const o = audio.createOscillator(), g = audio.createGain();
    o.type = type; o.frequency.value = freq * mult;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak * amp, t + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t + len / mult);
    o.connect(g).connect(out); o.start(t); o.stop(t + len / mult + 0.02);
  }
}
function alertSound(severity) {
  unlockAudio(); if (!audio) return;
  let t = audio.currentTime + 0.03;
  if (severity === 'critical') {
    for (let i = 0; i < 3; i++) { note(1175, t, 0.32); note(880, t + 0.17, 0.32); t += 0.4; } // D6-A5 call
    t += 0.08;
  }
  [784, 988, 1319].forEach((f, i) => note(f, t + i * 0.13, i === 2 ? 1.2 : 0.7)); // G5-B5-E6 chime
}
onAct('toast-x', t => t.closest('.toast').remove());
onAct('toast-open', t => { t.closest('.toast').remove(); location.hash = '#alerts/' + t.dataset.id; });

// ---------- global actions ----------
onAct('nav-toggle', () => document.body.classList.toggle('nav-open'));
// The drawer (narrow screens) closes on a tap beside it and on any of its links, the current page's too.
const closeNav = () => document.body.classList.remove('nav-open');
onAct('nav-close', closeNav);
document.addEventListener('click', e => { if (e.target.closest('#nav a')) closeNav(); });
onAct('side-collapse', () => { document.body.classList.toggle('side-mini'); pref('mini', document.body.classList.contains('side-mini')); });
onAct('site-menu', t => popover(t, S.sites.map(s => `<button class="it ${s.id === S.site ? 'on' : ''}" data-act="site-set" data-id="${s.id}">${ic('site', 'sm')}<span style="flex:1">${esc(s.name)}<br><small class="muted">${camsOfSite(s.id).length} cameras</small></span></button>`).join('') + (can('settings.view') ? `<hr style="border:0;border-top:1px solid var(--line)"><a class="it" href="#settings/sites">${ic('settings', 'sm')}Manage sites</a>` : '')));
// Another site: its own rules, settings, AI status and counts are loaded before the page is drawn again. It is this
// tab's site from then on, across reloads of the page, and the one a new tab starts with (core.js pickedSite).
export async function setSite(id) {
  S.site = id; await reload(); pickedSite(); drawShell();
  // Ask AI talks about the site on screen: a talk about a camera of the other site ends.
  if (chat.camId && camOf(chat.camId)?.siteId !== id) { chat = { camId: '', history: [] }; if ($('#drawer').firstChild) openAsk(); }
  return render();
}
onAct('site-set', t => setSite(t.dataset.id));
onAct('bell', async t => {
  const { items, total } = await api(`/alerts?status=open&limit=8`);
  popover(t, `<div class="row" style="padding:6px 8px"><b>Open alerts</b><span class="sp"></span>${items.length ? `<button class="btn sm" data-act="resolve-all" data-n="${total}">Resolve all</button>` : ''}</div><div class="alist">${items.map(a => alertItem(a)).join('') || '<div class="empty">No open alerts</div>'}</div><a class="it" href="#alerts" style="justify-content:center">All alerts</a>`);
});
// Resolve all: the bell's button means the site's open alerts, the Alerts page's the ones its filters list
// (data-severity, data-rule, data-cam). data-n: how many that is, for the question.
onAct('resolve-all', async t => {
  const d = t.dataset, n = Number(d.n) || 0;
  if (!await confirmBox(`Resolve ${n} open alert${n === 1 ? '' : 's'}? They move to Playback.`, { ok: 'Resolve' })) return;
  const r = await api('/alerts/resolve-all', { body: { severity: d.severity, ruleId: d.rule, camId: d.cam } });
  toast(`${r.resolved} alert${r.resolved === 1 ? '' : 's'} resolved`); await countOpen(); refresh();
});
onAct('search-open', () => { location.hash = '#search'; setTimeout(() => $('#sq')?.focus(), 50); });
document.addEventListener('keydown', e => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); location.hash = '#search'; setTimeout(() => $('#sq')?.focus(), 50); } });
onAct('logout', async () => { await api('/logout', { body: {} }); location.reload(); });

// Camera tile tools (shared by every page that shows video).
onAct('cam-snap', async t => {
  const cam = camOf(t.dataset.id);
  const res = await fetch(`/api/cameras/${t.dataset.id}/snapshot?w=1920`); if (!res.ok) return toast('Snapshot failed', 'error');
  saveFile(await res.blob(), `${cam?.name || 'camera'}-${fileStamp()}.jpg`);
});
onAct('cam-analyze', async t => {
  t.disabled = true; t.textContent = 'Analyzing…';
  try {
    const r = await api(`/cameras/${t.dataset.id}/analyze`, { body: {} });
    noteObservation(r.observation);
    modal(`AI analysis · ${camOf(t.dataset.id)?.name}`, `<img class="snap" src="${frameUrl(r.observation.frame)}" alt=""><p>${esc(r.observation.description)}</p><dl class="kv"><dt>People</dt><dd>${r.observation.people}</dd><dt>Vehicles</dt><dd>${r.observation.vehicles}</dd><dt>Objects</dt><dd>${esc(r.observation.objects.map(o => `${o.label}${o.attributes ? ' (' + o.attributes + ')' : ''}`).join(', ') || 'none')}</dd><dt>Tags</dt><dd>${esc(r.observation.tags.join(', ') || 'none')}</dd><dt>Alerts</dt><dd>${r.alerts.length ? r.alerts.map(a => esc(a.title)).join(', ') : 'No rule matched'}</dd></dl>`);
  } catch (e) { toast(e.message, 'error'); }
  finally { if (t.isConnected) { t.disabled = false; t.textContent = 'Analyze'; } }
});
onAct('cam-full', t => { const v = t.closest('.vid'), el = v.closest('.vidstack') || v; if (document.fullscreenElement) document.exitFullscreen(); else el.requestFullscreen?.(); });
onAct('ask-cam', t => openAsk(t.dataset.id));

// ---------- Ask AI drawer ----------
let chat = { camId: '', history: [] };
function openAsk(camId) {
  if (camId !== undefined) { if (camId !== chat.camId) chat.history = []; chat.camId = camId; }
  const cam = camOf(chat.camId);
  $('#drawer').innerHTML = `<div class="drawer" role="dialog" aria-label="Ask AI"><div class="hd"><span class="askdot" style="width:22px;height:22px;border-radius:50%;background:conic-gradient(var(--accent),#a855f7,var(--accent))"></span><h3>Ask AI</h3><button class="iconbtn sm" data-act="ask-close" aria-label="Close">${ic('x', 'sm')}</button></div>
  <div class="body" id="askbody">${!S.ai.hasKey ? `<div class="note">${aiOff()} ${can('ai.configure') ? 'Set it up in <a href="#settings/ai">Settings → AI models</a> to use the assistant.' : 'Ask an administrator to set it up to use the assistant.'}</div>` : ''}
  ${cam ? `<img class="snap" src="/api/cameras/${cam.id}/snapshot?w=640&t=${Date.now()}" alt="Current frame from ${esc(cam.name)}">` : ''}
  ${chat.history.map(m => `<div class="msg ${m.role}">${esc(m.content)}</div>`).join('') || `<div class="muted small">${cam ? `Ask about what camera <b>${esc(cam.name)}</b> sees right now, e.g. "How many people are at the counter?"` : 'Ask about recent activity across this site, e.g. "Were there any vehicles at the pumps in the last hour?" or "Summarize today\'s alerts".'}</div>`}</div>
  <form data-form="ask"><select name="cam" data-chg="ask-cam" aria-label="Scope"><option value="">All cameras · ${esc(siteOf(S.site)?.name || '')}</option>${camOptions(chat.camId)}</select><div class="row"><input name="q" placeholder="Ask anything about your cameras" style="flex:1" required aria-label="Question" autocomplete="off"><button class="btn primary" aria-label="Send">${ic('send', 'sm')}</button></div></form></div>`;
  $('#askbody').scrollTop = 1e9; $('#drawer input[name=q]').focus();
}
onAct('ask-open', () => openAsk());
onAct('ask-close', () => { $('#drawer').innerHTML = ''; });
onChange('ask-cam', t => openAsk(t.value));
onForm('ask', async fd => {
  const q = String(fd.get('q'));
  chat.history.push({ role: 'user', content: q }); openAsk();
  $('#askbody').insertAdjacentHTML('beforeend', '<div class="msg assistant"><span class="spin"></span></div>'); $('#askbody').scrollTop = 1e9;
  try { const r = await api('/ask', { body: { question: q, camId: chat.camId || undefined, siteId: S.site, history: chat.history.slice(0, -1) } }); chat.history.push({ role: 'assistant', content: r.answer }); }
  catch (e) { chat.history.push({ role: 'assistant', content: 'Error: ' + e.message }); }
  openAsk();
});

// ---------- signed out ----------
// A request answered "Login required" (the session ended, or the account was suspended): the sign-in screen
// (auth.js) takes over; signing in loads the console again.
let leaving = false;
window.addEventListener('dfs:login', async () => { if (leaving) return; leaving = true; showAuth(await api('/session')); });
// The profile changed in "My account".
window.addEventListener('dfs:me', async () => { await reload(); drawShell(); });

// ---------- boot ----------
(async function boot() {
  watchUpdates(working); // from the first screen on, the sign-in screen included
  const theme = pref('theme') || 'system';
  if (theme === 'dark' || (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches)) document.documentElement.dataset.theme = 'dark';
  if (pref('mini')) document.body.classList.add('side-mini');
  if (!document.fullscreenEnabled) document.body.classList.add('no-fs'); // iPhone: no fullscreen for a page element, so no button for it
  // The page may load just while the server restarts (a new version) or the network is away: it asks again until
  // the server answers, and says so, instead of staying blank.
  const upTo = async fn => { for (let wait = 3000; ; wait = Math.min(wait * 1.5, 15000)) try { return await fn(); } catch (e) { if (/Login required/.test(e?.message)) throw e; toast(`${e?.message || 'The server did not answer.'} Trying again…`, 'error', wait); await new Promise(r => setTimeout(r, wait)); } };
  const sess = await upTo(() => api('/session'));
  if (!sess.authed || hasAuthLink()) return showAuth(sess); // also the page of an emailed link (reset, invitation, verification)
  await upTo(reload);
  $('#app').hidden = false;
  drawShell();
  startEvents();
  setInterval(checkStream, 15000); onWake(checkStream);
  drawClock(); setInterval(drawClock, 5000); onWake(drawClock);
  if (!location.hash) history.replaceState(null, '', S.cameras.length || !canPage('devices') ? '#dashboard' : '#devices'); // no hashchange: the page is drawn once, below
  render().then(restoreScroll);
  // Keep online counts and AI status fresh, while the page is on screen (a hidden tab or a phone in a pocket asks
  // for nothing; back on screen it asks at once).
  const status = async () => { if (document.hidden) return; try { const st = await api('/status'); S.ai = st.ai; S.cameras.forEach(c => { c.live = st.cameras[c.id] || c.live; }); drawSite(); window.dispatchEvent(new Event('dfs:status')); } catch { /* offline */ } };
  setInterval(status, 10000); onWake(status);
})();
// A script error in this browser goes to the server's System tab and log (core.js report).
window.addEventListener('error', e => { if (e.message) report('error', `${e.message} (${String(e.filename || '').split('/').pop()}:${e.lineno || 0})`); });
window.addEventListener('unhandledrejection', e => { const m = e.reason?.message || String(e.reason || ''); if (m && !/Login required|Cannot reach the DFS server/.test(m)) report('error', m); });

export { drawShell, drawNav, drawBell };
export const closeDrawer = () => { $('#drawer').innerHTML = ''; };
export { closeModal, $$ };
