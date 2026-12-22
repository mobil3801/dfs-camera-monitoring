// Live video in the browser. Any element rendered with vidTile() is picked up automatically by sync().
// Two ways to play a tile:
//  - relay: the camera's own H.264/H.265 through go2rtc (server/relay.js), one /live WebSocket per tile,
//    played with Media Source Extensions. Smooth and light on bandwidth. Used when the server offers it
//    for that camera and profile and the browser can decode the codec.
//  - jpeg: one shared /ws WebSocket carries JPEG frames for every other tile, and for any relay tile
//    that fails (codec the browser cannot play, recorder unreachable); those retry the relay later.
// Nothing streams while the browser tab is hidden.
import { centerIn, overlap } from './boxes.js';
import { $$, esc, S, camOf, drawBoxes, ruleMarks, withTrails, markKey, markBetween, markMoved, TRAIL_S, PERSON_LABEL, ago, ic, aiInterval, aiOnMotion, report } from './core.js';

let ws = null, wantMsg = '', retry = 0;
const lastUrl = new Map();             // key -> blob url
export const lastObs = new Map();      // camId -> latest AI observation
const status = new Map();              // key -> {status, error}
const relayFailed = new Map();         // key -> time the relay last failed for it
const players = new Map();             // tile element -> relay player
const RELAY_RETRY_MS = 120000;
const RELAY_STALL_MS = 10000;          // a playing relay tile with no data this long reconnects

export const keyOf = (camId, profile = 'sub') => `${camId}|${profile}`;
// A recorder's "lite" main stream comes squeezed to half its width (server/stream.js SQUEEZE: a picture 8 wide to 9
// high, or 2 to 3). A tile that plays the camera's own video shows it in its true shape, twice as wide (trueShape:
// the class and the shape for app.css), and its marks are placed on that shape (squeezeOf).
const squeezeOf = v => { const r = v.videoWidth / v.videoHeight; return (r > 0.86 && r < 0.92) || (r > 0.64 && r < 0.69) ? 2 : 1; };
function trueShape(video) {
  const k = video.videoWidth ? squeezeOf(video) : 1;
  video.classList.toggle('lite', k > 1);
  if (k > 1) video.style.setProperty('--shape', `${video.videoWidth * k} / ${video.videoHeight}`);
}

// A tile's note while it has no picture yet (waiting puts it back on a tile that lost its video).
const waitNote = text => `<span><span class="spin"></span><br>${text}</span>`;
// extraTools: buttons of the page that shows the tile, put before the fullscreen button.
// under: a profile to show beneath this tile until its own video plays (the focused HD tile sits on the camera's SD
// picture, which is there in a second, while the recorder takes up to several seconds to start a main stream): the
// two are one stack, and the tile underneath is taken away once this one is live (markLive).
export function vidTile(cam, { profile = 'sub', tools = true, overlay = true, label = true, extraTools = '', under = '', cls = '' } = {}) {
  if (!cam) return '<div class="vid"><div class="st">Camera not found</div></div>';
  if (under && under !== profile) return `<div class="vidstack">${vidTile(cam, { profile: under, tools: false, overlay: false, label: false, cls: 'under' })}${vidTile(cam, { profile, tools, overlay, label, extraTools, cls: 'over' })}</div>`;
  const k = keyOf(cam.id, profile);
  return `<div class="vid ${cls}" data-key="${k}" data-cam="${cam.id}" data-profile="${profile}" ${overlay ? 'data-ov="1"' : ''}>
    <img alt="${esc(cam.name)} live">
    <video muted playsinline hidden aria-label="${esc(cam.name)} live"></video>
    <canvas class="ov"></canvas>
    <div class="st">${waitNote(cls === 'over' ? 'Loading HD…' : 'Connecting…')}</div>
    <span class="aitag" hidden></span>
    ${label ? `<span class="cap"><i class="dot wait"></i>${esc(cam.name)}</span>` : ''}
    ${tools ? `<div class="tools"><button data-act="cam-snap" data-id="${cam.id}" title="Save snapshot">Snapshot</button>${S.ai.hasKey ? `<button data-act="cam-analyze" data-id="${cam.id}" title="Run AI on this frame now">Analyze</button><button data-act="ask-cam" data-id="${cam.id}" title="Ask AI about this camera">Ask AI</button>` : ''}${extraTools}<button data-act="cam-full" data-id="${cam.id}" title="Fullscreen">${ic('expand', 'sm')}</button></div>` : ''}
  </div>`;
}

