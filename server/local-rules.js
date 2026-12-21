// The alert rules the server decides by itself, with no AI call, on a site whose AI looks on cues
// (settings.analysis.lookMode 'cues'; analyzer.js trackPeople calls these at every picture of the person tracker), and
// one of them, the empty zone, on every site its detector runs for (analyzer.js localOf, decideEmpty). A
// rule is decided here only when the catalog says a detector can (rules-catalog.js `local`) and the reading of the
// rule's own words says the rule is that situation (analyzer.js localOf): the operator's text stays what the rule means.
// Everything here works on what the server already measures: the people the person tracker follows (people.js
// peopleFacts) and the objects its detector found in the same picture (detector.js: bags, vehicles). Nothing is drawn
// from a picture here and nothing is called. The functions keep their state in an object of the caller's
// (localState: one per camera), so they can be run on recorded tracks (test/local-rules.test.js).
//  - count: so many people in view at once (in the rule's zones, when it has some on the camera), for HOLD_MS.
//  - presence: a person in a zone marked for the rule on the camera, staff apart (by face or the camera's staff area).
//  - unattended: a person who is not staff has stood still for the rule's wait while the camera's staff area (the
//    camera form's "Staff area") has had nobody in it for as long.
//  - empty: nobody has been in the rule's zone on the camera (in the whole picture, when it has none there) for the
//    rule's time: no person the tracker follows and none the detector found in any picture of that time (owner,
//    2026-12-21: "Human detected at the counter still it send unattended counter alert": a vision model took the
//    clerk standing in the zone for a waiting customer, and cannot measure five minutes from one picture). One person
//    in one picture starts the time again, staff or customer, sure of them or not, moved or not: when in doubt the
//    zone is attended. It needs no staff area. The analyzer gives it a picture every few seconds while the camera is
//    still too (analyzer.js watchEmpty), since nothing else looks at a picture in which nothing moves. The AI is
//    never asked about it where the server measures it, on cues or on motion: a look's pictures cannot show the time.
//  - left: a bag, a backpack or a suitcase that came into view after the camera's first pictures and has stood in one
//    place with no person near it for the rule's time.
//  - the fall is the tracker's own cue (people.js: upright to lying, or lying for 10 s): fallMatch words it.
// A match is told once when it begins, and again while it lasts only every REPEAT_MS; the rule's own cooldown still
// applies (analyzer.js localAlert), and so does its minimum confidence: how sure a match here is, is the detector's
// own score of what it saw (of the people it is about, their average; each at least SURE), and a match below the
// rule's minimum raises no alert.
// Also here, for the looks on cues: a vehicle that arrives and stays (vehicleCue), and what stands in view (seen).
import { inZone, touches } from './zones.js';
import { overlap } from '../public/js/boxes.js';
import { ByteTrack } from './bytetrack.js';

// A person the deciders count: one the detector is at least SURE of, followed for SEEN_MS, who has moved from where
// they were first found (a poster, a mannequin or a coat on a hook the detector takes for a person never has).
export const SURE = 0.4;
const SEEN_MS = 2500, HOLD_MS = 5000, PRESENCE_MS = 2000, REPEAT_MS = 30 * 60e3;
export const WAIT_MS = 30e3, LEFT_MS = 60e3, EMPTY_MS = 120e3; // the waits a rule's own words replace (its reading's seconds), never under MIN_WAIT_MS
// The empty zone: its time counts only over pictures that follow each other (one more than EMPTY_GAP_MS after the last
// begins it anew: the rule's hours began, the camera was away), and from EMPTY_PICTURES of them with nobody. How sure
// such a match is: EMPTY_SURE (nobody in any picture of the whole time; a detector that misses a person in one picture
// finds them in the next).
export const EMPTY_GAP_MS = 60e3;
const EMPTY_PICTURES = 5, EMPTY_SURE = 0.9;
const MIN_WAIT_MS = 10e3;
// Things that stand (bags, vehicles), each kind followed by its own ByteTrack (bytetrack.js): a box that overlaps where
// one should be now by SAME is that one, whatever the detector calls it this time and however unsure it is (a parked
// car it finds in one picture and half finds in the next is one car); a new one counts from SURE. It is forgotten once
// GONE of the tracker's pictures in a row did not show it (the pictures stop while the camera is idle: what stood there
// then still stands there for the server). One in view in the camera's first FIRST_MS of pictures was there before:
// furniture or a parked car, not one that came.
const SAME = 0.5, GONE = 10, MAX_THINGS = 40, FIRST_MS = 5000, NEAR = 0.5, VEHICLE_MS = 2000, VEHICLE_GAP_MS = 30e3, FRESH_MS = 3000;
const THINGS = { high: SURE, low: 0, match: 1 - SAME, lowMatch: 1 - SAME, minHits: 1, lostFrames: GONE, maxTracks: MAX_THINGS };

