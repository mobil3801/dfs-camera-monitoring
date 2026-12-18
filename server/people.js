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
// (dwell); an outline that went from upright to lying with its middle dropping (fall), or that has been lying for
// DOWN_MS (fall too); two people close together, both moving fast (scuffle); on a camera a theft rule watches, where
// the detector also gives each person's pose (detector-worker.js), a hand that reached out (to a shelf, up, or to the
// side, the arm straight) and within REACH_MS came to the body at the waist, a pocket or the chest (conceal: arms). The analyzer looks
// at the camera at once for a cue that one of its active rules is about (analyzer.js trackPlan), at the cue's own
// frame (the moment the hand reached the body), with the cue as the reason for the look:
// the AI, never the tracker, decides whether anything is wrong. Every look at a camera where someone has been in view
// for a while also carries the measured times (peopleText), for rules about how long someone stays or waits. On a
// camera face recognition also watches, a person whose face it recognized as someone the operator named (faces.js: a
// name, a group such as Employee, the watchlist) is named so in the prompt for as long as the tracker follows them,
// also with their back to the camera (knownFace): the night clerk who browses a candy display is staff, which one
// frame of one camera cannot show. A look
// that saw nobody casts doubt on the people followed then (doubtPeople): a poster, a mannequin or a coat on a hook
// the detector takes for a person asks for no more looks and is not named in the prompt.
// Runs on the main thread: a few boxes a second per camera, no pictures.
import { where, inZone } from './zones.js';

const LOST_MS = 8000;          // a person not found again for this long has gone (left, or hidden for good); one hidden a moment behind a shelf keeps their track
const MAX_TRACKS = 20;         // per camera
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

const cams = new Map(); // camId -> { tracks, fallAt, scuffleAt, concealAt }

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
export function arms(kp, aspect = 16 / 9) {
  const pt = (i, vis = POSE_VIS) => kp?.[i] && kp[i][2] >= vis ? [kp[i][0], kp[i][1] / aspect] : null;
  const ls = pt(1), rs = pt(2), lh = pt(7), rh = pt(8);
  if (!ls || !rs || !lh || !rh) return [];
  const S = [(ls[0] + rs[0]) / 2, (ls[1] + rs[1]) / 2], H = [(lh[0] + rh[0]) / 2, (lh[1] + rh[1]) / 2], T = dist(S, H);
  if (T < 1e-3) return [];
  const up = [(S[0] - H[0]) / T, (S[1] - H[1]) / T];
  // A point as [across, along] the body, in torso lengths from the hips' middle.
  const local = q => { const d = [q[0] - H[0], q[1] - H[1]]; return [(d[0] * -up[1] + d[1] * up[0]) / T, (d[0] * up[0] + d[1] * up[1]) / T]; };
  const half = Math.max(0.15, Math.abs(local(ls)[0]), Math.abs(local(rs)[0]));
  return [[1, 3, 5], [2, 4, 6]].map(([si, ei, wi]) => {
    const sh = pt(si), el = pt(ei), wr = pt(wi, WRIST_VIS);
    if (!sh || !el || !wr) return null;
    const [across, along] = local(wr), bend = angleAt(sh, el, wr);
    if (bend > REACH_ANGLE && (Math.abs(across) - half > REACH_OUT || along > REACH_UP)) return 'reach';
    if (Math.abs(across) <= half + TUCK_SIDE && along >= TUCK_LOW && along <= TUCK_HIGH && bend < TUCK_ANGLE) return { tuck: along < WAIST ? 'waist' : 'chest' };
    return null;
  });
}

// A track's speed: body lengths a second, from its oldest place within SPEED_MS to its newest.
function speedOf(tr) {
  const last = tr.path.at(-1), first = tr.path.find(p => last.t - p.t <= SPEED_MS);
  return !first || first === last ? 0 : dist(first.c, last.c) / Math.max(1e-6, last.s) / ((last.t - first.t) / 1000);
}

