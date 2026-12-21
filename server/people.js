// The person tracker: what one picture cannot show about the people in view. The vision AI looks at one frame (with
// the descriptions of the camera's last few looks), so it cannot know that the person at the door has stood there for
// six minutes, or that someone was upright a second ago and lies on the floor now. While a camera may have someone in
// view, the analyzer gives one of its frames a second to the person check's detector (detector.js, at a low priority:
// analyzer.js trackPeople), and this module follows each person it finds from frame to frame and measures:
//  - how long each person has been in view, and how long they have stood still,
//  - how fast they move, in their own body lengths a second (so near and far people compare),
//  - their outline: upright, or lying (wider than tall, and not cut off by the edge of the picture),
//  - how long they have stood in each of the alert rules' zones on the camera (their feet: the box's bottom middle).
// From these come cues (follow's result): a person in view for DWELL_FIRST_MS, and again every DWELL_EVERY_MS
// (dwell); on a site whose AI looks on cues, where a rule asks for it, a person who has come into view (arrive: once
// each, ARRIVE_MS after they were first found and once they have moved, one per camera every ARRIVE_GAP_MS at most); an outline that went from upright to lying with its middle dropping (fall), or that has been lying for
// DOWN_MS (fall too); two people close together, both moving fast (scuffle); on a camera a theft rule watches, where
// the detector also gives each person's pose (detector-worker.js), a hand that reached out (to a shelf, up, or to the
// side, the arm straight) and within REACH_MS came to the body at the waist, a pocket or the chest (conceal: arms). The analyzer looks
// at the camera at once for a cue that one of its active rules is about (analyzer.js trackPlan), at the cue's own
// frame (the moment the hand reached the body), with the cue as the reason for the look:
// the AI, never the tracker, decides whether anything is wrong. On a camera the cash rule watches (the pocket cue), a
// hand that was inside the rule's zones there (the register, the cash drawer: tillZones), or reached out without
// such zones, and within REACH_MS came to the waist, a pocket or the chest is the pocket cue, staff included (cash
// into an employee's pocket: pocket); there the cash tracker (track.js) also follows the cash in people's hands
// (hands). Someone who holds an item the tracker follows, or hid one or made the
// gesture in the last RUN_ITEM_MS, moving fast (FAST) is the run cue (grab and run). On a camera with a staff area
// (camera.ai.staffZones, marked in the camera form: where only staff stand, behind the counter), a person whose
// feet were in it for STAFF_AREA_MS is staff for as long as the tracker follows them (staff): like staff recognized
// by face, their items are not followed and their gesture is no conceal cue, only the pocket cue. Every look at a camera where someone has been in view
// for a while also carries the measured times (peopleText), for rules about how long someone stays or waits. On a
// camera face recognition also watches, a person whose face it recognized as someone the operator named (faces.js: a
// name, a group such as Employee, the watchlist) is named so in the prompt for as long as the tracker follows them,
// also with their back to the camera (knownFace): the night clerk who browses a candy display is staff, which one
// frame of one camera cannot show. A look
// that saw nobody casts doubt on the people followed then (doubtPeople): a poster, a mannequin or a coat on a hook
// the detector takes for a person asks for no more looks and is not named in the prompt.
// On a camera a theft rule watches it also follows the items in people's hands (followItems): goods the detector
// knows (a bottle, a cup, fruit, a book...) that move with a hand are held, drawn red on the live tiles and in alert
// clips (itemMarks) until put down, put back or out of sight; one gone out of sight at a bag, the waist, a pocket or
// the chest is the conceal cue at once (and stays drawn on its person, dashed), one put down or back is no longer
// drawn, and the prompt says who holds what (peopleText). The AI decides, with the motion strip: an item still in
// the hand afterwards was not hidden.
// Runs on the main thread: a few boxes a second per camera, no pictures.
import { where, inZone } from './zones.js';
import { ByteTrack } from './bytetrack.js';
import { CHECK_SCORE, FAINT_SCORE } from './detector.js';
import { personName, itemKind } from './look-marks.js';