const markLive = el => {
  if (el.dataset.live) return;
  el.dataset.live = '1'; el.querySelector('.st')?.remove(); el.querySelector('.cap .dot')?.setAttribute('class', 'dot');
  const below = el.previousElementSibling;
  if (below?.classList.contains('under')) { below.remove(); setTimeout(sync); } // its own video plays: the picture underneath has done its work
};
// A tile whose video stopped (the relay reconnects, or gave up and JPEG frames are on their way): it says so until a
// picture is back, in place of a black tile with a green dot.
function waiting(el, text) {
  if (!el.isConnected) return;
  delete el.dataset.live; el.querySelector('.cap .dot')?.setAttribute('class', 'dot wait');
  let st = el.querySelector('.st');
  if (!st) { st = document.createElement('div'); st.className = 'st'; el.appendChild(st); }
  st.innerHTML = waitNote(text);
}

// ---------- JPEG frames over the shared WebSocket ----------
function connect() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => { retry = 0; if (wantMsg) ws.send(wantMsg); };
  ws.onclose = ev => { ws = null; if (ev.code === 4401) return; /* not signed in, or no live.view: the server will not take this socket */ setTimeout(() => { if (!ws) connect(); }, Math.min(10000, 1000 * 2 ** retry++)); };
  ws.onmessage = ev => {
    if (typeof ev.data === 'string') {
      const m = JSON.parse(ev.data);
      if (m.type === 'status') { status.set(m.key, m); paintStatus(m.key); }
      return;
    }
    const u8 = new Uint8Array(ev.data), n = u8[0];
    const key = new TextDecoder().decode(u8.subarray(1, 1 + n));
    const url = URL.createObjectURL(new Blob([u8.subarray(1 + n)], { type: 'image/jpeg' }));
    for (const el of $$(`.vid[data-key="${CSS.escape(key)}"]`)) {
      if (el.dataset.mode === 'relay') continue;
      el.querySelector('img').src = url; markLive(el);
    }
    const old = lastUrl.get(key); lastUrl.set(key, url);
    if (old) setTimeout(() => URL.revokeObjectURL(old), 1500);
  };
}

function paintStatus(key) {
  const s = status.get(key); if (!s) return;
  for (const el of $$(`.vid[data-key="${CSS.escape(key)}"]`)) {
    if (el.dataset.mode === 'relay') continue;
    const dot = el.querySelector('.cap .dot');
    if (s.status === 'error') {
      dot?.setAttribute('class', 'dot err');
      let st = el.querySelector('.st');
      if (!st && !el.dataset.live) { st = document.createElement('div'); st.className = 'st'; el.appendChild(st); }
      if (st) st.innerHTML = `<span>${esc(s.error || 'Stream error')}<br><small>Retrying automatically…</small></span>`;
    } else if (s.status === 'live') dot?.setAttribute('class', 'dot');
  }
}

// ---------- relay (go2rtc, Media Source Extensions) ----------
const MSE = window.ManagedMediaSource || window.MediaSource;
const CODECS = ['avc1.640029', 'avc1.64002A', 'avc1.640033', 'avc1.4D401F', 'avc1.42E01E', 'hvc1.1.6.L153.B0', 'hev1.1.6.L153.B0'];
const codecList = () => CODECS.filter(c => MSE.isTypeSupported(`video/mp4; codecs="${c}"`)).join(',');

function useRelay(el) {
  const cam = camOf(el.dataset.cam);
  if (!MSE || document.hidden || !cam?.relay?.includes(el.dataset.profile)) return false;
  return Date.now() - (relayFailed.get(el.dataset.key) || 0) > RELAY_RETRY_MS;
}

