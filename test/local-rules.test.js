// The rules the server decides by itself (server/local-rules.js), on recorded tracks: a count of people, a person in a
// marked zone, a customer waiting with nobody in the staff area, a zone nobody has been in for the rule's time, a bag
// left alone, a fall; the things standing in
// view and a vehicle that arrives. No model and no camera: the people and objects are given as the tracker and the
// detector would give them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { localState, decideLocal, standsIn, fallMatch, vehicleCue, vehiclesNow, seen, SURE, WAIT_MS, LEFT_MS, EMPTY_MS, EMPTY_GAP_MS } from '../server/local-rules.js';

const T0 = 1_800_000_000_000;
// A person as people.js peopleFacts gives them: followed for inMs, standing still for stillMs.
const person = (x, o = {}) => ({ id: 'A', box: [x, 0.3, 0.06, 0.3], feet: [x + 0.03, 0.6], score: 0.8, inMs: 10e3, stillMs: 0, moved: true, staff: false, lying: false, ...o });
const LEFT = [[0, 0], [0.5, 0], [0.5, 1], [0, 1]], COUNTER = [[0.7, 0], [1, 0], [1, 1], [0.7, 1]];
// A decider run once a second from `from` to `to` (seconds after T0), with the facts at(second); the matches it raised.
function run(st, loc, from, to, at) {
  const out = [];
  for (let s = from; s <= to; s++) { const m = decideLocal(st, 'r1', loc, { t: T0 + s * 1000, ...at(s) }); if (m) out.push({ s, ...m }); }
  return out;
}

test('a count of people: told once it has held for five seconds, by people the detector is sure of who have moved', () => {
  const three = [person(0.1), person(0.3), person(0.6)], loc = { by: 'count', number: 3, zones: [] };
  let got = run(localState(), loc, 0, 20, () => ({ people: three }));
  assert.deepEqual(got.map(m => m.s), [5], 'once, after the hold');
  assert.match(got[0].summary, /^3 people are in view at the same time \(the rule alerts from 3\)\.$/);
  assert.equal(got[0].confidence, 0.8, 'the detector\'s own score');
  assert.deepEqual(got[0].boxes, three.map(p => p.box));
  assert.deepEqual(got[0].objects.map(o => o.rules), [['r1'], ['r1'], ['r1']], 'the people are the rule\'s marks');
  // Two are not three; a figure that never moved (a poster) and one the detector is unsure of do not count.
  assert.deepEqual(run(localState(), loc, 0, 20, () => ({ people: three.slice(0, 2) })), []);
  assert.deepEqual(run(localState(), loc, 0, 20, () => ({ people: [three[0], three[1], person(0.6, { moved: false })] })), []);
  assert.deepEqual(run(localState(), loc, 0, 20, () => ({ people: [three[0], three[1], person(0.6, { score: SURE - 0.05 })] })), []);
  assert.deepEqual(run(localState(), loc, 0, 20, () => ({ people: [three[0], three[1], person(0.6, { inMs: 1000 })] })), [], 'only just found');
  // A count that drops for a moment starts the hold again; one that holds on is told again only after half an hour.
  got = run(localState(), loc, 0, 20, s => ({ people: s === 3 ? three.slice(0, 2) : three }));
  assert.deepEqual(got.map(m => m.s), [9]);
  got = run(localState(), loc, 0, 1900, () => ({ people: three }));
  assert.deepEqual(got.map(m => m.s), [5, 1805]);
  // In the rule's zones, when it has some on the camera: the people outside them are not counted.
  assert.deepEqual(run(localState(), { ...loc, zones: [LEFT] }, 0, 20, () => ({ people: three })), [], 'two of the three stand in the zone');
  assert.equal(run(localState(), { ...loc, number: 2, zones: [LEFT] }, 0, 20, () => ({ people: three }))[0].boxes.length, 2);
  assert.deepEqual(run(localState(), { by: 'count', number: null, zones: [] }, 0, 20, () => ({ people: three })), [], 'no number, no decision');
});