const LOST_MS = 8000;          // a person not found again for this long has gone (left, or hidden for good); one hidden a moment behind a shelf keeps their track
const MAX_TRACKS = 20;         // per camera
// Who is who from picture to picture (bytetrack.js): the person check's sure people (CHECK_SCORE) first, then its
// faint ones (FAINT_SCORE: one half behind a shelf or blurred), which only keep a track that was found in the picture
// before; a person counts from their first picture (the check's own score is the bar: a poster it takes for a person
// is doubted after a look that saw nobody, doubtPeople), and keeps their track while lost for LOST_MS. The pictures
// come about a second apart: the boxes overlap when grown by 0.75 of their size (more after a longer gap), a box is
// matched as the square of the body's length, so a fall is the same person, and a person's place and speed may change
// by a quarter and an eighth of their size from picture to picture (five and twenty times ByteTrack's own, made for 30
// frames a second, with which someone who breaks into a run was followed half way and lost in the next picture).
const PEOPLE_TRACK = { high: CHECK_SCORE, low: FAINT_SCORE, buffer: 0.75, square: true, step: 1000, lostMs: LOST_MS, coastMs: 2000, minHits: 1, maxTracks: MAX_TRACKS * 2, pos: 1 / 4, vel: 1 / 8 };
const PATH_MS = 10e3;          // the recent places kept per person (speed)
const SPEED_MS = 3000;         // speed: over about this long
const STILL_MOVE = 0.5;        // moved more than this many of their own lengths from where they stood: no longer still
const FAST = 1.5;              // body lengths a second: running (walking is about 0.5-1)
const WALKING = 0.3;           // body lengths a second: moving at all
const UPRIGHT = 1.5, LYING = 0.8; // outline height / width, in pixels: standing or walking, lying
const EDGE = 0.01;             // a box this close to the edge of the picture is cut off: its outline says nothing
const FALL_MS = 4000, FALL_DROP = 0.25; // upright, then lying within this long, its middle this many of its upright heights lower: a fall
const DOWN_MS = 10e3;          // lying this long: down (a fall not seen as it happened)
const DWELL_FIRST_MS = 120e3, DWELL_EVERY_MS = 300e3; // a dwell cue at 2 minutes in view, then every 5
const SCUFFLE_SPEED = 1, SCUFFLE_NEAR = 0.75, SCUFFLE_GAP_MS = 60e3, FALL_GAP_MS = 60e3; // per camera
const ARRIVE_MS = 1500, ARRIVE_GAP_MS = 30e3; // the arrive cue: a person followed this long, at most one per camera this often
const TEXT_MIN_MS = 30e3, TEXT_MAX = 6; // the prompt names people in view this long (or lying, or moving fast), at most this many
// The concealment gesture (arms), in torso lengths (shoulders' middle to hips' middle) from the hips' middle, along
// the body (up) and across it: a point counts when the model gives it this visibility (a wrist, hidden in a pocket or
// under a jacket, from WRIST_VIS); the arm is reaching out when it is nearly straight (the elbow opened past
// REACH_ANGLE degrees) with the wrist beyond the side of the torso by REACH_OUT or more than REACH_UP over the hips
// (the shoulders are at 1); the hand is at the body within the torso's sides (and TUCK_SIDE more), from TUCK_LOW (a front pocket,
// just below the hips) to TUCK_HIGH (the chest), with the elbow bent below TUCK_ANGLE (an arm hanging loose is
// straight, its wrist lower). The gesture: the same hand reaches out, then comes to the body within REACH_MS.
// Tuned on 2026-12-18 on MOBIL's live poses (14 minutes, 22 people, 1,229 arms; no theft among them): with a reach
// of more than 0.45 out at any bend, or any hand above 1.1, 30% of the arms "reached" (ceiling cameras see a
// cashier's arms over the counter as stretched out, and a hand at the ear or the head as raised) and a gesture came
// about once a minute, mostly from cashiers. A straight arm, these limits and the same hand: 9% reach, 2 gestures
// in those 14 minutes, both a cashier's hand from the register to the body (what the cash rule asks about).
const POSE_VIS = 0.5, WRIST_VIS = 0.3, REACH_OUT = 0.7, REACH_ANGLE = 140, REACH_UP = 1.2, TUCK_SIDE = 0.1, TUCK_LOW = -0.2, TUCK_HIGH = 0.75, TUCK_ANGLE = 150, WAIST = 0.3;
const REACH_MS = 4000;                                  // the same hand at the body this soon after it reached out: the gesture
const CONCEAL_GAP_MS = 20e3, CONCEAL_PERSON_MS = 60e3;  // between conceal cues: on the camera, and of one person
const TUCK_TEXT_MS = 60e3, TUCK_MARK_MS = 10e3;         // the prompt names a gesture this recent, the live tiles this recent
const TUCKED = { waist: 'the waist or a pocket', chest: 'the chest or the inside of a jacket' };
const MARK_MS = 3000;          // the live tiles draw a person found within this long (at their last place): a missed picture or two does not make them blink
const FACE_MS = 1500;          // a recognized face belongs to the person whose picture is this close in time, with the face in the top half of their box
// Items in hand (followItems), in torso lengths (bodyOf T) of the person whose hand it is. An item is the detector's
// object of an ITEMS label (the goods of the 80 it knows that a hand carries) of at least ITEM_SCORE, no larger than
// ITEM_MAX, whose box is within HOLD_D of a wrist; an OWN one (most often the shopper's own phone, or a wallet the
// detector takes for one) only when that hand reached out within REACH_MS before (taken from a shelf). A hand with
// CROWD such objects or more within CROWD_R is at a shelf: nothing starts there, the item is followed once the hand
// leaves with it. An item is held (drawn) once it moved with its hand FOLLOWS times (the wrist moved MOVE_MIN or more
// from one picture to the next and the item as far the same way, within FOLLOW_ERR of the wrist's move): goods on a
// shelf beside a hand stay where they are; one not held after NEW_MISSES pictures without it is forgotten. A held item is followed to where its hand
// takes it (FOLLOW_D from there, the same label first) and, when the detector does not see it, kept where the hand
// holds it for UNSEEN_MS (drawn) and ITEM_FORGET_MS (followed). Seen in no hand within DOWN_D of where it was, in two
// pictures in a row: put down. Not seen while its hand reaches out: put back (or handed over). Not seen with its hand
// at a bag (its box grown by BAG_PAD), the waist, a pocket or the chest within GONE_WITHIN_MS of when it was last seen
// in it, and still not seen in the next picture: out of sight there (hidden), the cue once per item and at most one
// every ITEM_CUE_GAP_MS per camera; the prompt names it for ITEM_TEXT_MS. Seen in the hand again within
// HIDDEN_BACK_MS (the detector had only missed it), it is held again; later, an item in that hand is a new one (a
// second item taken is never the first one, hidden). Staff recognized by face are not followed.
export const ITEMS = new Set(['bottle', 'wine glass', 'cup', 'bowl', 'fork', 'knife', 'spoon', 'banana', 'apple', 'sandwich', 'orange', 'broccoli', 'carrot', 'hot dog', 'pizza', 'donut', 'cake', 'book', 'cell phone', 'remote', 'scissors', 'toothbrush', 'hair drier', 'teddy bear', 'sports ball', 'vase']);
export const BAGS = new Set(['handbag', 'backpack', 'suitcase']);
const OWN = new Set(['cell phone', 'remote']);
const ITEM_SCORE = 0.3, ITEM_MAX = 0.9, HOLD_D = 0.35, CROWD = 3, CROWD_R = 0.5, MOVE_MIN = 0.25, FOLLOW_ERR = 0.5, FOLLOWS = 2, FOLLOW_D = 0.6, DOWN_D = 0.5, BAG_PAD = 0.2;
const NEW_MISSES = 2, DOWNS = 2, UNSEEN_MS = 4000, ITEM_FORGET_MS = 60e3, GONE_WITHIN_MS = 2500, HIDDEN_BACK_MS = 3000, ITEM_CUE_GAP_MS = 10e3, ITEM_TEXT_MS = 60e3;
const STAFF = /\b(employees?|staff|cashiers?|clerks?|managers?|workers?|owners?|attendants?)\b/i;
const STAFF_AREA_MS = 3000;    // feet in the camera's staff area this long (in all): staff from then on
const RUN_ITEM_MS = 10e3, RUN_GAP_MS = 30e3; // the run cue: an item held now, or hidden or the gesture within this long; at most one per camera this often
export const SIDES = ['left', 'right'];
const HIDDEN_AT = { bag: 'at a bag', waist: 'at the waist or a pocket', chest: 'at the chest or the inside of a jacket' };
const HIDDEN_MARK = { bag: 'in bag?', waist: 'in pocket?', chest: 'in jacket?' };

