// The cash watch: hands, and the cash in them, found on the server itself in every picture a camera gives (its AI
// frames: one or two a second), on the cameras a cash rule watches (rules-catalog.js `track`). No AI call is made for it.
// Its times are set to that rate (measured on MOBIL, 2026-12-20: about 1.4 frames a second a camera, so a hand is
// found every 0.7 s at best, and with one missed picture every 1.4 s): a hand stays followed over two missed
// pictures (GONE_MS), drawn over one (SHOW_MS), and a handover has three pictures' time to show (HANDOVER_MS).
// The vision AI looks at a camera every few seconds; between its looks the template tracker (track.js) could only
// follow what the AI had marked, and the AI's marks of cash were often wrong (a touchscreen a hand tapped, a black
// thing on the counter, while the open drawer's bills had no mark: MOBIL, COUNTER-REG01, 2026-12-20). Here two small
// models in the detector's thread (detector-worker.js) look at the camera's own AI frames (analyzer.js onFrame: no
// new connection to the camera): a palm detector finds every hand, and a picture model says how much the cut around
// a hand looks like bank notes. From them, per camera:
//  - hands: followed from picture to picture by the server's ByteTrack (bytetrack.js: HANDS), each with a number
//    while it is followed (a hand lost and found again gets a new one), where it is, and its cash score, 0-1,
//    smoothed over its readings. From HOLD it holds cash (until it falls under COLD); a hand
//    is drawn, and scored, once it has moved (MOVED), lies on a person the person tracker follows (people.js: a
//    clerk's hands holding a phone still for a minute are hands), or the palm model is sure of it (SURE): what that
//    model takes for a hand on a still thing never moves and is on nobody.
//  - the state of the camera's cash (stateOf): inside or outside the register zones (the cash rule's zones there:
//    analyzer.js tillZonesOf), just gone out of sight inside one ("into register") or elsewhere ("lost"), or idle.
//  - what became of cash a hand held: gone out of sight inside a register zone is normal. Cash a hand held inside a
//    register zone that goes out of sight outside the zones (the hand closed or turned, or left the picture), with no
//    other hand showing cash there right after (handed to a customer: HANDOVER_MS), is reported to the analyzer
//    (track.js signal), which looks at the camera at once with that as the reason: the AI, not this module, decides
//    whether it is suspicious. At most one report per camera every REPORT_GAP_MS.
// The hands, the cash in them and the state go to the live tiles and the alert clips with the tracked marks (track.js
// noteWatch: one 'track' event, one timeline), and in words into every look's prompt there (watchText).
// It also checks the AI's own cash marks (cashScores: analyzer.js drops a mark that does not look like bank notes),
// and a cash rule's match before it becomes an alert (cashEvidence: whether the server saw bank notes there at all).
// The work is paced: one picture per camera at a time and every GAP_MS at most, and over all cameras a detector
// thread spends at most SHARE of its time on it (a picture with bank note cuts takes longer, so fewer follow). The
// cameras take turns: the one that waited longest among those asking gets the next picture (on a busy server the
// camera with the most frames took nearly all of them, and a hand found once every ten seconds is never followed).
// A picture the detector had no time for (its share used up, or its threads busy) is offered again RETRY_MS later,
// up to RETRIES times, unless a newer one was taken meanwhile: the next frame is most of a second away, and on a busy
// server a camera's watch got one picture every 8-10 s that way (MOBIL, 2026-12-20: three cameras, 16 tracked).
import { detect, cashReady, detectorStatus } from './detector.js';
import { inZone, where } from './zones.js';
import { hands as poseHands, peopleMarks, dur, SIDES } from './people.js';
import { ByteTrack } from './bytetrack.js';
import { noteWatch, signal, cashPlaces } from './track.js';

