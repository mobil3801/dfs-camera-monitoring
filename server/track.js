// Local tracking of AI-marked objects between AI looks (rules whose guide has `track`, e.g. cash: rules-catalog.js).
// The vision AI looks at a camera every N seconds and marks, say, the banknotes; this module then follows each mark
// on the camera's 'sub' frames (about 5 a second) by template matching, so the mark moves with the cash on the live
// view and in alert clips. A mark that moves far from where the AI saw it, or is lost after moving, is reported to
// the analyzer (onMovement), which looks again at once with that movement in the prompt: the AI, not the tracker,
// decides whether it is suspicious and raises the alert (with its notifications).
// Also keeps each camera's recent marks over time (AI marks and tracked ones, and the items in people's hands the
// person tracker follows: noteItems; marksBetween), which clips.js stores with an alert's video clip so the alert
// page draws them on the clip as it plays.
import { follow } from './stream.js';
import { decode, TRACK_W, TRACK_H } from './motion.js';
import { broadcast } from './events.js';

const W = TRACK_W, H = TRACK_H; // the grayscale working picture (the AI frame and the tracked frames; sub-stream
                               // pipelines make it themselves: stream.js PROFILES gray)
const TPL_MIN = 12, TPL_MAX = 40; // template side in working pixels: small marks get some context, big ones are sampled
const FPS = 5;                 // tracked frames a second
const SEARCH = 48;             // farthest a mark is searched from its last place, in working pixels, per frame
const ACCEPT = 0.6;            // normalized cross-correlation that still counts as the same object
const REFRESH = 0.8;           // above this the template takes in some of the new look (cash turns, light changes)
const LOST_FRAMES = 4;         // frames in a row below ACCEPT: the mark is lost (hidden, put away, carried off)
const MAX_TRACKS = 4;          // per camera
const MAX_UNCONFIRMED_MS = 90e3; // a mark the AI has not seen again for this long is dropped
const MOVE = 0.12;             // moved this far (share of the frame width) from where the AI saw it: report it
const GONE_AFTER = 0.04;       // lost after moving at least this far: report it as gone
const HISTORY_MS = 120e3;
const AI_MARKS_MS = 60e3;        // an AI look's other marks stay in the clip timeline this long at most
const JOIN_MS = 2000;            // a snapshot counts in a clip's merged timeline this long after it was made (as long as the
                                 // clip player draws one: public/js/core.js MARK_HOLD_S)

const cams = new Map();        // camId -> { tracks, unsub, lastAt, ai: { t, objects } (the last look's untracked marks) }
const history = new Map();     // camId -> [{ t, objects }] (newest last; a look's comes in late, with its frame's time)
const itemHistory = new Map(); // camId -> [{ t, objects }]: the items in people's hands (noteItems), newest last
let seq = 0, movementHandler = null;

// The analyzer's callback for movements: fn(camId, { label, from:[x,y], to:[x,y] | null, ms }), centers as 0-1.
export const onMovement = fn => { movementHandler = fn; };

// Recent marks per camera, for alert clips: each entry is everything marked at that moment (the last AI look's
// marks with the tracked ones where they are now). Kept HISTORY_MS.
function noteMarks(camId, t, objects) {
  const h = history.get(camId) || history.set(camId, []).get(camId);
  h.push({ t, objects: objects.map(o => ({ label: o.label, box: o.box.map(v => Math.round(v * 1000) / 1000), rules: o.rules })) });
  while (h.length && h[0].t < t - HISTORY_MS) h.shift();
}
// The items in people's hands the person tracker follows (people.js itemMarks, after each of its pictures: analyzer.js
// trackPeople), for alert clips: drawn red there (item), dashed once out of sight (dash).
export function noteItems(camId, t, items) {
  const h = itemHistory.get(camId) || itemHistory.set(camId, []).get(camId);
  h.push({ t, objects: items.map(o => ({ label: o.label, box: o.box.map(v => Math.round(v * 1000) / 1000), item: true, ...(o.hidden && { dash: true }) })) });
  while (h.length && h[0].t < t - HISTORY_MS) h.shift();
}
// Marks from `from` to `to` in time order, plus the last ones before `from` (what was on screen when the clip
// started; an item snapshot only while it counts, JOIN_MS). With items too, one timeline: at each moment either
// history has a snapshot, what each one has then (its snapshot of the last JOIN_MS), as the clip player shows one.
export function marksBetween(camId, from, to) {
  const part = (h, maxAge) => {
    const sorted = [...h].sort((a, b) => a.t - b.t), before = sorted.filter(m => m.t < from && from - m.t <= maxAge).at(-1);
    return [...(before ? [{ ...before, t: from }] : []), ...sorted.filter(m => m.t >= from && m.t <= to)];
  };
  const looks = part(history.get(camId) || [], Infinity), items = part(itemHistory.get(camId) || [], JOIN_MS);
  if (!items.length) return looks;
  const at = (h, t) => { let m = null; for (const x of h) { if (x.t > t) break; m = x; } return m && t - m.t <= JOIN_MS ? m.objects : []; };
  return [...new Set([...looks, ...items].map(m => m.t))].sort((a, b) => a - b).map(t => ({ t, objects: [...at(looks, t), ...at(items, t)] }));
}