const cams = new Map(); // camId -> { tracker (bytetrack.js), tracks, faces, fallAt, scuffleAt, concealAt, items, itemSeq, itemCueAt, found }

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
// "45 s", "4 min 10 s", "1 h 5 min".
export const dur = ms => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}` : `${Math.floor(s / 3600)} h${Math.floor(s % 3600 / 60) ? ` ${Math.floor(s % 3600 / 60)} min` : ''}`; };
const letter = used => { for (let i = 0; ; i++) { const n = i < 26 ? String.fromCharCode(65 + i) : `P${i}`; if (!used.has(n)) return n; } };

// One person's place, from a detector box ([x, y, w, h], fractions): c, its middle, and s, its size (the longer side
// of the box: the body's length, standing or lying), in frame widths (aspect: the picture's width / height), so
// distances are alike across and down the picture; mid and feet as fractions of the picture; ratio: the outline's
// height / width in pixels; cut: it touches the edge of the picture.
function place(box, aspect) {
  const [x, y, w, h] = box;
  return { box, c: [x + w / 2, (y + h / 2) / aspect], s: Math.max(w, h / aspect), mid: [x + w / 2, y + h / 2], feet: [x + w / 2, y + h], ratio: h / Math.max(1e-6, w) / aspect, cut: x < EDGE || y < EDGE || x + w > 1 - EDGE || y + h > 1 - EDGE };
}

// What a pose (kp: detector-worker.js POSE_POINTS' points as [x, y, visibility], fractions of a picture of width /
// height aspect) says each arm does: [left, right], each 'reach', { tuck: 'waist' | 'chest' } (the hand at the body,
// below or above WAIST torso lengths over the hips) or null; [] when the shoulders and hips are not all seen.
const angleAt = (a, b, c) => { const u = [a[0] - b[0], a[1] - b[1]], v = [c[0] - b[0], c[1] - b[1]]; return Math.acos(Math.max(-1, Math.min(1, (u[0] * v[0] + u[1] * v[1]) / (Math.hypot(...u) * Math.hypot(...v) || 1)))) * 180 / Math.PI; };
export const arms = (kp, aspect = 16 / 9) => armsOf(bodyOf(kp, aspect));
// A pose's body, measured by its torso (null when the shoulders and hips are not all seen): pt(i, vis), a point the
// model sees as [x, y / aspect] (frame widths, as place: alike across and down); T, the torso's length (the
// shoulders' middle to the hips' middle); local(q), a point as [across, along] the body in torso lengths from the
// hips' middle; half, half the torso's width in torso lengths.
function bodyOf(kp, aspect) {
  const pt = (i, vis = POSE_VIS) => kp?.[i] && kp[i][2] >= vis ? [kp[i][0], kp[i][1] / aspect] : null;
  const ls = pt(1), rs = pt(2), lh = pt(7), rh = pt(8);
  if (!ls || !rs || !lh || !rh) return null;
  const S = [(ls[0] + rs[0]) / 2, (ls[1] + rs[1]) / 2], H = [(lh[0] + rh[0]) / 2, (lh[1] + rh[1]) / 2], T = dist(S, H);
  if (T < 1e-3) return null;
  const up = [(S[0] - H[0]) / T, (S[1] - H[1]) / T];
  const local = q => { const d = [q[0] - H[0], q[1] - H[1]]; return [(d[0] * -up[1] + d[1] * up[0]) / T, (d[0] * up[0] + d[1] * up[1]) / T]; };
  return { pt, T, local, half: Math.max(0.15, Math.abs(local(ls)[0]), Math.abs(local(rs)[0])) };
}
// What each arm of a body does (arms): [left, right] ([] without a body).
function armsOf(b) {
  if (!b) return [];
  return [[1, 3, 5], [2, 4, 6]].map(([si, ei, wi]) => {
    const sh = b.pt(si), el = b.pt(ei), wr = b.pt(wi, WRIST_VIS);
    if (!sh || !el || !wr) return null;
    const [across, along] = b.local(wr), bend = angleAt(sh, el, wr);
    if (bend > REACH_ANGLE && (Math.abs(across) - b.half > REACH_OUT || along > REACH_UP)) return 'reach';
    if (Math.abs(across) <= b.half + TUCK_SIDE && along >= TUCK_LOW && along <= TUCK_HIGH && bend < TUCK_ANGLE) return { tuck: along < WAIST ? 'waist' : 'chest' };
    return null;
  });
}

// A track's speed: body lengths a second, from its oldest place within SPEED_MS to its newest.
function speedOf(tr) {
  const last = tr.path.at(-1), first = tr.path.find(p => last.t - p.t <= SPEED_MS);
  return !first || first === last ? 0 : dist(first.c, last.c) / Math.max(1e-6, last.s) / ((last.t - first.t) / 1000);
}

// The people the detector found in a camera's frame taken at t (detector objects labeled person, the faint ones too:
// faint; aspect: the frame's width / height; zoneSets: the camera's rule zones, analyzer.js zoneGroups): each is the
// person ByteTrack matches it to (PEOPLE_TRACK), or starts a new one.
// things: the detector's other objects in the frame (items and bags: ITEMS, BAGS), for the items in hand (followItems).
// opts: { staffZones: the camera's staff area (polygons), tillZones: the cash rule's zones on the camera, pocket:
// the pocket cue is wanted (a cash rule watches the camera), arrive: the arrive cue is wanted, as the zones a
// person must stand in for it ([] = anywhere in the picture; null = not wanted) }.
// Returns the cues [{ kind: 'dwell' | 'fall' | 'scuffle' | 'conceal' | 'pocket' | 'run' | 'arrive', text, at: [x, y],
// t? }], an item's first (t: the frame the cue is about, when not this one).
export function follow(camId, people, t, aspect = 16 / 9, zoneSets = [], things = [], opts = {}) {
  const o = { staffZones: [], tillZones: [], pocket: false, arrive: null, ...opts };
  const cam = cams.get(camId) || cams.set(camId, { tracker: new ByteTrack(PEOPLE_TRACK), tracks: [], faces: [], fallAt: 0, scuffleAt: 0, concealAt: 0, runAt: 0, arriveAt: 0, items: [], itemSeq: 0, itemCueAt: 0, found: { goods: 0, inHand: 0, shelf: 0, followed: 0, held: 0, hidden: 0 } }).get(camId);
  const spot = d => ({ ...place(d.box, aspect), kp: d.pose?.kp || null, aspect, score: d.score });
  const r = cam.tracker.update(people.map(o => ({ box: o.box, score: o.score ?? 1, pose: o.pose })), t, aspect), gone = new Set(r.ended.map(x => x.data));
  cam.tracks = cam.tracks.filter(tr => !gone.has(tr) && t - tr.last <= LOST_MS);
  const cues = [];
  for (const { track, det } of r.matched) {
    let tr = track.data;
    const p = spot(det);
    if (!tr) {
      if (cam.tracks.length >= MAX_TRACKS) continue;
      tr = track.data = { id: letter(new Set(cam.tracks.map(x => x.id))), first: t, last: t, path: [], anchor: p.c, stillSince: t, upright: null, lyingSince: 0, fell: false, down: false, nextDwell: DWELL_FIRST_MS, zones: {}, staffMs: 0, doubted: false, kp: null, body: null, arms: [], armsNow: [], reachAt: [0, 0], tillAt: [0, 0], lastReach: [0, 0], tucked: null, gesture: null, ran: false, known: '', score: p.score, arrived: false };
      cam.tracks.push(tr);
    }
    step(cam, tr, p, t, zoneSets, cues, o);
  }
  nameTracks(cam);
  // Two people close together (their middles within SCUFFLE_NEAR of the larger one's size), both moving fast.
  const seen = cam.tracks.filter(tr => tr.last === t);
  if (t - cam.scuffleAt >= SCUFFLE_GAP_MS) for (let i = 0; i < seen.length; i++) for (let j = i + 1; j < seen.length; j++) {
    const a = seen[i], b = seen[j], pa = a.path.at(-1), pb = b.path.at(-1);
    if (t - cam.scuffleAt < SCUFFLE_GAP_MS || a.doubted || b.doubted || dist(pa.c, pb.c) > SCUFFLE_NEAR * Math.max(pa.s, pb.s) || speedOf(a) < SCUFFLE_SPEED || speedOf(b) < SCUFFLE_SPEED) continue;
    cam.scuffleAt = t;
    const at = [(pa.mid[0] + pb.mid[0]) / 2, (pa.mid[1] + pb.mid[1]) / 2];
    cues.push({ kind: 'scuffle', at, text: `the server's person detector saw two people close together, both moving fast, at the ${where(at)} of the picture (a scuffle or a fight is possible, or people hurrying past each other)` });
  }
  const itemCues = followItems(cam, things, t, aspect);
  // The gesture of this picture (step). The conceal cue for a hand that reached out, unless the person is staff or the
  // hand that came to the body holds an item the tracker sees in it now (carried in front of the body; should it go out of sight there, that is
  // the item's cue). The pocket cue on a camera the cash rule watches, for a hand from the rule's zones (the register),
  // or from reaching out by staff or, without such zones, by anyone: the cash rule's look decides.
  for (const tr of seen) {
    const g = tr.gesture; tr.gesture = null;
    if (!g || t - cam.concealAt < CONCEAL_GAP_MS) continue;
    const worker = staff(tr), carried = cam.items.some(it => it.tr === tr && it.side === g.side && it.seen === t);
    const kinds = [...(o.pocket && (g.from === 'till' || worker || !o.tillZones.length) ? ['pocket'] : []), ...(!worker && !carried && g.from === 'reach' ? ['conceal'] : [])];
    if (!kinds.length) continue;
    cam.concealAt = t;
    for (const kind of kinds) cues.push({ kind, at: g.mid, text: gestureText(tr, g, kind) });
  }
  // Grab and run: someone who holds an item the tracker follows, or hid one or made the gesture just before, moving
  // fast (staff and the doubted left out), once per person.
  if (t - cam.runAt >= RUN_GAP_MS) for (const tr of seen) {
    if (tr.ran || tr.doubted || staff(tr) || speedOf(tr) < FAST) continue;
    const it = cam.items.find(x => x.tr === tr && (x.state === 'held' ? t - x.seen <= UNSEEN_MS : x.state === 'hidden' && t - x.hiddenAt <= RUN_ITEM_MS));
    const tucked = tr.tucked && t - tr.tucked.t <= RUN_ITEM_MS;
    if (!it && !tucked) continue;
    tr.ran = true; cam.runAt = t;
    const at = tr.path.at(-1).mid, why = it ? (it.state === 'held' ? `holding ${an(itemName(it))} the item tracker follows in a hand` : `${dur(t - it.hiddenAt)} after ${an(itemName(it))} the item tracker followed went out of sight ${HIDDEN_AT[it.where]}`) : `${dur(t - tr.tucked.t)} after a hand went from reaching out to ${TUCKED[tr.tucked.at]}`;
    cues.push({ kind: 'run', at, text: `the server's person detector saw person ${tr.id} moving fast (${speedOf(tr).toFixed(1)} body lengths a second), ${why}, at the ${where(at)} of the picture (they may be running off with goods without paying, or just hurrying)` });
  }
  return [...itemCues, ...cues];
}
// The words of a gesture's cue (follow): the conceal cue's, or the pocket cue's (where the hand came from: the cash
// rule's zones, or reaching out; who: staff by face or by the staff area).
function gestureText(tr, g, kind) {
  const to = `${TUCKED[g.at]} within ${dur(g.after)}, at the ${where(g.mid)} of the picture`;
  if (kind === 'conceal') return `the server's pose model saw person ${tr.id}'s hand go from reaching out to ${to} (an item may have been hidden there, or they put away their own phone, wallet or keys, or hold the item in front of them)`;
  const who = !staff(tr) ? '' : tr.known && STAFF.test(tr.known) ? ` (staff: ${tr.known})` : ' (staff: in the staff area)';
  return `the server's pose model saw person ${tr.id}${who}'s ${SIDES[g.side]} hand go from ${g.from === 'till' ? "inside the cash rule's zone (the register or the cash drawer)" : 'reaching out'} to ${to} (cash may have gone into a pocket or clothing, or they put away their own phone, wallet or keys, or rested the hand there)`;
}

