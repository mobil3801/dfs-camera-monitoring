// The server's one tracker (server/bytetrack.js, ByteTrack): a thing followed from picture to picture keeps its track
// through a faint finding and a missed picture, a person who falls is still the same person, two people who cross
// keep their own tracks, a thing found once is nothing, a lost track ends after its time, a track carried along with a hand is looked for there, and the cheapest one-to-one
// assignment (the Hungarian method) under a cost limit. Run with: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { ByteTrack, assign, iou } from '../server/bytetrack.js';

const T0 = 1_800_000_000_000, A = 16 / 9;
// As people.js follows people: sure from 0.25, faint from 0.1, boxes grown by 0.75 of their size, as squares.
const PEOPLE = { high: 0.25, low: 0.1, buffer: 0.75, square: true, step: 1000, lostMs: 5000, minHits: 2 };
const person = (x, y = 0.3, score = 0.8, w = 0.08, h = 0.3) => ({ label: 'person', score, box: [x, y, w, h] });
// The pictures from..to, a second apart: at(s) gives that picture's boxes; returns each picture's matched track ids.
function run(tracker, from, to, at) {
  const out = [];
  for (let s = from; s <= to; s++) out.push(tracker.update(at(s), T0 + s * 1000, A).matched.map(m => m.track.id));
  return out;
}

test('a walker keeps one track through a faint finding and a missed picture; one found once is nothing', () => {
  const tr = new ByteTrack(PEOPLE);
  const ids = run(tr, 0, 10, s => s === 6 ? [] : [person(0.1 + 0.03 * s, 0.3, s === 4 ? 0.15 : 0.8)]);
  assert.deepEqual(ids, [[], [1], [1], [1], [1], [1], [], [1], [1], [1], [1]], 'counted from its second finding; faint at 4, missed at 6');
  // Found in one picture only: ended at the next, never matched.
  const once = new ByteTrack(PEOPLE);
  assert.deepEqual(once.update([person(0.5)], T0, A).matched, []);
  const next = once.update([], T0 + 1000, A);
  assert.deepEqual([next.matched.length, next.ended.length, once.tracks.length], [0, 1, 0]);
  // A faint box alone never starts a track.
  const faint = new ByteTrack(PEOPLE);
  assert.deepEqual(run(faint, 0, 4, () => [person(0.5, 0.3, 0.15)]).flat(), []);
});

test('a person who falls is still the same track (matched as the square of the body\'s length)', () => {
  const tr = new ByteTrack(PEOPLE);
  const ids = run(tr, 0, 6, s => [s < 4 ? person(0.4, 0.3, 0.9, 0.1, 0.4) : person(0.3, 0.6, 0.9, 0.35, 0.1)]);
  assert.deepEqual(ids.slice(1), [[1], [1], [1], [1], [1], [1]]);
});

test('two people who cross keep their own tracks', () => {
  const tr = new ByteTrack(PEOPLE);
  const ids = [];
  for (let s = 0; s <= 10; s++) {
    const { matched } = tr.update([person(0.1 + 0.06 * s, 0.3), person(0.7 - 0.06 * s, 0.36)], T0 + s * 1000, A);
    ids.push(matched.map(m => [m.det.box[1], m.track.id]).sort((a, b) => a[0] - b[0]).map(x => x[1]));
  }
  for (const row of ids.slice(1)) assert.deepEqual(row, [1, 2], 'the one at y 0.3 is track 1 throughout');
});

test('a lost track ends once it has not been found for lostMs (or lostFrames pictures)', () => {
  const tr = new ByteTrack(PEOPLE);
  let ended = [];
  for (let s = 0; s <= 9; s++) { const r = tr.update(s <= 2 ? [person(0.5)] : [], T0 + s * 1000, A); if (r.ended.length) ended.push([s, r.ended[0].id]); }
  assert.deepEqual(ended, [[8, 1]], 'last found at 2 s: gone at 8 s, past 5 s');
  const frames = new ByteTrack({ ...PEOPLE, lostMs: Infinity, lostFrames: 3 });
  ended = [];
  for (let s = 0; s <= 9; s++) { const r = frames.update(s <= 2 ? [person(0.5)] : [], T0 + s * 1000, A); if (r.ended.length) ended.push(s); }
  assert.deepEqual(ended, [5], 'three pictures in a row without it');
  // No picture for longer than lostMs, then one on the same place: a new track, the old one ended first.
  const gap = new ByteTrack({ ...PEOPLE, minHits: 1 });
  gap.update([person(0.5)], T0, A);
  const r = gap.update([person(0.5)], T0 + 6000, A);
  assert.deepEqual([r.ended.map(x => x.id), r.started.map(x => x.track.id), r.matched.map(x => x.track.id)], [[1], [2], [2]]);
});

test('a track told where its thing is by now is looked for there; one told it is over is gone', () => {
  const tracker = new ByteTrack({ ...PEOPLE, buffer: 0, minHits: 1 }), can = x => ({ label: 'can', score: 0.6, box: [x, 0.5, 0.02, 0.04] });
  const [{ track }] = tracker.update([can(0.2)], T0, A).started;
  tracker.carry(track, [0.6, 0.5, 0.02, 0.04]);
  assert.deepEqual(tracker.update([can(0.6)], T0 + 1000, A).matched.map(m => m.track.id), [track.id], 'the hand took it across the picture');
  assert.notDeepEqual(tracker.update([can(0.2)], T0 + 2000, A).matched.map(m => m.track.id), [track.id], 'not told: too far for the same thing');
  tracker.drop(track);
  assert.equal(tracker.tracks.includes(track), false);
});

test('the assignment: the cheapest pairs over all of them, none over the limit', () => {
  // Greedy would take 0-0 (0.1) and leave 1-1 (0.9); together 0-1 and 1-0 cost less.
  assert.deepEqual(assign([[0.1, 0.2], [0.15, 0.9]], 1).sort(), [[0, 1], [1, 0]]);
  assert.deepEqual(assign([[0.1, 0.2], [0.15, 0.9]], 0.5).sort(), [[0, 1], [1, 0]]);
  assert.deepEqual(assign([[0.9]], 0.5), [], 'over the limit: no pair');
  assert.deepEqual(assign([[0.3, 0.1, 0.8]], 1), [[0, 1]], 'more columns than rows');
  assert.deepEqual(assign([[0.3], [0.1], [0.8]], 1), [[1, 0]], 'more rows than columns');
  assert.deepEqual(assign([], 1), []);
  assert.equal(iou([0, 0, 1, 1], [0.5, 0, 1, 1]), 1 / 3);
});