const GAP_MS = 300;            // between a camera's pictures, at least
const ASK_MS = 1000;           // a camera refused a picture this recently is still waiting for its turn
const ON_PERSON = 0.1;         // a hand this far outside a tracked person's box (of the box's size) is still that person's
const SHARE = 0.3;             // of one detector thread's time, over all cameras (of each, where the server runs more)
const RETRY_MS = 150, RETRIES = 3; // a picture the detector had no time for: offered again this much later, this often at most
const CUTS = 2;                // hands scored per picture, at most
const RESCORE_MS = 600, RESCORE_COLD_MS = 1000; // a hand's next score: while it may hold cash (from WARM), else
const HOLD = 0.5, COLD = 0.3, WARM = 0.2;       // cash score: holds cash from, no longer under, worth a closer watch from
const SURE_CASH = 0.8;         // one reading this high, or two in a row from HOLD: the hand carried cash (carrying)
const SURE = 0.75;             // palm score that needs no movement to count as a hand
const MOVED = 0.025;           // moved this far (share of the frame width) from where it was first found: a hand
const GONE_MS = 2500;          // not found this long: the hand is gone (two missed pictures at 1.4 frames a second)
// How the hands are followed (bytetrack.js): every palm the model finds can start one (they count from its PALM_SCORE:
// detector-worker.js), and one is the same hand about 0.12 of the picture's width from where it was heading, or about
// three times its own size: a palm is matched as a square at least MIN_SIDE wide, grown by its size on every side,
// and any overlap from MATCH (5 %) counts. Its speed is per picture (STEP_MS: 1.4 pictures a second), and a hand
// changes it at once (it reaches, stops, turns back): its place and speed may change by POS and VEL of its size from
// picture to picture (five and twenty times ByteTrack's own, made for 30 frames a second, with which a hand carried
// off at once was followed half way and lost after a picture).
const MIN_SIDE = 0.044, MATCH = 0.95, STEP_MS = 700, POS = 1 / 4, VEL = 1 / 8;
const HANDS = { high: 0, low: 0, square: true, minSide: MIN_SIDE, buffer: 1, match: MATCH, lowMatch: MATCH, step: STEP_MS, lostMs: GONE_MS, coastMs: STEP_MS * 2, minHits: 1, maxTracks: 30, pos: POS, vel: VEL };
const SHOW_MS = 1500;          // a hand not found this long is no longer drawn (one missed picture)
const BOX = 1.4;               // the cash box around a hand that holds cash: this many times the palm's box (bills stick out of a hand; 1.8 was larger than them: owner, 2026-12-21)
const TAKE_MS = 15e3;          // it held cash inside a register zone this recently: what it holds came from there
const HANDOVER_MS = 2500, HANDOVER_R = 0.15, REFIND_R = 0.06; // cash lost: another hand shows cash this soon, this near; the same hand found again within REFIND_R
const LOST_MS = 5000, STORED_MS = 3000; // how long the state says "lost" / "into register" after the cash went
const REPORT_GAP_MS = 20e3;
const TEXT_MS = 30e3, TEXT_EVENTS = 4, ACTIVE_MS = 4000;
// The check of a cash alert (cashEvidence): bank notes seen on the camera within SEEN_MS of the look count; in the
// look's own picture, a hand from HOLD, or a cut around the people from CELL_HOLD (a cut is not centered on the bank
// notes as a hand's is: the frame with bills in a clerk's hand measured 0.90 at the hand and 0.61 in the best cut,
// three false alerts' frames 0.03-0.06 and 0.12-0.21: MOBIL, 2026-12-20). PEOPLE of the largest people are cut, each
// into about CELLS cuts at least CELL of the picture's width wide, CELL_BATCH to a detector job.
const SEEN_MS = 60e3, CELL_HOLD = 0.4, PEOPLE = 2, CELL = 0.1, CELLS = 12, CELL_BATCH = 6;