// Grayscale picture W x H (box-averaged down, nearest up; boxes are fractions of the frame, so any aspect works).
function gray(img) {
  const w = W, h = H, d = new Float32Array(w * h), sx = img.width / w, sy = img.height / h;
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * sy), y1 = Math.max(y0 + 1, Math.floor((y + 1) * sy));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * sx), x1 = Math.max(x0 + 1, Math.floor((x + 1) * sx));
      let s = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) for (let xx = x0, i = (yy * img.width + x0) * 4; xx < x1; xx++, i += 4, n++) s += img.data[i] * 77 + img.data[i + 1] * 150 + img.data[i + 2] * 29;
      d[y * w + x] = s / n / 256;
    }
  }
  return { w, h, d };
}

// The template of a box (0-1 fractions) on a gray picture: at least TPL_MIN square around the box's center,
// sampled every `step` pixels so it is at most TPL_MAX samples a side.
function template(g, box) {
  const bw = Math.max(TPL_MIN, box[2] * g.w), bh = Math.max(TPL_MIN, box[3] * g.h);
  const cx = (box[0] + box[2] / 2) * g.w, cy = (box[1] + box[3] / 2) * g.h;
  const step = Math.max(1, Math.ceil(Math.max(bw, bh) / TPL_MAX)), tw = Math.max(2, Math.floor(bw / step)), th = Math.max(2, Math.floor(bh / step));
  const x = Math.round(Math.min(Math.max(0, cx - bw / 2), g.w - tw * step)), y = Math.round(Math.min(Math.max(0, cy - bh / 2), g.h - th * step));
  const t = new Float32Array(tw * th);
  for (let j = 0; j < th; j++) for (let i = 0; i < tw; i++) t[j * tw + i] = g.d[(y + j * step) * g.w + x + i * step];
  return { t, tw, th, step, x, y };
}

// Normalized cross-correlation of the template with the picture at top-left (x, y); -1..1, 0 on a flat patch.
function ncc(g, tp, x, y) {
  const { t, tw, th, step } = tp, n = tw * th;
  let si = 0, si2 = 0, st = 0, st2 = 0, sit = 0;
  for (let j = 0; j < th; j++) {
    const row = (y + j * step) * g.w + x;
    for (let i = 0; i < tw; i++) { const a = g.d[row + i * step], b = t[j * tw + i]; si += a; si2 += a * a; st += b; st2 += b * b; sit += a * b; }
  }
  const vi = si2 - si * si / n, vt = st2 - st * st / n;
  return vi < 1e-3 * n || vt < 1e-3 * n ? 0 : (sit - si * st / n) / Math.sqrt(vi * vt);
}

// Best place of the template near its last place: every 2 pixels, then every pixel around the best.
function search(g, tp) {
  const maxX = g.w - tp.tw * tp.step, maxY = g.h - tp.th * tp.step, R = Math.min(SEARCH, Math.max(16, tp.tw * tp.step * 1.5));
  let best = { x: tp.x, y: tp.y, s: -1 };
  const at = (x, y) => { if (x < 0 || y < 0 || x > maxX || y > maxY) return; const s = ncc(g, tp, x, y); if (s > best.s) best = { x, y, s }; };
  for (let dy = -R; dy <= R; dy += 2) for (let dx = -R; dx <= R; dx += 2) at(Math.round(tp.x + dx), Math.round(tp.y + dy));
  const c = best;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (dx || dy) at(c.x + dx, c.y + dy);
  return best;
}

const center = b => [b[0] + b[2] / 2, b[1] + b[3] / 2];
const dist = (a, b) => Math.hypot(a[0] - b[0], (a[1] - b[1]) * 9 / 16); // in frame widths

