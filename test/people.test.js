// The person tracker (server/people.js): the people the detector finds frame after frame, followed as the same
// person; how long they are in view and stand still; the cues it gives the analyzer (a long stay, a fall, a scuffle);
// the measured times in the look's prompt; and doubt after a look that saw nobody. No model: the boxes are given.
import test from 'node:test';
import assert from 'node:assert/strict';
import { follow, peopleText, peopleMarks, hasPeople, peopleStatus, forgetPeople, doubtPeople, dur } from '../server/people.js';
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