// One person (track tr) found again at place p at t: their path, time in the zones and the staff area, stillness,
// outline and cues. o: follow's opts.
function step(cam, tr, p, t, zoneSets, cues, o) {
  const dt = Math.min(3000, t - tr.last);
  tr.last = t; tr.box = p.box; tr.feet = p.feet; tr.score = p.score;
  tr.path.push({ t, c: p.c, s: p.s, mid: p.mid });
  while (tr.path.length > 2 && t - tr.path[0].t > PATH_MS) tr.path.shift();
  zoneSets.forEach((g, gi) => g.zones.forEach((z, zi) => { if (inZone(p.feet, z)) tr.zones[`${gi}:${zi}`] = (tr.zones[`${gi}:${zi}`] || 0) + dt; }));
  // The staff area: the box's bottom middle (behind a counter, where the counter hides the feet).
  if (o.staffZones.some(z => inZone(p.feet, z))) tr.staffMs += dt;
  if (dist(p.c, tr.anchor) > STILL_MOVE * p.s) { tr.anchor = p.c; tr.stillSince = t; }
  // The outline: upright, or lying (neither when the box is cut off by the edge of the picture).
  const lying = !p.cut && p.ratio <= LYING;
  if (!p.cut && p.ratio >= UPRIGHT) tr.upright = { t, cy: p.c[1], h: p.s };
  tr.lyingSince = lying ? tr.lyingSince || t : 0;
  // The hands (with a pose): when each last reached out, and a hand that came to the body (it was not there in the
  // pose before) within REACH_MS after that same hand reached out in an earlier pose: the gesture. A hand that stays
  // at the chest (a phone held there), or comes there while the other one reaches, makes none.
  // tr.body, tr.armsNow: this picture's (none without a pose); the items in hand go by them (followItems).
  tr.kp = p.kp; tr.body = p.kp ? bodyOf(p.kp, p.aspect) : null;
  // A hand that was in the cash rule's zones (tillAt: its wrist inside one) counts as one that reached out (from: 'till').
  let gesture = null;
  const seen = tr.armsNow = armsOf(tr.body), was = tr.arms || [];
  seen.forEach((a, i) => { const r = Math.max(tr.reachAt[i], tr.tillAt[i]); if (a?.tuck && !was[i]?.tuck && r && r < t && t - r <= REACH_MS && !gesture) gesture = { t, at: a.tuck, after: t - r, side: i, from: tr.tillAt[i] >= tr.reachAt[i] ? 'till' : 'reach' }; });
  // lastReach: when each hand last reached out (never cleared): an item it holds soon after was taken from a shelf.
  seen.forEach((a, i) => { if (a === 'reach') tr.reachAt[i] = tr.lastReach[i] = t; });
  if (o.tillZones.length && p.kp) [5, 6].forEach((k, i) => { const w = p.kp[k]; if (w && w[2] >= WRIST_VIS && !seen[i]?.tuck && o.tillZones.some(z => inZone([w[0], w[1]], z))) tr.tillAt[i] = t; });
  if (seen.length) tr.arms = seen; // a picture without a pose (the person too small in it, the hips hidden) keeps the last one
  const isNew = gesture && (!tr.tucked || t - tr.tucked.t >= CONCEAL_PERSON_MS);
  if (isNew) { tr.tucked = gesture; tr.reachAt = [0, 0]; tr.tillAt = [0, 0]; }
  if (tr.doubted) return; // followed, but no cues
  // The gesture's cue waits for this picture's items (follow): the hand may be carrying one in front of the body.
  if (isNew) tr.gesture = { ...gesture, mid: p.mid };
  if (lying && !tr.fell && tr.upright && t - tr.upright.t <= FALL_MS && p.c[1] - tr.upright.cy >= FALL_DROP * tr.upright.h) {
    tr.fell = true;
    if (t - cam.fallAt >= FALL_GAP_MS) { cam.fallAt = t; cues.push({ kind: 'fall', at: p.mid, text: `the server's person detector saw a person's outline go from upright to lying within ${dur(t - tr.upright.t)}, at the ${where(p.mid)} of the picture (a fall is possible, or someone bending down or sitting)` }); }
  } else if (lying && !tr.down && t - tr.lyingSince >= DOWN_MS) {
    tr.down = true;
    if (t - cam.fallAt >= FALL_GAP_MS) { cam.fallAt = t; cues.push({ kind: 'fall', at: p.mid, text: `the server's person detector has seen a person's outline lying for ${dur(t - tr.lyingSince)}, at the ${where(p.mid)} of the picture (someone may be lying on the floor, or sitting or bending low)` }); }
  }
  // The arrive cue: once per person, when they have moved since they were found (a poster or a coat on a hook the
  // detector takes for a person never has). Someone who comes in within ARRIVE_GAP_MS of another gets theirs when the
  // gap is over, if still there; with zones, when they stand in one.
  if (o.arrive && !tr.arrived && t - tr.first >= ARRIVE_MS && moved(tr) && t - cam.arriveAt >= ARRIVE_GAP_MS && (!o.arrive.length || o.arrive.some(z => inZone(p.feet, z)))) {
    tr.arrived = true; cam.arriveAt = t;
    cues.push({ kind: 'arrive', at: p.feet, text: `the server's person detector saw a person come into view ${dur(t - tr.first)} ago, now at the ${where(p.mid)} of the picture` });
  }
  if (t - tr.first >= tr.nextDwell) {
    tr.nextDwell += DWELL_EVERY_MS;
    const still = t - tr.stillSince;
    cues.push({ kind: 'dwell', at: p.mid, text: `the server's person detector has followed one person in view for ${dur(t - tr.first)} without a break, ${still >= 30e3 ? `standing still for the last ${dur(still)}` : 'moving about'}, now at the ${where(p.mid)} of the picture` });
  }
}