test('a person in a marked zone: anyone but staff, and only where a zone is marked', () => {
  const loc = { by: 'presence', zones: [LEFT] };
  const got = run(localState(), loc, 0, 10, () => ({ people: [person(0.2), person(0.8)] }));
  assert.deepEqual(got.map(m => [m.s, m.summary, m.boxes.length]), [[2, 'A person is in the marked zone.', 1]]);
  assert.deepEqual(run(localState(), loc, 0, 10, () => ({ people: [person(0.8)] })), [], 'outside the zone');
  assert.deepEqual(run(localState(), loc, 0, 10, () => ({ people: [person(0.2, { staff: true })] })), [], 'staff');
  assert.deepEqual(run(localState(), { by: 'presence', zones: [] }, 0, 10, () => ({ people: [person(0.2)] })), [], 'no zone marked: not decided here');
  // They leave and someone comes again: a new match.
  assert.deepEqual(run(localState(), loc, 0, 20, s => ({ people: s > 5 && s < 10 ? [] : [person(0.2)] })).map(m => m.s), [2, 12]);
});

test('an empty zone: nobody in the rule\'s zone for its time; one person in one picture, staff or not, starts the time again', () => {
  const loc = { by: 'empty', seconds: 300, zones: [COUNTER] };
  // Nobody at all for five minutes: one match, told again only half an hour later.
  let got = run(localState(), loc, 0, 400, () => ({ people: [] }));
  assert.deepEqual(got.map(m => m.s), [300]);
  assert.match(got[0].summary, /^Nobody has been in the marked zone for 5 minutes\.$/);
  assert.equal(got[0].confidence, 0.9);
  // The clerk stands in the zone the whole time: never (the alert the owner got with the clerk at the counter).
  assert.deepEqual(run(localState(), loc, 0, 900, () => ({ people: [person(0.8, { staff: true })] })), []);
  // A person the tracker does not follow but the detector found in the picture counts the same; so does one who never
  // moved or is unsure, and one whose feet are out of the picture but whose body reaches into the zone.
  assert.deepEqual(run(localState(), loc, 0, 900, () => ({ people: [], persons: [[0.8, 0.3, 0.06, 0.3]] })), []);
  assert.deepEqual(run(localState(), loc, 0, 900, () => ({ people: [person(0.8, { moved: false, score: 0.2, inMs: 0 })] })), []);
  assert.ok(standsIn([0.66, 0.3, 0.1, 0.9], [COUNTER]) && !standsIn([0.2, 0.3, 0.1, 0.4], [COUNTER]) && standsIn([0.2, 0.3, 0.1, 0.4], []));
  // A customer on the other side of the shop does not attend the counter; someone steps in at 200 s: the time starts again.
  assert.deepEqual(run(localState(), loc, 0, 400, () => ({ people: [person(0.2)] })).map(m => m.s), [300]);
  assert.deepEqual(run(localState(), loc, 0, 600, s => ({ people: s === 200 ? [person(0.8)] : [] })).map(m => m.s), [500]);
  // Pictures that stop (the rule's hours ended, the camera was away) do not count as empty time.
  const st = localState(), gap = EMPTY_GAP_MS / 1000;
  assert.deepEqual(run(st, loc, 0, 200, () => ({ people: [] })), []);
  assert.deepEqual(run(st, loc, 200 + gap + 5, 400 + gap, () => ({ people: [] })), [], 'the time began anew after the gap');
  // Without a time in the rule's words: the default; without a zone: the whole view.
  assert.deepEqual(run(localState(), { by: 'empty', zones: [COUNTER] }, 0, 300, () => ({ people: [] })).map(m => m.s), [EMPTY_MS / 1000]);
  assert.match(run(localState(), { by: 'empty', seconds: 20, zones: [] }, 0, 30, () => ({ people: [] }))[0].summary, /^Nobody has been in view for 20 seconds\.$/);
  assert.deepEqual(run(localState(), { by: 'empty', seconds: 20, zones: [] }, 0, 30, () => ({ people: [person(0.2)] })), []);
});