// The people the detector found in a camera's frame taken at t (detector objects labeled person; aspect: the frame's
// width / height; zoneSets: the camera's rule zones, analyzer.js zoneGroups): each is matched to the person it
// most likely is (near where that one was, for the time that passed, and about as large), or starts a new track.
// Returns the cues [{ kind: 'dwell' | 'fall' | 'scuffle' | 'conceal', text, at: [x, y] }].
export function follow(camId, people, t, aspect = 16 / 9, zoneSets = []) {
  const cam = cams.get(camId) || cams.set(camId, { tracks: [], faces: [], fallAt: 0, scuffleAt: 0, concealAt: 0 }).get(camId);
  cam.tracks = cam.tracks.filter(tr => t - tr.last <= LOST_MS);
  const found = people.filter(o => o.box && o.box[2] > 0 && o.box[3] > 0).map(o => ({ ...place(o.box, aspect), kp: o.pose?.kp || null, aspect }));
  // Every pair that could be the same person, nearest first (in their own heights), each track and person once.
  const pairs = [];
  for (const tr of cam.tracks) for (const p of found) {
    const now = tr.path.at(-1), s = Math.max(now.s, p.s), d = dist(now.c, p.c), secs = Math.min(3, (t - tr.last) / 1000);
    if (p.s / now.s < 0.5 || p.s / now.s > 2 || d > s * (0.6 + 1.5 * secs)) continue;
    pairs.push({ tr, p, cost: d / s });
  }
  const taken = new Set(), cues = [];
  for (const { tr, p } of pairs.sort((a, b) => a.cost - b.cost)) {
    if (taken.has(tr) || taken.has(p)) continue;
    taken.add(tr); taken.add(p);
    step(cam, tr, p, t, zoneSets, cues);
  }
  for (const p of found) {
    if (taken.has(p) || cam.tracks.length >= MAX_TRACKS) continue;
    const tr = { id: letter(new Set(cam.tracks.map(x => x.id))), first: t, last: t, path: [], anchor: p.c, stillSince: t, upright: null, lyingSince: 0, fell: false, down: false, nextDwell: DWELL_FIRST_MS, zones: {}, doubted: false, kp: null, arms: [], reachAt: [0, 0], tucked: null, known: '' };
    cam.tracks.push(tr); step(cam, tr, p, t, zoneSets, cues);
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
  return cues;
}

// One person (track tr) found again at place p at t: their path, time in the zones, stillness, outline and cues.
function step(cam, tr, p, t, zoneSets, cues) {
  const dt = Math.min(3000, t - tr.last);
  tr.last = t; tr.box = p.box;
  tr.path.push({ t, c: p.c, s: p.s, mid: p.mid });
  while (tr.path.length > 2 && t - tr.path[0].t > PATH_MS) tr.path.shift();
  zoneSets.forEach((g, gi) => g.zones.forEach((z, zi) => { if (inZone(p.feet, z)) tr.zones[`${gi}:${zi}`] = (tr.zones[`${gi}:${zi}`] || 0) + dt; }));
  if (dist(p.c, tr.anchor) > STILL_MOVE * p.s) { tr.anchor = p.c; tr.stillSince = t; }
  // The outline: upright, or lying (neither when the box is cut off by the edge of the picture).
  const lying = !p.cut && p.ratio <= LYING;
  if (!p.cut && p.ratio >= UPRIGHT) tr.upright = { t, cy: p.c[1], h: p.s };
  tr.lyingSince = lying ? tr.lyingSince || t : 0;
  // The hands (with a pose): when each last reached out, and a hand that came to the body (it was not there in the
  // pose before) within REACH_MS after that same hand reached out in an earlier pose: the gesture. A hand that stays
  // at the chest (a phone held there), or comes there while the other one reaches, makes none.
  tr.kp = p.kp;
  let gesture = null;
  const seen = p.kp ? arms(p.kp, p.aspect) : [], was = tr.arms || [];
  seen.forEach((a, i) => { const r = tr.reachAt[i]; if (a?.tuck && !was[i]?.tuck && r && r < t && t - r <= REACH_MS && !gesture) gesture = { t, at: a.tuck, after: t - r }; });
  seen.forEach((a, i) => { if (a === 'reach') tr.reachAt[i] = t; });
  if (seen.length) tr.arms = seen; // a picture without a pose (the person too small in it, the hips hidden) keeps the last one
  const isNew = gesture && (!tr.tucked || t - tr.tucked.t >= CONCEAL_PERSON_MS);
  if (isNew) { tr.tucked = gesture; tr.reachAt = [0, 0]; }
  if (tr.doubted) return; // followed, but no cues
  if (isNew && t - cam.concealAt >= CONCEAL_GAP_MS) {
    cam.concealAt = t;
    cues.push({ kind: 'conceal', at: p.mid, text: `the server's pose model saw person ${tr.id}'s hand go from reaching out to ${TUCKED[gesture.at]} within ${dur(gesture.after)}, at the ${where(p.mid)} of the picture (an item may have been hidden there, or they put away their own phone, wallet or keys, or hold the item in front of them)` });
  }
  if (lying && !tr.fell && tr.upright && t - tr.upright.t <= FALL_MS && p.c[1] - tr.upright.cy >= FALL_DROP * tr.upright.h) {
    tr.fell = true;
    if (t - cam.fallAt >= FALL_GAP_MS) { cam.fallAt = t; cues.push({ kind: 'fall', at: p.mid, text: `the server's person detector saw a person's outline go from upright to lying within ${dur(t - tr.upright.t)}, at the ${where(p.mid)} of the picture (a fall is possible, or someone bending down or sitting)` }); }
  } else if (lying && !tr.down && t - tr.lyingSince >= DOWN_MS) {
    tr.down = true;
    if (t - cam.fallAt >= FALL_GAP_MS) { cam.fallAt = t; cues.push({ kind: 'fall', at: p.mid, text: `the server's person detector has seen a person's outline lying for ${dur(t - tr.lyingSince)}, at the ${where(p.mid)} of the picture (someone may be lying on the floor, or sitting or bending low)` }); }
  }
  if (t - tr.first >= tr.nextDwell) {
    tr.nextDwell += DWELL_EVERY_MS;
    const still = t - tr.stillSince;
    cues.push({ kind: 'dwell', at: p.mid, text: `the server's person detector has followed one person in view for ${dur(t - tr.first)} without a break, ${still >= 30e3 ? `standing still for the last ${dur(still)}` : 'moving about'}, now at the ${where(p.mid)} of the picture` });
  }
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
    .filter(x => now - x.tr.first >= TEXT_MIN_MS || x.lying || x.speed >= FAST || x.tr.known || (x.tr.tucked && now - x.tr.tucked.t <= TUCK_TEXT_MS))
    .sort((a, b) => a.tr.first - b.tr.first).slice(0, TEXT_MAX);
  if (!shown.length) return '';
  const zoneName = k => { const [gi, zi] = k.split(':').map(Number), g = zoneSets[gi]; return !g ? '' : g.numbered ? `zone ${zi + 1} (${g.name})` : `the ${g.name} zone`; };
  const lines = shown.map(({ tr, speed, lying }) => {
    const still = tr.last - tr.stillSince, last = tr.path.at(-1);
    const doing = lying ? `outline lying for ${dur(tr.last - tr.lyingSince)}` : speed >= FAST ? 'moving fast' : still >= 10e3 ? `standing still for ${dur(still)}` : speed >= WALKING ? 'walking' : 'moving a little';
    const zones = Object.entries(tr.zones).filter(([k, ms]) => ms >= 5000 && zoneName(k)).map(([k, ms]) => `in ${zoneName(k)} for ${dur(ms)}`);
    const hand = tr.tucked && now - tr.tucked.t <= TUCK_TEXT_MS ? `; ${dur(now - tr.tucked.t)} ago a hand went from reaching out to ${TUCKED[tr.tucked.at]}` : '';
    return `person ${tr.id}${tr.known ? ` (recognized by face recognition as ${tr.known})` : ''}: in view ${dur(tr.last - tr.first)}, ${doing}, at the ${where(last.mid)}${zones.length ? '; ' + zones.join(', ') : ''}${hand}${now - tr.last > 3000 ? ` (not found in the last ${dur(now - tr.last)}: hidden or gone)` : ''}`;
  });
  return `People the server's own person detector follows on this camera (it finds people about once a second and keeps track of each; the times are measured, the letters are its own labels): ${lines.join('; ')}. Use these times for rules about how long someone stays, waits or stands somewhere. They say nothing about what anyone does or holds, and a person the detector missed (small, hidden, at the edge) is still there if you see them.${shown.some(x => x.tr.known) ? ' A person recognized by face is the one the operator named: one in a staff group (Employee, Staff, Cashier...) works here, and handling store goods, the counter or the register is their work.' : ''}`;
}

// The people to draw on the camera's live tiles (analyzer.js sends them to the browsers after each tracker picture,
// public/js/video.js draws them): everyone found within MARK_MS, at their last place, except the doubted (the AI saw
// nobody there). inSec: in view; stillSec: standing still; lying: the outline; fast: moving fast; kp: their pose
// when the detector gave one (detector-worker.js POSE_POINTS); tuck: a hand to the body after reaching out (the
// gesture), seconds ago, while recent.
export function peopleMarks(camId, now = Date.now()) {
  return (cams.get(camId)?.tracks || []).filter(tr => now - tr.last <= MARK_MS && !tr.doubted).map(tr => ({
    id: tr.id, box: tr.box.map(v => Math.round(v * 1000) / 1000), inSec: Math.round((tr.last - tr.first) / 1000),
    stillSec: Math.round((tr.last - tr.stillSince) / 1000), lying: !!tr.lyingSince, fast: speedOf(tr) >= FAST,
    ...(tr.kp && { kp: tr.kp }), ...(tr.tucked && now - tr.tucked.t <= TUCK_MARK_MS && { tuck: Math.round((now - tr.tucked.t) / 1000) })
  }));
}

// Whether the tracker has someone in view on the camera now (found within LOST_MS).
export const hasPeople = (camId, now = Date.now()) => !!cams.get(camId)?.tracks.some(tr => now - tr.last <= LOST_MS);
// For /api/status: the people in view now and the longest of them in view (seconds), or null when the tracker has
// not followed anyone on the camera since the server started.
export function peopleStatus(camId, now = Date.now()) {
  const cam = cams.get(camId);
  if (!cam) return null;
  const live = cam.tracks.filter(tr => now - tr.last <= LOST_MS);
  return { now: live.length, longestSec: live.length ? Math.round(Math.max(...live.map(tr => tr.last - tr.first)) / 1000) : 0 };
}
// A look at the camera's frame taken at t saw nobody: the people the tracker followed then are doubted (no cues, not
// in the prompt). Someone it began to follow after that frame, or finds later, is a new track, and trusted.
export function doubtPeople(camId, t, now = Date.now()) { for (const tr of cams.get(camId)?.tracks || []) if (tr.first <= t && now - tr.last <= LOST_MS) tr.doubted = true; }
// The camera's AI worker stopped: its people are forgotten.
export const forgetPeople = camId => { cams.delete(camId); };