// The items in the hands of the people seen at t (follow, after their steps: tr.body, tr.armsNow, tr.lastReach),
// from the detector's things (ITEMS and BAGS labels; aspect: the picture's width / height). Updates cam.items, each
// { id, tr (whose hand), side (0 left, 1 right), label, box, c (its middle, frame widths), w (the wrist then), rel
// (c - w), first, seen (last seen in the hand), state: 'new' (not yet seen moving with the hand), 'held' or
// 'hidden' (out of sight at a bag or the body: where), picked (taken from a shelf: the hand reached out just
// before) }, and returns the cues of the items gone out of sight in this picture.
function followItems(cam, things, t, aspect) {
  const live = new Set(cam.tracks), cues = [];
  cam.items = cam.items.filter(it => live.has(it.tr) && !it.tr.doubted && !staff(it.tr) && (it.state === 'hidden' || t - it.seen <= ITEM_FORGET_MS));
  if (!things.length && !cam.items.length) return cues;
  // The hands in this picture: the wrists the pose model sees, of the people found now (staff and the doubted left out).
  const hands = [];
  for (const tr of cam.tracks) {
    if (tr.last !== t || !tr.body || tr.doubted || staff(tr)) continue;
    for (const side of [0, 1]) { const at = tr.body.pt(5 + side, WRIST_VIS); if (at) hands.push({ tr, side, at, T: tr.body.T }); }
  }
  const rect = o => ({ label: o.label, score: o.score, box: o.box, ...rectOf(o.box, aspect) });
  const goods = things.filter(o => ITEMS.has(o.label) && o.box?.[2] > 0 && o.box[3] > 0).map(rect);
  const bags = things.filter(o => BAGS.has(o.label) && o.box?.[2] > 0 && o.box[3] > 0).map(rect);
  for (const h of hands) h.crowded = goods.filter(o => outside(o, h.at) <= CROWD_R * h.T).length >= CROWD; // at a shelf
  // Each object to the hand it is nearest, within HOLD_D of that person's torso (and no larger than ITEM_MAX of it).
  for (const g of goods) for (const h of hands) {
    const d = outside(g, h.at) / h.T;
    if (d <= HOLD_D && Math.max(g.x1 - g.x0, g.y1 - g.y0) <= ITEM_MAX * h.T && (!g.hand || d < g.hand.d)) g.hand = { ...h, d };
  }
  const f = cam.found; f.goods += goods.length;
  for (const g of goods) if (g.hand) { f.inHand++; if (g.hand.crowded) f.shelf++; }
  // The items followed, to the objects in their person's hands: nearest to where the hand took them first.
  const handOf = (tr, side) => hands.find(h => h.tr === tr && h.side === side);
  const pairs = [];
  for (const it of cam.items) {
    it.h = handOf(it.tr, it.side);
    const pred = it.h ? [it.h.at[0] + it.rel[0], it.h.at[1] + it.rel[1]] : it.c;
    for (const g of goods) {
      if (g.hand?.tr !== it.tr || (it.state === 'hidden' && (t - it.hiddenAt > HIDDEN_BACK_MS || g.label !== it.label || g.hand.crowded))) continue;
      const d = dist(g.c, pred) / g.hand.T;
      if (d <= FOLLOW_D) pairs.push({ it, g, cost: d + (g.label !== it.label ? 0.15 : 0) + (g.hand.side !== it.side ? 0.25 : 0) });
    }
  }
  const taken = new Set();
  for (const { it, g } of pairs.sort((a, b) => a.cost - b.cost)) {
    if (taken.has(it) || taken.has(g)) continue;
    taken.add(it); taken.add(g);
    const was = it.state;
    seeItem(it, g, t);
    if (was === 'new' && it.state === 'held') f.held++;
  }
  // An object in a hand that no item followed is a new one (not at a shelf; an OWN one only just taken).
  for (const g of goods) {
    const h = g.hand;
    if (taken.has(g) || !h || g.score < ITEM_SCORE) continue;
    const picked = !!h.tr.lastReach[h.side] && t - h.tr.lastReach[h.side] <= REACH_MS;
    if ((OWN.has(g.label) && !picked) || h.crowded) continue;
    cam.items.push({ id: ++cam.itemSeq, tr: h.tr, side: h.side, label: g.label, labels: { [g.label]: 1 }, box: g.box, c: g.c, w: h.at, rel: [g.c[0] - h.at[0], g.c[1] - h.at[1]], first: t, seen: t, state: 'new', follows: 0, missed: 0, downs: 0, missAt: null, picked, where: null, cued: false });
    f.followed++;
    taken.add(g);
  }
  // The items not seen, of the people found now (one whose person the detector missed stays as it was).
  for (const it of cam.items) {
    if (taken.has(it) || it.seen === t || it.tr.last !== t || it.state === 'hidden') continue;
    const T = it.tr.body?.T || 0, down = !!T && goods.some(g => !taken.has(g) && !g.hand && g.label === it.label && dist(g.c, it.c) <= DOWN_D * T);
    if (it.state === 'new') { if (down || ++it.missed >= NEW_MISSES) it.drop = true; continue; } // goods on a shelf, or gone
    const arm = it.tr.armsNow[it.side];
    it.downs = down ? it.downs + 1 : 0;
    if (it.downs >= DOWNS || arm === 'reach') { it.drop = true; continue; } // put down, or put back (handed over)
    if (down) continue; // where it was, in no hand: put down there, should the next picture show it again
    const h = it.h;
    if (h) { it.c = [h.at[0] + it.rel[0], h.at[1] + it.rel[1]]; it.w = h.at; it.box = boxAt(it.c, it.box, aspect); } // still in the hand?
    const spot = !h ? null : bags.some(b => outside(b, h.at) <= BAG_PAD * h.T) ? 'bag' : arm?.tuck || null;
    if (!it.missAt) { if (spot && t - it.seen <= GONE_WITHIN_MS) it.missAt = { t, spot, onBody: partOf(it.box, it.tr.box) }; continue; }
    hide(cam, it, t, cues);
  }
  cam.items = cam.items.filter(it => !it.drop);
  return cues;
}
// An item seen in a hand (g, with g.hand) at t: where it is now; a new one moving with the hand is held from FOLLOWS
// such moves; a hidden one in a hand again is held again (taken out).
function seeItem(it, g, t) {
  const h = g.hand;
  if (it.state === 'new' && h.side === it.side) {
    const wm = [h.at[0] - it.w[0], h.at[1] - it.w[1]], im = [g.c[0] - it.c[0], g.c[1] - it.c[1]];
    const moved = Math.hypot(...wm);
    if (moved >= MOVE_MIN * h.T && Math.hypot(im[0] - wm[0], im[1] - wm[1]) <= FOLLOW_ERR * moved && ++it.follows >= FOLLOWS) it.state = 'held';
  }
  if (it.state === 'hidden') { it.state = 'held'; it.where = null; }
  it.labels[g.label] = (it.labels[g.label] || 0) + 1;
  it.label = Object.entries(it.labels).sort((a, b) => b[1] - a[1])[0][0];
  Object.assign(it, { side: h.side, box: g.box, c: g.c, w: h.at, rel: [g.c[0] - h.at[0], g.c[1] - h.at[1]], seen: t, missed: 0, downs: 0, missAt: null });
}
// A held item out of sight where its hand was (it.missAt.spot) in the picture before this one too: hidden there,
// drawn on its person where the hand was then (a part of their box, so it moves with them); the cue, once.
function hide(cam, it, t, cues) {
  const spot = it.missAt.spot;
  Object.assign(it, { state: 'hidden', where: spot, hiddenAt: t, onBody: it.missAt.onBody });
  cam.found.hidden++;
  if (it.cued || t - cam.itemCueAt < ITEM_CUE_GAP_MS) return;
  it.cued = true; cam.itemCueAt = t;
  const name = itemName(it), at = [it.box[0] + it.box[2] / 2, it.box[1] + it.box[3] / 2];
  cues.push({ kind: 'conceal', t: it.missAt.t, at, text: `the server's item tracker followed ${an(name)} in person ${it.tr.id}'s ${SIDES[it.side]} hand for ${dur(it.seen - it.first)}${it.picked ? ' (the hand had reached out just before it held it: taken from a shelf)' : ''}; then the ${name} was no longer seen, with the hand ${HIDDEN_AT[spot]}, at the ${where(at)} of the picture (it may have been hidden there, or the detector lost sight of it while it is still in the hand or behind the body)` });
}
// Staff: recognized by face in a staff group (knownFace), or seen in the camera's staff area (step).
const staff = tr => (!!tr.known && STAFF.test(tr.known)) || tr.staffMs >= STAFF_AREA_MS;
// Whether a person has moved from where the tracker first found them (more than STILL_MOVE of their own length).
const moved = tr => tr.stillSince > tr.first;
// The name of an item the tracker follows: the detector's label, or "item" for an OWN one (not the phone it calls it).
const itemName = it => OWN.has(it.label) ? 'item' : it.label;
const an = w => `${/^[aeiou]/.test(w) ? 'an' : 'a'} ${w}`;
// A box ([x, y, w, h], fractions) in frame widths (as place): its sides and middle; how far a point is from it (0
// inside); a box of box's size around the middle c (frame widths), inside the picture.
const rectOf = (box, aspect) => ({ x0: box[0], y0: box[1] / aspect, x1: box[0] + box[2], y1: (box[1] + box[3]) / aspect, c: [box[0] + box[2] / 2, (box[1] + box[3] / 2) / aspect] });
const outside = (r, q) => Math.hypot(Math.max(r.x0 - q[0], 0, q[0] - r.x1), Math.max(r.y0 - q[1], 0, q[1] - r.y1));
const boxAt = (c, box, aspect) => [Math.min(1 - box[2], Math.max(0, c[0] - box[2] / 2)), Math.min(1 - box[3], Math.max(0, c[1] * aspect - box[3] / 2)), box[2], box[3]];
// A box as a part of a person's box p (both fractions of the picture), to draw it on them wherever they go (itemMarks).
const partOf = (box, p) => [(box[0] - p[0]) / p[2], (box[1] - p[1]) / p[3], box[2] / p[2], box[3] / p[3]];
// The items the tracker follows on a camera that are with their people now: held and seen within UNSEEN_MS, or
// hidden (on a person drawn: found within MARK_MS).
function itemsNow(camId, now) {
  return (cams.get(camId)?.items || []).filter(it => now - it.tr.last <= MARK_MS && (it.state === 'held' ? now - it.seen <= UNSEEN_MS : it.state === 'hidden'));
}

