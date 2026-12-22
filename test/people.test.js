// The person tracker (server/people.js): the people the detector finds frame after frame, followed as the same
// person; how long they are in view and stand still; the cues it gives the analyzer (a long stay, a fall, a scuffle,
// a hand to the body, cash to a pocket, grab and run); the measured times in the look's prompt; doubt after a look
// that saw nobody; staff (by face or the camera's staff area); and the merchandise people take (held once it was seen
// being taken from its place and moves with the hand or a palm is seen at it, never a phone or what they came in with; put down, put back, laid into a store basket, or out of sight at a bag or
// the body), and whose hands are looked at next. No model: the boxes are given.
import test from 'node:test';
import assert from 'node:assert/strict';
import { follow, arms, peopleText, peopleMarks, peopleFacts, itemMarks, hasShoppers, itemCounts, hasPeople, peopleStatus, forgetPeople, doubtPeople, dur, knownFace, inViewSince, hands, handsTurn } from '../server/people.js';
import { inZone, where } from '../server/zones.js';
import { STILL_W, STILL_H, StillPictures, likeness } from '../server/still.js';

const T0 = 1_800_000_000_000, A = 16 / 9;
const person = box => ({ label: 'person', score: 0.8, box });
// A person standing upright (tall, narrow), and one lying on the floor below where they stood (wide, low).
const standing = (x = 0.4) => person([x, 0.3, 0.06, 0.3]), lying = person([0.35, 0.55, 0.2, 0.08]);
// Frames once a second from `from` (seconds after T0) to `to`, each with the people given by at(second).
function run(cam, from, to, at, zones = []) {
  const cues = [];
  for (let s = from; s <= to; s++) cues.push(...follow(cam, at(s), T0 + s * 1000, A, zones));
  return cues;
}

test('one person followed frame after frame: in view and standing still, measured', () => {
  forgetPeople('c1');
  const cues = run('c1', 0, 90, () => [standing()]);
  assert.deepEqual(cues, [], 'no cue in the first minute and a half');
  assert.deepEqual(peopleStatus('c1', T0 + 90e3), { now: 1, longestSec: 90, items: 0 });
  const text = peopleText('c1', [], T0 + 90e3);
  assert.match(text, /person A: in view 1 min 30 s, standing still for 1 min 30 s/);
  assert.match(text, /say nothing about what anyone does/, 'the prompt says the times are no evidence of acts');
  // What the live tiles draw: the person at their last place, for a few seconds after the detector last found them.
  assert.equal(peopleMarks('c1', T0 + 90e3)[0].lost, undefined, 'found in this very picture');
  assert.deepEqual(peopleMarks('c1', T0 + 92e3), [{ id: 'A', since: T0, name: 'Person', box: [0.4, 0.3, 0.06, 0.3], inSec: 90, stillSec: 90, lying: false, fast: false, lost: true }], 'lost: not found in this picture, drawn where they last were');
  assert.deepEqual(peopleMarks('c1', T0 + 94e3), [], 'not found for 4 s: no longer drawn');
  // Gone for longer than the tracker waits: no one in view, and the next person found is a new one.
  assert.equal(hasPeople('c1', T0 + 100e3), false);
  run('c1', 100, 101, () => [standing()]);
  assert.deepEqual(peopleStatus('c1', T0 + 101e3), { now: 1, longestSec: 1, items: 0 }, 'a new track after the gap');
  assert.equal(peopleText('c1', [], T0 + 101e3), '', 'someone just come in is not named in the prompt');
});

test('someone who comes into view: the arrive cue, once each, where a rule asks for it; and what the tracker measured of each person', () => {
  forgetPeople('ca');
  const walking = s => [person([0.1 + s * 0.05, 0.3, 0.06, 0.3])], arrive = c => c.filter(x => x.kind === 'arrive');
  const frames = (from, to, at, opts) => { const cues = []; for (let s = from; s <= to; s++) cues.push(...follow('ca', at(s), T0 + s * 1000, A, [], [], opts)); return cues; };
  // Not asked for: no cue. Asked for anywhere in the picture: once, when they have been followed a moment and moved.
  assert.deepEqual(arrive(run('ca', 0, 10, walking)), []);
  forgetPeople('ca');
  let cues = arrive(frames(0, 10, walking, { arrive: [] }));
  assert.equal(cues.length, 1);
  assert.match(cues[0].text, /saw a person come into view \d s ago, now at the /);
  assert.deepEqual(cues[0].at, [0.1 + 2 * 0.05 + 0.03, 0.6], 'at their feet, two seconds in');
  // What the tracker measured, for the rules the server decides (local-rules.js).
  const [p] = peopleFacts('ca', T0 + 10e3);
  assert.deepEqual([p.id, p.score, p.inMs, p.moved, p.staff, p.lying], ['A', 0.8, 10e3, true, false, false]);
  assert.deepEqual(p.feet, [0.1 + 10 * 0.05 + 0.03, 0.6]);
  // A figure that never moves (a poster the detector takes for a person) is no arrival, and has not moved.
  forgetPeople('ca');
  assert.deepEqual(arrive(frames(0, 30, () => [standing()], { arrive: [] })), []);
  assert.equal(peopleFacts('ca', T0 + 30e3)[0].moved, false);
  // A second person within half a minute of the first gets their cue when the gap is over, if still there.
  forgetPeople('ca');
  const two = s => [person([0.05 + s * 0.01, 0.3, 0.06, 0.3]), ...(s >= 8 ? [person([0.55 + (s - 8) * 0.01, 0.5, 0.06, 0.3])] : [])];
  assert.equal(arrive(frames(0, 30, two, { arrive: [] })).length, 1, 'one cue a camera in half a minute');
  forgetPeople('ca');
  assert.equal(arrive(frames(0, 45, two, { arrive: [] })).length, 2, 'the second person\'s once it is over');
  // In the zones given: only someone who stands in one.
  forgetPeople('ca');
  const right = [[0.5, 0], [1, 0], [1, 1], [0.5, 1]];
  cues = arrive(frames(0, 12, walking, { arrive: [right] }));
  assert.equal(cues.length, 1);
  assert.ok(inZone(cues[0].at, right), 'when they reach the zone');
  forgetPeople('ca');
});

