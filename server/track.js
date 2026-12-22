// Local tracking of AI-marked objects between AI looks (rules whose guide has `track`, e.g. cash: rules-catalog.js),
// and the cash path: where the cash goes, until it is in the register.
// The vision AI looks at a camera every N seconds and marks, say, the banknotes; this module then follows each mark
// on the camera's 'sub' frames (about 5 a second) by template matching (OpenCV's: cv.js GrayPicture, loaded on the
// first mark), so the mark moves with the cash on the live
// view and in alert clips. On a camera whose people the person tracker follows with their poses (a cash rule watches
// it: people.js hands), a mark within a hand's reach is in that hand, and when the template loses the cash there
// (folded into the hand, blurred as the hand moves) the mark goes where that hand goes, for CARRY_MS at most: cash in
// a hand is followed with the hand. Each mark keeps its path: its places, each with the hand it was in and whether it
// was inside one of the camera's register zones (the cash rule's zones there, the register or the cash drawer the
// operator marked: analyzer.js tillZonesOf). A mark that goes out of sight inside a register zone went into the
// register or the drawer: normal, it is not reported (and a look the tracker asked for about it that has not been made
// yet is called off). One that left a register zone and moved far from where the AI saw it (on a camera without
// register zones: one that moved far), or went out of sight after moving, in a hand or anywhere outside the register
// zones, is reported to the analyzer (onMovement) with its path in words, and the analyzer looks again at once with
// that as the reason for the look; every look at the camera also has the paths of the last PATH_TEXT_MS (cashText).
// The AI, not the tracker, decides whether it is suspicious and raises the alert (with its notifications).
// Also keeps each camera's recent marks over time (AI marks and tracked ones with their hand and state, and the items
// in people's hands the person tracker follows: noteItems; marksBetween), which clips.js stores with an alert's video
// clip so the alert page draws them on the clip as it plays; the live tiles and the clip player draw each tracked
// mark's trail (public/js/core.js withTrails, drawBoxes).
// The incident of an alert is in that timeline too, for every alert rule (owner, 2026-12-20: mark and draw the
// incidents of all alert rules in the alert clip and the extended video):
//  - the alert itself: a caption with its title at the top of the picture from its moment (noteAlert, ALERT_SHOW_MS),
//    whether or not the AI marked anything;
//  - the person it is about: the one the AI tied to the rule, as the person tracker follows them (notePeople,
//    noteIncident), drawn red with the rule's name from the start of the clip to its end, wherever they go. Without
//    the tracker (off, or it did not find them) the AI's own box stays, at the moment of its look;
//  - a thing that stays where it is (rules-catalog.js still: flames, a spill, a bag left behind, a blocked exit): the
//    AI's box, held until the camera's next look (STILL_MS at most), not only for the moment of the look.
// The cash watch (cash-watch.js: the hands and the cash in them, found on the server a few times a second) gives its
// marks here too (noteWatch): they go out with the tracked ones, in the same 'track' event and the same timeline,
// and its reports reach the analyzer the same way (signal).
// The same histories say where things were at a moment (peopleAt, itemsAt, watchNear): the marks on the pictures a
// look gives the AI, its frame and each moment of its motion strip (look-marks.js, analyzer.js lookDrawn, markStrip).
import { follow } from './stream.js';
import { decode, TRACK_W, TRACK_H } from './motion.js';
import { loadCv, cvReady, GrayPicture } from './cv.js';
import { broadcast } from './events.js';
import { inZone, where } from './zones.js';
import { hands, dur, SIDES } from './people.js';
import { overlap, between } from '../public/js/boxes.js';
import { personName } from './look-marks.js';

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
const MOVE = 0.12;             // followed this far (share of the frame width) from where the AI saw it (travelled): report it
const GONE_AFTER = 0.04;       // lost after moving at least this far: report it as gone
const HISTORY_MS = 180e3;        // marks kept per camera: longer than the longest extended video (clips.js: 60 s and one alert clip more) and its encoding
const AI_MARKS_MS = 60e3;        // an AI look's other marks stay in the clip timeline this long at most
const JOIN_MS = 2000;            // a snapshot counts in a clip's merged timeline this long after it was made (as long as the
                                 // clip player draws one: public/js/core.js MARK_HOLD_S)
// The cash path.
const LINK_MS = 1500;          // the cash was last seen at a hand this long ago at most: it is in that hand
const KEEP_HAND = 1.5;         // the hand it is in keeps it this many times that hand's reach away (people.js hands r)
const CARRY_MS = 8000;         // the template lost the cash in a hand: the mark goes with that hand this long at most
const PATH_MAX = 300;          // places kept per mark (a minute at FPS): the first one, where the AI saw it, always
const PATH_TEXT_MS = 30e3;     // a path that ended this recently is still in every look's prompt (cashText)
const END_SHOW_MS = 3000;      // the live tiles and clips draw where a path ended (and what became of it) this long
const STAGE_MIN_MS = 600;      // a stretch of a path this short between two others (a hand or a zone's edge passed) is not named
const TEXT_PATHS = 3, TEXT_STAGES = 5; // per prompt, per path

const WATCH_MS = 1500;         // the cash watch's marks count this long after their picture
// The incident in the clips.
const ALERT_SHOW_MS = 4000;    // an alert's caption is drawn this long from its moment
const STILL_MS = 30e3;         // a still thing's mark is held this long at most after the look that marked it
const INCIDENT_MS = 1500;      // the person tracker's picture nearest a look's frame counts as that frame within this long
const TAKEN_MS = 30e3;         // merchandise the item tracker followed this long before a look counts for its theft rules (itemTaken): it is on the alert's video then
const INCIDENT_OVERLAP = 0.2;  // the AI's box of a person and the tracker's are the same person from this much overlap