test('an unattended counter: a customer who has waited while the staff area has had nobody in it', () => {
  const loc = { by: 'unattended', zones: [] }, wait = WAIT_MS / 1000, customer = s => person(0.2, { stillMs: s * 1000 });
  let got = run(localState(), loc, 0, 60, s => ({ people: [customer(s)], staffZones: [COUNTER] }));
  assert.deepEqual(got.map(m => m.s), [wait]);
  assert.match(got[0].summary, /^A customer has waited 30 seconds and nobody has been in the staff area for 30 seconds\.$/);
  // Someone behind the counter: no match, also when they are too new to count as a person elsewhere.
  assert.deepEqual(run(localState(), loc, 0, 60, s => ({ people: [customer(s), person(0.8, { staff: true })], staffZones: [COUNTER] })), []);
  assert.deepEqual(run(localState(), loc, 0, 60, s => ({ people: [customer(s), person(0.8, { inMs: 500, moved: false })], staffZones: [COUNTER] })), []);
  // The clerk steps away at 20 s: the wait counts from then.
  got = run(localState(), loc, 0, 80, s => ({ people: s <= 20 ? [customer(s), person(0.8)] : [customer(s)], staffZones: [COUNTER] }));
  assert.deepEqual(got.map(m => m.s), [20 + wait]);
  // A known employee waiting in front of the counter is no customer; a camera without a staff area is not decided here.
  assert.deepEqual(run(localState(), loc, 0, 60, s => ({ people: [person(0.2, { stillMs: s * 1000, staff: true })], staffZones: [COUNTER] })), []);
  assert.deepEqual(run(localState(), loc, 0, 60, s => ({ people: [customer(s)], staffZones: [] })), []);
  // The rule's own wait (its reading's seconds), never under ten seconds.
  assert.deepEqual(run(localState(), { ...loc, seconds: 45 }, 0, 80, s => ({ people: [customer(s)], staffZones: [COUNTER] })).map(m => m.s), [45]);
  assert.deepEqual(run(localState(), { ...loc, seconds: 2 }, 0, 80, s => ({ people: [customer(s)], staffZones: [COUNTER] })).map(m => m.s), [10]);
});

test('a bag left alone: one that came into view and has stood with nobody near it, told once', () => {
  const loc = { by: 'left', zones: [] }, bag = { label: 'backpack', score: 0.7, box: [0.5, 0.7, 0.06, 0.08] }, wait = LEFT_MS / 1000;
  // Someone sets it down at 10 s and walks off at 20 s.
  const got = run(localState(), loc, 0, 200, s => ({ people: s >= 8 && s < 20 ? [person(0.5, { box: [0.47, 0.45, 0.08, 0.35] })] : [], bags: s >= 10 ? [bag] : [] }));
  assert.deepEqual(got.map(m => m.s), [20 + wait], 'once, a minute after they left it');
  assert.match(got[0].summary, /^A backpack has stood for 60 seconds with no person near it\.$/);
  assert.deepEqual(got[0].objects, [{ label: 'backpack', attributes: 'left alone', box: bag.box, rules: ['r1'] }]);
  // A bag someone stays beside, one that is carried about, and one that stood there from the camera's first pictures.
  assert.deepEqual(run(localState(), loc, 0, 200, s => ({ people: [person(0.5, { box: [0.47, 0.45, 0.08, 0.35] })], bags: s >= 10 ? [bag] : [] })), [], 'its owner is near');
  assert.deepEqual(run(localState(), loc, 0, 200, s => ({ bags: s >= 10 && s < 19 ? [{ ...bag, box: [0.05 + (s - 10) * 0.1, 0.7, 0.06, 0.08] }] : [] })), [], 'it moves through');
  assert.deepEqual(run(localState(), loc, 0, 200, () => ({ bags: [bag] })), [], 'in view from the first picture: furniture');
  // The detector half finds it in some pictures: still the same bag, and still one alert.
  assert.deepEqual(run(localState(), loc, 0, 200, s => ({ bags: s >= 10 ? [{ ...bag, score: s % 2 ? 0.3 : 0.7 }] : [] })).map(m => m.s), [10 + wait]);
  // The rule's zones: a bag outside them is not the rule's.
  assert.deepEqual(run(localState(), { ...loc, zones: [COUNTER] }, 0, 200, s => ({ bags: s >= 10 ? [bag] : [] })), []);
  assert.deepEqual(run(localState(), { ...loc, zones: [[[0.4, 0.6], [0.7, 0.6], [0.7, 0.9], [0.4, 0.9]]] }, 0, 200, s => ({ bags: s >= 10 ? [bag] : [] })).map(m => m.s), [10 + wait]);
});