// Every AI look at a camera: `objects` ({ label, box, rules, track }) are its marks on the frame `jpeg` taken at t;
// those with track: true are followed until the next look. A mark close to one already tracked keeps its id and the
// place it was first seen, so slow carrying still adds up. The other marks stay in the clip timeline until the next
// look (at most AI_MARKS_MS).
export function noteLook(camId, jpeg, t, objects) {
  const c = cams.get(camId) || cams.set(camId, { tracks: [], unsub: null, lastAt: 0, ai: null }).get(camId);
  const withBox = objects.filter(o => o.box && o.box[2] > 0 && o.box[3] > 0);
  c.ai = { t, objects: withBox.filter(o => !o.track) };
  const marks = withBox.filter(o => o.track).slice(0, MAX_TRACKS);
  let g = null;
  if (marks.length) try { g = gray(decode(jpeg)); } catch { /* unreadable frame: nothing to track */ }
  c.tracks = g ? marks.map(o => {
    const old = c.tracks.find(x => x.label === o.label && dist(center(x.box), center(o.box)) < 0.08 && t - x.t0 < 60e3);
    return { id: old?.id || ++seq, label: o.label, rules: o.rules, box: o.box.slice(), tp: template(g, o.box), from: old?.from || center(o.box), t0: old?.t0 || t, confirmedAt: t, lost: 0, moved: old?.moved || false };
  }) : [];
  if (c.tracks.length && !c.unsub) c.unsub = follow(camId, 'sub', (jpeg, g) => onFrame(camId, c, jpeg, g));
  publish(camId, c, t);
  stopIfIdle(camId, c, t);
}

// pic: the frame's grayscale picture from ffmpeg (stream.js), else the JPEG is decoded here.
function onFrame(camId, c, jpeg, pic) {
  const now = Date.now();
  if (now - c.lastAt < 1000 / FPS || !c.tracks.length) return;
  c.lastAt = now;
  let g; try { g = pic?.length === W * H ? { w: W, h: H, d: pic } : gray(decode(jpeg)); } catch { return; }
  for (const tr of [...c.tracks]) {
    if (now - tr.confirmedAt > MAX_UNCONFIRMED_MS) { drop(c, tr); continue; }
    const m = search(g, tr.tp);
    if (m.s < ACCEPT) {
      if (++tr.lost >= LOST_FRAMES) {
        const away = dist(center(tr.box), tr.from);
        if (!tr.moved && away >= GONE_AFTER) report(camId, tr, null, now);
        drop(c, tr);
      }
      continue;
    }
    tr.lost = 0;
    const s = tr.tp.step, dx = (m.x - tr.tp.x) / g.w, dy = (m.y - tr.tp.y) / g.h;
    tr.box = [Math.min(1 - tr.box[2], Math.max(0, tr.box[0] + dx)), Math.min(1 - tr.box[3], Math.max(0, tr.box[1] + dy)), tr.box[2], tr.box[3]];
    tr.tp.x = m.x; tr.tp.y = m.y;
    if (m.s >= REFRESH) for (let j = 0; j < tr.tp.th; j++) for (let i = 0; i < tr.tp.tw; i++) { const k = j * tr.tp.tw + i; tr.tp.t[k] = tr.tp.t[k] * 0.85 + g.d[(m.y + j * s) * g.w + m.x + i * s] * 0.15; }
    if (!tr.moved && dist(center(tr.box), tr.from) >= MOVE) { tr.moved = true; report(camId, tr, center(tr.box), now); }
  }
  publish(camId, c, now);
  stopIfIdle(camId, c, now);
}

const drop = (c, tr) => { c.tracks = c.tracks.filter(x => x !== tr); };
function report(camId, tr, to, now) {
  try { movementHandler?.(camId, { label: tr.label, from: tr.from, to, ms: now - tr.t0 }); } catch (e) { console.warn('[track]', e.message); }
}
function publish(camId, c, t) {
  const objects = c.tracks.map(tr => ({ id: tr.id, label: tr.label, box: tr.box.map(v => Math.round(v * 1000) / 1000), rules: tr.rules, tracked: true }));
  noteMarks(camId, t, [...(c.ai && t - c.ai.t < AI_MARKS_MS ? c.ai.objects : []), ...objects]);
  if (objects.length || c.unsub) broadcast('track', { camId, t, objects });
}
function stopIfIdle(camId, c, t) {
  if (c.tracks.length || !c.unsub) return;
  c.unsub(); c.unsub = null;
  broadcast('track', { camId, t, objects: [] });
}

// Tracks of every camera, for /api/status.
export const trackStatus = () => Object.fromEntries([...cams].filter(([, c]) => c.tracks.length).map(([id, c]) => [id, c.tracks.map(tr => ({ id: tr.id, label: tr.label, box: tr.box, moved: tr.moved }))]));