const cams = new Map();        // camId -> { tracks, ended, registers, unsub, lastAt, ai: { t, objects } (the last look's untracked marks), watch: { t, objects } (the cash watch's marks), counts }
const history = new Map();     // camId -> [{ t, objects }] (newest last; a look's comes in late, with its frame's time)
const itemHistory = new Map(); // camId -> [{ t, objects }]: the items in people's hands (noteItems), newest last
const peopleHistory = new Map(); // camId -> [{ t, people: [{ key, id, box, staff?, lost? }] }]: the people the person tracker follows (notePeople), newest last; lost: not found in that picture
const suspects = new Map();    // camId -> Map(person key -> Set of the rule names their incidents are of) (noteIncident)
const alertHistory = new Map(); // camId -> [{ t, title }]: the camera's alerts (noteAlert), newest last
let seq = 0, movementHandler = null;

// The analyzer's callback for a mark's movements: fn(camId, { id, label, from: [x, y], to: [x, y] | null, ms, end,
// text }), places as 0-1. end: 'moving' (it left a register zone, or moved far, and is in sight), 'hand' (out of sight
// in a hand), 'gone' (out of sight elsewhere), or 'register' (out of sight inside a register zone: normal; sent only
// for a mark reported before, so a look asked for about it can be called off); text: its path in words (pathWords).
// The cash watch's reports (cash-watch.js) come with { id, label, end: 'hand', reason }: the whole reason for the look.
export const onMovement = fn => { movementHandler = fn; };
export function signal(camId, m) { try { movementHandler?.(camId, m); } catch (e) { console.warn('[track]', e.message); } }