test('two people walking apart keep their own letters; a short gap (hidden behind a shelf) keeps the track', () => {
  forgetPeople('c2');
  run('c2', 0, 40, s => s >= 20 && s < 24 ? [] : [standing(0.1 + s * 0.003), standing(0.8 - s * 0.003)]);
  const text = peopleText('c2', [], T0 + 40e3);
  assert.match(text, /person A: in view 40 s.*at the middle left/);
  assert.match(text, /person B: in view 40 s.*at the middle right/);
  assert.deepEqual(peopleStatus('c2', T0 + 40e3), { now: 2, longestSec: 40, items: 0 });
});

test('a long stay asks for a look at 2 minutes, then every 5; a still person counts', () => {
  forgetPeople('c3');
  const cues = run('c3', 0, 430, () => [standing()]);
  assert.deepEqual(cues.map(c => c.kind), ['dwell', 'dwell']);
  assert.match(cues[0].text, /followed one person in view for 2 min without a break, standing still for the last 2 min/);
  assert.match(cues[1].text, /for 7 min/);
});

test('upright, then lying lower within a second: a fall cue, once; an outline cut off by the edge is no fall', () => {
  forgetPeople('c4');
  const cues = run('c4', 0, 20, s => [s < 5 ? standing() : lying]);
  assert.deepEqual(cues.map(c => c.kind), ['fall'], 'one fall cue, not one more when it has been lying 10 s (a minute apart at least)');
  assert.match(cues[0].text, /upright to lying within 1 s/);
  assert.match(peopleText('c4', [], T0 + 20e3), /person A: in view 20 s, outline lying for 15 s/, 'a person lying is named at once');
  // A person walking out at the bottom: the box is cut off by the edge and grows wide; no fall.
  forgetPeople('c5');
  const out = run('c5', 0, 8, s => [s < 4 ? standing() : person([0.35, 0.9, 0.2, 0.1])]);
  assert.deepEqual(out, []);
  // Lying from the first frame (not seen falling): a cue once it has been lying 10 s.
  forgetPeople('c6');
  const down = run('c6', 0, 12, () => [lying]);
  assert.deepEqual(down.map(c => c.kind), ['fall']);
  assert.match(down[0].text, /lying for 10 s/);
});

test('two people close together, both moving fast: a scuffle cue, at most one a minute', () => {
  forgetPeople('c7');
  // Side by side, running to the right at about a body length and a half a second, then back to the left.
  const cues = run('c7', 0, 6, s => { const x = s <= 3 ? 0.05 + s * 0.25 : 0.8 - (s - 3) * 0.25; return [standing(x), standing(x + 0.03)]; });
  assert.deepEqual(cues.map(c => c.kind), ['scuffle']);
  assert.match(cues[0].text, /two people close together, both moving fast/);
});

test('time in the rules\' zones, by where the feet are; doubt after a look that saw nobody (not drawn either)', () => {
  const zone = [[0.3, 0.5], [0.6, 0.5], [0.6, 0.7], [0.3, 0.7]];
  assert.equal(inZone([0.43, 0.6], zone), true); assert.equal(inZone([0.1, 0.6], zone), false);
  assert.equal(where([0.1, 0.9]), 'bottom left (10%, 90%)');
  forgetPeople('c8');
  const sets = [{ name: 'yellow', numbered: true, zones: [zone] }];
  run('c8', 0, 60, () => [standing()], sets);
  assert.match(peopleText('c8', sets, T0 + 60e3), /in zone 1 \(yellow\) for 1 min/);
  // A look at the frame of second 60 saw nobody: the person followed then is doubted, and asks for nothing more.
  doubtPeople('c8', T0 + 60e3, T0 + 60e3);
  assert.equal(peopleText('c8', sets, T0 + 61e3), '', 'not in the prompt');
  assert.deepEqual(run('c8', 61, 200, () => [standing()], sets), [], 'no dwell cue');
  assert.equal(hasPeople('c8', T0 + 200e3), true, 'still followed');
  assert.deepEqual(peopleMarks('c8', T0 + 200e3), [], 'not drawn on the live tiles');
  assert.equal(dur(3725e3), '1 h 2 min');
});

// A pose of the standing person (detector-worker.js POSE_POINTS order: nose, shoulders, elbows, wrists, hips, knees,
// ankles), each arm given as [elbow, wrist] (fractions of the picture): hanging loose, reaching out to the side, a
// hand at the waist (elbow bent, wrist in front of the hips), a hand at the chest.
const HANG = [[0.41, 0.45], [0.41, 0.53]], REACH = [[0.48, 0.39], [0.52, 0.39]], WAIST = [[0.455, 0.47], [0.437, 0.49]], CHEST = [[0.41, 0.45], [0.425, 0.42]];
// A hand raised to the ear or the head (the elbow sharply bent), and an arm bent out over a counter: no reach.
const EAR = [[0.47, 0.42], [0.45, 0.31]], BENT_OUT = [[0.49, 0.45], [0.48, 0.39]];
const LWAIST = [[0.405, 0.47], [0.423, 0.49]];
const v1 = ([x, y]) => [x, y, 1];
function pose(left, right) {
  return [[0.43, 0.33], [0.415, 0.38], [0.445, 0.38], left[0], right[0], left[1], right[1], [0.42, 0.5], [0.44, 0.5], [0.42, 0.58], [0.44, 0.58], [0.42, 0.66], [0.44, 0.66]].map(v1);
}
const posed = (left, right) => ({ ...standing(), pose: { score: 0.9, kp: pose(left, right) } });