const cams = new Map(); // camId -> see camOf
let freeAt = 0;         // the cash watch's next picture, by its share of the detector's time
// hands: the hands followed now (the tracker's tracks' own).
const camOf = camId => cams.get(camId) || cams.set(camId, { tracker: new ByteTrack(HANDS), get hands() { return this.tracker.tracks.map(tr => tr.data).filter(Boolean); }, seq: 0, busy: false, lastAt: 0, waitAt: 0, sawAt: 0, seenAt: 0, opts: { zones: [], rules: [], label: 'cash' }, aspect: 16 / 9, pending: [], events: [], last: null, state: 'idle', reportedAt: 0, timer: null, counts: { refused: 0, pictures: 0, hands: 0, held: 0, register: 0, handed: 0, lost: 0, reported: 0, dropped: 0 } }).get(camId);

// What the state is called on the pictures and in the prompt.
export const STATES = { inside: 'Cash inside zone', outside: 'Cash outside zone', view: 'Cash in view', lost: 'Cash lost', stored: 'Cash into register', idle: 'Idle' };

const r3 = v => Math.round(v * 1000) / 1000;
const mid = b => [b[0] + b[2] / 2, b[1] + b[3] / 2];
const zoneOf = (p, zones) => zones.findIndex(z => inZone(p, z));
const sameWho = (a, b) => !!a && !!b && a.id === b.id && a.side === b.side;
const carrying = h => h.hot && (h.sure >= 2 || h.cash >= SURE_CASH);
const real = h => h.moved || h.onPerson || h.palm >= SURE; // a hand, not something still the palm model takes for one
const shown = (h, t) => (real(h) || h.hot) && t - h.seenAt <= SHOW_MS;

// Whether the watch followed a hand on the camera lately: the analyzer keeps giving it frames while it does.
export const cashActive = (camId, now = Date.now()) => now - (cams.get(camId)?.seenAt || 0) < ACTIVE_MS;

// One frame of a camera a cash rule watches (analyzer.js onFrame), taken at t: looked at when the camera's turn and
// the watch's share of the detector allow. opts: { zones: the register zones, rules: the cash rules' ids (the marks
// are theirs), label: what they call cash }. Returns whether the picture was taken. tries: how often it was offered
// already (again, below).
export function cashWatch(camId, jpeg, t, opts, tries = 0) {
  const c = camOf(camId), now = Date.now(), was = c.lastAt;
  if (c.busy || t - c.lastAt < GAP_MS || !cashReady()) return false;
  // Offered again when the detector had no time for it: unless a newer picture was taken meanwhile (GAP_MS, above).
  const again = () => {
    c.waitAt = Date.now(); clearTimeout(c.timer); c.timer = null;
    if (tries >= RETRIES) { c.counts.refused++; return; }
    c.timer = setTimeout(() => { c.timer = null; cashWatch(camId, jpeg, t, opts, tries + 1); }, RETRY_MS); c.timer.unref();
  };
  // The watch's share of the detector's time (offered again), then the cameras' turns: refused, the camera waits (waitAt).
  if (now < freeAt) { again(); return false; }
  if ([...cams.values()].some(o => o !== c && !o.busy && o.waitAt && now - o.waitAt < ASK_MS && o.lastAt < was)) { c.waitAt = now; return false; }
  clearTimeout(c.timer); c.timer = null;
  c.busy = true; c.lastAt = t; c.waitAt = 0; c.opts = opts;
  const due = c.hands.filter(h => real(h) && t - h.scoredAt >= (h.cash >= WARM ? RESCORE_MS : RESCORE_COLD_MS))
    .sort((a, b) => a.scoredAt - b.scoredAt).slice(0, CUTS).map(h => h.at);
  detect(jpeg, 0, { low: true, cash: { score: due, people: peopleMarks(camId, t).map(p => p.box) } }).then(found => {
    freeAt = Date.now() + (found.ms || 0) * (1 / SHARE - 1) / Math.max(1, detectorStatus().threads);
    if (found.cash) update(camId, c, found.cash.hands, t, found.aspect);
  }, () => { c.busy = false; c.lastAt = was; again(); }) // refused by a busy detector: the camera's turn is still owed
    .finally(() => { c.busy = false; });
  return true;
}