const round = b => b.map(v => Math.round(v * 1000) / 1000);
// Recent marks per camera, for alert clips: each entry is everything marked at that moment (the last AI look's
// marks with the tracked ones where they are now: with their id, the hand they are in and what became of them, as
// the live tiles draw them; the cash watch's hands, cash and state as it gave them). Kept HISTORY_MS.
// A snapshot that says what the one before it said, less than SAME_MS after it, is not kept (a camera whose watch
// sees nothing new several times a second: the clip player holds a snapshot two seconds anyway).
const WATCH_KEYS = ['hand', 'hot', 'pct', 'holds', 'cash', 'state'], SAME_MS = 1000;
const isWatch = o => !!(o.hand || o.cash || o.state);
const stored = o => ({ label: o.label, ...(o.box && { box: round(o.box) }), rules: o.rules, ...(o.still && { still: true }), ...((o.tracked || o.hand || o.cash) && { id: o.id }), ...(o.note && { note: o.note }), ...(o.held && { held: true }), ...(o.dash && { dash: true }), ...(o.at && { at: o.at }), ...Object.fromEntries(WATCH_KEYS.filter(k => o[k] !== undefined).map(k => [k, o[k]])) });
function noteMarks(camId, t, objects) {
  const h = history.get(camId) || history.set(camId, []).get(camId), marks = objects.map(stored), last = h.at(-1);
  if (last && t >= last.t && t - last.t < SAME_MS && JSON.stringify(last.objects) === JSON.stringify(marks)) return;
  h.push({ t, objects: marks });
  while (h.length && h[0].t < t - HISTORY_MS) h.shift();
}
// The items in people's hands the person tracker follows (people.js itemMarks, after each of its pictures: analyzer.js
// trackPeople), for alert clips: drawn red there (item) with where it went (id: core.js withTrails), dashed once out of
// sight (dash). name and who (its kind and its person's letter) and unseen (the tracker's guess) are for the AI's
// picture (itemsAt).
export function noteItems(camId, t, items) {
  const h = itemHistory.get(camId) || itemHistory.set(camId, []).get(camId);
  h.push({ t, objects: items.map(o => ({ label: o.label, box: round(o.box), item: true, ...(o.id && { id: `i${o.id}` }), ...(o.hidden && { dash: true }), ...(o.unseen && { unseen: true }), ...(o.name && { name: o.name, who: o.who }) })) });
  while (h.length && h[0].t < t - HISTORY_MS) h.shift();
}
// The people the person tracker follows on a camera (people.js peopleMarks, after each of its pictures: analyzer.js
// trackPeople), for the incidents in alert clips: each with a key of their own (the tracker's letters are used again).
export const personKey = p => `${p.id}${p.since}`; // of one of people.js peopleMarks' people
export function notePeople(camId, t, people) {
  const h = peopleHistory.get(camId) || peopleHistory.set(camId, []).get(camId);
  h.push({ t, people: people.map(p => ({ key: personKey(p), id: p.id, box: round(p.box), ...(p.staff && { staff: true }), ...(p.lost && { lost: true }) })) });
  while (h.length && h[0].t < t - HISTORY_MS) h.shift();
  const who = suspects.get(camId);
  if (who) for (const k of [...who.keys()]) if (!h.some(e => e.people.some(p => p.key === k))) who.delete(k);
}
// A look at the frame taken at t raised an alert (or a check, or matched in the alert's cooldown) of the rule called
// name, and tied these people to it (boxes: the AI's, [x, y, w, h]). Each is the person the tracker had there at that
// moment (the most overlapping one, INCIDENT_OVERLAP at least): the clips draw that person as the incident's,
// before the look and after it (marksBetween), and the tracker's box takes the place of the AI's own one there.
// The snapshot of a camera's history (h: [{ t, ... }]) nearest the moment t, no farther from it than within; or null.
function nearest(h, t, within) {
  let snap = null;
  for (const e of h || []) if (Math.abs(e.t - t) <= within && (!snap || Math.abs(e.t - t) < Math.abs(snap.t - t))) snap = e;
  return snap;
}
// The person of a tracker's snapshot whom a box (the AI's, of a person) is about: the most overlapping one, or null.
function personAt(snap, box) {
  const [best] = snap.people.map(p => ({ p, v: overlap(p.box, box) })).sort((a, b) => b.v - a.v);
  return best && best.v >= INCIDENT_OVERLAP ? best.p : null;
}
// Whether the item tracker saw merchandise being taken from its place on a camera (people.js followItems: it follows
// nothing else), in the TAKEN_MS before a look's frame at t or since, by the people the look ties to its rule (boxes:
// the AI's, [x, y, w, h]; whom the tracker has standing elsewhere in the picture then does not count; no box: anyone).
// true: that item is in the alert's clips (noteItems). null: it cannot say: it had no picture of the camera with
// people in it then, or one of these people is staff, whose items it does not follow.
export function itemTaken(camId, t, boxes) {
  const snap = nearest(peopleHistory.get(camId), t, INCIDENT_MS), who = snap ? boxes.map(b => personAt(snap, b)).filter(Boolean) : [];
  if (!snap || who.some(p => p.staff)) return null;
  const others = new Set(who.length ? snap.people.filter(p => !who.includes(p)).map(p => p.id) : []);
  return (itemHistory.get(camId) || []).some(e => e.t >= t - TAKEN_MS && e.objects.some(o => !others.has(o.who)));
}
// The people an alert of a rule about a person is about when the AI tied none of its boxes to the rule, so that the
// alert's picture and its clips draw them all the same (of the shoplifting alerts on AMOCO of 2026-12-21 looked at,
// every one had its person listed and tied to nothing: the clips showed the caption and nobody). boxes: the AI's boxes
// of the people in the frame taken at t; text: its words about the match (summary and evidence). In this order: whom
// those words name by the tracker's letter ("Person B", as the marks on its picture name them); the only person the
// AI boxed; the only one the tracker has there then; who holds merchandise the item tracker follows, or had it go out
// of sight on them. staff: false leaves staff out of the tracker's people (a rule about customers taking goods).
// Each as the AI's own box of that person where it gave one (the same array: the caller ties that object), else the
// tracker's box. [] when none of these says who.
const NAMED = /\b(?:[Pp]erson|[Ee]mployee)\s+([A-Z]|P\d+)\b/g;
// The tracker's letters of the people some words name ("person B", as the marks, the cues and the AI's answers do).
export const namedIn = text => new Set([...String(text || '').matchAll(NAMED)].map(m => m[1]));
export function incidentPeople(camId, t, text, boxes, { staff = true } = {}) {
  const people = peopleAt(camId, t).filter(p => staff || !p.staff), by = ids => people.filter(p => ids.has(p.id));
  const own = p => boxes.map(b => ({ b, v: overlap(b, p.box) })).sort((x, y) => y.v - x.v).find(x => x.v >= INCIDENT_OVERLAP)?.b || p.box;
  const said = by(namedIn(text));
  if (!said.length && boxes.length === 1) return [boxes[0]];
  const who = said.length ? said : people.length === 1 ? people : by(new Set((nearest(itemHistory.get(camId), t, INCIDENT_MS)?.objects || []).map(o => o.who)));
  return [...new Set(who.map(own))];
}
// The people the person tracker had on a camera at the moment t ([{ key, id, box, staff? }]), for the marks on the
// pictures a look gives the AI (look-marks.js): between two of its pictures (about a second apart) each person is
// where they were on the way from the one to the other, so a box on a moment of the motion strip is on the person,
// not where they stood half a second before; with a picture on one side only (within ms of t at most), as that one has them.
export function peopleAt(camId, t, within = INCIDENT_MS) {
  let a = null, b = null;
  for (const e of peopleHistory.get(camId) || []) { if (e.t <= t) { if (t - e.t <= within) a = e; } else { if (e.t - t <= within) b = e; break; } }
  if (!a || !b) return (a || b)?.people || [];
  const k = (t - a.t) / (b.t - a.t), [near, far] = k < 0.5 ? [a, b] : [b, a];
  return near.people.map(p => { const q = far.people.find(x => x.key === p.key); if (!q) return p; const [from, to] = near === a ? [p, q] : [q, p]; return { ...p, box: round(between(from.box, to.box, k)) }; });
}
// Where the person tracker found one person (key: peopleAt's) on a camera in its pictures from `from` to `to`:
// [{ t, box }], oldest first; a picture it did not find them in (lost: drawn at their last place for a moment) is not
// one. For the person's track sheet (analyzer.js trackSheet), whose moments are those very pictures.
export const personPath = (camId, key, from, to) => (peopleHistory.get(camId) || []).filter(e => e.t >= from && e.t <= to)
  .map(e => ({ t: e.t, box: e.people.find(p => p.key === key && !p.lost)?.box })).filter(x => x.box);