// A face that face recognition (faces.js) recognized on the camera at t as someone the operator named (who: how the
// prompt names them, e.g. 'Sam (Employee)'), box as fractions of the picture: the person the tracker follows there is
// that person from now on (nameTracks). Nothing while the tracker does not run on the camera.
export function knownFace(camId, t, box, who) {
  const cam = cams.get(camId);
  if (!cam || !who || !box) return;
  cam.faces = [...cam.faces.filter(f => t - f.t <= FACE_MS), { t, c: [box[0] + box[2] / 2, box[1] + box[3] / 2], who }];
  nameTracks(cam);
}
// Each recognized face of the last FACE_MS to the person whose box (found within FACE_MS of it) holds it in its top
// half, the smallest such box when several do (the nearer person stands in front).
function nameTracks(cam) {
  for (const f of cam.faces) {
    let best = null;
    for (const tr of cam.tracks) {
      const [x, y, w, h] = tr.box || [];
      if (!tr.box || Math.abs(tr.last - f.t) > FACE_MS || f.c[0] < x || f.c[0] > x + w || f.c[1] < y || f.c[1] > y + h / 2) continue;
      if (!best || w * h < best.box[2] * best.box[3]) best = tr;
    }
    if (best) best.known = f.who;
  }
}
// When the people in view at t came into view: the earliest the tracker followed one of them from (seen within LOST_MS
// of t, not doubted), or 0 when it follows nobody there. The start of an incident, for its alert clip (clips.js).
export function inViewSince(camId, t) {
  let since = 0;
  for (const tr of cams.get(camId)?.tracks || []) if (!tr.doubted && tr.first <= t && t - tr.last <= LOST_MS && (!since || tr.first < since)) since = tr.first;
  return since;
}

