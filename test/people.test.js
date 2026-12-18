// The person tracker (server/people.js): the people the detector finds frame after frame, followed as the same
// person; how long they are in view and stand still; the cues it gives the analyzer (a long stay, a fall, a scuffle);
// the measured times in the look's prompt; and doubt after a look that saw nobody. No model: the boxes are given.
import test from 'node:test';
import assert from 'node:assert/strict';
import { follow, arms, peopleText, peopleMarks, hasPeople, peopleStatus, forgetPeople, doubtPeople, dur, knownFace, inViewSince } from '../server/people.js';
import { inZone, where } from '../server/zones.js';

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
  assert.deepEqual(peopleStatus('c1', T0 + 90e3), { now: 1, longestSec: 90 });
  const text = peopleText('c1', [], T0 + 90e3);
  assert.match(text, /person A: in view 1 min 30 s, standing still for 1 min 30 s/);
  assert.match(text, /say nothing about what anyone does/, 'the prompt says the times are no evidence of acts');
  // What the live tiles draw: the person at their last place, for a few seconds after the detector last found them.
  assert.deepEqual(peopleMarks('c1', T0 + 92e3), [{ id: 'A', box: [0.4, 0.3, 0.06, 0.3], inSec: 90, stillSec: 90, lying: false, fast: false }]);
  assert.deepEqual(peopleMarks('c1', T0 + 94e3), [], 'not found for 4 s: no longer drawn');
  // Gone for longer than the tracker waits: no one in view, and the next person found is a new one.
  assert.equal(hasPeople('c1', T0 + 100e3), false);
  run('c1', 100, 101, () => [standing()]);
  assert.deepEqual(peopleStatus('c1', T0 + 101e3), { now: 1, longestSec: 1 }, 'a new track after the gap');
  assert.equal(peopleText('c1', [], T0 + 101e3), '', 'someone just come in is not named in the prompt');
});

test('two people walking apart keep their own letters; a short gap (hidden behind a shelf) keeps the track', () => {
  forgetPeople('c2');
  run('c2', 0, 40, s => s >= 20 && s < 24 ? [] : [standing(0.1 + s * 0.003), standing(0.8 - s * 0.003)]);
  const text = peopleText('c2', [], T0 + 40e3);
  assert.match(text, /person A: in view 40 s.*at the middle left/);
  assert.match(text, /person B: in view 40 s.*at the middle right/);
  assert.deepEqual(peopleStatus('c2', T0 + 40e3), { now: 2, longestSec: 40 });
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