// The items in people's hands at the moment t, for the same marks: the held ones of the tracker's picture nearest t
// (not those out of sight), each where it was seen: on its way between the pictures before and after t it was seen in
// (as peopleAt), else as that nearest picture has it, unless it is the tracker's guess there (unseen: no box then).
export function itemsAt(camId, t, within = INCIDENT_MS) {
  const h = (itemHistory.get(camId) || []).filter(e => Math.abs(e.t - t) <= within), of = (e, id) => e?.objects.find(o => o.id === id && !o.dash && !o.unseen);
  return (nearest(h, t, within)?.objects || []).filter(o => !o.dash).map(o => {
    const a = o.id && h.findLast(e => e.t <= t && of(e, o.id)), b = o.id && h.find(e => e.t > t && of(e, o.id));
    return a && b ? { ...o, box: round(between(of(a, o.id).box, of(b, o.id).box, (t - a.t) / (b.t - a.t))) } : o.unseen ? null : o;
  }).filter(Boolean);
}
// The cash watch's hands and cash nearest the moment t (within ms of it at most), for a moment of the motion strip.
export const watchNear = (camId, t, within) => (nearest((history.get(camId) || []).filter(e => e.objects.some(isWatch)), t, within)?.objects || []).filter(o => o.box && (o.hand || o.cash));
export function noteIncident(camId, t, name, boxes) {
  const snap = nearest(peopleHistory.get(camId), t, INCIDENT_MS);
  if (!snap) return;
  const who = suspects.get(camId) || suspects.set(camId, new Map()).get(camId);
  for (const box of boxes) {
    const best = personAt(snap, box);
    if (!best) continue;
    (who.get(best.key) || who.set(best.key, new Set()).get(best.key)).add(name);
    const same = o => !o.id && !!o.box && o.box.every((v, i) => Math.abs(v - box[i]) < 0.002);
    for (const e of history.get(camId) || []) if (e.t >= t - 1 && e.objects.some(same)) e.objects = e.objects.filter(o => !same(o));
    const c = cams.get(camId);
    if (c?.ai) c.ai.objects = c.ai.objects.filter(o => !same(o));
  }
}
// An alert of a camera, raised for the frame taken at t (alerts.js makeAlert: every alert, of a rule, a plate or a
// face): the clips say so at that moment, with its title.
export function noteAlert(camId, t, title) {
  const h = alertHistory.get(camId) || alertHistory.set(camId, []).get(camId);
  h.push({ t, title: String(title || 'Alert').slice(0, 80) });
  while (h.length && h[0].t < t - HISTORY_MS) h.shift();
}
// Marks from `from` to `to` in time order, plus the last ones before `from` (what was on screen when the clip
// started; an item snapshot only while it counts, JOIN_MS). With items or an incident too, one timeline: at each
// moment any of them has a snapshot, what each one has then (its snapshot of the last JOIN_MS), as the clip player
// shows one. The incident's: the people it is about where the tracker had them (suspects), the still things held
// from their look to the next (STILL_MS), and the alerts' captions (ALERT_SHOW_MS).
export function marksBetween(camId, from, to) {
  const part = (h, maxAge) => {
    const sorted = [...h].sort((a, b) => a.t - b.t), before = sorted.filter(m => m.t < from && from - m.t <= maxAge).at(-1);
    return [...(before ? [{ ...before, t: from }] : []), ...sorted.filter(m => m.t >= from && m.t <= to)];
  };
  const looks = part(history.get(camId) || [], AI_MARKS_MS), items = part(itemHistory.get(camId) || [], JOIN_MS);
  const held = [];
  looks.forEach((m, i) => {
    const still = m.objects.filter(o => o.still), end = Math.min(to, looks[i + 1]?.t ?? Infinity, m.t + STILL_MS);
    if (still.length) for (let t = m.t; t === m.t || t < end; t += JOIN_MS) held.push({ t, objects: still });
  });
  const plain = held.length ? looks.map(m => ({ t: m.t, objects: m.objects.filter(o => !o.still) })) : looks;
  const who = suspects.get(camId);
  const people = !who?.size ? [] : part(peopleHistory.get(camId) || [], JOIN_MS)
    .map(m => ({ t: m.t, objects: m.people.filter(p => who.has(p.key)).map(p => ({ label: `${personName(p.staff)} ${p.id}`, box: p.box, person: true, alert: true, note: [...who.get(p.key)].join(', ') })) }))
    .filter(m => m.objects.length);
  const titles = new Map();
  for (const a of alertHistory.get(camId) || []) if (a.t >= from && a.t <= to) for (let t = a.t; t < a.t + ALERT_SHOW_MS; t += JOIN_MS) titles.set(t, [...(titles.get(t) || []), a.title]);
  const captions = [...titles].sort((a, b) => a[0] - b[0]).map(([t, list]) => ({ t, objects: [{ label: 'alert', state: 'alert', note: [...new Set(list)].join(' · ') }] }));
  const sources = [plain, items, people, held, captions].filter(s => s.length);
  if (sources.every(s => s === looks)) return looks;
  const at = (h, t) => { let m = null; for (const x of h) { if (x.t > t) break; m = x; } return m && t - m.t <= JOIN_MS ? m.objects : []; };
  return [...new Set(sources.flat().map(m => m.t))].sort((a, b) => a - b).map(t => ({ t, objects: sources.flatMap(h => at(h, t)) }));
}

