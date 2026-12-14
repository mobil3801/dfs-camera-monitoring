// The AI's motion gate (server/motion.js MotionGate), on made-up pictures: what counts as movement and what does
// not, that a movement is seen in the first frame it is in, and that the gate behaves the same at every frame rate
// (4 frames a second from a sub-stream, a keyframe a second, a snapshot every 5 s). Also the picture work the
// worker thread does (image-worker.js): a snapshot's frame and motion grid, and a frame with its zones outlined.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MotionGate, GW, GH, decode, encode, gridOf, fitFrame, fitFrameAsync } from '../server/motion.js';
import { drawZones } from '../server/zones.js';

const N = GW * GH, T0 = 1e9;
const random = seed => () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
// A scene: every cell its own brightness. A frame of it: with picture noise, and optionally the whole picture
// brighter (shift) or something in a part of it (box: [x, y, w, h] in cells, brighter by `by`).
const scene = rand => Uint8Array.from({ length: N }, () => 60 + Math.floor(rand() * 120));
const frame = (base, rand, { noise = 2, shift = 0, box = null, by = 60 } = {}) => base.map((v, i) => {
  const x = i % GW, y = (i - x) / GW, inside = box && x >= box[0] && x < box[0] + box[2] && y >= box[1] && y < box[1] + box[3];
  return Math.max(0, Math.min(255, v + shift + (inside ? by : 0) + Math.round((rand() - 0.5) * 2 * noise)));
});
// A gate that has watched the still scene for `seconds` at `fps`: { gate, t (the next frame's time), step }.
function watching(base, rand, fps, seconds = 10) {
  const gate = new MotionGate(), step = 1000 / fps;
  let t = T0;
  for (; t < T0 + seconds * 1000; t += step) gate.update(frame(base, rand), 1, t);
  return { gate, t, step };
}
const BOX = [20, 10, 6, 12]; // a person at mid distance: 72 cells, 3.1% of the picture

for (const fps of [4, 1, 0.2]) test(`at ${fps} frames a second: a still picture is not movement, a person stepping in is, at once`, () => {
  const rand = random(7), base = scene(rand), gate = new MotionGate(), step = 1000 / fps;
  let t = T0, worst = 0;
  for (let i = 0; i < 120; i++, t += step) worst = Math.max(worst, gate.update(frame(base, rand, { noise: 3 }), 1, t).score);
  assert.equal(worst, 0, 'picture noise alone never counts');
  // The whole picture a little brighter (auto exposure, a cloud): still nothing.
  assert.equal(gate.update(frame(base, rand, { shift: 14 }), 1, t).score, 0, 'a brightness change of the whole picture is not movement');
  t += step;
  const m = gate.update(frame(base, rand, { box: BOX }), 1, t);
  assert.ok(m.score > 2.5 && m.score < 3.6, `the first frame with the person in it: ${m.score.toFixed(2)}% of the picture moves`);
  assert.deepEqual(m.box.map(v => Math.round(v * 1000)), [BOX[0] / GW, BOX[1] / GH, BOX[2] / GW, BOX[3] / GH].map(v => Math.round(v * 1000)), 'and where');
  assert.equal(m.blank, false);
});

test('single cells that change are noise; a covered lens is no picture', () => {
  const rand = random(3), base = scene(rand), { gate, t, step } = watching(base, rand, 4);
  const dots = frame(base, rand); for (let i = 5; i < N; i += 97) dots[i] = Math.min(255, dots[i] + 70); // far apart
  assert.equal(gate.update(dots, 1, t).score, 0);
  const covered = gate.update(new Uint8Array(N).fill(18), 1, t + step);
  assert.deepEqual([covered.score, covered.blank], [0, true]);
  // …and it was not learned: the scene is still the background.
  assert.equal(gate.update(frame(base, rand), 1, t + 2 * step).score, 0);
});

test('the whole picture changing is one event, then the new picture is the background', () => {
  const rand = random(11), base = scene(rand), { gate, t, step } = watching(base, rand, 4);
  const other = scene(random(99));
  assert.ok(gate.update(frame(other, rand), 1, t).score > 40, 'lights on, or the camera moved');
  assert.equal(gate.update(frame(other, rand), 1, t + step).score, 0);
});

test('the gate learns by the second, not by the frame', () => {
  // A person steps in and stands still: for how many seconds they stay "movement".
  const secondsMoving = fps => {
    const rand = random(5), base = scene(rand), { gate, t: from, step } = watching(base, rand, fps);
    let t = from;
    for (; t < from + 60e3; t += step) if (gate.update(frame(base, rand, { box: BOX }), 1, t).score < 0.5) break;
    return (t - from) / 1000;
  };
  const fast = secondsMoving(4), slow = secondsMoving(1);
  assert.ok(slow >= 3 && slow <= 15, `at a frame a second: ${slow} s`);
  assert.ok(Math.abs(fast - slow) <= 1.5, `at 4 frames a second ${fast} s, at 1 a second ${slow} s`);
});

test('a snapshot for the AI: its frame and its motion grid from one decoding, in the worker thread too', async () => {
  // A 1600 x 900 picture: dark on the left, bright on the right.
  const w = 1600, h = 900, data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = (y * w + x) * 4, v = Math.round(x / w * 200) + (y % 50 < 25 ? 30 : 0); data[o] = data[o + 1] = data[o + 2] = v; data[o + 3] = 255; }
  const big = encode(data, w, h, 90);
  const here = fitFrame(big, 768), img = decode(here.jpeg);
  assert.deepEqual([img.width, img.height], [768, 432]);
  assert.equal(here.grid.length, N);
  const again = gridOf(img), off = here.grid.reduce((n, v, i) => n + Math.abs(v - again[i]), 0) / N;
  assert.ok(off < 3, `the grid is the picture's (${off.toFixed(2)} brightness steps from the scaled frame's own)`);
  assert.equal(fitFrame(here.jpeg, 768).jpeg, here.jpeg, 'a picture that already fits is passed on as it is');
  const there = await fitFrameAsync(big, 768);
  assert.ok(Buffer.isBuffer(there.jpeg) && there.jpeg.equals(here.jpeg), 'the worker thread makes the same frame');
  assert.deepEqual([...there.grid], [...here.grid], 'and the same grid');
  await assert.rejects(fitFrameAsync(Buffer.from([0xff, 0xd8, 1, 2, 3]), 768), 'a picture that cannot be read is an error');
  // The worker's other job still works beside it: a frame with a rule's zone outlined.
  const marked = await drawZones(here.jpeg, [{ zones: [[[0.1, 0.1], [0.6, 0.1], [0.6, 0.6]]], rgb: [255, 230, 0] }]);
  assert.ok(Buffer.isBuffer(marked) && !marked.equals(here.jpeg) && decode(marked).width === 768);
});
