// Live video in the browser: one WebSocket carries JPEG frames for every visible tile.
// Any element rendered with vidTile() is picked up automatically by sync().
import { $$, esc, S, camOf, drawBoxes, ago, ic } from './core.js';

let ws = null, wantMsg = '', retry = 0;
const lastUrl = new Map();             // key -> blob url
export const lastObs = new Map();      // camId -> latest AI observation
const status = new Map();              // key -> {status, error}

export const keyOf = (camId, profile = 'sub', pb = 0) => `${camId}|${profile}|${pb || 0}`;

export function vidTile(cam, { profile = 'sub', pb = 0, tools = true, overlay = true, label = true } = {}) {
  if (!cam) return '<div class="vid"><div class="st">Camera not found</div></div>';
  const k = keyOf(cam.id, profile, pb);
  return `<div class="vid" data-key="${k}" data-cam="${cam.id}" data-profile="${profile}" data-pb="${pb || 0}" ${overlay ? 'data-ov="1"' : ''}>
    <img alt="${esc(cam.name)} live">
    <canvas class="ov"></canvas>
    <div class="st"><span><span class="spin"></span><br>Connecting…</span></div>
    <span class="aitag" hidden></span>
    ${label ? `<span class="cap"><i class="dot wait"></i>${esc(cam.name)}</span>` : ''}
    ${tools ? `<div class="tools"><button data-act="cam-snap" data-id="${cam.id}" title="Save snapshot">Snapshot</button>${S.ai.hasKey ? `<button data-act="cam-analyze" data-id="${cam.id}" title="Run AI on this frame now">Analyze</button><button data-act="ask-cam" data-id="${cam.id}" title="Ask AI about this camera">Ask AI</button>` : ''}<button data-act="cam-full" data-id="${cam.id}" title="Fullscreen">${ic('expand', 'sm')}</button></div>` : ''}
  </div>`;
}

function connect() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => { retry = 0; if (wantMsg) ws.send(wantMsg); };
  ws.onclose = () => { ws = null; setTimeout(connect, Math.min(10000, 1000 * 2 ** retry++)); };
  ws.onmessage = ev => {
    if (typeof ev.data === 'string') {
      const m = JSON.parse(ev.data);
      if (m.type === 'status') { status.set(m.key, m); paintStatus(m.key); }
      return;
    }
    const u8 = new Uint8Array(ev.data), n = u8[0];
    const key = new TextDecoder().decode(u8.subarray(1, 1 + n));
    const url = URL.createObjectURL(new Blob([u8.subarray(1 + n)], { type: 'image/jpeg' }));
    const els = $$(`.vid[data-key="${CSS.escape(key)}"]`);
    for (const el of els) {
      const img = el.querySelector('img'); img.src = url;
      if (!el.dataset.live) { el.dataset.live = '1'; el.querySelector('.st')?.remove(); el.querySelector('.cap .dot')?.setAttribute('class', 'dot'); }
    }
    const old = lastUrl.get(key); lastUrl.set(key, url);
    if (old) setTimeout(() => URL.revokeObjectURL(old), 1500);
  };
}

function paintStatus(key) {
  const s = status.get(key); if (!s) return;
  for (const el of $$(`.vid[data-key="${CSS.escape(key)}"]`)) {
    const dot = el.querySelector('.cap .dot');
    if (s.status === 'error') {
      dot?.setAttribute('class', 'dot err');
      let st = el.querySelector('.st');
      if (!st && !el.dataset.live) { st = document.createElement('div'); st.className = 'st'; el.appendChild(st); }
      if (st) st.innerHTML = `<span>${esc(s.error || 'Stream error')}<br><small>Retrying automatically…</small></span>`;
    } else if (s.status === 'live') dot?.setAttribute('class', 'dot');
  }
}

// Re-scan the DOM and subscribe to exactly the streams on screen.
export function sync() {
  const items = new Map();
  for (const el of $$('.vid[data-key]')) items.set(el.dataset.key, { camId: el.dataset.cam, profile: el.dataset.profile, pb: Number(el.dataset.pb) || 0, key: el.dataset.key });
  const msg = JSON.stringify({ op: 'sub', items: [...items.values()] });
  if (msg === wantMsg) return paintOverlays();
  wantMsg = msg;
  if (ws?.readyState === 1) ws.send(msg); else if (!ws) connect();
  for (const k of items.keys()) { const u = lastUrl.get(k); if (u) for (const el of $$(`.vid[data-key="${CSS.escape(k)}"]`)) { el.querySelector('img').src = u; } paintStatus(k); }
  paintOverlays();
}

export function paintOverlays() {
  for (const el of $$('.vid[data-ov="1"]')) {
    const cam = camOf(el.dataset.cam), o = lastObs.get(el.dataset.cam), cv = el.querySelector('canvas.ov'), tag = el.querySelector('.aitag');
    const fresh = o && cam && Date.now() - o.t < ((cam.ai?.intervalSec || 20) * 2 + 15) * 1000;
    const show = S.overlay && fresh && el.dataset.profile !== 'pb';
    const img = el.querySelector('img');
    drawBoxes(cv, show ? o.objects : [], img.naturalWidth || 16, img.naturalHeight || 9);
    if (tag) { tag.hidden = !(S.overlay && o); if (o) tag.textContent = `AI · ${o.people} ppl · ${ago(o.t)}`; }
  }
}

export function noteObservation(o) {
  const prev = lastObs.get(o.camId);
  if (!prev || prev.t <= o.t) lastObs.set(o.camId, o);
  paintOverlays();
}

window.addEventListener('dfs:dom', () => sync());
window.addEventListener('resize', () => paintOverlays());
setInterval(paintOverlays, 5000);