// The template of a box (0-1 fractions) on the working picture (cv.js GrayPicture): at least TPL_MIN square around
// the box's center, at most TPL_MAX a side (a bigger box's from the picture scaled down by a whole k).
function template(g, box) {
  const bw = Math.max(TPL_MIN, box[2] * W), bh = Math.max(TPL_MIN, box[3] * H);
  const cx = (box[0] + box[2] / 2) * W, cy = (box[1] + box[3] / 2) * H;
  const k = Math.max(1, Math.ceil(Math.max(bw, bh) / TPL_MAX)), tw = Math.max(2, Math.floor(bw / k)), th = Math.max(2, Math.floor(bh / k));
  return g.template(cx - tw * k / 2, cy - th * k / 2, tw, th, k);
}
// How far a template is searched from its last place, in working pixels: half again its size, from 16 to SEARCH.
const reach = tp => Math.min(SEARCH, Math.max(16, tp.tw * tp.k * 1.5));

const center = b => [b[0] + b[2] / 2, b[1] + b[3] / 2];
const dist = (a, b) => Math.hypot(a[0] - b[0], (a[1] - b[1]) * 9 / 16); // in frame widths
// How far the tracker followed a mark (tr) or an ended path (p) from where the AI saw it, in frame widths: its box
// from its from, which a new mark of it moves by as much as that mark moves its box (noteLook).
const travelled = p => dist(center(p.box), p.from);
// Which of the camera's register zones a point is inside (its index), or -1.
const zoneOf = (p, zones) => zones.findIndex(z => inZone(p, z));
const sameHand = (a, b) => !!a && !!b && a.id === b.id && a.side === b.side;
const camOf = camId => cams.get(camId) || cams.set(camId, { tracks: [], ended: [], registers: [], unsub: null, lastAt: 0, ai: null, counts: { paths: 0, left: 0, register: 0, hand: 0, gone: 0, reported: 0 } }).get(camId);

// Every AI look at a camera: `objects` ({ label, box, rules, track }) are its marks on the frame `jpeg` taken at t;
// those with track: true are followed until the next look. A mark close to one already tracked keeps its id and its
// path, and the box moves to the new mark. That is no movement of the cash (a model's boxes of the same cash vary
// from look to look: google/gemma-3-27b-it's boxes of cash lying in the MOBIL drawer wandered 14 % of the frame
// width over six looks, 2026-12-20): where it was first seen moves by as much, so only what the tracker followed
// adds up, across looks too (travelled). The other marks stay in the clip timeline
// until the next look (at most AI_MARKS_MS). registers: the camera's register zones (polygons: analyzer.js
// tillZonesOf), where cash that goes out of sight went into the register.
export function noteLook(camId, jpeg, t, objects, registers = []) {
  const c = camOf(camId);
  c.registers = registers;
  const withBox = objects.filter(o => o.box && o.box[2] > 0 && o.box[3] > 0);
  c.ai = { t, objects: withBox.filter(o => !o.track) };
  const marks = withBox.filter(o => o.track).slice(0, MAX_TRACKS);
  // OpenCV is loaded at the first mark to follow (cv.js: about 0.2 s): this look's marks are taken once it is.
  if (marks.length && !cvReady()) { loadCv().then(() => noteLook(camId, jpeg, t, objects, registers), e => console.warn('[track] OpenCV could not be loaded:', e.message)); return; }
  let g = null;
  if (marks.length) try { g = new GrayPicture(decode(jpeg), W, H); } catch { /* unreadable frame: nothing to track */ }
  const claimed = new Set();
  const next = g ? marks.map(o => {
    const old = c.tracks.find(x => !claimed.has(x) && x.label === o.label && dist(center(x.box), center(o.box)) < 0.08 && t - x.t0 < 60e3);
    if (old) claimed.add(old); else c.counts.paths++;
    const shift = old && center(o.box).map((v, i) => v - center(old.box)[i]);
    const tr = { id: old?.id || ++seq, label: o.label, rules: o.rules, box: o.box.slice(), tp: template(g, o.box), from: old ? old.from.map((v, i) => v + shift[i]) : center(o.box), t0: old?.t0 || t, confirmedAt: t, lost: 0, moved: old?.moved || false, reported: old?.reported || false, path: old?.path || [], hand: old?.hand || null, handAt: old?.handAt || 0, handPt: old?.handPt || null, carried: 0 };
    if (!old) addPoint(c, tr, t);
    return tr;
  }) : [];
  g?.free();
  c.tracks = next; // a mark this look did not mark again is dropped (the AI no longer sees it there): no outcome
  if (c.tracks.length && !c.unsub) c.unsub = follow(camId, 'sub', (jpeg, g) => trackFrame(camId, jpeg, g));
  publish(camId, c, t);
  stopIfIdle(camId, c, Date.now()); // t is the look's frame, seconds ago: a path that ended since is still drawn
}

// One tracked frame of a camera (its JPEG, and pic: the frame's grayscale picture from ffmpeg, stream.js; else the
// JPEG is decoded here), at most FPS a second; now: when it came (the tests give it).
export function trackFrame(camId, jpeg, pic, now = Date.now()) {
  const c = cams.get(camId);
  if (!c || now - c.lastAt < 1000 / FPS) return;
  c.lastAt = now;
  if (c.tracks.length && cvReady()) {
    let g; try { g = new GrayPicture(pic?.length === W * H ? pic : decode(jpeg), W, H); } catch { return; }
    try {
      const hs = hands(camId, now);
      for (const tr of [...c.tracks]) {
        if (now - tr.confirmedAt > MAX_UNCONFIRMED_MS) { c.tracks = c.tracks.filter(x => x !== tr); continue; }
        step(camId, c, tr, g, hs, now);
      }
    } finally { g.free(); }
  }
  publish(camId, c, now);
  stopIfIdle(camId, c, now);
}