test('a fall: the tracker\'s cue, about the person nearest it', () => {
  const people = [person(0.1), person(0.6, { box: [0.55, 0.55, 0.2, 0.08], lying: true, score: 0.6 })];
  const m = fallMatch('r1', { kind: 'fall', at: [0.65, 0.59], text: 'a person\'s outline go from upright to lying within 2 s' }, people);
  assert.deepEqual([m.summary, m.confidence, m.boxes], ['A person went from standing to lying on the floor.', 0.6, [people[1].box]]);
  assert.match(fallMatch('r1', { kind: 'fall', at: [0.65, 0.59], text: 'a person\'s outline lying for 10 s' }, people).summary, /lying on the floor for 10 seconds/);
  assert.equal(fallMatch('r1', { kind: 'fall', at: [0.5, 0.5], text: '' }, []), null, 'nobody the tracker still follows');
});

test('a vehicle that arrives and stays asks for a look, once; one driving past and one parked from the start do not', () => {
  const car = (x, score = 0.8) => ({ label: 'car', score, box: [x, 0.5, 0.2, 0.15] }), says = at => `spot ${at[0].toFixed(1)}`;
  const cues = (st, from, to, at) => { const out = []; for (let s = from; s <= to; s++) { const c = vehicleCue(st, at(s), T0 + s * 1000, says); if (c) out.push({ s, ...c }); } return out; };
  // Parked from the first picture: no cue. A second one drives in at 20 s and stops at 24 s.
  let st = localState();
  const got = cues(st, 0, 60, s => [car(0.05), ...(s >= 20 ? [car(s < 24 ? 0.9 - (s - 20) * 0.12 : 0.42)] : [])]);
  assert.deepEqual(got.map(c => [c.s, c.kind]), [[26, 'vehicle']], 'two seconds after it stopped, once');
  assert.match(got[0].text, /saw a car arrive and stop 2 seconds ago, at the spot 0\.5 of the picture/);
  assert.equal(vehiclesNow(st, T0 + 60e3).length, 2, 'both stand in view');
  // Driving past: never two seconds in one place.
  assert.deepEqual(cues(localState(), 0, 60, s => s >= 10 && s < 20 ? [car((s - 10) * 0.15)] : []), []);
  // It leaves (ten pictures without it) and another takes its place: a new arrival.
  st = localState();
  assert.deepEqual(cues(st, 0, 200, s => (s >= 10 && s < 60) || s >= 100 ? [car(0.4)] : []).map(c => c.s), [12, 102]);
  // Half found in some pictures (a faint score): the same car, no second cue; a faint one alone is no arrival.
  assert.deepEqual(cues(localState(), 0, 60, s => s >= 10 ? [car(0.4, s % 3 ? 0.8 : 0.3)] : []).map(c => c.s), [12]);
  assert.deepEqual(cues(localState(), 0, 60, s => s >= 10 ? [car(0.4, 0.3)] : []), []);
  // seen: what is in this picture, each with where it first stood.
  st = localState();
  seen(st, st.vehicles, [car(0.4)], T0);
  assert.deepEqual(seen(st, st.vehicles, [car(0.41)], T0 + 1000).map(v => [v.first, v.box, v.fixture]), [[car(0.4).box, car(0.41).box, true]]);
});