class RelayPlayer {
  constructor(el) {
    this.el = el; this.video = el.querySelector('video'); this.playing = false; this.closed = false; this.drops = 0;
    this.open();
  }
  open() {
    const { el, video } = this;
    const ms = this.ms = new MSE();
    let sb = null; const queue = [];
    const pump = () => {
      if (!sb || sb.updating || !queue.length) return;
      try { sb.appendBuffer(queue.shift()); } catch { this.fail(); }
    };
    const trim = () => { // keep a few seconds buffered and stay at the live edge
      // A buffer's last update can end after its player was taken down (the page left, a reconnect): the buffer is
      // no longer part of the video then, and reading it throws (InvalidStateError, seen from Safari on a phone).
      if (!sb || sb.updating || ms.readyState !== 'open' || !sb.buffered.length) return;
      const end = sb.buffered.end(sb.buffered.length - 1), start0 = sb.buffered.start(0);
      if (end - start0 > 15) try { sb.remove(start0, end - 5); } catch { /* busy */ }
      if (end - video.currentTime > 3) video.currentTime = end - 0.3;
      video.playbackRate = end - video.currentTime > 1 ? 1.1 : 1;
    };
    ms.addEventListener('sourceopen', () => {
      if (!window.ManagedMediaSource) URL.revokeObjectURL(video.src);
      const sock = this.sock = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/live?cam=${encodeURIComponent(el.dataset.cam)}&profile=${el.dataset.profile}`);
      sock.binaryType = 'arraybuffer';
      sock.onopen = () => sock.send(JSON.stringify({ type: 'mse', value: codecList() }));
      sock.onmessage = ev => {
        if (typeof ev.data !== 'string') { if (queue.length > 120) return this.reconnect(); // too far behind; a gap would corrupt playback
          this.lastData = Date.now(); queue.push(ev.data); pump(); return; }
        const m = JSON.parse(ev.data);
        if (m.type === 'mse') {
          try { sb = ms.addSourceBuffer(m.value); sb.mode = 'segments'; } catch { return this.fail(); }
          sb.addEventListener('updateend', () => { pump(); trim(); });
        } else if (m.type === 'error') this.fail();
      };
      sock.onclose = () => { if (!this.closed) this.playing ? this.reconnect() : this.fail(); };
    }, { once: true });
    if (window.ManagedMediaSource) { video.disableRemotePlayback = true; video.srcObject = ms; } else video.src = URL.createObjectURL(ms);
    video.onplaying = () => {
      if (this.closed) return;
      // Playing again: earlier drops are over (drops counts only reconnects in a row that never played).
      this.playing = true; this.drops = 0; clearTimeout(this.timer);
      trueShape(video); video.hidden = false; el.querySelector('img').hidden = true; markLive(el); paintOverlays();
      // The relay can keep the socket open while the recorder stops sending: no video for 10 s means reconnect.
      clearInterval(this.stallTimer);
      this.stallTimer = setInterval(() => { if (Date.now() - (this.lastData || 0) > RELAY_STALL_MS) this.reconnect(); }, 2000);
    };
    video.play().catch(() => { /* starts when data arrives */ });
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { if (!this.playing) this.fail(); }, 15000);
  }
  teardown() {
    clearTimeout(this.timer); clearInterval(this.stallTimer);
    if (this.sock) { this.sock.onclose = null; this.sock.close(); this.sock = null; }
    const v = this.video; v.onplaying = null; v.pause(); v.removeAttribute('src'); v.srcObject = null; v.load();
  }
  // Lost an established stream (relay restarted after a camera change, network blip): reconnect.
  reconnect() {
    this.teardown(); this.playing = false;
    if (++this.drops > 5) return this.fail();
    waiting(this.el, 'Reconnecting…');
    setTimeout(() => { if (!this.closed) this.open(); }, 2000);
  }
  // Could not play at all: switch this tile to JPEG frames and try the relay again later.
  fail() {
    if (this.closed) return;
    report('video', `${camOf(this.el.dataset.cam)?.name || 'A camera'} (${this.el.dataset.profile}): smooth video ${this.drops > 5 ? 'kept stopping' : 'did not start'}, showing JPEG frames instead`);
    relayFailed.set(this.el.dataset.key, Date.now());
    this.close(); waiting(this.el, this.el.previousElementSibling?.classList.contains('under') ? 'Loading HD…' : 'Connecting…'); sync(true);
  }
  close() {
    if (this.closed) return;
    this.closed = true; this.teardown(); players.delete(this.el);
    this.el.dataset.mode = 'jpeg'; this.video.hidden = true; this.el.querySelector('img').hidden = false;
  }
}

// Re-scan the DOM: start or stop relay players and subscribe the shared socket to exactly the JPEG tiles on screen.
export function sync(force = false) {
  for (const [el, p] of players) if (!el.isConnected || !useRelay(el)) p.close();
  const items = new Map();
  for (const el of $$('.vid[data-key]')) {
    if (useRelay(el)) {
      el.dataset.mode = 'relay';
      if (!players.has(el)) players.set(el, new RelayPlayer(el));
      continue;
    }
    el.dataset.mode = 'jpeg';
    if (!document.hidden) items.set(el.dataset.key, { camId: el.dataset.cam, profile: el.dataset.profile, key: el.dataset.key });
  }
  const msg = JSON.stringify({ op: 'sub', items: [...items.values()] });
  if (msg !== wantMsg || force) {
    wantMsg = msg;
    if (ws?.readyState === 1) ws.send(msg); else if (!ws && items.size) connect();
  }
  // Tiles drawn again for the same cameras get the last frame and the stream's status too (the server sends a
  // status only when it changes).
  for (const k of items.keys()) { const u = lastUrl.get(k); if (u) for (const el of $$(`.vid[data-key="${CSS.escape(k)}"]`)) { if (!el.dataset.live) el.querySelector('img').src = u; } paintStatus(k); }
  paintOverlays();
}

// The Reconnect button: the tiles under root may try the relay again at once, not after RELAY_RETRY_MS.
export function retryRelay(root) { for (const el of root.querySelectorAll('.vid[data-key]')) relayFailed.delete(el.dataset.key); }

// Marks the server follows between AI looks (server/track.js, e.g. cash): camId -> { at (received), objects, history
// (the track events of the last TRAIL_S seconds, as [{ s, objects }]: each mark's trail, core.js withTrails) }. While
// fresh they replace the last look's marks of the same label, so the mark moves with the object, drawn with where it
// went, the hand it is in and what became of it (into the register, out of sight). The cash watch's marks come with
// them (server/cash-watch.js: every hand, the cash in it, and the state of the camera's cash, which carries the cash
// label: while the watch is on, the last look's own cash marks are left out, and only cash found now is drawn).
const lastTrack = new Map();
const TRACK_FRESH_MS = 2500;
// The people the server's person tracker follows (server/people.js peopleMarks: about once a second while a camera
// may have someone in view), the items in their hands (itemMarks, on a camera a theft rule watches) and the vehicles
// and bags its detector found in that picture (things: server/look-marks.js thingMarks): camId -> { at (received),
// people, items, things, history (the items of the last TRAIL_S seconds, as [{ s, objects }]) }. While fresh each
// person is drawn where the tracker last found them, dashed, with what they are ('Person', or 'Employee' for staff,
// in the employees' color), their letter and how long they have been in view (and stood still, or lie, or run, or put
// a hand to the body after reaching out), and their pose on a camera a theft rule watches (the pose model's); each
// item red with the way it went (core.js withTrails), from the moment it is seen moving with a hand until it is put
// down or back, dashed on its person once out of sight at a bag or the body ('Merchandise: bottle in bag? · B'); each
// vehicle and bag by its name ('Car · ABC1234'). A person mark of the last look whose middle is inside one of them is
// drawn as that one (what the AI called them follows the label, and it moves with the person), a look's mark of a
// vehicle or bag that is one of the things as that one; the look's others stay (someone too small or hidden for the
// detector). Every box is the detector's own: as large as what it found.
const lastPeople = new Map();
const PEOPLE_FRESH_MS = 4000;
const mmss = s => s < 60 ? `${s}s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
const peopleNote = p => p.tuck !== undefined ? ' · hand to body' : p.lying ? ' · lying' : p.fast ? ' · fast' : p.stillSec >= 30 ? ` · still ${mmss(p.stillSec)}` : '';
const SAME_THING = 0.5; // a look's mark and a thing of the detector's are the same thing from this much overlap
function withPeople(marks, camId) {
  const pp = lastPeople.get(camId);
  if (!pp || !(pp.people.length || pp.items.length || pp.things.length) || Date.now() - pp.at >= PEOPLE_FRESH_MS) return marks;
  const taken = new Set(), people = pp.people.map(p => {
    const ai = marks.find(m => m.box && !taken.has(m) && PERSON_LABEL.test(m.label) && centerIn(m.box, p.box));
    if (ai) taken.add(ai);
    const said = ai && !/^(a |the )?(person|employee|staff|customer)$/i.test(ai.label.trim()) ? ` · ${ai.label}` : ''; // what the AI called them, when that says more
    return { key: `p${p.id}${p.since}`, box: p.box, dash: true, person: true, staff: !!p.staff, kp: p.kp, label: `${p.name || 'Person'} ${p.id} ${mmss(p.inSec)}${peopleNote(p)}${said}` };
  });
  const items = withTrails(pp.items.map(i => ({ id: `i${i.id}`, box: i.box, item: true, dash: !!i.hidden, label: i.label })), pp.history, pp.at / 1000);
  const things = pp.things.map((x, n, all) => {
    const ai = marks.find(m => m.box && !m.id && !taken.has(m) && !PERSON_LABEL.test(m.label) && overlap(m.box, x.box) >= SAME_THING);
    if (ai) taken.add(ai);
    return { key: all.filter(y => y.label === x.label).length === 1 ? `t${x.label}` : '', box: x.box, thing: true, label: x.label };
  });
  return [...marks.filter(m => !taken.has(m)), ...things, ...people, ...items];
}
// The marks glide (owner, 2026-12-21: boxes, points, hands, cash and merchandise "should accurately and smoothly
// moves with movements"). The server finds a person about once a second and a hand a few times a second, and a mark
// drawn only where it was last found jumps from place to place while the video between runs on. So a mark that is
// the same mark as before (core.js markKey: a person, an item, a hand, the cash, a vehicle) moves from where it is
// drawn to where it was found now in the time the last step took (GLIDE_MIN_MS to GLIDE_MAX_MS), box, pose, hand ring
// and the tip of its trail together, and the tile is drawn again each frame while one of its marks is on its way
// (glideLoop). A new mark appears where it was found; one that is gone is gone at once.
// Where it was found is already behind by the time it is drawn there: someone walking would have their box a step
// behind them all the time. So the glide aims a little ahead, LEAD of the mark's last step further (never more than
// the box's own size), which is about where it is when the next place comes; one that stops is back on its place a
// step later.
// glides: camId -> key -> { from (the mark as drawn when its newest place came), to (the mark, where it was found),
// lead ([dx, dy] past it), sig (to's box), t0, dur }.
const glides = new Map(), gliding = new Set();
const GLIDE_MIN_MS = 80, GLIDE_MAX_MS = 1200, LEAD = 0.6;
const limit = (v, max) => Math.max(-max, Math.min(max, v));
let glideFrame = 0;
function glided(camId, marks, now) {
  const st = glides.get(camId) || glides.set(camId, new Map()).get(camId), seen = new Set();
  const out = marks.map(m => {
    const key = m.box && markKey(m);
    if (!key || seen.has(key)) return m;
    seen.add(key);
    const sig = m.box.join(), g = st.get(key);
    if (!g) { st.set(key, { from: m, to: m, lead: [0, 0], sig, t0: now, dur: 0 }); return m; }
    const part = () => g.dur ? Math.min(1, (now - g.t0) / g.dur) : 1;
    if (g.sig !== sig) {
      const at = markBetween(markMoved(g.to, ...g.lead), g.from, 1 - part()), was = g.to.box, b = m.box;
      const lead = [limit((b[0] + b[2] / 2 - was[0] - was[2] / 2) * LEAD, b[2]), limit((b[1] + b[3] / 2 - was[1] - was[3] / 2) * LEAD, b[3])];
      Object.assign(g, { from: { ...at, trail: undefined }, to: m, lead, sig, dur: Math.min(GLIDE_MAX_MS, Math.max(GLIDE_MIN_MS, now - g.t0)), t0: now });
    } else g.to = m;
    const k = part();
    if (k < 1) gliding.add(camId);
    // m's own words, pose points and trail, drawn where it is on the way: the trail ends where the mark is drawn (its
    // newest place is where m was found).
    return markBetween(markMoved(m.trail ? { ...m, trail: m.trail.slice(0, -1) } : m, ...g.lead), g.from, 1 - k);
  });
  for (const k of st.keys()) if (!seen.has(k)) st.delete(k);
  return out;
}
function glideLoop() {
  glideFrame = 0;
  const cams = [...gliding]; gliding.clear();
  for (const id of cams) paintOverlays(id);
}
function marksOf(el, o, show) {
  const tr = lastTrack.get(el.dataset.cam), live = S.overlay && tr && Date.now() - tr.at < TRACK_FRESH_MS;
  let marks = show ? ruleMarks(o.objects, o.camId) : [];
  if (live) { const labels = new Set(tr.objects.map(x => x.label)); marks = [...marks.filter(x => !labels.has(x.label)), ...ruleMarks(withTrails(tr.objects, tr.history, tr.at / 1000), el.dataset.cam)]; }
  return S.overlay ? glided(el.dataset.cam, withPeople(marks, el.dataset.cam), Date.now()) : marks;
}

// Each camera's state as its AI worker has it (the server's 'motion' event, events.js motionState):
// camId -> { on, t, busy }: in a motion event since t, or idle since t; busy: a look at it is in flight. A camera
// that is not in here is idle, with no look in flight.
const motion = new Map();
// What a tile's AI tag says, as { text, on, off } (on: green, the AI is on this camera now; off: grey). Every tile
// has one. The stylesheet puts "AI · " before it, except on a phone, where the tile is too narrow for it: every
// text here fits one line there (27 characters). A count is the last finished look's, of a frame that was seconds
// old by then, so the tag says what the camera is doing and how old its count is, and gives no count that is
// known to be out of date:
//  - "off": no AI is looking at this camera: it has no AI worker (S.ai.cameras, from /api/status, names the cameras
//    that have one): no enabled alert rule ticks it (or none within its hours), the camera is disabled or the site
//    has no AI key. A look someone asked for with Analyze does not change that.
//  - in a motion event: the count of the event's newest look and its age in seconds. Before its first look is in:
//    "analyzing" while that look is in flight, else only when it was last checked: the camera moves but is not
//    being looked at (it waits for its interval: analyzer.js camIntervalSec).
//  - idle: the count, when it is of the still picture (the still look after the event, observation.still; a look
//    made since the event ended; or a last look that saw nobody), which holds until something moves. Else
//    "analyzing" while the still look is in flight, or only when it was last checked: that look saw people who
//    may have left since. With no look known, plain "idle": a page that opens is told a camera's newest look
//    only while it is recent (events.js REPLAY_MS), and a restarted server has made none yet.
//  - a camera in continuous mode: its last look's count and age ("waiting" before its first look).
function aiTag(cam, o) {
  if (!S.ai?.cameras?.[cam.id]) return { off: true, text: 'off' };
  const m = motion.get(cam.id), count = o && `${o.people} ppl`, last = o ? `checked ${ago(o.t, true)}` : 'waiting';
  if (!aiOnMotion(cam)) return { text: o ? `${count} · ${ago(o.t, true)}` : last };
  if (m?.on) {
    if (o && o.t >= m.t) return { on: m.busy || Date.now() - o.t < (aiInterval(cam) * 2 + 15) * 1000, text: `motion · ${count} · ${ago(o.t, true)}` };
    return m.busy ? { on: true, text: 'motion · analyzing' } : { text: `motion · ${last}` };
  }
  if (o && (o.still || !o.people || (m?.t && o.t >= m.t))) return { text: `idle · ${count}` };
  return m?.busy ? { on: true, text: 'idle · analyzing' } : { text: o ? `idle · ${last}` : 'idle' };
}
const OV_TILES = '.vid[data-ov="1"]';
// The tag does not follow the Detection marks switch (S.overlay, grid.js marksSwitch): that one takes the marks off the picture, and the tag
// is the camera's state, which a tile shows as it shows the camera's name.
function paintTag(el, cam = camOf(el.dataset.cam), o = lastObs.get(el.dataset.cam)) {
  const tag = el.querySelector('.aitag'), say = tag && cam ? aiTag(cam, o) : null;
  if (!tag) return;
  tag.hidden = !say; tag.classList.toggle('on', !!say?.on); tag.classList.toggle('off', !!say?.off);
  if (say && tag.textContent !== say.text) tag.textContent = say.text;
}

export function paintOverlays(camId) {
  for (const el of $$(camId ? `${OV_TILES}[data-cam="${CSS.escape(camId)}"]` : OV_TILES)) {
    const cam = camOf(el.dataset.cam), o = lastObs.get(el.dataset.cam), cv = el.querySelector('canvas.ov');
    const fresh = o && cam && Date.now() - o.t < (aiInterval(cam) * 2 + 15) * 1000;
    const show = S.overlay && fresh;
    const v = el.querySelector('video'), img = el.querySelector('img'), relay = el.dataset.mode === 'relay' && v?.videoWidth;
    drawBoxes(cv, marksOf(el, o, show), (relay ? v.videoWidth * squeezeOf(v) : img.naturalWidth) || 16, (relay ? v.videoHeight : img.naturalHeight) || 9);
    paintTag(el, cam, o);
  }
  if (gliding.size && !glideFrame) glideFrame = requestAnimationFrame(glideLoop); // a mark is on its way: the next frame draws it further
}

// m: a camera's new state. None: a new event stream begins (app.js), and the server names the cameras that are in
// a motion event or being looked at again.
export function noteMotion(m) {
  if (!m) return motion.clear();
  motion.set(m.camId, m);
  for (const el of $$(`${OV_TILES}[data-cam="${CSS.escape(m.camId)}"]`)) paintTag(el);
}

// The marks of the last TRAIL_S seconds (was: what was kept before) with those of now (s, seconds), for their trails.
const withLatest = (was, s, objects) => [...(was?.history || []).filter(h => h.s >= s - TRAIL_S), { s, objects }];

export function notePeople(m) {
  const at = Date.now(), items = m.items || [];
  lastPeople.set(m.camId, { at, people: m.people || [], items, things: m.things || [], history: withLatest(lastPeople.get(m.camId), at / 1000, items.map(i => ({ id: `i${i.id}`, box: i.box }))) });
  paintOverlays(m.camId);
}

export function noteTrack(m) {
  const at = Date.now(), objects = m.objects || [], s = at / 1000;
  lastTrack.set(m.camId, { at, objects, history: withLatest(lastTrack.get(m.camId), s, objects) });
  paintOverlays(m.camId);
}

export function noteObservation(o) {
  const prev = lastObs.get(o.camId);
  if (!prev || prev.t <= o.t) lastObs.set(o.camId, o);
  paintOverlays();
}

window.addEventListener('dfs:dom', () => sync());
window.addEventListener('resize', () => paintOverlays());
// A click or tap on a tile shows its tools and hides the other tiles' (a touch screen has no hover: app.css).
document.addEventListener('click', e => {
  if (e.target.closest('.vid .tools')) return;
  const v = e.target.closest('.vid');
  document.querySelectorAll('.vid.tools-on').forEach(x => { if (x !== v) x.classList.remove('tools-on'); });
  v?.classList.toggle('tools-on');
});
// A hidden tab streams nothing (saves the site's upload); coming back reconnects everything.
document.addEventListener('visibilitychange', () => sync(true));
setInterval(paintOverlays, 5000);
setInterval(() => { for (const el of $$(OV_TILES)) paintTag(el); }, 1000); // the tags count in seconds
setInterval(() => sync(), 30000); // retries the relay for tiles that fell back to JPEG