// A mark on one tracked frame (g: its gray picture; hs: the hands the person tracker sees now, people.js hands):
// found by its template, or carried by the hand it is in, or lost (its path ends: endPath).
function step(camId, c, tr, g, hs, now) {
  const m = g.match(tr.tp, reach(tr.tp));
  if (m.s >= ACCEPT) {
    tr.lost = 0; tr.carried = 0;
    const dx = (m.x - tr.tp.x) / W, dy = (m.y - tr.tp.y) / H;
    tr.box = [Math.min(1 - tr.box[2], Math.max(0, tr.box[0] + dx)), Math.min(1 - tr.box[3], Math.max(0, tr.box[1] + dy)), tr.box[2], tr.box[3]];
    tr.tp.x = m.x; tr.tp.y = m.y;
    if (m.s >= REFRESH) g.blend(tr.tp, 0.15);
    // The hand it is in now: the nearest within its reach (the one it was in keeps it a little farther, so a hand at
    // the edge of its reach does not flicker); none once it was seen away from hands for LINK_MS.
    const h = holder(hs, center(tr.box), tr.hand);
    if (h) { tr.hand = { id: h.id, side: h.side }; tr.handAt = now; tr.handPt = h.at; }
    else if (tr.hand && now - tr.handAt > LINK_MS) { tr.hand = null; tr.handPt = null; }
  } else {
    // Out of the template's sight: in the hand it was just in (seen there within LINK_MS), it goes where that hand
    // goes, for CARRY_MS at most; else, or once that hand is no longer found, it is lost. Cash that goes out of sight
    // inside a register zone is not carried: it was put in the register (the empty hand leaves without it).
    const inside = (tr.path.at(-1)?.zone ?? -1) >= 0;
    const h = !inside && tr.hand && (tr.carried || now - tr.handAt <= LINK_MS) ? hs.find(x => sameHand(x, tr.hand)) : null;
    if (h && (!tr.carried || now - tr.carried < CARRY_MS)) { tr.carried ||= now; tr.handAt = now; tr.handPt = h.at; tr.lost = 0; moveTo(tr, h.at); }
    else if (tr.carried || ++tr.lost >= LOST_FRAMES) { endPath(camId, c, tr, now); return; }
    else return; // a frame or two without it: it stays where it was
  }
  addPoint(c, tr, now);
  const last = tr.path.at(-1), zoned = c.registers.length > 0;
  // Carried out of sight in its hand into a register zone: the hand took it to the register (should that hand then
  // go to a pocket, that is the person tracker's pocket cue: people.js).
  if (tr.carried && last.zone >= 0) { endPath(camId, c, tr, now); return; }
  // Moved far from where the AI saw it: reported once, unless the camera has register zones and it never left one
  // (cash carried to the register, or about in it, is the normal way of cash) or is inside one now.
  const left = zoned && last.zone < 0 && tr.path.some(p => p.zone >= 0);
  if (!tr.moved && last.zone < 0 && (!zoned || left) && travelled(tr) >= MOVE) { tr.moved = true; if (left) c.counts.left++; report(camId, c, tr, null, now); }
}

// The hand that holds cash whose middle is at p: the nearest hand within its reach (KEEP_HAND times that for the hand
// it was in), or null.
function holder(hs, p, was) {
  let best = null, bd = Infinity;
  for (const h of hs) {
    const d = dist(h.at, p);
    if (d <= h.r * (sameHand(h, was) ? KEEP_HAND : 1) && d < bd) { best = h; bd = d; }
  }
  return best;
}
// The mark's box moved to have its middle at p (the hand the cash is out of sight in), and its template's search with it.
function moveTo(tr, p) {
  const b = tr.box, [ox, oy] = center(b), tp = tr.tp;
  tr.box = [Math.min(1 - b[2], Math.max(0, p[0] - b[2] / 2)), Math.min(1 - b[3], Math.max(0, p[1] - b[3] / 2)), b[2], b[3]];
  const [nx, ny] = center(tr.box);
  tp.x = Math.min(W - tp.tw * tp.k, Math.max(0, Math.round(tp.x + (nx - ox) * W)));
  tp.y = Math.min(H - tp.th * tp.k, Math.max(0, Math.round(tp.y + (ny - oy) * H)));
}
// A place of a mark's path: where its middle is at t, the register zone it is inside (-1: none), the hand it is in
// (h: { id, side }, or null) and whether that hand hides it (carried).
function addPoint(c, tr, t) {
  const p = round(center(tr.box));
  tr.path.push({ t, c: p, zone: zoneOf(p, c.registers), h: tr.hand, ...(tr.carried && { carried: true }) });
  if (tr.path.length > PATH_MAX) tr.path.splice(1, 1);
}