// The hands the palm model found in a picture taken at t ([{ score, box, cash? }]): each becomes the hand the tracker
// pairs it with (the cheapest pairs over all of them, so a hand passing a still one does not take its number), or a
// new one; then what became of the cash, the state, and the marks. (The palm model also looked at a square around
// each person the tracker follows: detector-worker.js personTiles, for the small hands of someone far from the camera.)
// A new hand's number, 1 to 99 in turn: never one that a hand the watch still follows has (a still thing it takes
// for a hand keeps its number for hours, and two hands with one number would be read as one).
function nextNumber(c) {
  for (let i = 0; i < 99; i++) { c.seq = c.seq % 99 + 1; if (!c.hands.some(x => x.n === c.seq)) break; }
  return c.seq;
}
function update(camId, c, found, t, aspect) {
  if (aspect > 0) c.aspect = aspect;
  const zones = c.opts.zones || [], d = (a, b) => Math.hypot(a[0] - b[0], (a[1] - b[1]) / c.aspect); // in frame widths
  const pose = poseHands(camId, t);
  const people = peopleMarks(camId, t).map(p => p.box), onPerson = ([x, y]) => people.some(b => x >= b[0] - b[2] * ON_PERSON && x <= b[0] + b[2] * (1 + ON_PERSON) && y >= b[1] - b[3] * ON_PERSON && y <= b[1] + b[3] * (1 + ON_PERSON));
  c.counts.pictures++;
  const { matched, ended } = c.tracker.update(found, t, c.aspect);
  for (const { track, det: f } of matched) {
    const at = mid(f.box).map(r3);
    let h = track.data;
    if (!h) { h = track.data = { n: nextNumber(c), start: at, t0: t, moved: false, cash: null, scoredAt: 0, hot: false, sure: 0, zoneCashAt: 0, who: null }; c.counts.hands++; }
    Object.assign(h, { at, box: f.box.map(r3), palm: f.score, seenAt: t, zone: zoneOf(at, zones) });
    if (!h.moved && d(at, h.start) >= MOVED) h.moved = true;
    if (!h.onPerson && onPerson(at)) h.onPerson = true;
    // The person tracker's hand this one is (people.js hands: the pose model's wrists), for its name.
    const p = pose.map(x => ({ x, dx: d(x.at, at) })).filter(o => o.dx <= o.x.r * 1.5).sort((a, b) => a.dx - b.dx)[0]?.x;
    if (p) h.who = { id: p.id, side: p.side };
    if (f.cash !== undefined) {
      const was = h.hot;
      h.cash = h.cash === null ? f.cash : h.cash * 0.3 + f.cash * 0.7; h.scoredAt = t;
      h.like = f.like || ''; // what it holds, by name, as the picture model sees it in this picture (detector-worker.js heldOf)
      h.sure = f.cash >= HOLD ? h.sure + 1 : 0;
      h.hot = h.cash >= (was ? COLD : HOLD);
      if (h.hot && !was) c.counts.held++;
      if (was && !h.hot) lose(c, h, t, 'hand');
    }
    if (carrying(h) && h.zone >= 0) h.zoneCashAt = t;
  }
  for (const h of ended.map(tr => tr.data)) if (h?.hot) lose(c, h, t, 'gone'); // not found for GONE_MS
  if (c.hands.some(real)) c.seenAt = t;
  settle(camId, c, t, d);
  publish(camId, c, t);
}

