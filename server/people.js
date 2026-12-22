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
// On a camera a theft rule watches (analyzer.js asksHeld) it also follows the merchandise people take
// (followItems): the goods the goods detector finds at their hands (goods.js: bottles, cans, chips, candy, boxes...) are
// followed from picture to picture by the server's ByteTrack, the ones on the shelves too; one that was seen being taken
// from its place (a shelf, a rack, a cooler, a stack in the aisle) and moves with the hand, or with the person carrying
// it, is held (a phone, or a cup they came in with, never is: owner, 2026-12-21, "Only track the merchandise items"),
// drawn red on the live tiles and in alert clips (itemMarks) until put down, put back or out of sight; one gone out of
// sight at a bag, the waist, a pocket or the chest is the conceal cue at once (and stays drawn on its person, dashed),
// one put down, put back or laid into a store basket is no longer drawn, and the prompt says who holds what
// (peopleText). The AI decides, with the motion strip: an item still in the hand afterwards was not hidden.
// Runs on the main thread: a few boxes a second per camera, no pictures.
import { where, inZone } from './zones.js';
import { ByteTrack } from './bytetrack.js';
import { StillPictures } from './still.js';
import { CHECK_SCORE, FAINT_SCORE } from './detector.js';
import { personName, ITEM_NAME } from './look-marks.js';
import { ITEMS, CARRIERS, BASKETS, OWN, oneEach, sameThing } from './goods.js';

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
// Items in hand (followItems), in torso lengths of the person whose hand it is (bodyLen: at least STEEP of their
// outline's length, since a camera that looks down on them sees the torso foreshortened). The goods (goods.js) within
// GOODS_NEAR of someone in view are followed by a ByteTrack of their own (GOODS_TRACK: sure from ITEM_SCORE, fainter
// ones only keep a track; the pictures come half a second to a second apart, so the boxes are matched grown), the
// ones on a shelf as well as the one in a hand: a shelf's bottle keeps its own track there, so the hand that passes
// it does not take it along. A good is with a person when it is no larger than ITEM_MAX (or ITEM_PALMS times the palm
// the palm model saw: seen from above, a torso says little) and within reach of one of their hands (the palm model's,
// a hand's half size and PALM_REACH further; else the palm the pose's arm points to, HOLD_D), or, for someone no hand
// of whom is seen (too small or too hidden for both models), inside their outline and no larger than BODY_ITEM of its
// length. It is held (drawn) once it has moved CARRY or more from where it was since it is with them, the way their
// hand or they themselves moved (within FOLLOW_ERR of that move), in at least CARRY_SEEN pictures: goods on a shelf
// beside a hand stay where they are (REST: a move of less is none; REST_SIZE of its own length where nobody is at
// it). A shopper who stands reading a label moves nothing: a good within reach of a palm the palm model sees in
// PALM_SEEN pictures (half of them all at least) is held too, when it was not lying there before that hand came.
// Either way its pictures' scores are HELD_SCORE or more on average, and it was seen being taken (picked), or it is the
// person's own (a cup or a bag they came in with): its hand had reached out within REACH_MS ('reach'); or where it was
// first seen with them was OUT or more beyond the side of their body and it came CAME nearer to it (the same, for
// someone whose arm the pose model does not see); or it lay still with nobody at it before ('rest'). One that moved
// with someone without any of these is theirs from then on, also after they lay it down and take it up again. The
// shopper's own things (OWN: a phone, a wallet, keys) are never held, however they were taken. One that stays where
// it is while its person moves STAYS is in no hand of theirs (a coat on a chair the palm model takes for a hand), held already or not. Nor is
// one that looks the same in its place as in the camera's pictures from before they had it (still.js): on a counter full
// of things the detector finds now one, now another beside a hand, as if a thing moved with it (AMOCO, 2026-12-21). When a good moves too far
// between two pictures for ByteTrack, its track goes on with the new one in the same hand as long as nothing is left
// where it was (within FOLLOW_D of where the hand would have it, for RELINK_MS). A held item is followed to where its
// hand takes it and, when the detector does not see it, kept where the hand holds it for UNSEEN_MS (drawn; NO_HAND_MS
// when that hand is not seen either) and ITEM_FORGET_MS (followed). With nobody, in DOWNS pictures in a row, or a new
// good lying within DOWN_D of where it was last seen: put down. Not seen while its hand reaches out: put back (or
// handed over). Not seen with its hand at a store basket or cart: laid in it (ITEM_TEXT_MS in the prompt, no cue).
// Not seen with its hand at a bag (its box grown by BAG_PAD), the waist, a pocket or the chest within GONE_WITHIN_MS
// of when it was last seen in it, and still not seen in the next pictures (goneAfter: more of them the more often the
// detector missed it before): out of sight there (hidden), the cue once per item and at most one every
// ITEM_CUE_GAP_MS per camera; the prompt names it for ITEM_TEXT_MS, the tiles draw it for HIDDEN_MARK_MS. A bag
// counts from BAG_SCORE, when it is BAG_SIZE times as long as the item at least (the item itself is often taken for
// one) and no basket: the detector calls the same store basket a handbag in one picture and a basket in the next, so
// it is one when BASKET_VOTES of its scores say so. Seen in the hand again, it is held again (the detector had only
// missed it, or it came out), as long as that hand has not reached out since: then it is a new one (a second item
// taken is never the first one, hidden). An item goes by the name its pictures gave it most (NAMED of their scores at
// least; else it has none). Staff are not followed.
const ITEM_SCORE = 0.2, ITEM_MAX = 1, ITEM_PALMS = 3.5, BODY_ITEM = 0.3, BODY_SCORE = 0.35, GOODS_NEAR = 1, HOLD_D = 0.35, PALM_REACH = 0.12, CARRY = 0.5, CARRY_SEEN = 2, STAYS = 0.7, PALM_SEEN = 3, HELD_SCORE = 0.2, OUT = 0.1, CAME = 0.25, HALF = 0.3, BAG_SCORE = 0.4, BAG_SIZE = 1.3, BASKET_VOTES = 0.25, BY_CHANCE = 0.05, REST = 0.15, REST_SIZE = 0.35, REST_SEEN = 2, STEEP = 1 / 3, FOLLOW_ERR = 0.5, FOLLOW_D = 0.6, DOWN_D = 0.5, BAG_PAD = 0.2, NAMED = 0.5;
const DOWNS = 2, RELINK_MS = 2500, UNSEEN_MS = 1500, NO_HAND_MS = 1000, ITEM_FORGET_MS = 60e3, GONE_WITHIN_MS = 2500, HIDDEN_BACK_MS = 3000, ITEM_CUE_GAP_MS = 10e3, ITEM_TEXT_MS = 60e3, HIDDEN_MARK_MS = 30e3;
const GOODS_TRACK = { high: ITEM_SCORE, low: 0.12, match: 0.9, lowMatch: 0.75, buffer: 0.6, minSide: 0.015, step: 1000, lostMs: 6000, coastMs: 0, minHits: 1, maxTracks: 80, pos: 1 / 4, vel: 1 / 40 };
const STAFF = /\b(employees?|staff|cashiers?|clerks?|managers?|workers?|owners?|attendants?)\b/i;
const STAFF_AREA_MS = 3000;    // feet in the camera's staff area this long (in all): staff from then on
const RUN_ITEM_MS = 10e3, RUN_GAP_MS = 30e3; // the run cue: an item held now, or hidden or the gesture within this long; at most one per camera this often
export const SIDES = ['left', 'right'];
// Which hand, in words (side: 0 left, 1 right; null: the pose model did not say).
const handName = side => side === null ? 'hand' : `${SIDES[side]} hand`;
const HIDDEN_AT = { bag: 'at a bag', waist: 'at the waist or a pocket', chest: 'at the chest or the inside of a jacket' };
const HIDDEN_MARK = { bag: 'in bag?', waist: 'in pocket?', chest: 'in jacket?' };