// A mark went out of sight: its path ends, inside a register zone ('register': into the register or the drawer), in
// the hand it was in ('hand') or elsewhere ('gone'). Kept PATH_TEXT_MS for the prompt (cashText), drawn END_SHOW_MS
// where it ended. Reported when it moved (GONE_AFTER) and did not end in the register; one that did and was reported
// before is reported too, so the look asked for about it can be called off.
function endPath(camId, c, tr, now) {
  c.tracks = c.tracks.filter(x => x !== tr);
  const last = tr.path.at(-1) || { c: round(center(tr.box)), zone: zoneOf(center(tr.box), c.registers) };
  const inHand = tr.hand && (tr.carried || now - tr.handAt <= LINK_MS + LOST_FRAMES * 1000 / FPS) ? tr.hand : null;
  const end = last.zone >= 0 ? 'register' : inHand ? 'hand' : 'gone';
  const p = { id: tr.id, label: tr.label, rules: tr.rules, box: tr.box, path: tr.path, from: tr.from, t0: tr.t0, hand: inHand, end, endedAt: now };
  c.ended = [...c.ended.filter(x => now - x.endedAt <= PATH_TEXT_MS), p].slice(-2 * TEXT_PATHS);
  c.counts[end]++;
  if (end === 'register' ? tr.reported : travelled(tr) >= GONE_AFTER) report(camId, c, tr, p, now);
}
function report(camId, c, tr, ended, now) {
  if (!ended || ended.end !== 'register') { tr.reported = true; c.counts.reported++; }
  const to = ended ? null : center(tr.box);
  signal(camId, { id: tr.id, label: tr.label, from: tr.from, to, ms: now - tr.t0, end: ended?.end || 'moving', text: pathWords(ended || tr, now, c.registers.length > 0) });
}

// A path in words, for the prompt (cashText) and the reason for a look (report): where the AI marked it and in what
// (a hand, a register zone), then each stretch of it in another hand or zone, and where it is now or went out of
// sight. zoned: the camera has register zones (else nothing is said about zones). p: a mark (tr) or an ended path.
// A place's state, after its place (", in person A's right hand, inside a register zone"), or '' (no hand the
// tracker sees it in, no zones: the tracker cannot tell whether a hand it does not see holds it).
const handWords = h => `person ${h.id}'s ${SIDES[h.side]} hand`;
function stateWords(q, zoned) {
  const hand = q.h ? `in ${handWords(q.h)}${q.carried ? ' (out of sight in it: the tracker followed the hand)' : ''}` : '';
  const zone = zoned ? (q.zone >= 0 ? 'inside a register zone' : 'outside the register zones') : '';
  return [hand, zone].filter(Boolean).map(s => ', ' + s).join('');
}
// A path's stretches: its places in a row in the same hand and zone state, the short ones between two others left out
// (STAGE_MIN_MS), at most TEXT_STAGES (the first and the last ones). A first one that short in no hand, followed by
// one in a hand in the same zone state, is that one's start: the AI's frame, before the tracker's first frame found
// the hand the cash was in.
function stagesOf(path) {
  const key = q => `${q.zone >= 0}|${q.h ? q.h.id + q.h.side : ''}|${!!q.carried}`, all = [];
  for (const q of path) { const k = key(q), s = all.at(-1); if (s?.k === k) s.end = q; else all.push({ k, q, end: q }); }
  const [a, b] = all;
  if (b && a.end.t - a.q.t < STAGE_MIN_MS && !a.q.h && b.q.h && (a.q.zone >= 0) === (b.q.zone >= 0)) { b.q = { ...b.q, t: a.q.t, c: a.q.c }; all.shift(); }
  const out = [];
  for (const s of all.filter((s, i) => i === 0 || i === all.length - 1 || s.end.t - s.q.t >= STAGE_MIN_MS)) { const o = out.at(-1); if (o?.k === s.k) o.end = s.end; else out.push(s); }
  return out.length > TEXT_STAGES ? [out[0], ...out.slice(-(TEXT_STAGES - 1))] : out;
}
const ago = ms => ms < 1000 ? 'just now' : `${dur(ms)} ago`;
function pathWords(p, now, zoned) {
  const stages = stagesOf(p.path), last = p.path.at(-1);
  if (!last) return '';
  const parts = stages.map((s, i) => `${i ? '' : 'marked '}${ago(now - s.q.t)} at the ${where(s.q.c)}${stateWords(s.q, zoned)}`);
  const outside = zoned ? ', outside the register zones' : '';
  if (p.end === 'register') parts.push(`went out of sight inside a register zone ${ago(now - p.endedAt)} (into the register or the cash drawer)`);
  else if (p.end === 'hand') parts.push(`went out of sight with ${handWords(p.hand)} ${ago(now - p.endedAt)} at the ${where(last.c)}${outside}`);
  else if (p.end === 'gone') parts.push(`went out of sight ${ago(now - p.endedAt)} at the ${where(last.c)}${outside}`);
  return parts.join('; then ') + (p.end ? '' : `; now at the ${where(last.c)}`);
}

// What the cash tracker followed on a camera lately, for every look's prompt there ('' when nothing to say): the
// paths of the marks it follows now and of those that went out of sight in the last PATH_TEXT_MS, of those in a
// hand or followed GONE_AFTER or farther (travelled; a mark lost where the AI saw it says nothing about where the
// cash went), newest first (TEXT_PATHS at most), and what such paths can and cannot say.
const told = p => !!p.hand || travelled(p) >= GONE_AFTER;
export function cashText(camId, now = Date.now()) {
  const c = cams.get(camId);
  if (!c) return '';
  const zoned = c.registers.length > 0;
  const shown = [...c.tracks.filter(told).map(p => ({ p, t: now })), ...c.ended.filter(p => now - p.endedAt <= PATH_TEXT_MS && told(p)).map(p => ({ p, t: p.endedAt }))]
    .sort((a, b) => b.t - a.t).slice(0, TEXT_PATHS);
  if (!shown.length) return '';
  const what = shown[0].p.label, What = what[0].toUpperCase() + what.slice(1);
  return `${What} the server's motion tracker followed on this camera since the earlier looks (it follows the ${what} you marked about ${FPS} times a second, and the hands of the people its person detector follows, named by that detector's letters; times and places are measured${zoned ? ", and the register zones are the cash rule's zones the operator marked: the register or the cash drawer" : ''}): ${shown.map(({ p }, i) => `${what} ${i + 1}: ${pathWords(p, now, zoned)}`).join('. ')}. ${zoned ? `${What} that went out of sight inside a register zone went into the register or the drawer: normal. ` : ''}${What} that went out of sight in a hand or anywhere ${zoned ? 'outside the register zones' : 'else'} may have gone into a pocket, clothing or a bag, or was put away, covered or handed to a customer: look in the picture for where it is. These paths say where the ${what} went, not why: they are no evidence by themselves.`;
}
// Whether cash the tracker follows on the camera is in someone's hand now: the person tracker then gets its pictures
// twice as often (analyzer.js HELD_TRACK_MS), so the hand is followed closely.
export const cashInHand = (camId, now = Date.now()) => !!cams.get(camId)?.tracks.some(tr => tr.hand && now - tr.handAt <= LINK_MS);

