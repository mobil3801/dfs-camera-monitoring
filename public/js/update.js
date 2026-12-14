// Keeps this page on the code the server runs, on a PC and on a phone, with nothing to click.
// The server is the one source of the version: /api/version and the event stream's hello (server/api.js,
// events.js) say the build it runs. This page's own build is in the address its code was loaded from
// (/b/<build>/js/update.js, server/web.js), so it is what really runs here, whatever a cache handed out.
// The two are compared when the stream connects (every server restart ends it, so every open page connects
// again), once a minute, and the moment the page is used again: shown after being in the background, restored by
// the back button, back online, or focused. A page on another build loads the new one by itself; someone in the
// middle of something finishes first (busy, from app.js), for at most MAX_WAIT.
export const BUILD = /\/b\/([0-9a-f]+)\//.exec(import.meta.url)?.[1] || '';

const CHECK_MS = 60e3;      // how often an open page asks, besides the stream's hello
const MAX_WAIT = 10 * 60e3; // the longest an update waits for someone who is busy
const RETRY_MS = 5 * 60e3;  // a build that did not arrive after a load is asked for again this much later
const SCROLL = 'dfs.scroll';

// ?v=<build>: the address an update was loaded with (load below). It is taken off the address bar again.
const url = new URL(location.href), cameFor = url.searchParams.get('v') || '';
if (cameFor) { url.searchParams.delete('v'); history.replaceState(history.state, '', url); }

let busy = () => false, target = '', since = 0, timer = null, note = null, asked = 0;

// The page is in use again, or the network is back. One list of the browser events that say so, for the version
// check here and for the event stream (app.js).
export function onWake(fn) {
  const run = () => { if (!document.hidden) fn(); };
  document.addEventListener('visibilitychange', run);
  window.addEventListener('pageshow', e => { if (e.persisted) run(); }); // restored from the back/forward cache
  window.addEventListener('online', run);
  window.addEventListener('focus', run);
}

// The build the server says it runs (hello, /api/version).
export function serverBuild(build) {
  if (!build || build === BUILD || build === target) return;
  target = build; since = Date.now();
  clearInterval(timer);
  timer = setInterval(apply, 1000);
  apply();
}
export async function checkVersion() {
  if (Date.now() - asked < 3000) return; // several wake events arrive together
  asked = Date.now();
  try { const r = await fetch('/api/version', { cache: 'no-store' }); if (r.ok) serverBuild((await r.json()).build); }
  catch { /* offline, or the server is restarting: the next check asks again */ }
}

// Loads the new build now, or says that it is waiting.
function apply() {
  const waited = Date.now() - since;
  // This page was loaded for that very build and still got other code (a cache between here and the server, or
  // the server went back): try again later, not in a loop.
  // Code that came from a plain path (no build of its own) on a server that gives none says nothing about it.
  if (target === cameFor && waited < RETRY_MS) return BUILD ? notice('The new version has not reached this device yet. It is loaded as soon as it does.') : undefined;
  if (busy() && waited < MAX_WAIT) return notice('A new version is ready. This page loads it when you finish here.');
  load();
}
function notice(text) {
  if (note) return;
  note = document.createElement('div');
  note.className = 'toast plain';
  note.innerHTML = `<div>${text}<div class="row" style="margin-top:6px"><button class="btn sm primary">Update now</button></div></div>`;
  note.querySelector('button').onclick = load;
  document.getElementById('toasts').appendChild(note);
}
// The same page of the console, from an address no cache has seen. Everything a user set is on the server or in
// this browser's storage already (site, theme, layout); the place on the page is kept for restoreScroll.
function load() {
  clearInterval(timer);
  try { sessionStorage.setItem(SCROLL, JSON.stringify({ hash: location.hash, top: document.getElementById('view')?.scrollTop || 0 })); } catch { /* no storage */ }
  const to = new URL(location.href);
  to.searchParams.set('v', target);
  location.replace(to);
}
// After the first draw: back to where the page was when an update loaded it again.
export function restoreScroll() {
  try {
    const s = JSON.parse(sessionStorage.getItem(SCROLL) || 'null');
    sessionStorage.removeItem(SCROLL);
    if (s?.hash === location.hash && s.top) document.getElementById('view').scrollTop = s.top;
  } catch { /* no storage */ }
}

// isBusy(): is someone in the middle of something an update would interrupt?
export function watchUpdates(isBusy) {
  busy = isBusy;
  // This app has no service worker and no offline cache: every file comes from the server. One that is registered
  // for this address anyway (left by another app on it) would keep answering with its own old files, so it and
  // its caches are removed.
  navigator.serviceWorker?.getRegistrations().then(rs => rs.forEach(r => r.unregister())).catch(() => {});
  window.caches?.keys().then(ks => ks.forEach(k => caches.delete(k))).catch(() => {});
  onWake(() => { if (target) apply(); checkVersion(); });
  setInterval(checkVersion, CHECK_MS);
  checkVersion();
}