const cams = new Map(); // camId -> { tracker (bytetrack.js), tracks, faces, fallAt, scuffleAt, concealAt, goods and carriers (each a ByteTrack: followItems), still (what lay where before: still.js), items, itemSeq, itemCueAt, found }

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
// things: the goods, bags and baskets found in the frame (goods.js), for the items in hand (followItems); a person's
// hands: the palm model's hands on them ([{ score, box }]), when the hands pass looked at them (detector-worker.js).
// opts: { staffZones: the camera's staff area (polygons), tillZones: the cash rule's zones on the camera, pocket:
// the pocket cue is wanted (a cash rule watches the camera), arrive: the arrive cue is wanted, as the zones a
// person must stand in for it ([] = anywhere in the picture; null = not wanted), gray: the frame small and in
// grayscale, for what lay where before (still.js; null: not known) }.
// Returns the cues [{ kind: 'dwell' | 'fall' | 'scuffle' | 'conceal' | 'pocket' | 'run' | 'arrive', text, at: [x, y],
// t? }], an item's first (t: the frame the cue is about, when not this one).
export function follow(camId, people, t, aspect = 16 / 9, zoneSets = [], things = [], opts = {}) {
  const o = { staffZones: [], tillZones: [], pocket: false, arrive: null, gray: null, ...opts };
  const cam = cams.get(camId) || cams.set(camId, { tracker: new ByteTrack(PEOPLE_TRACK), tracks: [], faces: [], fallAt: 0, scuffleAt: 0, concealAt: 0, runAt: 0, arriveAt: 0, goods: new ByteTrack(GOODS_TRACK), carriers: new ByteTrack(GOODS_TRACK), still: new StillPictures(), items: [], itemSeq: 0, itemCueAt: 0, found: { goods: 0, inHand: 0, shelf: 0, followed: 0, held: 0, basket: 0, hidden: 0 } }).get(camId);
  const spot = d => ({ ...place(d.box, aspect), kp: d.pose?.kp || null, palms: d.hands || null, aspect, score: d.score });
  const r = cam.tracker.update(people.map(o => ({ box: o.box, score: o.score ?? 1, pose: o.pose, hands: o.hands })), t, aspect), gone = new Set(r.ended.map(x => x.data));
  cam.tracks = cam.tracks.filter(tr => !gone.has(tr) && t - tr.last <= LOST_MS);
  const cues = [];
  for (const { track, det } of r.matched) {
    let tr = track.data;
    const p = spot(det);
    if (!tr) {
      if (cam.tracks.length >= MAX_TRACKS) continue;
      tr = track.data = { id: letter(new Set(cam.tracks.map(x => x.id))), first: t, last: t, path: [], anchor: p.c, stillSince: t, upright: null, lyingSince: 0, fell: false, down: false, nextDwell: DWELL_FIRST_MS, zones: {}, staffMs: 0, doubted: false, kp: null, body: null, arms: [], armsNow: [], reachAt: [0, 0], tillAt: [0, 0], lastReach: [0, 0], palms: null, handsAt: 0, tucked: null, gesture: null, ran: false, known: '', score: p.score, arrived: false };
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
  cam.still.add(o.gray, t);
  const itemCues = followItems(cam, things, t, aspect);
  // The gesture of this picture (step). The conceal cue for a hand that reached out, unless the person is staff or the
  // hand that came to the body holds an item the tracker sees in it now (carried in front of the body; should it go out of sight there, that is
  // the item's cue). The pocket cue on a camera the cash rule watches, for a hand from the rule's zones (the register),
  // or from reaching out by staff or, without such zones, by anyone: the cash rule's look decides.
  for (const tr of seen) {
    const g = tr.gesture; tr.gesture = null;
    if (!g || t - cam.concealAt < CONCEAL_GAP_MS) continue;
    const worker = staff(tr), carried = cam.items.some(it => it.tr === tr && it.state === 'held' && (it.side === g.side || it.side === null) && it.seen === t) || handGoods(cam, tr, g.side, t);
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
  // tr.body, tr.armsNow, tr.palms: this picture's (none without a pose, or a look at the hands); the items in hand go
  // by them (followItems). handsAt: when the hands pass last looked at this person (handsTurn).
  tr.kp = p.kp; tr.body = p.kp ? bodyOf(p.kp, p.aspect) : null;
  tr.palms = p.palms; if (p.palms) tr.handsAt = t;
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

// The items in the hands of the people seen at t (follow, after their steps: tr.body, tr.armsNow, tr.palms,
// tr.lastReach), from the picture's things (goods, bags and baskets: goods.js; aspect: the picture's width / height).
// Every good near someone has a track (cam.goods, bytetrack.js), whose data says what is known of it: { c (its
// middle, frame widths), s (its longer side), rest: { c, n } (where it lay still while nobody had it, in n pictures),
// with (null, or whom it is with: { tr, since, n (pictures), palm (of them with a palm the model saw), apart
// (pictures in a row since then without them), c: where they first had it, body: { c, p } and hand: { c, at, side }:
// where it was with the person at p and the hand at `at` then, now: that hand's place in the last picture, lies:
// where it and they were when it last moved }), labels, item }. cam.items are the ones held, each { id, tr (whose
// hand), side (0 left, 1 right, null: not known), label, labels, box, c, w (the hand then, or null), rel (c - w),
// relP (c - the person's middle), first, seen (last seen with them), state: 'held', 'hidden' (out of sight at a bag
// or the body: where) or 'basket' (laid into one), picked (how it was seen being taken: 'reach' or 'rest'), track }. Returns the cues of the items gone out of sight in this picture.
const minus = (a, b) => [a[0] - b[0], a[1] - b[1]], plus = (a, b) => [a[0] + b[0], a[1] + b[1]];
function followItems(cam, things, t, aspect) {
  const live = new Set(cam.tracks), cues = [], f = cam.found, may = tr => live.has(tr) && !tr.doubted && !staff(tr);
  cam.items = cam.items.filter(it => may(it.tr) && (it.state !== 'held' || t - it.seen <= ITEM_FORGET_MS));
  if (!things.length && !cam.items.length && !cam.goods.tracks.length) return cues;
  // The people found now, and their hands.
  const here = cam.tracks.filter(tr => tr.last === t && may(tr)), hands = handsNow(here, aspect);
  const valid = things.filter(o => o.box?.[2] > 0 && o.box[3] > 0), rects = set => oneEach(valid.filter(o => set.has(o.label))).map(o => ({ label: o.label, score: o.score, box: o.box, ...rectOf(o.box, aspect) }));
  const nearby = g => here.some(tr => outside(rectOf(tr.box, aspect), g.c) <= GOODS_NEAR * bodyLen(tr)), goods = rects(ITEMS).filter(nearby);
  // The bags and store baskets near them, each a basket or a bag by all its pictures.
  const c = cam.carriers.update(rects(CARRIERS).filter(nearby), t, aspect), baskets = [], bags = [];
  for (const { track, det } of c.started) track.data = { all: 0, basket: 0 };
  for (const { track, det } of c.matched) { // (the ones just started too)
    const v = track.data; v.all += det.score; if (BASKETS.has(det.label)) v.basket += det.score;
    if (v.basket >= BASKET_VOTES * v.all) baskets.push(det); else if (det.score >= BAG_SCORE) bags.push(det);
  }
  // The tracks of the held items go where their hand has taken them; one hidden for longer than HIDDEN_BACK_MS has none.
  for (const it of cam.items) {
    it.h = it.tr.last === t ? handOf(it, hands) : null;
    if (it.track && it.state !== 'held' && t - it.hiddenAt > HIDDEN_BACK_MS) { cam.goods.drop(it.track); it.track = null; }
    if (it.track && it.tr.last === t && !it.track.data.with?.apart) cam.goods.carry(it.track, boxAt(whereNow(it), it.box, aspect));
  }
  const r = cam.goods.update(goods, t, aspect), now = new Map(r.matched.map(m => [m.track, m.det]));
  for (const { track, det } of r.started) track.data = relinked(cam, track, det, hands, now, t, aspect) || newGood(det);
  f.goods += goods.length;
  // One that looks the same in its place as before they had it lies there: it is with nobody.
  for (const [track, g] of now) { const d = track.data; seeGood(cam, track, g, cam.still.lay(g.box, d.item?.first ?? d.with?.since) ? null : holderOf(g, d, here, hands, aspect), t); }
  // The held items not seen, of the people found now (one whose person the detector missed stays as it was).
  for (const it of cam.items) {
    if (it.state !== 'held' || it.seen === t || it.aside === t || it.tr.last !== t || it.drop) continue;
    const T = bodyLen(it.tr), arm = it.side === null ? null : it.tr.armsNow[it.side];
    // A good that was not there before now lies where it was last seen, with nobody: put down. Its hand reaches out: put back.
    const down = [...now].some(([track, g]) => track.first > it.seen && !track.data.with && dist(g.c, it.c0) <= DOWN_D * T);
    if (down || arm === 'reach') { it.drop = true; continue; }
    it.c = whereNow(it); it.w = it.h?.at || null; it.box = boxAt(it.c, it.box, aspect); // still in the hand?
    const at = it.h?.at || it.c, by = set => set.some(b => sizeOf(b) >= BAG_SIZE * Math.max(it.box[2], it.box[3] / aspect) && outside(b, at) <= BAG_PAD * T);
    const spot = by(baskets) ? 'basket' : by(bags) ? 'bag' : arm?.tuck || null;
    it.gone++;
    if (!it.missAt) { if (spot && t - it.seen <= GONE_WITHIN_MS) it.missAt = { t, spot, onBody: partOf(it.box, it.tr.box) }; continue; }
    if (it.gone < goneAfter(it)) continue;
    if (it.missAt.spot === 'basket') { Object.assign(it, { state: 'basket', hiddenAt: t }); f.basket++; } else hide(cam, it, t, cues);
  }
  for (const it of cam.items) if (it.drop && it.track) { it.track.data.item = null; it.track = null; }
  cam.items = cam.items.filter(it => !it.drop);
  return cues;
}
// After how many pictures in a row without it an item is gone, not only missed: so many that its detector, which found
// it in hits of the pictures its hand was in and missed it in misses, would miss it that often in one of 20 (BY_CHANCE).
const goneAfter = it => Math.max(2, Math.ceil(Math.log(BY_CHANCE) / Math.log(1 - Math.min(0.9, it.hits / (it.hits + it.misses)))));
// The hands of the people found now: [{ tr, side, at (the palm, frame widths), reach (how near a good must be to be
// in it), max (how long it may be), T }]: the palm model's (tr.palms), each with the side of the pose's wrist it is
// at, and the pose's other ones.
function handsNow(here, aspect) {
  const out = [];
  for (const tr of here) {
    const T = bodyLen(tr), posed = [0, 1].map(side => { const p = palmAt(tr.kp, side); return p && { tr, side, T, at: [p[0], p[1] / aspect], reach: HOLD_D * T, max: ITEM_MAX * T }; }).filter(Boolean);
    for (const p of tr.palms || []) {
      const b = rectOf(p.box, aspect), near = posed.filter(h => !h.seen).sort((a, h) => dist(a.at, b.c) - dist(h.at, b.c))[0], mine = near && dist(near.at, b.c) <= FOLLOW_D * T ? near : null;
      const hand = { at: b.c, reach: sizeOf(b) / 2 + PALM_REACH * T, max: Math.max(ITEM_MAX * T, ITEM_PALMS * sizeOf(b)), seen: true };
      if (mine) Object.assign(mine, hand); else posed.push({ tr, side: null, T, ...hand });
    }
    out.push(...posed);
  }
  return out;
}
// The hand an item was in, among the hands found now: its person's hand of that side, else (the side not known) the one
// nearest to where it was; null when it is not seen.
function handOf(it, hands) {
  const mine = hands.filter(h => h.tr === it.tr);
  if (it.side !== null) return mine.find(h => h.side === it.side) || null;
  const at = plus(it.relP, middleOf(it.tr));
  return mine.filter(h => dist(h.at, at) <= h.T).sort((a, b) => dist(a.at, at) - dist(b.at, at))[0] || null;
}
const bodyLen = tr => Math.max(torsoOf(tr), STEEP * tr.path.at(-1).s);
const middleOf = tr => tr.path.at(-1).c;
// Where a held item should be by now: where its hand has it, or its person when the hand is not seen.
const whereNow = it => it.h && it.w ? plus(it.h.at, it.rel) : plus(middleOf(it.tr), it.relP);
const newGood = g => ({ c: g.c, s: sizeOf(g), rest: { c: g.c, n: 0 }, with: null, labels: {}, n: 0, item: null });
const sizeOf = g => Math.max(g.x1 - g.x0, g.y1 - g.y0);
// Whom a good (g; d: its track's data) is with, among the people found now and their hands: { tr, side, at, T }, at null
// when it is on someone whose hand is not seen; null when it is with nobody.
function holderOf(g, d, here, hands, aspect) {
  const s = sizeOf(g);
  let best = null;
  for (const h of hands) {
    const v = outside(g, h.at) / h.reach;
    if (v <= 1 && s <= h.max && (!best || v < best.v)) best = { tr: h.tr, side: h.side, at: h.at, T: h.T, v, palm: !!h.seen };
  }
  if (best) return best;
  for (const tr of here) {
    // Carried by someone no hand of whom is seen; one that is held already, also by a hand that is not (the other one is).
    const seen = hands.filter(h => h.tr === tr).length, p = rectOf(tr.box, aspect), was = d.item?.state === 'held' && d.item.tr === tr;
    if (seen > (was ? 1 : 0) || (!was && g.score < BODY_SCORE) || s > BODY_ITEM * tr.path.at(-1).s || outside(p, g.c) > 0) continue;
    return { tr, side: was ? d.item.side : null, at: null, T: bodyLen(tr) };
  }
  return null;
}
// How far a place (frame widths) is out from a person's body, to its side, in torso lengths (T).
const outOf = (tr, c, T) => tr.body ? Math.abs(tr.body.local(c)[0]) : Math.abs(c[0] - middleOf(tr)[0]) / T;
const sameSide = (a, b) => a === b || a === null || b === null;
// A good that started a track in a hand may be the one that hand had a picture ago, moved too far for ByteTrack: the
// data of the track that was with that hand and is not found now (nothing is left where it was), or of the item the
// hand held whose track is gone; null when there is none.
function relinked(cam, track, g, hands, now, t, aspect) {
  const h = hands.filter(h => outside(g, h.at) <= h.reach).sort((a, b) => outside(g, a.at) - outside(g, b.at))[0];
  if (!h) return null;
  const s = sizeOf(g), near = [], fits = (at, size) => { const d = dist(g.c, at) / h.T; return d <= FOLLOW_D && s <= 2.5 * size && size <= 2.5 * s ? d : null; };
  for (const old of cam.goods.tracks) {
    const d = old.data, w = d?.with;
    if (old === track || now.has(old) || w?.tr !== h.tr || !w.now || t - old.last > RELINK_MS || !sameSide(w.now.side, h.side)) continue;
    const v = fits(plus(h.at, minus(d.c, w.now.at)), d.s);
    if (v !== null && (!d.item || d.item.state === 'held')) near.push({ v, data: d, old });
  }
  for (const it of cam.items) {
    if (it.state !== 'held' || it.tr !== h.tr || it.seen === t || (it.track && now.has(it.track))) continue;
    const v = fits(whereNow(it), Math.max(it.box[2], it.box[3] / aspect));
    if (v !== null) near.push({ v, data: it.track?.data || { ...newGood(g), labels: it.labels, item: it, with: null }, old: it.track });
  }
  const best = near.sort((a, b) => a.v - b.v)[0];
  if (!best) return null;
  if (best.old) cam.goods.drop(best.old);
  if (best.data.item) best.data.item.track = track;
  return best.data;
}
// A good (g) its track was found at, at t, with whom it is (h: holderOf): where it lies, whom it moves with, and from
// when on it is held (see the constants above).
function seeGood(cam, track, g, h, t) {
  const d = track.data, f = cam.found, T = h?.T || 0, it = d.item;
  d.labels[g.label] = (d.labels[g.label] || 0) + (g.score || ITEM_SCORE); d.n++;
  const label = Object.entries(d.labels).sort((a, b) => b[1] - a[1])[0][0];
  if (!h) { // with nobody: put down, once it stays so (one picture without its hand is none)
    if (it?.state === 'held') it.aside = t;
    if (d.with && ++d.with.apart < DOWNS) return;
    if (it?.state === 'held') it.drop = true;
    if (!d.with && dist(g.c, d.rest.c) <= REST_SIZE * d.s) d.rest.n++; else d.rest = { c: g.c, n: 1 };
    Object.assign(d, { c: g.c, s: sizeOf(g), with: null });
    return;
  }
  Object.assign(d, { c: g.c, s: sizeOf(g) });
  f.inHand++; if (d.rest.n >= REST_SEEN && dist(g.c, d.rest.c) <= REST * T) f.shelf++;
  const p = middleOf(h.tr);
  if (d.with?.tr !== h.tr) { d.with = { tr: h.tr, since: t, n: 0, palm: 0, apart: 0, picked: '', c: g.c, body: null, hand: null, now: null, lies: { c: g.c, p } }; f.followed++; }
  const w = d.with, still = dist(g.c, w.c) <= REST * T; // it has not moved yet: a hand comes to it
  if (dist(g.c, w.lies.c) > REST * T) w.lies = { c: g.c, p };
  else if (dist(p, w.lies.p) > STAYS * T) { d.rest = { c: g.c, n: REST_SEEN }; d.with = null; if (it) it.drop = true; return; }
  w.n++; w.palm += h.palm ? 1 : 0; w.apart = 0; w.now = h.at && { at: h.at, side: h.side };
  const reached = h.side !== null && h.tr.lastReach[h.side] && t - h.tr.lastReach[h.side] <= REACH_MS;
  const out = outOf(h.tr, g.c, T); w.out ??= out;
  if (reached || (w.out >= (h.tr.body?.half ?? HALF) + OUT && w.out - out >= CAME)) w.picked ||= 'reach';
  if (still || !w.body) w.body = { c: g.c, p };
  if (h.at && (still || !w.hand)) w.hand = { c: g.c, at: h.at, side: h.side };
  if (OWN.has(label)) { if (it) it.drop = true; return; } // most of its pictures call it a phone or the like: no merchandise
  if (!it) {
    const along = (c, by) => { const own = minus(g.c, c), far = Math.hypot(...own); return far >= CARRY * T && dist(own, by) <= FOLLOW_ERR * far; };
    const moves = (h.at && w.hand && sameSide(h.side, w.hand.side) && along(w.hand.c, minus(h.at, w.hand.at))) || along(w.body.c, minus(p, w.body.p));
    if (!(moves && w.n >= CARRY_SEEN) && !(w.palm >= PALM_SEEN && w.palm >= w.n / 2 && d.rest.n < REST_SEEN)) return;
    if (Object.values(d.labels).reduce((a, b) => a + b, 0) < HELD_SCORE * d.n) return;
    if (moves && d.rest.n && !d.theirs) w.picked ||= 'rest';
    // Out of sight in this hand before, and the hand has not reached out since: the same item again, no second one.
    const back = d.rest.n < REST_SEEN && cam.items.find(x => x.state === 'hidden' && x.tr === h.tr && sameSide(x.side, h.side) && !(h.side !== null && h.tr.lastReach[h.side] > x.hiddenAt));
    if (back) { if (back.track) cam.goods.drop(back.track); d.item = back; back.track = track; }
    else if (!w.picked) { if (moves) d.theirs = true; return; }
    else { d.item = { id: ++cam.itemSeq, first: w.since, picked: w.picked, state: 'held', where: null, cued: false, track, hits: w.n - 1, misses: 0, gone: 0 }; cam.items.push(d.item); f.held++; }
  }
  const item = d.item;
  if (item.state !== 'held') { // out of sight a moment ago, and in the hand again: it was only missed (an own thing that comes out is no item)
    if (OWN.has(g.label)) return;
    item.state = 'held'; item.where = null;
  }
  Object.assign(item, { tr: h.tr, side: h.side ?? (item.tr === h.tr ? item.side ?? null : null), label, labels: d.labels, box: g.box, c: g.c, c0: g.c, w: h.at, rel: h.at ? minus(g.c, h.at) : [0, 0], relP: minus(g.c, p), seen: t, missAt: null, hits: item.hits + 1, misses: item.misses + item.gone, gone: 0 });
}
// Whether a hand of a person's (side) has a good within reach in the picture at t: it carries it, held yet or not.
const handGoods = (cam, tr, side, t) => cam.goods.tracks.some(x => x.last === t && x.data?.with?.tr === tr && x.data.with.now && sameSide(x.data.with.now.side, side) && x.data.rest.n < REST_SEEN);
// A held item out of sight where its hand was (it.missAt.spot) in the picture before this one too: hidden there,
// drawn on its person where the hand was then (a part of their box, so it moves with them); the cue, once.
function hide(cam, it, t, cues) {
  const spot = it.missAt.spot;
  Object.assign(it, { state: 'hidden', where: spot, hiddenAt: t, onBody: it.missAt.onBody });
  cam.found.hidden++;
  if (it.cued || t - cam.itemCueAt < ITEM_CUE_GAP_MS) return;
  it.cued = true; cam.itemCueAt = t;
  const name = itemName(it), at = [it.box[0] + it.box[2] / 2, it.box[1] + it.box[3] / 2];
  cues.push({ kind: 'conceal', t: it.missAt.t, at, text: `the server's item tracker followed ${an(name)} in person ${it.tr.id}'s ${handName(it.side)} for ${dur(it.seen - it.first)}${it.picked === 'reach' ? ' (the hand had reached out just before it held it: taken from a shelf)' : it.picked ? ' (it had lain still before the hand took it)' : ''}; then the ${name} was no longer seen, with the hand ${HIDDEN_AT[spot]}, at the ${where(at)} of the picture (it may have been hidden there, or the detector lost sight of it while it is still in the hand or behind the body)` });
}
// Staff: recognized by face in a staff group (knownFace), or seen in the camera's staff area (step).
const staff = tr => (!!tr.known && STAFF.test(tr.known)) || tr.staffMs >= STAFF_AREA_MS;
// Whether a person has moved from where the tracker first found them (more than STILL_MOVE of their own length).
const moved = tr => tr.stillSince > tr.first;
// The name of an item the tracker follows: what its pictures called it most (their scores added up, NAMED of them all
// at least), or "item" when they do not agree.
function itemName(it) {
  const all = Object.values(it.labels).reduce((a, b) => a + b, 0);
  return it.labels[it.label] < NAMED * all ? 'item' : it.label;
}
const an = w => `${/^[aeiou]/.test(w) ? 'an' : 'a'} ${w}`;
// A box ([x, y, w, h], fractions) in frame widths (as place): its sides and middle; how far a point is from it (0
// inside); a box of box's size around the middle c (frame widths), inside the picture.
const rectOf = (box, aspect) => ({ x0: box[0], y0: box[1] / aspect, x1: box[0] + box[2], y1: (box[1] + box[3]) / aspect, c: [box[0] + box[2] / 2, (box[1] + box[3] / 2) / aspect] });
const outside = (r, q) => Math.hypot(Math.max(r.x0 - q[0], 0, q[0] - r.x1), Math.max(r.y0 - q[1], 0, q[1] - r.y1));
const boxAt = (c, box, aspect) => [Math.min(1 - box[2], Math.max(0, c[0] - box[2] / 2)), Math.min(1 - box[3], Math.max(0, c[1] * aspect - box[3] / 2)), box[2], box[3]];
// A box as a part of a person's box p (both fractions of the picture), to draw it on them wherever they go (itemMarks).
const partOf = (box, p) => [(box[0] - p[0]) / p[2], (box[1] - p[1]) / p[3], box[2] / p[2], box[3] / p[3]];
// Whether an item is held in its person's last picture: seen in it, or within UNSEEN_MS before it (measured on the
// pictures' own times: a look's prompt is written a second or two after the picture).
const stillHeld = it => it.state === 'held' && it.tr.last - it.seen <= UNSEEN_MS;
// The items the tracker follows on a camera that are with their people now: held, or hidden (on a person drawn: found
// within MARK_MS). One the detector missed is left out where it would be on top of another that it saw in that person's
// hands: most likely the same thing under a new track.
function itemsNow(camId, now) {
  const all = (cams.get(camId)?.items || []).filter(it => now - it.tr.last <= MARK_MS && (it.state === 'hidden' ? now - it.hiddenAt <= HIDDEN_MARK_MS : stillHeld(it) && (it.h || it.tr.last - it.seen <= NO_HAND_MS)));
  return all.filter(it => !missed(it) || !all.some(x => x.tr === it.tr && x.state === 'held' && !missed(x) && sameThing(x.box, it.box)));
}
// Whether a held item was not seen in its person's last picture: its box is where its hand should have it.
const missed = it => it.state === 'held' && it.seen < it.tr.last;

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
  const held = shown.some(x => x.items.length) ? "The items in a hand are its goods detector's (it follows the thing that moves with the hand, misses small ones and often names one wrongly, and one it no longer sees may still be in the hand or behind the body): look at the picture and the motion strip for what became of one. Apart from them they" : 'They';
  return `People the server's own person detector follows on this camera (it finds people about once a second and keeps track of each; the times are measured, the letters are its own labels): ${lines.join('; ')}. Use these times for rules about how long someone stays, waits or stands somewhere. ${held} say nothing about what anyone does or holds, and a person the detector missed (small, hidden, at the edge) is still there if you see them.${shown.some(x => x.tr.known || staff(x.tr)) ? ' A person recognized by face is the one the operator named. One in a staff group (Employee, Staff, Cashier...), or named staff for the staff area, works here: handling store goods, the counter or the register is their work, but cash from the register going into their own pocket, clothing or bag is not.' : ''}`;
}
// What the prompt says about a person's items in hand (followItems): those held now, and those gone out of sight at
// a bag or the body, or laid into a store basket or cart, in the last ITEM_TEXT_MS.
function itemsText(cam, tr, now) {
  return cam.items.filter(it => it.tr === tr && (it.state === 'held' ? stillHeld(it) : now - it.hiddenAt <= ITEM_TEXT_MS)).map(it => {
    const name = itemName(it), hand = handName(it.side), taken = it.picked === 'reach' ? ' (taken from a shelf: the hand reached out just before)' : it.picked ? ' (taken from where it lay still before)' : '';
    if (it.state === 'basket') return `laid ${an(name)} it was followed with into a store basket or cart ${dur(now - it.hiddenAt)} ago (shopping, not hiding it)`;
    if (it.state === 'hidden') return `${an(name)} the server's item tracker followed in the ${hand} was last seen ${dur(now - it.seen)} ago and not since the hand was ${HIDDEN_AT[it.where]} (maybe hidden there)`;
    return `holding ${an(name)} in the ${hand} for ${dur(it.seen - it.first)}${taken}${missed(it) ? ' (not seen in the last picture)' : ''}`;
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
    ...(p.kp && { kp: p.kp }), ...(p.tuckMs <= TUCK_MARK_MS && { tuck: Math.round(p.tuckMs / 1000) }), ...(p.lostMs > 0 && { lost: true })
  }));
}
// What the tracker measured about each person found on the camera within MARK_MS of now (the doubted left out), for
// the marks above and for the rules the server decides by itself (local-rules.js): id (the tracker's letter), since
// (when it began to follow them), box and feet (the box's bottom middle) as fractions of the picture, score (the
// detector's, of their last picture), inMs (in view), stillMs (standing still), lying, fast, moved (from where they
// were first found), staff (by face or the staff area), kp (their pose, when there is one) and tuckMs (since a hand
// went from reaching out to the body; Infinity when none did) and lostMs (since the picture they were last found in:
// 0 for one found in this picture; the marks say lost for the others, who are drawn at their last place).
export function peopleFacts(camId, now = Date.now()) {
  return (cams.get(camId)?.tracks || []).filter(tr => now - tr.last <= MARK_MS && !tr.doubted).map(tr => ({
    id: tr.id, since: tr.first, box: tr.box, feet: tr.feet, score: tr.score, inMs: tr.last - tr.first, stillMs: tr.last - tr.stillSince,
    lying: !!tr.lyingSince, fast: speedOf(tr) >= FAST, moved: moved(tr), staff: staff(tr), kp: tr.kp, tuckMs: tr.tucked ? now - tr.tucked.t : Infinity, lostMs: now - tr.last
  }));
}

// The items in people's hands to draw (analyzer.js sends them with the people; public/js/video.js draws them red,
// track.js keeps them for alert clips): each held one where it is (where its hand holds it while the detector does
// not see it, for UNSEEN_MS), each hidden one on its person where it was last seen, for as long as the person is
// drawn. label: the tile's words ('Merchandise: bottle · B', 'Merchandise · B' for one its pictures do not agree on a
// name for, 'Merchandise: bottle in bag? · B': look-marks.js ITEM_NAME); name and who: that word and its person's
// letter, for the AI's picture (look-marks.js); hidden: where it went out of sight; unseen: the detector did not see it in the person's last picture (the box is
// where its hand should have it: for the eye, never for the AI: track.js itemsAt).
export function itemMarks(camId, now = Date.now()) {
  return itemsNow(camId, now).map(it => {
    const p = it.tr.box, ob = it.onBody, box = it.state === 'hidden' ? [p[0] + ob[0] * p[2], p[1] + ob[1] * p[3], ob[2] * p[2], ob[3] * p[3]] : it.box;
    const name = itemName(it);
    return { id: it.id, name: ITEM_NAME, who: it.tr.id, label: `${ITEM_NAME}${name === 'item' ? '' : `: ${name}`}${it.state === 'hidden' ? ' ' + HIDDEN_MARK[it.where] : ''} · ${it.tr.id}`, box: box.map(v => Math.round(Math.max(0, Math.min(1, v)) * 1000) / 1000), ...(it.state === 'hidden' ? { hidden: it.where } : missed(it) && { unseen: true }) };
  });
}
// Whether someone whose items are followed (not staff, not doubted) is in view: the analyzer then gives the item
// tracker a picture twice as often (analyzer.js HELD_TRACK_MS). A hand takes something from a shelf in about a second,
// and it counts only when the tracker sees it leave its place.
export const hasShoppers = (camId, now = Date.now()) => !!cams.get(camId)?.tracks.some(tr => !tr.doubted && !staff(tr) && now - tr.last <= MARK_MS);
// Whose hands the hands pass looks at next (detector-worker.js handsWho), for the camera's next tracker picture: {
// first: the boxes of the people worth it, in this order: who holds an item, then the one whose hands were looked at
// longest ago; skip: the boxes of staff and of who the AI said is nobody: their items are not followed }.
export function handsTurn(camId, now = Date.now()) {
  const cam = cams.get(camId), live = (cam?.tracks || []).filter(tr => tr.box && now - tr.last <= MARK_MS), idle = tr => tr.doubted || staff(tr);
  const holds = new Set((cam?.items || []).filter(stillHeld).map(it => it.tr));
  return { first: live.filter(tr => !idle(tr)).sort((a, b) => holds.has(b) - holds.has(a) || a.handsAt - b.handsAt).map(tr => tr.box), skip: live.filter(idle).map(tr => tr.box) };
}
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
    for (const side of [0, 1]) {
      const at = palmAt(tr.kp, side);
      if (at) out.push({ id: tr.id, side, at: at.map(v => Math.round(Math.max(0, Math.min(1, v)) * 1000) / 1000), r: CASH_HOLD * torsoOf(tr), t: tr.last });
    }
  }
  return out;
}
// Where a pose has the palm of a hand (side), as fractions of the picture, or null when it does not see the wrist.
function palmAt(kp, side) {
  const w = kp?.[5 + side], e = kp?.[3 + side];
  if (!w || w[2] < WRIST_VIS) return null;
  return e && e[2] >= POSE_VIS ? [w[0] + (w[0] - e[0]) * PALM, w[1] + (w[1] - e[1]) * PALM] : [w[0], w[1]];
}
// A person's torso length (frame widths): their pose's, or a third of their outline's length without one.
const torsoOf = tr => tr.body?.T || tr.path.at(-1).s / 3;
// Whether the tracker has someone in view on the camera now (found within LOST_MS).
export const hasPeople = (camId, now = Date.now()) => !!cams.get(camId)?.tracker.tracks.some(tr => now - tr.last <= LOST_MS); // one found once too: the next picture tells
// For /api/status: the people in view now, the longest of them in view (seconds) and the items in their hands
// (drawn: held, or hidden at a bag or the body), or null when the tracker has not followed anyone on the camera since
// the server started.
// What the item tracker found on the camera since it began following people there (followItems), to measure it on
// real pictures: goods (the goods near people in its pictures), inHand (of them, within a hand's reach), shelf (of those,
// lying still there), followed (goods a person began to have with them), held (of them, seen moving with the person:
// drawn), basket (laid into a store basket or cart) and hidden (gone out of sight at a bag or the body). null while the
// tracker does not run on the camera.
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