// A tracked mark as the live tiles and clips draw it (public/js/core.js drawBoxes): its box and id (drawn with its
// trail); while it is in a hand, held (red), with the hand (note: 'A right hand') and where that hand is (at), dashed
// while the hand hides it; 'at register' while it is inside a register zone in no hand. A path that ended, drawn
// END_SHOW_MS where it ended, dashed: 'into register', 'out of sight · A right hand' (red) or 'out of sight'.
const handName = h => `${h.id} ${SIDES[h.side]} hand`;
function markOf(tr) {
  const zone = tr.path.at(-1)?.zone ?? -1;
  return { id: tr.id, label: tr.label, box: round(tr.box), rules: tr.rules, tracked: true, ...(tr.hand ? { held: true, note: handName(tr.hand), ...(tr.handPt && { at: tr.handPt }) } : zone >= 0 && { note: 'at register' }), ...(tr.carried && { dash: true }) };
}
const endMark = p => ({ id: p.id, label: p.label, box: round(p.box), rules: p.rules, tracked: true, dash: true, note: p.end === 'register' ? 'into register' : p.end === 'hand' ? `out of sight · ${handName(p.hand)}` : 'out of sight', ...(p.end === 'hand' && { held: true }) });
const showing = (c, t) => c.ended.filter(p => t - p.endedAt <= END_SHOW_MS && t >= p.endedAt);
function publish(camId, c, t) {
  const objects = [...c.tracks.map(markOf), ...showing(c, t).map(endMark), ...(c.watch && Math.abs(t - c.watch.t) < WATCH_MS ? c.watch.objects : [])];
  noteMarks(camId, t, [...(c.ai && t - c.ai.t < AI_MARKS_MS ? c.ai.objects : []), ...objects]);
  if (objects.length || c.unsub) broadcast('track', { camId, t, objects });
}
function stopIfIdle(camId, c, t) {
  if (c.tracks.length || showing(c, t).length || !c.unsub) return;
  c.unsub(); c.unsub = null;
  broadcast('track', { camId, t, objects: [] });
}

// The cash watch's marks of a picture taken at t (cash-watch.js publish: hands, the cash in them, the state): sent
// out at once with the tracked marks, and with them on every tracked frame while they are fresh (WATCH_MS). They
// are in the clips' timeline at their picture's time, as every mark is, so an alert clip and its extended video
// (clips.js clipMarks) play them where the hands were. The detector takes a moment over a picture: the snapshots made
// meanwhile (tracked frames after t) carry the watch's marks of the picture before, and get these instead, so that a
// clip never shows a hand jump back.
// The cash watch's hands and cash as they stood at t (the latest snapshot up to WATCH_LAG_MS after it, while it counts
// in a clip too: JOIN_MS), for the picture a look gives the AI (analyzer.js draws them on it).
const WATCH_LAG_MS = 300;
export function watchAt(camId, t) {
  let m = null;
  for (const e of history.get(camId) || []) if (e.t <= t + WATCH_LAG_MS && (!m || e.t > m.t)) m = e;
  return m && t - m.t <= JOIN_MS ? m.objects.filter(o => o.box && (o.hand || o.cash)) : [];
}
export function noteWatch(camId, t, objects) {
  const c = camOf(camId), marks = objects.map(stored);
  for (const e of history.get(camId) || []) if (e.t > t) e.objects = [...e.objects.filter(o => !isWatch(o)), ...marks];
  c.watch = { t, objects };
  publish(camId, c, t);
}
// Where the marks the tracker follows on a camera are now (their middles), for the cash watch's state.
export const cashPlaces = camId => (cams.get(camId)?.tracks || []).map(tr => center(tr.box));

// Tracks of every camera, for /api/status: each mark where it is, whether it moved far, the hand it is in and whether
// that hand hides it, and how many places its path has.
export const trackStatus = () => Object.fromEntries([...cams].filter(([, c]) => c.tracks.length).map(([id, c]) => [id, c.tracks.map(tr => ({ id: tr.id, label: tr.label, box: tr.box, moved: tr.moved, hand: tr.hand ? handName(tr.hand) : '', carried: !!tr.carried, points: tr.path.length }))]));
// A camera's cash paths since the server started (analyzer.js aiStatus), or null when the tracker never followed a
// mark there: now (followed now), paths (marks it began to follow), left (of them, reported for leaving a register
// zone), register (went out of sight inside one), hand (out of sight in a hand), gone (out of sight elsewhere),
// reported (movements reported for a look at once).
export const cashStatus = camId => { const c = cams.get(camId); return c?.counts.paths ? { now: c.tracks.length, ...c.counts } : null; };
