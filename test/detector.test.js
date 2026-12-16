// The person check's detector (server/detector-worker.js objectsOf): YOLOX-S's raw output read into objects, as the
// worker thread does it after the model runs: the boxes of its three anchor grids, objectness times class score,
// one box per object and class, as fractions of the picture. The model itself is not loaded here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { objectsOf, LABELS } from '../server/detector-worker.js';

const ROW = 85, ANCHORS = 80 * 80 + 40 * 40 + 20 * 20;
// One anchor's prediction, as the model gives it: the box (centre and size in model pixels) relative to the anchor's
// grid cell (gx, gy) and stride, and its scores.
function put(out, i, [gx, gy, st], [cx, cy, w, h], objectness, cls, score) {
  const o = i * ROW;
  out.set([cx / st - gx, cy / st - gy, Math.log(w / st), Math.log(h / st), objectness], o);
  out[o + 5 + cls] = score;
}
const near = (a, b, what) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < 0.002, `${what}: ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`));

test('the model output is read into objects: the surest box of each object, as fractions of the picture', () => {
  assert.equal(LABELS.length, 80); assert.deepEqual([LABELS[0], LABELS[2], LABELS[7]], ['person', 'car', 'truck']);
  const out = new Float32Array(ANCHORS * ROW);
  put(out, 20 * 80 + 10, [10, 20, 8], [80, 160, 64, 128], 0.9, 0, 0.9);    // a person, sure (0.81)
  put(out, 20 * 80 + 11, [11, 20, 8], [82, 162, 64, 126], 0.8, 0, 0.9);    // the same person once more, less sure
  put(out, 6400 + 5 * 40 + 30, [30, 5, 16], [480, 80, 96, 64], 0.95, 2, 0.8); // a car on the second grid (0.76)
  put(out, 100, [20, 1, 8], [164, 12, 20, 20], 0.2, 0, 0.9);               // too unsure to count
  // The picture was 1280 x 720, at half its size in the model's square.
  const found = objectsOf(out, 0.5, 1280, 720, 0.25);
  assert.deepEqual(found.map(o => [o.label, o.score]), [['person', 0.81], ['car', 0.76]]);
  near(found[0].box, [96 / 1280, 192 / 720, 128 / 1280, 256 / 720], 'the person');
  near(found[1].box, [864 / 1280, 96 / 720, 192 / 1280, 128 / 720], 'the car');
  assert.deepEqual(objectsOf(new Float32Array(ANCHORS * ROW), 0.5, 1280, 720, 0.25), [], 'an empty output: nothing');
});