// A hand's cash went out of sight (how: 'hand', the hand is still in view; 'gone', the hand is no longer found).
// Inside a register zone it went into the register. Outside the zones, cash the hand held inside one a moment ago
// waits HANDOVER_MS for another hand to show it (settle) before it is reported.
function lose(c, h, t, how) {
  const zoned = (c.opts.zones || []).length > 0, took = zoned && !!h.zoneCashAt && t - h.zoneCashAt <= TAKE_MS;
  const e = { t, n: h.n, who: h.who, at: h.at, how, tookAt: h.zoneCashAt, end: h.zone >= 0 ? 'register' : took ? 'pending' : 'lost' };
  h.zoneCashAt = 0;
  c.last = e;
  if (e.end === 'pending') c.pending.push(e); else note(c, e, t);
}
function note(c, e, t) {
  c.counts[e.end === 'register' ? 'register' : e.end === 'handed' ? 'handed' : 'lost']++;
  c.events = [...c.events.filter(x => t - x.t <= TEXT_MS), e].slice(-TEXT_EVENTS);
}
// The cash that waits: a hand near where it went that shows cash since then has it: the same hand (showing it again,
// or, once it is no longer followed, found again under a new number: the same person's hand by the person tracker,
// or one within REFIND_R when that is not known), which then still carries what it took from the register; or
// another one: handed over. None within HANDOVER_MS: it is lost outside the register zones, and reported.
function settle(camId, c, t, d) {
  for (const e of [...c.pending]) {
    const near = c.hands.find(x => x.hot && x.seenAt >= e.t && d(x.at, e.at) < HANDOVER_R);
    if (!near && t - e.t < HANDOVER_MS) continue;
    c.pending.splice(c.pending.indexOf(e), 1);
    const followed = c.hands.some(x => x.n === e.n);
    if (near && (near.n === e.n || (!followed && (sameWho(near.who, e.who) || ((!near.who || !e.who) && d(near.at, e.at) < REFIND_R))))) { near.zoneCashAt = e.tookAt; if (c.last === e) c.last = null; continue; }
    e.end = near ? 'handed' : 'taken'; e.to = near?.n;
    note(c, e, t);
    if (!near && t - c.reportedAt >= REPORT_GAP_MS) {
      c.reportedAt = t; c.counts.reported++;
      signal(camId, { id: `h${e.n}`, label: c.opts.label, end: 'hand', reason: `the server's hand and cash detector (it finds the hands in this camera's pictures and tells bank notes in them, about once a second: measured, not judged) saw ${eventWords(e, t)}` });
    }
  }
}