// What the tracker knows about a camera's people now, for the look's prompt ('' when nobody has been in view long
// enough to matter, nor is lying or moving fast): who (the tracker's own letters), for how long, still or moving,
// where, and how long in each zone (zoneSets as given to follow: the same zone colors and numbers as the picture).
export function peopleText(camId, zoneSets = [], now = Date.now()) {
  const cam = cams.get(camId);
  if (!cam) return '';
  const shown = cam.tracks.filter(tr => now - tr.last <= LOST_MS && !tr.doubted)
    .map(tr => ({ tr, speed: speedOf(tr), lying: !!tr.lyingSince }))
    .map(x => ({ ...x, items: itemsText(cam, x.tr, now) }))
    .filter(x => now - x.tr.first >= TEXT_MIN_MS || x.lying || x.speed >= FAST || x.tr.known || staff(x.tr) || (x.tr.tucked && now - x.tr.tucked.t <= TUCK_TEXT_MS) || x.items.length)
    .sort((a, b) => a.tr.first - b.tr.first).slice(0, TEXT_MAX);
  if (!shown.length) return '';
  const zoneName = k => { const [gi, zi] = k.split(':').map(Number), g = zoneSets[gi]; return !g ? '' : g.numbered ? `zone ${zi + 1} (${g.name})` : `the ${g.name} zone`; };
  const lines = shown.map(({ tr, speed, lying, items }) => {
    const still = tr.last - tr.stillSince, last = tr.path.at(-1);
    const doing = lying ? `outline lying for ${dur(tr.last - tr.lyingSince)}` : speed >= FAST ? 'moving fast' : still >= 10e3 ? `standing still for ${dur(still)}` : speed >= WALKING ? 'walking' : 'moving a little';
    const zones = Object.entries(tr.zones).filter(([k, ms]) => ms >= 5000 && zoneName(k)).map(([k, ms]) => `in ${zoneName(k)} for ${dur(ms)}`);
    const hand = tr.tucked && now - tr.tucked.t <= TUCK_TEXT_MS ? `; ${dur(now - tr.tucked.t)} ago a hand went from reaching out to ${TUCKED[tr.tucked.at]}` : '';
    return `person ${tr.id}${tr.known ? ` (recognized by face recognition as ${tr.known})` : staff(tr) ? ` (staff: stood in the staff area the operator marked, where only staff go, for ${dur(tr.staffMs)})` : ''}: in view ${dur(tr.last - tr.first)}, ${doing}, at the ${where(last.mid)}${zones.length ? '; ' + zones.join(', ') : ''}${hand}${items.map(x => '; ' + x).join('')}${now - tr.last > 3000 ? ` (not found in the last ${dur(now - tr.last)}: hidden or gone)` : ''}`;
  });
  const held = shown.some(x => x.items.length) ? "The items in a hand are its object detector's (it knows bottles, cups, fruit and food, books and a few more everyday goods, misses small ones and may name one wrongly, and one it no longer sees may still be in the hand or behind the body): look at the picture and the motion strip for what became of one. Apart from them they" : 'They';
  return `People the server's own person detector follows on this camera (it finds people about once a second and keeps track of each; the times are measured, the letters are its own labels): ${lines.join('; ')}. Use these times for rules about how long someone stays, waits or stands somewhere. ${held} say nothing about what anyone does or holds, and a person the detector missed (small, hidden, at the edge) is still there if you see them.${shown.some(x => x.tr.known || staff(x.tr)) ? ' A person recognized by face is the one the operator named. One in a staff group (Employee, Staff, Cashier...), or named staff for the staff area, works here: handling store goods, the counter or the register is their work, but cash from the register going into their own pocket, clothing or bag is not.' : ''}`;
}
// What the prompt says about a person's items in hand (followItems): those held now, and those gone out of sight at
// a bag or the body in the last ITEM_TEXT_MS.
function itemsText(cam, tr, now) {
  return cam.items.filter(it => it.tr === tr && (it.state === 'held' ? now - it.seen <= UNSEEN_MS : it.state === 'hidden' && now - it.hiddenAt <= ITEM_TEXT_MS)).map(it => {
    const name = itemName(it), hand = `${SIDES[it.side]} hand`;
    if (it.state === 'hidden') return `${an(name)} the server's item tracker followed in the ${hand} was last seen ${dur(now - it.seen)} ago and not since the hand was ${HIDDEN_AT[it.where]} (maybe hidden there)`;
    return `holding ${an(name)} in the ${hand} for ${dur(it.seen - it.first)}${it.picked ? ' (taken from a shelf: the hand reached out just before)' : ''}${now - it.seen > 1500 ? `, not seen in the last ${dur(now - it.seen)}` : ''}`;
  });
}