export const localState = () => ({ t0: 0, on: {}, staffAt: 0, bags: new ByteTrack(THINGS), vehicles: new ByteTrack(THINGS), vehicleAt: 0 });

const real = p => p.moved && p.score >= SURE && p.inMs >= SEEN_MS;
const inZones = (feet, zones) => !zones?.length || zones.some(z => inZone(feet, z));
const sure = list => Math.round(Math.min(0.95, list.reduce((n, x) => n + x.score, 0) / list.length) * 100) / 100;
const secs = ms => { const s = Math.round(ms / 1000); return s < 90 ? `${s} seconds` : `${Math.round(s / 60)} minutes`; };
const people = n => n === 1 ? 'A person is' : `${n} people are`;
// The wait a rule gives in its own words (seconds), else the default.
const waitOf = (seconds, fallback) => seconds > 0 ? Math.max(MIN_WAIT_MS, seconds * 1000) : fallback;

// Told once when a condition begins to hold (after `hold` ms of holding), and again every REPEAT_MS while it lasts.
function begins(st, key, holds, t, hold = 0) {
  const s = st.on[key] ||= { since: 0, toldAt: 0 };
  if (!holds) { s.since = 0; s.toldAt = 0; return false; }
  s.since ||= t;
  if (t - s.since < hold || (s.toldAt && t - s.toldAt < REPEAT_MS)) return false;
  s.toldAt = t;
  return true;
}

// The things of one kind standing in view (tracker: the state's own, of that kind), brought up to this picture.
// objects: all the detector found of the kind ({ label, score, box }), the faint ones too. Returns the ones seen in
// this picture: { label (as first found), score (the surest it has been), box, first (where it stands), since, last,
// fixture (in view from the camera's first pictures), told, aloneSince }. One that has moved off where it stood (under
// SAME of that box) stands anew where it is now: a bag carried about or a car driving past never stands long anywhere.
export function seen(st, tracker, objects, t) {
  st.t0 ||= t;
  return tracker.update(objects, t).matched.map(({ track, det }) => {
    const x = track.data ||= { label: det.label, score: 0, first: null };
    Object.assign(x, { box: det.box, score: Math.max(det.score, x.score), last: t });
    if (!x.first || overlap(x.first, x.box) < SAME) Object.assign(x, { first: x.box, since: t, fixture: t - st.t0 < FIRST_MS, told: false, aloneSince: 0 });
    return x;
  });
}