test('the pose\'s arms: hanging loose, reaching out, a hand at the waist or the chest', () => {
  assert.deepEqual(arms(pose(HANG, HANG), A), [null, null]);
  assert.deepEqual(arms(pose(HANG, REACH), A), [null, 'reach']);
  assert.deepEqual(arms(pose(HANG, WAIST), A), [null, { tuck: 'waist' }]);
  assert.deepEqual(arms(pose(CHEST, HANG), A), [{ tuck: 'chest' }, null]);
  assert.deepEqual(arms(pose(HANG, EAR), A), [null, null], 'a hand at the ear is raised, but the arm is not reaching');
  assert.deepEqual(arms(pose(HANG, BENT_OUT), A), [null, null], 'an arm bent out over a counter is not reaching');
  assert.deepEqual(arms(pose(LWAIST, REACH), A), [{ tuck: 'waist' }, 'reach'], 'the left hand at the waist while the right reaches');
  const noHips = pose(HANG, HANG); noHips[7][2] = 0.1;
  assert.deepEqual(arms(noHips, A), [], 'the hips not seen: no body to measure the arms by');
});

test('a hand that reaches out and then comes to the waist: a conceal cue, at most one a minute per person', () => {
  forgetPeople('c9');
  const at = s => s === 5 || s === 11 ? posed(HANG, REACH) : s === 6 || s === 12 ? posed(HANG, WAIST) : posed(HANG, HANG);
  const cues = run('c9', 0, 13, s => [at(s)]);
  assert.deepEqual(cues.map(c => c.kind), ['conceal'], 'the second gesture, 6 s later, asks for no other look');
  assert.match(cues[0].text, /pose model saw person A's hand go from reaching out to the waist or a pocket within 1 s/);
  assert.match(cues[0].text, /or they put away their own phone/, 'the cue names the everyday reasons too');
  forgetPeople('c9');
  run('c9', 0, 6, s => [at(s)]);
  assert.match(peopleText('c9', [], T0 + 6e3), /0 s ago a hand went from reaching out to the waist or a pocket/, 'named in the prompt at once');
  const [mark] = peopleMarks('c9', T0 + 6e3);
  assert.equal(mark.tuck, 0); assert.equal(mark.kp.length, 13, 'the live tiles get the pose');
  // A hand held at the chest (a phone) while the other reaches again and again: the hand did not come to the body.
  forgetPeople('c10');
  assert.deepEqual(run('c10', 0, 10, s => [posed(CHEST, s % 2 ? REACH : HANG)]), []);
  // One hand reaches, the other comes to the waist: no gesture (the same hand has to do both).
  forgetPeople('c12');
  assert.deepEqual(run('c12', 0, 10, s => [s === 5 ? posed(HANG, REACH) : s === 6 ? posed(LWAIST, HANG) : posed(HANG, HANG)]), []);
  // No pose (a person too small for the pose model): no gesture.
  forgetPeople('c11');
  assert.deepEqual(run('c11', 0, 10, () => [standing()]), []);
});

// Items in hand: a person walking right (dx: how far, frame widths), the pose moved with them, the right arm hanging
// at the right side (HANG_R; HANG puts both hands at the same place); a bottle at the right wrist, moved as far; a
// handbag around that wrist.
const HANG_R = [[0.45, 0.45], [0.45, 0.53]];
const walking = (dx = 0, left = HANG, right = HANG_R) => ({ ...person([0.4 + dx, 0.3, 0.06, 0.3]), pose: { score: 0.9, kp: pose(left, right).map(([x, y, v]) => [x + dx, y, v]) } });
const thing = (label, box) => ({ label, score: 0.6, box });
const bottle = (dx = 0) => thing('bottle', [0.444 + dx, 0.51, 0.012, 0.04]), handbag = (dx = 0) => thing('handbag', [0.435 + dx, 0.5, 0.04, 0.08]);
// Seconds 0-1 in view, 2 the right hand reaches out (to a shelf), from 3 walking with a bottle in it (0.02 a second);
// after(s, dx) gives the people and things of the seconds after 6 (undefined: walking on with it).
function carry(cam, last, after = () => undefined) {
  forgetPeople(cam);
  const cues = [];
  for (let s = 0; s <= last; s++) {
    const dx = Math.max(0, s - 3) * 0.02, then = s > 6 ? after(s, dx) : undefined;
    const [people, things] = then || [[s === 2 ? walking(0, HANG, REACH) : walking(dx)], s >= 3 ? [bottle(dx)] : []];
    cues.push(...follow(cam, people, T0 + s * 1000, A, [], things).map(c => ({ ...c, s })));
  }
  return cues;
}

test('an item taken from a shelf that moves with the hand is held: drawn red until put down or put back', () => {
  assert.deepEqual(carry('i1', 8), []);
  assert.deepEqual(itemMarks('i1', T0 + 8e3), [{ id: 1, name: 'Merchandise', who: 'A', label: 'Merchandise: bottle · A', box: [0.544, 0.51, 0.012, 0.04] }], 'where it is now, with whose hand');
  assert.deepEqual([hasShoppers('i1', T0 + 8e3), hasShoppers('i1', T0 + 12e3), hasShoppers('nobody', T0)], [true, false, false], 'a shopper in view: the analyzer follows the camera twice as often');
  assert.equal(peopleStatus('i1', T0 + 8e3).items, 1);
  assert.deepEqual(itemCounts('i1'), { goods: 6, inHand: 6, shelf: 0, followed: 1, held: 1, hidden: 0, basket: 0 }, 'what it found, to measure it on real pictures');
  const text = peopleText('i1', [], T0 + 8e3);
  assert.match(text, /person A: in view 8 s, .*; holding a bottle in the right hand for 5 s \(taken from a shelf: the hand reached out just before\)/, 'named, though in view less than 30 s');
  assert.match(text, /items in a hand are its goods detector's .* may still be in the hand/, 'the prompt says what the detector can miss');
  assert.match(text, /say nothing about what anyone does/);
  // Not yet: in the first pictures it has not yet moved with the hand (it might be on a shelf beside it).
  carry('i2', 4);
  assert.deepEqual(itemMarks('i2', T0 + 4e3), [], 'seen in the hand once, moved with it once: not yet held');
  // Put back: the hand reaches out without it. Put down: seen where it was, in no hand, two pictures in a row.
  assert.deepEqual(carry('i3', 8, (s, dx) => [[walking(dx, HANG, REACH)], []]), []);
  assert.deepEqual(itemMarks('i3', T0 + 8e3), [], 'put back on a shelf');
  carry('i4', 9, s => [[walking(0.06 - (s - 6) * 0.04)], [bottle(0.06)]]);
  assert.deepEqual(itemMarks('i4', T0 + 9e3), [], 'put down where it was, the person walking on');
});

test('goods on a shelf beside a hand are never held: they stay where they are; an armful that moves with it is', () => {
  forgetPeople('i5');
  for (let s = 0; s <= 8; s++) follow('i5', [walking(0)], T0 + s * 1000, A, [], [bottle(0)]);
  assert.deepEqual(itemMarks('i5', T0 + 8e3), [], 'a still hand beside a bottle');
  forgetPeople('i6');
  for (let s = 0; s <= 8; s++) follow('i6', [walking(s * 0.02)], T0 + s * 1000, A, [], [bottle(0)]);
  assert.deepEqual(itemMarks('i6', T0 + 8e3), [], 'walking past a bottle that stays on its shelf');
  // A hand going along a shelf of three: a different one is beside it in each picture, none moves.
  forgetPeople('i7');
  const three = dx => [bottle(dx), thing('bottle', [0.452 + dx, 0.5, 0.012, 0.04]), thing('cup', [0.438 + dx, 0.53, 0.012, 0.03])];
  for (let s = 0; s <= 8; s++) follow('i7', [walking(s * 0.02)], T0 + s * 1000, A, [], [...three(0), ...three(0.06)]);
  assert.deepEqual(itemMarks('i7', T0 + 8e3), []);
  assert.deepEqual([itemCounts('i7').held, itemCounts('i7').shelf > 0], [0, true]);
  // The same three moving along with a hand that reached out for them: carried, each followed.
  forgetPeople('i17');
  for (let s = 0; s <= 8; s++) { const dx = Math.max(0, s - 3) * 0.02; follow('i17', [s === 2 ? walking(0, HANG, REACH) : walking(dx)], T0 + s * 1000, A, [], s >= 3 ? three(dx) : []); }
  assert.deepEqual(itemMarks('i17', T0 + 8e3).map(m => m.label), ['Merchandise: bottle · A', 'Merchandise: bottle · A', 'Merchandise: cup · A']);
  assert.equal(itemCounts('nobody'), null, 'no tracker on the camera');
});

// A made-up small gray picture (still.js): a counter full of things (each patch its own brightness), and one more thing
// (its own pattern) in the box `at`, when given.
const gray = at => {
  const g = new Uint8Array(STILL_W * STILL_H), mix = (x, y, k) => ((x * 73856093) ^ (y * 19349663) ^ k) >>> 0;
  for (let y = 0; y < STILL_H; y++) for (let x = 0; x < STILL_W; x++) {
    const [u, v] = [x / STILL_W, y / STILL_H], on = at && u >= at[0] && u < at[0] + at[2] && v >= at[1] && v < at[1] + at[3];
    g[y * STILL_W + x] = on ? 60 + mix(Math.round((u - at[0]) * STILL_W) >> 1, Math.round((v - at[1]) * STILL_H) >> 1, 7) % 180 : 40 + mix(x >> 2, y >> 2, 3) % 160;
  }
  return g;
};

test('things that lie where a hand passes are in no hand: they look the same there as before (still.js)', () => {
  // Someone reaches out at a counter and walks along it, and in every picture the detector finds another of the things on it beside their hand.
  const along = (cam, picture) => {
    forgetPeople(cam);
    for (let s = 0; s <= 14; s++) { const dx = Math.max(0, s - 8) * 0.03; follow(cam, [walking(dx, HANG, s === 7 ? REACH : HANG_R)], T0 + s * 1000, A, [], s >= 8 ? [bottle(dx)] : [], { gray: picture(dx, s) }); }
    return itemMarks(cam, T0 + 14e3).map(m => m.label);
  };
  assert.deepEqual(along('g1', () => null), ['Merchandise: bottle · A'], 'without the pictures it looks carried');
  assert.deepEqual(along('g2', () => gray()), [], 'the counter has not changed: nothing is held');
  assert.deepEqual(along('g3', (dx, s) => gray(s >= 8 && bottle(dx).box)), ['Merchandise: bottle · A'], 'a bottle that really moves along is held');
});

test('what lay where before: the pictures kept, how old they must be, and a change of light', () => {
  const box = [0.5, 0.5, 0.05, 0.08], still = new StillPictures(), empty = gray(), there = gray(box);
  assert.ok(likeness(there, there, box) > 0.99 && likeness(there, empty, box) < 0.5);
  assert.ok(likeness(there.map(v => v * 0.8 + 20), there, box) > 0.95, 'only the light changed');
  assert.ok(Math.abs(likeness(new Uint8Array(STILL_W * STILL_H).fill(90), new Uint8Array(STILL_W * STILL_H).fill(92), box)) < 0.1, 'a flat part is like nothing');
  assert.equal(still.lay(box), false, 'no picture yet');
  for (let s = 0; s <= 20; s++) still.add(s < 10 ? empty : there, T0 + s * 1000);
  assert.equal(still.lay(box), true, 'there for ten seconds');
  assert.equal(still.lay(box, T0 + 9000), false, 'but not before the tenth');
  still.add(gray([0.2, 0.2, 0.05, 0.08]), T0 + 21e3);
  assert.equal(still.lay([0.2, 0.2, 0.05, 0.08]), false, 'new there');
  still.add(null, T0 + 22e3);
  assert.equal(still.lay(box), false, 'no picture this time');
  // Hours of pictures: only the last minute and ten older ones a minute apart are kept.
  for (let s = 23; s < 4000; s++) still.add(empty, T0 + s * 1000);
  assert.ok(still.recent.length <= 8 && still.slow.length <= 10 && still.now.t - still.slow[0].t < 12 * 60e3);
});

test('an item gone out of sight at the waist or a bag: the conceal cue at once, about the first picture without it', () => {
  const cues = carry('i8', 8, (s, dx) => [[walking(dx, HANG, s === 7 ? WAIST : HANG_R)], []]);
  assert.deepEqual(cues.map(c => [c.kind, c.s, c.t]), [['conceal', 8, T0 + 7000]], 'asked for in the second picture without it, for the first');
  assert.match(cues[0].text, /item tracker followed a bottle in person A's right hand for 3 s \(the hand had reached out just before it held it: taken from a shelf\); then the bottle was no longer seen, with the hand at the waist or a pocket/);
  assert.match(cues[0].text, /or the detector lost sight of it while it is still in the hand/, 'the cue says what else it may be');
  const [mark] = itemMarks('i8', T0 + 8e3);
  assert.deepEqual([mark.label, mark.hidden], ['Merchandise: bottle in pocket? · A', 'waist'], 'drawn on the person, dashed on the tiles');
  assert.equal(itemCounts('i8').hidden, 1);
  assert.match(peopleText('i8', [], T0 + 8e3), /a bottle the server's item tracker followed in the right hand was last seen 2 s ago and not since the hand was at the waist or a pocket \(maybe hidden there\)/);
  // It stays with the person, where it went, as they walk on.
  run('i8', 9, 10, s => [walking((s - 3) * 0.02)]);
  assert.equal(itemMarks('i8', T0 + 10e3)[0].box[0], Math.round((mark.box[0] + 0.04) * 1000) / 1000);
  // Into a bag, the hand coming away empty.
  const bagged = carry('i9', 8, (s, dx) => [[walking(dx)], s === 7 ? [handbag(dx)] : []]);
  assert.deepEqual(bagged.map(c => c.kind), ['conceal']);
  assert.match(bagged[0].text, /then the bottle was no longer seen, with the hand at a bag/);
  assert.equal(itemMarks('i9', T0 + 8e3)[0].label, 'Merchandise: bottle in bag? · A');
  // Only missed for a picture: seen in the hand again, it was not hidden, and no cue.
  assert.deepEqual(carry('i10', 9, (s, dx) => [[walking(dx, HANG, s === 7 ? WAIST : HANG_R)], s === 7 ? [] : [bottle(dx)]]), []);
  assert.equal(itemMarks('i10', T0 + 9e3)[0].label, 'Merchandise: bottle · A');
});

test('a shopper who took a thing and stands with it in a hand the palm model sees holds it; one in their hand from the start, or that lay there before, does not count', () => {
  const palm = (dx = 0) => [{ score: 0.8, box: [0.442 + dx, 0.53, 0.016, 0.028] }], still = (dx, hands) => ({ ...walking(dx), hands });
  forgetPeople('p1');
  for (let s = 0; s <= 3; s++) follow('p1', [s ? still(0, palm()) : walking(0, HANG, REACH)], T0 + s * 1000, A, [], s ? [bottle(0)] : []);
  assert.deepEqual(itemMarks('p1', T0 + 3e3).map(m => m.label), ['Merchandise: bottle · A'], 'nothing moves: in a palm in three pictures');
  forgetPeople('p4');
  for (let s = 0; s <= 5; s++) follow('p4', [still(0, palm())], T0 + s * 1000, A, [], s ? [bottle(0)] : []);
  assert.deepEqual(itemMarks('p4', T0 + 5e3), [], 'nobody saw them take it');
  forgetPeople('p2');
  for (let s = 0; s <= 8; s++) follow('p2', [s < 3 ? walking(-0.06) : still(0, palm())], T0 + s * 1000, A, [], [bottle(0)]);
  assert.deepEqual(itemMarks('p2', T0 + 8e3), [], 'it stood on the counter before the hand came to it');
  // What the palm model took for a hand and an item stays behind as the person walks on: in no hand.
  forgetPeople('p3');
  for (let s = 0; s <= 6; s++) follow('p3', [still(Math.max(0, s - 3) * 0.02, palm())], T0 + s * 1000, A, [], s ? [bottle(0)] : []);
  assert.deepEqual(itemMarks('p3', T0 + 6e3), []);
});

test('an item the detector misses is drawn where its hand has it for a moment, and marked as not seen', () => {
  carry('u1', 7, (s, dx) => [[walking(dx)], []]);
  const [mark] = itemMarks('u1', T0 + 7e3);
  assert.equal(mark.unseen, true); assert.deepEqual(mark.box, [0.524, 0.51, 0.012, 0.04], 'it went on with the hand');
  assert.match(peopleText('u1', [], T0 + 7e3), /holding a bottle in the right hand for 3 s .*\(not seen in the last picture\)/);
  assert.match(peopleText('u1', [], T0 + 9e3), /holding a bottle/, 'the prompt is written a moment after the picture: held as the last picture had it');
  carry('u2', 9, (s, dx) => [[walking(dx)], []]);
  assert.deepEqual(itemMarks('u2', T0 + 9e3), [], 'no longer drawn after three');
  assert.equal(itemCounts('u2').hidden, 0, 'its hand was at no bag and not at the body: not hidden');
  carry('u3', 10, (s, dx) => [[walking(dx)], s === 10 ? [bottle(dx)] : []]);
  assert.deepEqual(itemMarks('u3', T0 + 10e3).map(m => [m.id, m.unseen]), [[1, undefined]], 'seen in that hand again: the same item');
  // Another good found right where the missed one should be, under a name of its own: one box, the one that was seen.
  carry('u4', 7, (s, dx) => [[walking(dx)], [{ ...thing('can', [0.443 + dx, 0.512, 0.012, 0.04]) }]]);
  assert.equal(itemMarks('u4', T0 + 7e3).length, 1);
});

test('an item laid into a store basket is no concealment, whatever the detector calls the basket', () => {
  const at = (label, dx) => thing(label, [0.435 + dx, 0.5, 0.04, 0.08]);
  // The basket is seen from the start; the detector calls it a handbag in two pictures of three.
  forgetPeople('b1');
  const cues = [];
  for (let s = 0; s <= 9; s++) { const dx = Math.max(0, s - 3) * 0.02; cues.push(...follow('b1', [s === 2 ? walking(0, HANG, REACH) : walking(dx)], T0 + s * 1000, A, [], [at(s % 3 ? 'handbag' : 'basket', dx), ...(s >= 3 && s <= 6 ? [bottle(dx)] : [])])); }
  assert.deepEqual(cues, []);
  assert.deepEqual([itemCounts('b1').hidden, itemCounts('b1').basket], [0, 1]);
  assert.match(peopleText('b1', [], T0 + 9e3), /laid a bottle it was followed with into a store basket or cart \d s ago \(shopping, not hiding it\)/);
  assert.deepEqual(itemMarks('b1', T0 + 9e3), [], 'not drawn in the basket');
});

test('whose hands are looked at next: who holds an item, then who waited longest; never staff', () => {
  forgetPeople('t1');
  const mark = (p, hands) => ({ ...p, ...(hands && { hands }) }), other = x => standing(x);
  for (let s = 0; s <= 6; s++) follow('t1', [mark(walking(s * 0.02, HANG, s === 1 ? REACH : HANG_R), s === 6 && []), mark(other(0.1), s === 5 && []), mark(other(0.75), s === 4 && [])], T0 + s * 1000, A, [], s >= 2 ? [bottle(s * 0.02)] : []);
  assert.deepEqual(handsTurn('t1', T0 + 6e3).first.map(b => Math.round(b[0] * 100) / 100), [0.52, 0.75, 0.1], 'the one with the bottle first, though looked at last');
  knownFace('t1', T0 + 6e3, [0.115, 0.31, 0.03, 0.05], 'Sam (Employee)');
  assert.deepEqual([handsTurn('t1', T0 + 6e3).first.length, handsTurn('t1', T0 + 6e3).skip.map(b => b[0])], [2, [0.1]]);
  assert.deepEqual(handsTurn('nobody', T0), { first: [], skip: [] });
});

test('a hand that reaches out and comes to the waist holding an item it is seen with asks for no look: it carries it', () => {
  forgetPeople('i11');
  const at = s => s === 5 ? walking(0, HANG, REACH) : s === 6 ? walking(0, HANG, WAIST) : walking(0);
  const cues = [];
  for (let s = 0; s <= 7; s++) cues.push(...follow('i11', [at(s)], T0 + s * 1000, A, [], s === 6 ? [thing('bottle', [0.431, 0.48, 0.012, 0.04])] : []));
  assert.deepEqual(cues, [], 'the bottle in that hand at the waist: no gesture cue');
});

test("a phone is never merchandise, nor is what they came in with; staff are not followed; someone without a pose carries what they took", () => {
  const phone = dx => thing('cell phone', [0.444 + dx, 0.515, 0.012, 0.03]);
  forgetPeople('i12');
  for (let s = 0; s <= 8; s++) follow('i12', [walking(s * 0.02)], T0 + s * 1000, A, [], [phone(s * 0.02)]);
  assert.deepEqual(itemMarks('i12', T0 + 8e3), [], 'a phone in the hand from the start: their own');
  forgetPeople('i14');
  const cues = [];
  for (let s = 0; s <= 8; s++) cues.push(...follow('i14', [s === 2 ? walking(0, HANG, REACH) : walking(Math.max(0, s - 3) * 0.02)], T0 + s * 1000, A, [], s >= 3 ? [phone(Math.max(0, s - 3) * 0.02)] : []));
  assert.deepEqual([itemMarks('i14', T0 + 8e3), itemCounts('i14').held, cues], [[], 0, []], 'nor one the hand had reached out for: a phone is not followed (owner, 2026-12-21)');
  // A cup in their hand as they walk in is theirs, also when they set it down and take it up again; the same cup taken
  // from where it stood before anyone came is merchandise.
  const cup = dx => thing('cup', [0.444 + dx, 0.51, 0.012, 0.04]), theirs = s => s <= 6 ? [walking(s * 0.02), cup(s * 0.02)] : s <= 9 ? [walking(0.12 + (s - 6) * 0.04), cup(0.12)] : s <= 12 ? [walking(0.24 - (s - 9) * 0.04), cup(0.12)] : [walking(0.12 + (s - 12) * 0.02), cup(0.12 + (s - 12) * 0.02)];
  forgetPeople('i19');
  for (let s = 0; s <= 18; s++) { const [p, c] = theirs(s); follow('i19', [p], T0 + s * 1000, A, [], [c]); assert.deepEqual(itemMarks('i19', T0 + s * 1000), [], `their own cup, second ${s}`); }
  // Staff recognized by face handle goods all day: not followed.
  forgetPeople('i15');
  follow('i15', [walking(0)], T0, A);
  knownFace('i15', T0, [0.415, 0.31, 0.03, 0.05], 'Sam (Employee)');
  for (let s = 1; s <= 8; s++) follow('i15', [s === 2 ? walking(0, HANG, REACH) : walking(Math.max(0, s - 3) * 0.02)], T0 + s * 1000, A, [], s >= 3 ? [bottle(Math.max(0, s - 3) * 0.02)] : []);
  assert.deepEqual(itemMarks('i15', T0 + 8e3), []);
  // Someone no hand of whom is seen (too small for the pose model): what moves with them is carried by them.
  forgetPeople('i16');
  for (let s = 0; s <= 8; s++) follow('i16', [standing(0.4 + s * 0.02)], T0 + s * 1000, A, [], [bottle(s * 0.02)]);
  assert.deepEqual(itemMarks('i16', T0 + 8e3), [], 'with them from the start: their own');
  forgetPeople('i20');
  for (let s = 0; s <= 9; s += 0.5) follow('i20', [standing(0.28 + Math.min(3, s) * 0.04 + Math.max(0, s - 3) * 0.02)], T0 + s * 1000, A, [], [bottle(Math.max(0, s - 3) * 0.02)]);
  assert.deepEqual(itemMarks('i20', T0 + 9e3).map(m => m.label), ['Merchandise: bottle · A'], 'it stood there before they came to it');
  // First seen beyond the side of their body, then nearer to it: taken, though no arm was seen reaching.
  forgetPeople('i21');
  for (let s = 0; s <= 8; s += 0.5) follow('i21', [standing(0.4 - Math.max(0, s - 1) * 0.02)], T0 + s * 1000, A, [], [bottle(0.006 - Math.min(1, s) * 0.015 - Math.max(0, s - 1) * 0.02)]);
  assert.deepEqual(itemMarks('i21', T0 + 8e3).map(m => m.label), ['Merchandise: bottle · A']);
  forgetPeople('i18');
  for (let s = 0; s <= 8; s++) follow('i18', [standing(0.4 + s * 0.02)], T0 + s * 1000, A, [], [bottle(0.04)]);
  assert.deepEqual(itemMarks('i18', T0 + 8e3), [], 'what they walk past is not');
});

test('a face recognized as someone the operator named names that person in the prompt, also later with their back turned', () => {
  forgetPeople('c20');
  knownFace('c20', T0, [0.41, 0.31, 0.03, 0.05], 'Sam (Employee)'); // no tracker on the camera yet: nothing to name
  run('c20', 0, 3, () => [standing(0.4), standing(0.7)]);
  // Sam's face, in the top half of the first person's box (x 0.40-0.46, y 0.30-0.60).
  knownFace('c20', T0 + 3000, [0.41, 0.31, 0.03, 0.05], 'Sam (Employee)');
  run('c20', 4, 8, () => [standing(0.4), standing(0.7)]);
  const text = peopleText('c20', [], T0 + 8000);
  assert.match(text, /person A \(recognized by face recognition as Sam \(Employee\)\): in view 8 s/, 'named, though in view less than 30 s');
  assert.doesNotMatch(text, /person B/, 'the other person is not named, nor listed yet');
  assert.match(text, /staff group .* works here/);
  // A face at someone's feet, or one seen long before their picture, names nobody.
  forgetPeople('c21');
  run('c21', 0, 2, () => [standing(0.4)]);
  knownFace('c21', T0 + 2000, [0.41, 0.55, 0.03, 0.04], 'Sam (Employee)');
  knownFace('c21', T0 + 9000, [0.41, 0.31, 0.03, 0.05], 'Sam (Employee)');
  assert.equal(peopleText('c21', [], T0 + 2000), '');
});

test('the incident began when the people in view came into view', () => {
  forgetPeople('c22');
  assert.equal(inViewSince('c22', T0), 0, 'no one followed: no estimate');
  run('c22', 0, 20, s => s < 5 ? [standing(0.2)] : [standing(0.2), standing(0.7)]);
  assert.equal(inViewSince('c22', T0 + 20e3), T0, 'the first of the two came in at the start');
  assert.equal(inViewSince('c22', T0 + 40e3), 0, 'both gone for longer than the tracker waits');
});

// The staff area and the cash rule's pocket cue (follow's opts). standing()'s feet are at (0.43, 0.6).
const AREA = [[[0.3, 0.5], [0.6, 0.5], [0.6, 0.7], [0.3, 0.7]]];
const gesture = s => s === 5 ? posed(HANG, REACH) : s === 6 ? posed(HANG, WAIST) : posed(HANG, HANG);
const runWith = (cam, last, at, opts) => { forgetPeople(cam); const cues = []; for (let s = 0; s <= last; s++) cues.push(...follow(cam, [at(s)], T0 + s * 1000, A, [], [], opts)); return cues; };

test('a person in the staff area is staff: no conceal cue for their gesture, named staff in the prompt', () => {
  assert.deepEqual(runWith('s1', 8, gesture, { staffZones: AREA }), []);
  assert.match(peopleText('s1', [], T0 + 8e3), /person A \(staff: stood in the staff area the operator marked, where only staff go, for 8 s\): in view 8 s/);
  assert.match(peopleText('s1', [], T0 + 8e3), /cash from the register going into their own pocket, clothing or bag is not/);
  // Outside it: a customer, whose gesture is the conceal cue as before.
  assert.deepEqual(runWith('s2', 8, gesture, { staffZones: [[[0.7, 0.7], [0.9, 0.7], [0.9, 0.9]]] }).map(c => c.kind), ['conceal']);
});

test('the pocket cue: on a cash camera a hand to the body, staff too; from the register zone with zones', () => {
  const staffCash = runWith('s3', 8, gesture, { staffZones: AREA, pocket: true });
  assert.deepEqual(staffCash.map(c => c.kind), ['pocket'], 'staff: the cash rule watches them');
  assert.match(staffCash[0].text, /person A \(staff: in the staff area\)'s right hand go from reaching out to the waist or a pocket within 1 s/);
  assert.match(staffCash[0].text, /cash may have gone into a pocket/);
  // A customer on a cash camera with no zones: both cues (each rule's look decides).
  assert.deepEqual(runWith('s4', 8, gesture, { pocket: true }).map(c => c.kind), ['pocket', 'conceal']);
  // With the cash rule's zone around the hanging right hand (the register): from there to the waist, no reach needed.
  const till = [[0.39, 0.51], [0.43, 0.51], [0.43, 0.55], [0.39, 0.55]];
  const fromTill = runWith('s5', 8, s => s === 6 ? posed(HANG, WAIST) : posed(HANG, HANG), { pocket: true, tillZones: [till] });
  assert.deepEqual(fromTill.map(c => c.kind), ['pocket'], 'no reach: no conceal cue');
  assert.match(fromTill[0].text, /hand go from inside the cash rule's zone \(the register or the cash drawer\) to the waist or a pocket/);
  // Without the pocket cue wanted (no cash rule), a hand from the register to the body is nothing.
  assert.deepEqual(runWith('s6', 8, s => s === 6 ? posed(HANG, WAIST) : posed(HANG, HANG), { tillZones: [till] }), []);
});

// Someone at the left of the picture who runs right from second 7, 0.27 picture widths a second (about 1.6 of their
// body lengths: running). hands(s): their arms [left, right] at second s (HANG, HANG_R when not given).
const runner = (s, hands = () => []) => { const dx = s <= 6 ? -0.37 + Math.max(0, s - 3) * 0.02 : -0.31 + (s - 6) * 0.27; const [l, r] = hands(s); return [dx, walking(dx, l, r)]; };

test('grab and run: someone holding an item the tracker follows, or just after a hand to the body, moving fast: once', () => {
  forgetPeople('r1');
  const cues = [];
  for (let s = 0; s <= 9; s++) { const [dx, p] = runner(s, s => s === 2 ? [HANG, REACH] : []); cues.push(...follow('r1', [p], T0 + s * 1000, A, [], s >= 3 ? [bottle(dx)] : [])); }
  assert.deepEqual(cues.map(c => c.kind), ['run']);
  assert.match(cues[0].text, /person A moving fast \(1\.\d body lengths a second\), holding a bottle the item tracker follows in a hand/);
  // A hand to the waist, then running off: the conceal cue, then the run cue; once, though they run back.
  forgetPeople('r2');
  const back = [];
  for (let s = 0; s <= 12; s++) { const [, p] = s <= 9 ? runner(s, s => s === 5 ? [HANG, REACH] : s === 6 ? [HANG, WAIST] : []) : runner(18 - s); back.push(...follow('r2', [p], T0 + s * 1000, A)); }
  assert.deepEqual(back.map(c => c.kind), ['conceal', 'run']);
  assert.match(back[1].text, /moving fast .*after a hand went from reaching out to the waist or a pocket/);
  // Running with empty hands is no cue.
  forgetPeople('r3');
  assert.deepEqual(run('r3', 0, 9, s => [runner(s)[1]]), []);
});

// The hands the cash tracker goes by (server/track.js): each hand's palm, a third of the forearm past the wrist the
// pose model sees (the wrist itself without the elbow), cash within half the torso's length of it held there.
test("the hands the cash tracker goes by: each hand's palm while its wrist is seen, for 2 s after the picture", () => {
  forgetPeople('h1');
  follow('h1', [posed(HANG, REACH)], T0, A);
  const [left, right] = hands('h1', T0 + 500);
  assert.deepEqual([left.id, left.side, left.at, left.t], ['A', 0, [0.41, 0.558], T0], 'the left hand hangs: its palm below the wrist');
  assert.deepEqual([right.id, right.side, right.at], ['A', 1, [0.534, 0.39]], 'the right hand reaches out: its palm past the wrist');
  assert.ok(Math.abs(left.r - 0.034) < 0.001, `half the torso's length (${left.r})`);
  assert.deepEqual(hands('h1', T0 + 2500), [], 'not seen for 2 s: no hands');
  // A wrist the pose model hardly sees is no hand; without the elbow, the hand is the wrist.
  const kp = pose(HANG, REACH); kp[5][2] = 0.1; kp[4][2] = 0.1;
  follow('h1', [{ ...standing(), pose: { score: 0.9, kp } }], T0 + 3000, A);
  assert.deepEqual(hands('h1', T0 + 3000).map(h => [h.side, h.at]), [[1, [0.52, 0.39]]]);
  // Someone a look saw no one at is doubted: no hands.
  doubtPeople('h1', T0 + 3000, T0 + 3000);
  assert.deepEqual(hands('h1', T0 + 3000), []);
});