// The people to draw on the camera's live tiles (analyzer.js sends them to the browsers after each tracker picture,
// public/js/video.js draws them): everyone found within MARK_MS, at their last place, except the doubted (the AI saw
// nobody there). name: what they are called on the tile, 'Person' or 'Employee' (staff: by face or the camera's staff
// area; look-marks.js personName); since: when the tracker began to follow them (with the letter, who they are: track.js notePeople); inSec: in view; stillSec: standing still; lying: the outline; fast: moving fast; kp: their pose
// when the detector gave one (detector-worker.js POSE_POINTS); tuck: a hand to the body after reaching out (the
// gesture), seconds ago, while recent.
export function peopleMarks(camId, now = Date.now()) {
  return peopleFacts(camId, now).map(p => ({
    id: p.id, since: p.since, name: personName(p.staff), ...(p.staff && { staff: true }), box: p.box.map(v => Math.round(v * 1000) / 1000), inSec: Math.round(p.inMs / 1000),
    stillSec: Math.round(p.stillMs / 1000), lying: p.lying, fast: p.fast,
    ...(p.kp && { kp: p.kp }), ...(p.tuckMs <= TUCK_MARK_MS && { tuck: Math.round(p.tuckMs / 1000) })
  }));
}
// What the tracker measured about each person found on the camera within MARK_MS of now (the doubted left out), for
// the marks above and for the rules the server decides by itself (local-rules.js): id (the tracker's letter), since
// (when it began to follow them), box and feet (the box's bottom middle) as fractions of the picture, score (the
// detector's, of their last picture), inMs (in view), stillMs (standing still), lying, fast, moved (from where they
// were first found), staff (by face or the staff area), kp (their pose, when there is one) and tuckMs (since a hand
// went from reaching out to the body; Infinity when none did).
export function peopleFacts(camId, now = Date.now()) {
  return (cams.get(camId)?.tracks || []).filter(tr => now - tr.last <= MARK_MS && !tr.doubted).map(tr => ({
    id: tr.id, since: tr.first, box: tr.box, feet: tr.feet, score: tr.score, inMs: tr.last - tr.first, stillMs: tr.last - tr.stillSince,
    lying: !!tr.lyingSince, fast: speedOf(tr) >= FAST, moved: moved(tr), staff: staff(tr), kp: tr.kp, tuckMs: tr.tucked ? now - tr.tucked.t : Infinity
  }));
}

// The items in people's hands to draw (analyzer.js sends them with the people; public/js/video.js draws them red,
// track.js keeps them for alert clips): each held one where it is (where its hand holds it while the detector does
// not see it, for UNSEEN_MS), each hidden one on its person where it was last seen, for as long as the person is
// drawn. label: the tile's words ('Merchandise: bottle · B', 'Merchandise: bottle in bag? · B', 'Item · B' for a phone
// or a remote, likely the person's own: look-marks.js itemKind); name and who: its kind and its person's letter, for
// the AI's picture (look-marks.js); hidden: where it went out of sight.
export function itemMarks(camId, now = Date.now()) {
  return itemsNow(camId, now).map(it => {
    const p = it.tr.box, ob = it.onBody, box = it.state === 'hidden' ? [p[0] + ob[0] * p[2], p[1] + ob[1] * p[3], ob[2] * p[2], ob[3] * p[3]] : it.box;
    const own = OWN.has(it.label), kind = itemKind(own);
    return { id: it.id, name: kind, who: it.tr.id, label: `${own ? kind : `${kind}: ${it.label}`}${it.state === 'hidden' ? ' ' + HIDDEN_MARK[it.where] : ''} · ${it.tr.id}`, box: box.map(v => Math.round(Math.max(0, Math.min(1, v)) * 1000) / 1000), ...(it.state === 'hidden' && { hidden: it.where }) };
  });
}
// Whether someone on the camera holds an item the tracker follows (or one it may: not yet seen moving with the hand):
// the analyzer then gives it a tracker picture twice as often (analyzer.js HELD_TRACK_MS).
export const holdsItems = (camId, now = Date.now()) => !!cams.get(camId)?.items.some(it => it.state !== 'hidden' && now - it.seen <= UNSEEN_MS);
// The hands of the people found on a camera within HAND_MS of now, for the cash tracker (track.js: which hand holds
// the cash it follows, and where that hand takes it once the cash is out of sight in it): each { id (the person's
// letter), side (0 left, 1 right), at: the hand's middle as fractions of the picture (the wrist the pose model sees,
// and PALM of the forearm's length further on when it sees the elbow too: the palm and fingers), r: how near that
// hand cash counts as held in it (frame widths, as place: CASH_HOLD of the person's torso length, or of a third of
// their outline's length when the pose has no hips: behind a counter), t: when found }. Staff are in it (the cash rule
// is about employees too); the doubted are not.
const HAND_MS = 2000, PALM = 0.35, CASH_HOLD = 0.5;
export function hands(camId, now = Date.now()) {
  const out = [];
  for (const tr of cams.get(camId)?.tracks || []) {
    if (tr.doubted || !tr.kp || now - tr.last > HAND_MS) continue;
    const T = tr.body?.T || tr.path.at(-1).s / 3;
    for (const side of [0, 1]) {
      const w = tr.kp[5 + side], e = tr.kp[3 + side];
      if (!w || w[2] < WRIST_VIS) continue;
      const at = e && e[2] >= POSE_VIS ? [w[0] + (w[0] - e[0]) * PALM, w[1] + (w[1] - e[1]) * PALM] : [w[0], w[1]];
      out.push({ id: tr.id, side, at: at.map(v => Math.round(Math.max(0, Math.min(1, v)) * 1000) / 1000), r: CASH_HOLD * T, t: tr.last });
    }
  }
  return out;
}
// Whether the tracker has someone in view on the camera now (found within LOST_MS).
export const hasPeople = (camId, now = Date.now()) => !!cams.get(camId)?.tracker.tracks.some(tr => now - tr.last <= LOST_MS); // one found once too: the next picture tells
// For /api/status: the people in view now, the longest of them in view (seconds) and the items in their hands
// (drawn: held, or hidden at a bag or the body), or null when the tracker has not followed anyone on the camera since
// the server started.
// What the item tracker found on the camera since it began following people there (followItems), to measure it on
// real pictures: goods (ITEMS objects in its pictures), inHand (of them, within a hand's reach), shelf (of those, at a
// crowded hand: not followed), followed (items it began to follow), held (of them, seen moving with the hand: drawn)
// and hidden (gone out of sight at a bag or the body). null while the tracker does not run on the camera.
export const itemCounts = camId => cams.has(camId) ? { ...cams.get(camId).found } : null;
export function peopleStatus(camId, now = Date.now()) {
  const cam = cams.get(camId);
  if (!cam) return null;
  const live = cam.tracks.filter(tr => now - tr.last <= LOST_MS);
  return { now: live.length, longestSec: live.length ? Math.round(Math.max(...live.map(tr => tr.last - tr.first)) / 1000) : 0, items: itemsNow(camId, now).length };
}
// A look at the camera's frame taken at t saw nobody: the people the tracker followed then are doubted (no cues, not
// in the prompt). Someone it began to follow after that frame, or finds later, is a new track, and trusted.
export function doubtPeople(camId, t, now = Date.now()) { for (const tr of cams.get(camId)?.tracks || []) if (tr.first <= t && now - tr.last <= LOST_MS) tr.doubted = true; }
// Where the doubted people of a camera are (their boxes): a look's picture does not box them (look-marks.js).
export const doubtedBoxes = (camId, now = Date.now()) => (cams.get(camId)?.tracks || []).filter(tr => tr.doubted && now - tr.last <= LOST_MS).map(tr => tr.box);
// The camera's AI worker stopped: its people are forgotten.
export const forgetPeople = camId => { cams.delete(camId); };