const handName = (n, who) => `hand ${n}${who ? ` (person ${who.id}'s ${SIDES[who.side]} hand)` : ''}`;
const ago = ms => ms < 1000 ? 'just now' : `${dur(ms)} ago`;
// What became of a hand's cash, in words, for the prompt and the reason for a look.
function eventWords(e, t) {
  const name = handName(e.n, e.who), place = `at the ${where(e.at)}`, how = e.how === 'gone' ? 'together with the hand (it left the picture or was covered)' : 'while the hand stayed in view (it closed or turned, or the bank notes were put somewhere)';
  if (e.end === 'register') return `${name} held bank notes that went out of sight inside a register zone ${ago(t - e.t)} (into the register or the cash drawer: normal)`;
  if (e.end === 'handed') return `${name} held bank notes inside a register zone ${ago(t - e.tookAt)} and took them out of the register zones; ${ago(t - e.t)} they went out of its sight ${place} and hand ${e.to} showed bank notes there right after (handed over, as with a customer's change)`;
  if (e.end === 'taken') return `${name} held bank notes inside a register zone ${ago(t - e.tookAt)} and took them out of the register zones, where they went out of sight ${ago(t - e.t)} ${place}, ${how}; no hand nearby showed them afterwards`;
  return `${name} held bank notes that went out of sight ${ago(t - e.t)} ${place}, ${how}`;
}

// The state of the camera's cash at t: cash in sight now (a hand that holds some, or a mark of the AI's the tracker
// follows: track.js cashPlaces) inside a register zone, or outside them all ('view' on a camera without zones); else
// what the last cash did, for a few seconds: 'stored' (out of sight inside a register zone) or 'lost'; else 'idle'.
function stateOf(camId, c, t) {
  const zones = c.opts.zones || [], now = [...c.hands.filter(h => h.hot && shown(h, t)).map(h => h.at), ...cashPlaces(camId)];
  if (c.hands.some(h => h.hot && shown(h, t))) c.sawAt = t; // bank notes the server's own model saw (cashEvidence)
  if (now.length) { c.cashAt = t; return !zones.length ? 'view' : now.some(p => zoneOf(p, zones) >= 0) ? 'inside' : 'outside'; }
  const e = c.last;
  if (e && e.end === 'register' && t - e.t <= STORED_MS) return 'stored';
  if (e && e.end !== 'register' && e.end !== 'handed' && t - e.t <= LOST_MS) return 'lost';
  return 'idle';
}

// The marks, for the live tiles and the clips (public/js/core.js drawBoxes): each hand in view with its number and,
// once scored, its cash score in percent (hand; hot: it holds cash; holds: what else it holds, by name, when the
// picture model can tell: a lottery ticket, a scratch card, coins, a phone...); around a hand that holds cash, the cash's box
// (cash, with the score); and the state (state, with its words in note; its label is the cash rules' label, so the
// tiles leave out the last AI look's own cash marks while the watch is on: public/js/video.js marksOf).
function publish(camId, c, t) {
  const { rules, label } = c.opts, state = c.state = stateOf(camId, c, t), objects = [];
  for (const h of c.hands.filter(x => shown(x, t))) {
    const pct = h.cash === null ? undefined : Math.round(h.cash * 100);
    objects.push({ hand: true, id: `h${h.n}`, label: `hand ${h.n}`, box: h.box, rules, ...(pct !== undefined && { pct }), ...(h.hot && { hot: true }), ...(!h.hot && h.like && h.like !== 'cash' && { holds: h.like }) });
    if (h.hot) {
      const [cx, cy] = h.at, w = Math.min(1, h.box[2] * BOX), hh = Math.min(1, h.box[3] * BOX);
      objects.push({ cash: true, id: `c${h.n}`, label, note: `${pct}%`, box: [Math.max(0, cx - w / 2), Math.max(0, cy - hh / 2), w, hh].map(r3), rules });
    }
  }
  objects.push({ state, label, note: STATES[state], rules });
  noteWatch(camId, t, objects);
}

// What the watch saw on a camera lately, for every look's prompt there ('' when it has nothing to say: it has scored
// no hand in view and none held cash in the last TEXT_MS): the hands in view that hold cash, those whose hold it
// scored as no bank notes (a phone in a clerk's hands was reported as cash taken to the waist, look after look), and
// what became of the cash hands held.
export function watchText(camId, now = Date.now()) {
  const c = cams.get(camId);
  if (!c) return '';
  const zoned = (c.opts.zones || []).length > 0, seen = c.hands.filter(h => shown(h, now) && h.cash !== null), held = seen.filter(h => h.hot), events = c.events.filter(e => now - e.t <= TEXT_MS);
  if (!seen.length && !events.length) return '';
  const place = h => `at the ${where(h.at)}${zoned ? (h.zone >= 0 ? ', inside a register zone' : ', outside the register zones') : ''}`;
  const hands = [...held.map(h => `${handName(h.n, h.who)} holds bank notes (${Math.round(h.cash * 100)}% like bank notes to the server's model) ${place(h)}`),
    ...seen.filter(h => !h.hot).map(h => `${handName(h.n, h.who)}, ${place(h)}, holds no bank notes the model can see (what is in and around it is ${Math.round(h.cash * 100)}% like bank notes: ${h.like && h.like !== 'cash' ? `it looks most like ${h.like} to the model, a guess` : 'something else, or nothing'})`)];
  return `Hands and bank notes the server's own detector sees on this camera (a palm detector and a bank note model on the server look at its pictures about once a second; places and times are measured${zoned ? ", and the register zones are the cash rule's zones the operator marked: the register or the cash drawer" : ''}). ${hands.length ? `Now: ${hands.join('; ')}. ` : 'Now: no hand in view shows bank notes. '}${seen.length && !held.length && !events.length ? 'It has seen no bank notes in any hand here in the last half minute: cash "moved" or "taken" by one of these hands would have shown in it. ' : ''}${events.length ? `Before: ${events.map(e => eventWords(e, now)).join('. ')}. ` : ''}Bank notes in a closed or turned hand are out of this detector's sight, and a hand's number changes when it is lost and found again. These measurements say where hands and bank notes were, not why: they are no evidence by themselves.`;
}

// How much each box of a picture looks like bank notes to the server's model, 0-1 ([x, y, w, h] boxes, 0-1; the
// AI's cash marks: analyzer.js), or null when the watch's models are not there or the check failed (nothing is
// known then). dropped: how many of them the caller then dropped, for the camera's count.
export async function cashScores(jpeg, boxes) {
  if (!boxes.length || !cashReady()) return null;
  try { return (await detect(jpeg, 0, { cash: { cells: boxes } })).cash?.cells || null; } catch { return null; }
}
export const noteDropped = (camId, n) => { camOf(camId).counts.dropped += n; };

// About CELLS cuts over a person's box ([x, y, w, h], 0-1), each at least CELL of the picture's width wide, spread
// evenly so that they cover it (a cell is cut a little larger than its box: detector-worker.js CELL_CUT).
function cellsOver([x, y, w, h], aspect) {
  const s = Math.max(CELL, Math.sqrt(w * h / aspect / CELLS)), sh = s * aspect, nx = Math.max(1, Math.ceil(w / s)), ny = Math.max(1, Math.ceil(h / sh)), out = [];
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) out.push([x + (nx > 1 ? (w - s) * i / (nx - 1) : (w - s) / 2), y + (ny > 1 ? (h - sh) * j / (ny - 1) : (h - sh) / 2), s, sh].map(r3));
  return out;
}
// Whether the server itself saw bank notes on a camera around a look at t, before a cash rule's match there becomes an
// alert (analyzer.js noCashSeen): a vision model reports cash that is not there (a phone in a clerk's hands as "cash
// moved to the waist", a counter with nobody at it as "cash taken from the register": seventeen such alerts in forty
// minutes of one night). Seen means any of: within SEEN_MS of the look a hand held some (stateOf) or a cash mark of
// the AI's was one to the bank note model (sure: the caller's, from cashScores; remembered: noteSeen; a mark it
// merely let pass, analyzer.js CASH_MARK_MIN, is none); in the look's own picture, a hand that holds some
// (every hand the palm model finds there, moved or not), or a cut around the people in it (people: their boxes, the
// AI's and the tracker's) that looks like bank notes. Resolves true (seen), false (looked everywhere, none), or null
// when that cannot be told (the models are not there, the detector is busy or failed): the alert then goes out.
export const noteSeen = (camId, t) => { const c = camOf(camId); c.sawAt = Math.max(c.sawAt, t); };
export async function cashEvidence(camId, jpeg, t, { people = [], sure = false } = {}) {
  if (!cashReady()) return null;
  const c = camOf(camId);
  if (sure) noteSeen(camId, t);
  if (c.sawAt && Math.abs(t - c.sawAt) <= SEEN_MS) return true;
  try {
    const first = (await detect(jpeg, 0, { cash: { all: true, people } })).cash;
    if (!first) return null;
    if (first.hands.some(h => h.cash >= HOLD)) { noteSeen(camId, t); return true; }
    const cells = [...people].sort((a, b) => b[2] * b[3] - a[2] * a[3]).slice(0, PEOPLE).flatMap(b => cellsOver(b, c.aspect));
    for (let i = 0; i < cells.length; i += CELL_BATCH) if ((await detect(jpeg, 0, { cash: { cells: cells.slice(i, i + CELL_BATCH) } })).cash?.cells.some(v => v >= CELL_HOLD)) { noteSeen(camId, t); return true; }
    return false;
  } catch { return null; }
}

// A camera's cash watch since the server started (analyzer.js aiStatus), or null where it never ran: its state and
// the hands it follows now, and its pictures, the hands it followed (hands), those that held cash (held), cash gone
// into the register, handed over or lost, the looks it asked for (reported), the AI's cash marks dropped as no
// bank notes (dropped), and the pictures the detector had no time for, offered RETRIES times (refused).
export const watchStatus = camId => { const c = cams.get(camId); return c?.counts.pictures || c?.counts.dropped ? { state: c.state, now: c.hands.length, ...c.counts } : null; };