// Whether a person stands in one of the zones (anywhere, without zones): their feet are inside one, or the lower half
// of their box reaches into one (a clerk behind a counter has no feet in the picture).
export const standsIn = (box, zones) => !zones?.length || zones.some(z => inZone([box[0] + box[2] / 2, box[1] + box[3]], z) || touches([box[0], box[1] + box[3] / 2, box[2], box[3] / 2], z));
// One rule decided on one picture of the person tracker. loc: { by, number, seconds, zones } (analyzer.js localOf:
// zones, the rule's own on the camera); facts: { t, people (people.js peopleFacts), bags (the detector's bags in the
// picture), staffZones (the camera's staff area), persons (the boxes of the people the detector found in this picture,
// whether or not the tracker follows them: for 'empty') }. Returns null, or the match to raise:
// { confidence, summary, boxes (the people it is about, for the alert's clips), objects (for the alert's marks) }.
export function decideLocal(st, key, loc, { t, people: all = [], bags = [], staffZones = [], persons = [] }) {
  st.t0 ||= t;
  const person = p => ({ label: 'person', attributes: '', box: p.box, rules: [key] });
  if (loc.by === 'empty') {
    const s = st.on[key] ||= { since: 0, toldAt: 0 }, wait = waitOf(loc.seconds, EMPTY_MS);
    const someone = [...all.map(p => p.box), ...persons].some(b => standsIn(b, loc.zones));
    if (someone || !s.since || t - s.lastAt > EMPTY_GAP_MS) Object.assign(s, { since: t, toldAt: 0, pictures: 0 });
    s.lastAt = t;
    if (someone) return null;
    s.pictures++;
    if (t - s.since < wait || s.pictures < EMPTY_PICTURES || (s.toldAt && t - s.toldAt < REPEAT_MS)) return null;
    s.toldAt = t;
    return { confidence: EMPTY_SURE, summary: `Nobody has been ${loc.zones?.length ? 'in the marked zone' : 'in view'} for ${secs(t - s.since)}.`, boxes: [], objects: [] };
  }
  if (loc.by === 'count') {
    const who = all.filter(p => real(p) && inZones(p.feet, loc.zones));
    if (!(loc.number > 0) || !begins(st, key, who.length >= loc.number, t, HOLD_MS)) return null;
    return { confidence: sure(who), summary: `${who.length} people are in view at the same time${loc.zones?.length ? ' in the marked zone' : ''} (the rule alerts from ${loc.number}).`, boxes: who.map(p => p.box), objects: who.map(person) };
  }
  if (loc.by === 'presence') {
    const who = loc.zones?.length ? all.filter(p => real(p) && !p.staff && inZones(p.feet, loc.zones)) : [];
    if (!begins(st, key, who.length > 0, t, PRESENCE_MS)) return null;
    return { confidence: sure(who), summary: `${people(who.length)} in the marked zone.`, boxes: who.map(p => p.box), objects: who.map(person) };
  }
  if (loc.by === 'unattended') {
    // The staff area has someone in it (anyone the detector found there, also one too new to count as a person
    // elsewhere: a clerk who has just stepped behind the counter ends the wait).
    if (!staffZones.length) return null;
    if (!st.staffAt || all.some(p => inZones(p.feet, staffZones))) st.staffAt = t;
    const wait = waitOf(loc.seconds, WAIT_MS), who = all.filter(p => real(p) && !p.staff && !inZones(p.feet, staffZones) && inZones(p.feet, loc.zones) && p.stillMs >= wait);
    if (!begins(st, key, who.length > 0 && t - st.staffAt >= wait, t)) return null;
    return { confidence: sure(who), summary: `${who.length === 1 ? 'A customer has' : `${who.length} customers have`} waited ${secs(Math.max(...who.map(p => p.stillMs)))} and nobody has been in the staff area for ${secs(t - st.staffAt)}.`, boxes: who.map(p => p.box), objects: who.map(person) };
  }
  if (loc.by === 'left') {
    // Near: within NEAR of a person's own size of them (anyone the tracker follows, sure of them or not).
    const wait = waitOf(loc.seconds, LEFT_MS), near = b => all.some(p => { const [x, y, w, h] = p.box, r = Math.max(w, h) * NEAR; return overlap([x - r, y - r, w + 2 * r, h + 2 * r], b) > 0; });
    let match = null;
    for (const b of seen(st, st.bags, bags, t)) {
      // Alone since: from the first picture with nobody near it (a bag on someone's shoulder never is).
      if (near(b.box)) { b.aloneSince = 0; continue; }
      b.aloneSince ||= t;
      if (b.fixture || b.told || t - b.aloneSince < wait || (loc.zones?.length && !loc.zones.some(z => touches(b.box, z)))) continue;
      b.told = true;
      match ||= { confidence: Math.round(Math.min(0.95, b.score) * 100) / 100, summary: `A ${b.label} has stood for ${secs(t - b.aloneSince)} with no person near it.`, boxes: [], objects: [{ label: b.label, attributes: 'left alone', box: b.box, rules: [key] }] };
    }
    return match;
  }
  return null;
}

// The person tracker's fall cue (people.js) as a rule's match: about the person nearest the cue's place.
export function fallMatch(key, cue, all = []) {
  const who = all.filter(p => p.score >= SURE).sort((a, b) => Math.hypot(a.box[0] + a.box[2] / 2 - cue.at[0], a.box[1] + a.box[3] / 2 - cue.at[1]) - Math.hypot(b.box[0] + b.box[2] / 2 - cue.at[0], b.box[1] + b.box[3] / 2 - cue.at[1]))[0];
  if (!who) return null;
  return { confidence: Math.round(Math.min(0.95, who.score) * 100) / 100, summary: /lying for/.test(cue.text) ? 'A person has been lying on the floor for 10 seconds or more.' : 'A person went from standing to lying on the floor.', boxes: [who.box], objects: [{ label: 'person', attributes: 'lying', box: who.box, rules: [key] }] };
}

// A vehicle that has come and stays: one the detector is sure of, not in view from the camera's first pictures, that
// has stood in one place for VEHICLE_MS (one driving past never has). The cue for a look, once per vehicle and one per
// camera every VEHICLE_GAP_MS at most: { kind: 'vehicle', at, text }, or null. vehicles: the detector's vehicles in
// the picture; says: where a point is, in the model's words (zones.js where).
export function vehicleCue(st, vehicles, t, says = () => '') {
  const now = seen(st, st.vehicles, vehicles, t);
  if (t - st.vehicleAt < VEHICLE_GAP_MS) return null;
  const v = now.find(x => !x.fixture && !x.told && t - x.since >= VEHICLE_MS);
  if (!v) return null;
  v.told = true; st.vehicleAt = t;
  const at = [v.box[0] + v.box[2] / 2, v.box[1] + v.box[3] / 2];
  return { kind: 'vehicle', at, text: `the server's object detector saw a ${v.label} arrive and stop ${secs(t - v.since)} ago, at the ${says(at)} of the picture` };
}
// The vehicles standing in view now (seen within FRESH_MS), for the camera's records (analyzer.js localRecord).
export const vehiclesNow = (st, t) => st.vehicles.tracks.map(tr => tr.data).filter(v => v && t - v.last <= FRESH_MS);
