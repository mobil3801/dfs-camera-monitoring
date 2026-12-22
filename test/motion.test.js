// The AI's motion gate (server/motion.js MotionGate), on made-up pictures: what counts as movement and what does
// not, that a movement is seen in the first frame it is in, and that the gate behaves the same at every frame rate
// (4 frames a second from a sub-stream, a keyframe a second, a snapshot every 5 s). Also the picture work the
// worker thread does (image-worker.js): a snapshot's frame and motion grid, and a frame with its zones outlined. And
// the detection models' output (face-worker.js, detector-worker.js): overlapping detections reduced to the surest.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MotionGate, DamageCheck, GW, GH, decode, encode, gridOf, gridChange, fitFrame, fitFrameAsync, iou, nms } from '../server/motion.js';
import { drawZones, outlineZones, zoneText } from '../server/zones.js';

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

// A damaged picture: the decoder's gray (or a little off it) with some grain, and what moves (box) drawn on it.
const damaged = (rand, { gray = 130, box = BOX } = {}) => frame(new Uint8Array(N).fill(gray), rand, { noise: 4, box, by: -90 });
test('a picture decoded without its keyframe (gray but for what moves) is damaged; a person close by, a lamp or a gray scene is not', () => {
  const rand = random(5), base = scene(rand), check = new DamageCheck(), at = s => T0 + s * 1000;
  // A stream joined between two keyframes: damaged before any good picture came.
  assert.equal(check.damaged(damaged(rand), at(0)), true);
  assert.equal(check.damaged(frame(base, rand), at(1)), false);
  // Good pictures: someone who fills a third of it, the lights up and down.
  assert.equal(check.damaged(frame(base, rand, { box: [10, 0, 22, GH], by: 40 }), at(2)), false, 'someone close to the camera');
  for (const shift of [40, -40]) assert.equal(check.damaged(frame(base, rand, { shift }), at(3)), false, 'the light');
  assert.equal(check.damaged(frame(base, rand), at(4)), false);
  // Damaged: on the decoder's gray, on one a little lighter (it drifts), with a big thing moving, and one without a grid.
  for (const [i, p] of [damaged(rand), damaged(rand, { gray: 139 }), damaged(rand, { box: [5, 4, 22, 28] }), null].entries()) assert.equal(check.damaged(p, at(4.25 + i / 4)), true, `damaged picture ${i}`);
  assert.equal(check.during(at(4.1), at(4.2)), true, 'the video is damaged from the last good picture on');
  assert.equal(check.during(at(1), at(3)), false);
  assert.equal(check.damaged(frame(base, rand), at(6)), false, 'the next keyframe');
  assert.deepEqual([check.during(at(5), at(8)), check.during(at(6.1), at(8))], [true, false], 'until the next good one');
  // A picture that stays gray is what the camera shows ("No video"): told on after 20 s, until the scene is back.
  const told = []; for (let s = 7; s < 40; s++) told.push(check.damaged(damaged(rand, { box: null }), at(s)));
  assert.deepEqual([told.indexOf(false), told.lastIndexOf(true)], [20, 19]);
  assert.equal(check.damaged(frame(base, rand), at(41)), false);
  // A camera that looks at a gray wall.
  const wall = new DamageCheck(), plain = new Uint8Array(N).fill(128);
  for (let s = 0; s <= 20; s++) wall.damaged(frame(plain, rand), at(s));
  assert.deepEqual([21, 22, 23].map(s => wall.damaged(frame(plain, rand, { box: s === 22 ? BOX : null }), at(s))), [false, false, false]);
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

test('zones are numbered 1, 2, 3 only when numbering is on; the words of the rule say what they are', () => {
  const W = 800, H = 600, frame = encode(new Uint8Array(W * H * 4).fill(128), W, H, 90);
  const zones = [[[0.1, 0.2], [0.4, 0.2], [0.4, 0.5]], [[0.5, 0.6], [0.9, 0.6], [0.9, 0.9], [0.5, 0.9]]];
  // Zone 2's number: a box of the zone's color at its top corner (0.5, 0.6), the digit black inside it. s = 4 px a
  // glyph pixel, the box 20 x 28 px around the corner; "2": row 2 is "111", row 3 "100".
  const s = 4, x0 = Math.round(0.5 * W - 10), y0 = Math.round(0.6 * H - 14);
  const at = (img, c, r) => { const x = x0 + s + c * s + 2, y = y0 + s + r * s + 2; return [...img.data.slice((y * W + x) * 4, (y * W + x) * 4 + 3)]; };
  const on = decode(outlineZones(frame, [{ zones, rgb: [255, 230, 0], numbered: true }]));
  const box = at(on, 2, 3), digit = at(on, 1, 2);
  assert.ok(box[0] > 180 && box[1] > 160 && box[2] < 110, `the box is yellow (${box})`);
  assert.ok(digit.every(v => v < 90), `the digit is black (${digit})`);
  // The box's top left, away from the zone's outline: yellow with numbering, the gray picture without.
  const corner = img => [...img.data.slice(((y0 + 3) * W + x0 + 3) * 4, ((y0 + 3) * W + x0 + 3) * 4 + 3)];
  assert.ok(corner(on)[2] < 110, `numbered: the box is there (${corner(on)})`);
  const off = decode(outlineZones(frame, [{ zones, rgb: [255, 230, 0], numbered: false }]));
  assert.ok(corner(off).every(v => Math.abs(v - 128) < 14), `without numbering there is no box (${corner(off)})`);
  const text = zoneText({ name: 'yellow', zones, numbered: true });
  assert.match(text, /2 zones/); assert.match(text, /numbered 1, 2/); assert.match(text, /zone 1: \(0\.1, 0\.2\)/); assert.match(text, /zone 2: \(0\.5, 0\.6\)/);
  assert.match(text, /When the rule's words name or describe a zone \(by its number/);
  assert.match(text, /When the words say nothing about zones, judge this rule only by what is inside them/);
  assert.match(zoneText({ name: 'yellow', zones, numbered: false }, 'only'), /A person is inside where they stand: their feet, or the lower half of their body, in the zone; .* Never match this rule for a person outside/);
  const plain = zoneText({ name: 'cyan', zones: zones.slice(0, 1), numbered: false });
  assert.doesNotMatch(plain, /numbered|zone 1/); assert.match(plain, /a zone .*by what it is, such as "the register zone": with one zone that is this zone/);
  assert.equal(zoneText(null), '');
});

test('a zone is filled with a light tint of its color, like a mask; a mark on a motion strip sits on its own moment', () => {
  const W = 800, H = 600, frame = encode(new Uint8Array(W * H * 4).fill(128), W, H, 90);
  const px = (img, x, y) => [...img.data.slice((Math.round(y) * img.width + Math.round(x)) * 4, (Math.round(y) * img.width + Math.round(x)) * 4 + 3)];
  const img = decode(outlineZones(frame, [{ zones: [[[0.2, 0.2], [0.6, 0.2], [0.6, 0.7], [0.2, 0.7]]], rgb: [255, 230, 0] }]));
  const inside = px(img, 0.4 * W, 0.45 * H), outside = px(img, 0.8 * W, 0.45 * H);
  assert.ok(inside[0] > 145 && inside[1] > 140 && inside[2] < 112, `inside: yellowish, a light tint (${inside})`);
  assert.ok(inside[0] < 190, `the picture still shows through (${inside})`);
  assert.ok(outside.every(v => Math.abs(v - 128) < 12), `outside the zone: the picture as it was (${outside})`);
  // A strip of 3 x 2 moments with 4 px between them: a mark of the fifth moment (tile 4) is drawn inside that one.
  const SW = 620, SH = 244, strip = encode(new Uint8Array(SW * SH * 4).fill(128), SW, SH, 90);
  const out = decode(outlineZones(strip, [], [{ box: [0.25, 0.25, 0.5, 0.5], rgb: [255, 80, 80], text: 'A', tile: 4 }], { cols: 3, rows: 2, pad: 4 }));
  const tw = (SW - 8) / 3, th = (SH - 4) / 2, tx = tw + 4, ty = th + 4, red = c => c[0] > 180 && c[1] < 140 && c[2] < 150;
  assert.ok(red(px(out, tx + 0.5 * tw, ty + 0.25 * th)), `the box's top edge, in the second row's middle moment (${px(out, tx + 0.5 * tw, ty + 0.25 * th)})`);
  assert.ok(px(out, 0.5 * tw, 0.25 * th).every(v => Math.abs(v - 128) < 12), 'the first moment is untouched');
  assert.ok(px(out, 0.5 * SW, 0.5 * th).every(v => Math.abs(v - 128) < 12), 'no box across the whole strip');
});

test('overlapping detections: the surest stays; one of another class stays when classes do not compete', () => {
  const a = { x: 0, y: 0, w: 10, h: 10, score: 0.9, cls: 0 }, b = { x: 1, y: 1, w: 10, h: 10, score: 0.8, cls: 0 };
  const c = { ...b, score: 0.7, cls: 2 }, d = { x: 50, y: 50, w: 10, h: 10, score: 0.5, cls: 0 };
  assert.equal(iou(a, a), 1); assert.equal(iou(a, d), 0); assert.ok(Math.abs(iou(a, b) - 81 / 119) < 1e-9);
  assert.deepEqual(nms([b, d, a, c], 0.45), [a, d]);
  assert.deepEqual(nms([b, d, a, c], 0.45, (p, q) => p.cls === q.cls), [a, c, d]);
});

test("the server's own marks are drawn on the model's frame: a box in its color with its words on a plate", () => {
  const W = 800, H = 450, frame = encode(new Uint8Array(W * H * 4).fill(128), W, H, 90);
  assert.equal(outlineZones(frame, [], []), frame, 'nothing to draw: the frame itself');
  const img = decode(outlineZones(frame, [], [{ box: [0.5, 0.5, 0.1, 0.2], rgb: [60, 220, 110], text: 'HAND 3 CASH 90%' }]));
  const at = (x, y) => [...img.data.slice((Math.round(y) * W + Math.round(x)) * 4, (Math.round(y) * W + Math.round(x)) * 4 + 3)];
  const green = c => c[1] > 150 && c[0] < 130 && c[2] < 170, gray = c => c.every(v => Math.abs(v - 128) < 16);
  assert.ok(green(at(0.55 * W, 0.5 * H)), `the box's top edge is green (${at(0.55 * W, 0.5 * H)})`);
  assert.ok(green(at(0.5 * W, 0.6 * H)), `and its left edge (${at(0.5 * W, 0.6 * H)})`);
  assert.ok(gray(at(0.55 * W, 0.6 * H)), `the picture inside the box is untouched (${at(0.55 * W, 0.6 * H)})`);
  // The plate: over the box's top left corner, 2 px a dot at this width, 15 characters wide; green with black glyphs.
  const s = 2, y0 = 0.5 * H - 7 * s - 2 - 2, x0 = 0.5 * W - 2, row = (r, n = 15 * 4 * s) => Array.from({ length: n }, (_, i) => at(x0 + s + i, y0 + s + r * s + 1));
  assert.ok(green(at(x0 + 1, y0 + 1)), `the plate is green (${at(x0 + 1, y0 + 1)})`);
  assert.ok(row(2).some(c => c.every(v => v < 90)), 'with black letters on it');
  // "H": its middle row is full, the row above has a gap between its two strokes.
  const dark = c => c.every(v => v < 100), h = r => [0, 1, 2].map(c => dark(at(x0 + s + c * s + 1, y0 + s + r * s + 1)));
  assert.deepEqual([h(1), h(2)], [[true, false, true], [true, true, true]]);
});

test('two still pictures compared: what changed in the scene counts, the people left out do not', () => {
  const rand = random(7), base = scene(rand);
  const same = frame(base, rand), spill = frame(base, rand, { box: [30, 24, 6, 4] }), person = frame(base, rand, { box: [10, 8, 5, 14] });
  assert.equal(gridChange(base, same), 0, 'the same scene, with its picture noise');
  assert.ok(gridChange(base, spill) >= 0.9, `something new on the floor: ${gridChange(base, spill)}% of the picture`);
  assert.ok(gridChange(base, person) >= 2, 'a person standing there is a change too');
  assert.equal(gridChange(base, person, 1, [[10 / GW, 8 / GH, 5 / GW, 14 / GH]]), 0, '...but not once their box is left out');
  assert.ok(gridChange(base, frame(base, rand, { box: [30, 24, 6, 4] }), 1, [[10 / GW, 8 / GH, 5 / GW, 14 / GH]]) >= 0.9, 'what changed elsewhere still counts');
  assert.equal(gridChange(base, frame(base, rand, { shift: 8 })), 0, 'the whole picture a little brighter');
});
