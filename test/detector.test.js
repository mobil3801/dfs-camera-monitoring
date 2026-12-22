// The person check's detector (server/detector-worker.js objectsOf): YOLOX-S's raw output read into objects, as the
// worker thread does it after the model runs: the boxes of its three anchor grids, objectness times class score,
// one box per object and class, as fractions of the picture; and the zoomed pass on the part of the picture that
// moved (its region, the cut, and its objects back in the whole picture), and the hands pass's regions around the
// posed people's hands; and the cash watch's two models: the palm model's tiles and its answer read into hands, and
// the bank note model's picture vector compared with the lines of words; and the plate reader's two models: the plate
// finder's rows read into plates, the plate reader's answer into a plate's text, and a plate's cut stretched to the
// reader's input (by OpenCV: server/cv.js, as the worker cuts them). The models themselves are not loaded here.
import test from 'node:test';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { RULE_GUIDES } from '../server/rules-catalog.js';
import { objectsOf, LABELS, zoomRegion, crop, addZoomed, poseSquare, poseOf, handsWho, handsRegion, POSE_POINTS, palmTiles, personTiles, palmsOf, cashOf, heldOf, sceneOf, sceneCuts, cutAround, platesOf, plateText, plateRect } from '../server/detector-worker.js';
import { goodsOf, oneEach, notMoney, isGoods, ITEMS, CARRIERS } from '../server/goods.js';
import { loadCv, Picture } from '../server/cv.js';

await loadCv();
// The bytes of a cut of a decoded picture as a model with a w x h input of red-green-blue pixels takes it.
const cutOf = (img, rect, w, h) => { const pic = new Picture(img); try { return pic.input({ rect, size: [w, h], u8: true }).data; } finally { pic.free(); } };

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

test('the zoomed pass: the part that moved, enlarged, and what it finds put back in the whole picture', () => {
  // A small movement far down an aisle: grown by half its size on each side, at least 30% of the picture each way.
  assert.deepEqual(zoomRegion([0.5, 0.4, 0.04, 0.1]), [0.37, 0.3, 0.3, 0.3]);
  // Near the edge it is kept inside the picture; a large movement, or none, gets no zoomed pass.
  assert.deepEqual(zoomRegion([0.95, 0.9, 0.05, 0.1]), [0.7, 0.7, 0.3, 0.3]);
  assert.equal(zoomRegion([0.2, 0.2, 0.4, 0.4]), null);
  assert.equal(zoomRegion(null), null);
  // The cut: whole pixels of a 10 x 4 picture whose pixel at (x, y) holds x + 10 y.
  const img = { width: 10, height: 4, data: new Uint8Array(160).map((_, i) => i % 4 ? 0 : i / 4) };
  const part = crop(img.width, img.height, [0.2, 0.25, 0.3, 0.5]);
  assert.deepEqual(part, { rect: [2, 1, 3, 2], width: 3, height: 2, region: [0.2, 0.25, 0.3, 0.5] });
  const px = cutOf(img, part.rect, 3, 2);
  assert.deepEqual([px[0], px[3], px[9]], [12, 13, 22], 'the pixels of the region, row by row');
  // A person found in the region (its boxes are fractions of the region) is put back in the whole picture; one the
  // whole picture already has is not added twice.
  const whole = [{ label: 'car', score: 0.9, box: [0.1, 0.1, 0.2, 0.2] }];
  const found = addZoomed(whole, [{ label: 'person', score: 0.6, box: [0.5, 0.25, 0.1, 0.5] }, { label: 'car', score: 0.5, box: [-0.75, -0.25, 0.5, 0.5] }], [0.4, 0.2, 0.4, 0.4]);
  assert.equal(found.length, 2);
  assert.deepEqual(found[1], { label: 'person', score: 0.6, box: [0.6, 0.3, 0.04, 0.2], zoomed: true });
});

test('the pose model\'s cut and answer: a square around the person, its points put back on the whole picture', () => {
  // A standing person 46 x 130 px in a 768 x 432 picture: a square of their height and a quarter, around their middle.
  const sq = poseSquare([0.4, 0.3, 0.06, 0.3], 768, 432);
  assert.deepEqual(sq, { x: 249, y: 113, side: 162 });
  assert.equal(poseSquare([0, 0, 0.1, 0.5], 768, 432).x < 0, true, 'a person at the edge: the square reaches past it (black there)');
  // The model's 39 points x [x, y, z, visibility, presence] in its 256 x 256 input; the left shoulder (11) at (128, 64).
  const lm = new Float32Array(195); lm[11 * 5] = 128; lm[11 * 5 + 1] = 64; lm[11 * 5 + 3] = 2;
  const pose = poseOf(lm, 0.9, sq, 768, 432);
  assert.equal(pose.score, 0.9);
  assert.equal(pose.kp.length, Object.keys(POSE_POINTS).length);
  assert.deepEqual(pose.kp[1], [0.43, 0.355, 0.88], 'the left shoulder, as fractions of the picture, with its visibility');
  assert.equal(pose.kp[0][2], 0.5, 'a point the model gives no visibility to: a half');
  assert.equal(poseOf(lm, 0.4, sq, 768, 432), null, 'not sure it saw a person: no pose');
});

test('the hands pass: whose hands are looked at, and the square around them that is enlarged', () => {
  // A person 130 px tall in a 768 x 432 picture, both wrists seen at the hips: 256 px around them (640 / 2.5).
  const kp = Object.keys(POSE_POINTS).map(() => [0.43, 0.45, 0.9]);
  kp[5] = [0.41, 0.53, 0.9]; kp[6] = [0.45, 0.53, 0.9]; // the wrists (POSE_POINTS' order)
  const box = [0.4, 0.3, 0.06, 0.3], person = (box, k = kp) => ({ label: 'person', score: 0.8, box, ...(k && { pose: { score: 0.9, kp: k } }) });
  near(handsRegion(person(box), 768, 432), [0.263, 0.234, 0.333, 0.593], 'around the wrists, with the place around them');
  const hidden = kp.map((p, i) => i === 5 || i === 6 ? [p[0], p[1], 0.1] : p);
  near(handsRegion(person(box, hidden), 768, 432), [0.263, 0.154, 0.333, 0.593], 'no wrist seen: around the person');
  near(handsRegion({ ...person(box, null), hands: [{ score: 0.6, box: [0.6, 0.5, 0.02, 0.04] }] }, 768, 432), [0.443, 0.224, 0.333, 0.593], 'the palm model\'s hand counts as one');
  assert.equal(handsRegion(person(box, hidden), 768, 432, { anyone: false }), null, 'without the goods detector only at hands');
  // Near the camera, arms spread: most of the picture; enlarged too little for the person check's model, not for the goods detector.
  const wide = person([0.1, 0, 0.8, 1], kp.map((p, i) => i === 5 ? [0.2, 0.6, 0.9] : i === 6 ? [0.8, 0.6, 0.9] : p));
  near(handsRegion(wide, 768, 432), [0.219, 0, 0.563, 1]);
  assert.equal(handsRegion(wide, 768, 432, { gain: 1.6 }), null);
  // Four people: those whose turn it is first (as they were a moment ago), then the tallest; never staff nor a faint finding.
  const four = [person([0.1, 0.3, 0.05, 0.2]), person(box), person([0.7, 0.3, 0.05, 0.25]), person([0.85, 0.3, 0.05, 0.5]), { ...person([0.5, 0.2, 0.05, 0.6]), faint: true }], x = os => os.map(o => o.box[0]);
  assert.deepEqual(x(handsWho(four)), [0.85, 0.4]);
  assert.deepEqual(x(handsWho(four, { first: [[0.11, 0.3, 0.05, 0.2]], skip: [[0.85, 0.3, 0.05, 0.5]] })), [0.1, 0.4]);
  assert.deepEqual(handsWho([{ label: 'bottle', score: 0.5, box }], null), []);
  // The palm model's tile on a person near the camera: the cash watch's tiles cover them already, the hands pass has no other.
  assert.equal(personTiles([[0.1, 0, 0.8, 1]], 768, 432).length, 0); assert.equal(personTiles([[0.1, 0, 0.8, 1]], 768, 432, true).length, 1);
});

test('the goods detector: its answers read into goods, bags and baskets, one per thing', () => {
  // Objects365 has 365 classes and the model one more, 0: no class. Its numbers are before a sigmoid.
  const N = 366, z = p => Math.log(p / (1 - p)), answer = rows => { const l = new Float32Array(rows.length * N).fill(-9); rows.forEach((r, i) => Object.entries(r.is).forEach(([c, p]) => { l[i * N + +c] = z(p); })); return l; };
  const rows = [
    { is: { 9: 0.6 }, at: [0.5, 0.5, 0.1, 0.2] },      // a bottle
    { is: { 65: 0.4 }, at: [0.505, 0.5, 0.1, 0.2] },   // the same thing, called a can
    { is: { 14: 0.5 }, at: [0.5, 0.55, 0.3, 0.4] },    // a handbag behind it
    { is: { 53: 0.3 }, at: [0.5, 0.55, 0.3, 0.4] },    // the same bag, called a basket
    { is: { 304: 0.15 }, at: [0.9, 0.1, 0.1, 0.1] },   // chips, faint
    { is: { 1: 0.9 }, at: [0.2, 0.5, 0.2, 0.8] },      // a person
    { is: { 1: 0.8, 65: 0.3 }, at: [0.2, 0.2, 0.1, 0.1] } // a head it might call a can
  ];
  const l = answer(rows), b = Float32Array.from(rows.flatMap(r => r.at));
  assert.deepEqual(goodsOf(l, b, N, 0.2).map(o => [o.label, o.score]), [['bottle', 0.6], ['handbag', 0.5]], 'a bag is no rival of the item in front of it, a basket is of the bag');
  near(goodsOf(l, b, N, 0.2)[0].box, [0.45, 0.4, 0.1, 0.2]);
  assert.deepEqual(goodsOf(l, b, N, 0.2, 0.1).filter(o => o.faint).map(o => o.label), ['chips'], 'the faint only on request, and marked');
  assert.deepEqual([isGoods('chips'), isGoods('basket'), isGoods('person'), isGoods('headphones')], [true, true, false, false]);
  assert.deepEqual([CARRIERS.has('basket'), ITEMS.has('basket'), ITEMS.has('can')], [true, false, true]);
  assert.equal(oneEach([{ label: 'can', score: 0.3, box: [0.1, 0.1, 0.1, 0.1] }, { label: 'can', score: 0.4, box: [0.3, 0.1, 0.1, 0.1] }]).length, 2, 'two cans are two');
  // What the cash watch knows as money, a card or a slip of paper is no merchandise.
  const goods = [{ label: 'package', box: [0.4, 0.4, 0.02, 0.04] }, { label: 'can', box: [0.7, 0.4, 0.02, 0.04] }, { label: 'handbag', box: [0.4, 0.4, 0.02, 0.04] }], hand = o => ({ hand: true, box: [0.39, 0.39, 0.04, 0.06], ...o }), left = h => notMoney(goods, h).map(g => g.label);
  assert.deepEqual(left([hand({ holds: 'receipt' })]), ['can', 'handbag']); assert.deepEqual(left([hand({ hot: true })]), ['can', 'handbag']);
  assert.deepEqual(left([hand({ holds: 'cigarettes' })]), ['package', 'can', 'handbag']); assert.deepEqual(left([]), ['package', 'can', 'handbag']);
});

test('the cash watch: the palm model looks at square tiles, and its answer is read into hands on the picture', () => {
  // A 16:9 picture: two squares of its height, the second flush with its right edge; a square picture: itself.
  assert.deepEqual(palmTiles(1280, 720), [{ x: 0, y: 0, side: 720 }, { x: 560, y: 0, side: 720 }]);
  assert.deepEqual(palmTiles(640, 640), [{ x: 0, y: 0, side: 640 }]);
  assert.deepEqual(palmTiles(720, 1280), [{ x: 0, y: 0, side: 720 }, { x: 0, y: 560, side: 720 }]);
  // A square around a small person far from the camera (their box and 15 %), kept inside the picture; none around
  // someone whose square would be no smaller than the picture's own tiles; the two largest people only.
  assert.deepEqual(personTiles([[0.6, 0.47, 0.24, 0.35]], 768, 432), [{ x: 447, y: 173, side: 212 }]);
  assert.deepEqual(personTiles([[0.95, 0.9, 0.05, 0.1]], 768, 432), [{ x: 672, y: 336, side: 96 }], 'at least 96 px, inside the picture');
  assert.deepEqual(personTiles([[0.2, 0.1, 0.4, 0.8]], 768, 432), [], 'a large person: nothing gained');
  assert.equal(personTiles([[0.1, 0.1, 0.1, 0.2], [0.3, 0.1, 0.12, 0.2], [0.6, 0.1, 0.05, 0.1]], 768, 432).length, 2);
  assert.deepEqual(personTiles(undefined, 768, 432), []);
  // The model's anchors: 24 x 24 cells with 2 each, then 12 x 12 with 6. One hand at the first grid's cell (5, 10),
  // 12 pixels right of its middle, 40 x 48 model pixels; one on the second grid's cell (3, 2); one too unsure.
  const N = 24 * 24 * 2 + 12 * 12 * 6, boxes = new Float32Array(N * 18), scores = new Float32Array(N).fill(-8);
  const a = (10 * 24 + 5) * 2, b = 24 * 24 * 2 + (2 * 12 + 3) * 6 + 4;
  boxes.set([12, 0, 40, 48], a * 18); scores[a] = 2;
  boxes.set([0, -8, 32, 32], b * 18); scores[b] = 0.5;
  boxes.set([0, 0, 30, 30], 7 * 18); scores[7] = -1;
  const found = palmsOf(boxes, scores, { x: 560, y: 0, side: 720 }, 0.5), k = 720 / 192;
  assert.equal(found.length, 2);
  near([found[0].score, found[1].score], [0.881, 0.622], 'the scores');
  near([found[0].x, found[0].y, found[0].w, found[0].h].map(v => v / 1000), [560 + (5.5 * 8 + 12 - 20) * k, (10.5 * 8 - 24) * k, 40 * k, 48 * k].map(v => v / 1000), 'the first hand');
  near([found[1].x, found[1].y].map(v => v / 1000), [560 + (3.5 * 16 - 16) * k, (2.5 * 16 - 8 - 16) * k].map(v => v / 1000), 'the second hand');
});

test('the cash watch: how much a cut looks like bank notes is the share of the cash lines among all the words', () => {
  const words = [{ cash: true, e: [1, 0, 0] }, { cash: true, e: [0.8, 0.6, 0] }, { e: [0, 1, 0] }, { e: [0, 0, 1] }];
  assert.equal(cashOf([3, 0, 0], words), 1);          // along a cash line (the vector's length does not matter)
  assert.equal(cashOf([0, 0, 2], words), 0);          // along another thing's line
  assert.equal(cashOf([0, 0, 0], words), 0.5);        // nothing to go by: two of the four lines are cash
  // A line that only names a thing (extra) is no part of that score; the thing a cut is most like is named when the
  // lines of that name carry at least half.
  const named = [{ cash: true, name: 'cash', e: [1, 0, 0] }, { name: 'phone', e: [0, 1, 0] }, { name: 'lottery ticket', e: [0, 0, 1] }, { name: 'scratch card', extra: true, e: [0, 0.6, 0.8] }];
  assert.equal(cashOf([0, 0, 0], named), 0.33, 'three lines score, not four');
  assert.equal(heldOf([0, 5, 0], named), 'phone');
  assert.equal(heldOf([4, 0, 0], named), 'cash');
  assert.equal(heldOf([0, 0, 0], named), '', 'nothing to go by: no name');
  assert.equal(heldOf([0, 5, 0], words), '', 'lines without names name nothing');
  const mid = cashOf([0.4875, 1, 0], words);         // a little nearer another thing's line than a cash line
  assert.ok(mid > 0.2 && mid < 0.4, `between the two: ${mid}`);
  // The cut of a hand: a square around its middle, black where it reaches past the picture.
  const img = { width: 8, height: 6, data: new Uint8ClampedArray(8 * 6 * 4).fill(200) };
  const rect = cutAround(1, 1, 8);
  assert.deepEqual(rect, [-3, -3, 8, 8]);
  const px = cutOf(img, rect, 8, 8);
  assert.deepEqual([px[0], px[(3 * 8 + 3) * 3], px[(7 * 8 + 7) * 3]], [0, 200, 200]);
});

test('the scene pictures: the parts looked at, how much a part looks like a scene, and the words they are compared with', () => {
  // The whole picture and its quarters; or a cut around each of the three largest people, with room for what they hold.
  assert.deepEqual(sceneCuts('tiles'), [[0, 0, 1, 1], [0, 0, 0.5, 0.5], [0.5, 0, 0.5, 0.5], [0, 0.5, 0.5, 0.5], [0.5, 0.5, 0.5, 0.5]]);
  const cuts = sceneCuts('people', [[0.1, 0.1, 0.05, 0.1], [0.4, 0.2, 0.2, 0.6], [0.7, 0.3, 0.1, 0.3], [0.9, 0.5, 0.1, 0.5]]);
  assert.equal(cuts.length, 3, 'the three largest');
  assert.deepEqual(cuts[0].map(v => Math.round(v * 100) / 100), [0.36, 0.08, 0.28, 0.84], 'the largest first, a fifth of its size around it');
  assert.ok(cuts.every(([x, y, w, h]) => x >= 0 && y >= 0 && x + w <= 1.0001 && y + h <= 1.0001), 'inside the picture');
  assert.deepEqual(sceneCuts('people', []), []);
  // The share of the scene's own lines, and the one it looks most like.
  const words = [{ hit: true, text: 'flames', e: [1, 0, 0] }, { hit: true, text: 'smoke', e: [0, 1, 0] }, { text: 'a lamp', e: [0, 0, 1] }];
  assert.deepEqual(sceneOf([0, 2, 0], words), { score: 1, like: 'smoke' });
  assert.deepEqual(sceneOf([0, 0, 5], words), { score: 0, like: 'flames' });
  // The words the server ships (scripts/clip-words.mjs): every scene the catalog names is there, with unit vectors.
  const file = JSON.parse(fs.readFileSync(new URL('../server/scene-words.json', import.meta.url), 'utf8'));
  for (const g of Object.values(RULE_GUIDES)) if (g.scene) {
    const s = file.scenes[g.scene];
    assert.ok(s && ['tiles', 'people'].includes(s.cuts), `the scene "${g.scene}" has its words`);
    assert.ok(s.words.some(w => w.hit) && s.words.some(w => !w.hit), 'lines that are the scene, and look-alikes');
    for (const w of s.words) { assert.equal(w.e.length, file.size); assert.ok(Math.abs(Math.hypot(...w.e) - 1) < 0.01, `"${w.text}" is a unit vector`); }
  }
});

test('the plate reader: the plate finder\'s plates, the plate reader\'s text, and a plate cut stretched to its input', () => {
  // The plate finder's rows ([batch, x1, y1, x2, y2, class, score], in its input's pixels) for a picture at half its
  // size in the input: two plates, the surest first, and one too unsure (FastALPR keeps them from 0.4).
  const rows = [0, 100, 200, 180, 230, 0, 0.6, 0, 300, 100, 400, 140, 0, 0.9, 0, 10, 10, 50, 30, 0, 0.2];
  assert.deepEqual(platesOf(rows, 3, 0.5).map(p => [p.x, p.y, p.w, p.h, p.score]), [[600, 200, 200, 80, 0.9], [200, 400, 160, 60, 0.6]]);
  assert.deepEqual(platesOf([], 0, 0.5), [], 'no row: no plate');
  // The plate reader's answer: for each of its 10 places, how likely each character is. The pads at the end are left
  // out of the text, one inside it stays (no plate: analyzer.js readPlates leaves it out); the confidence is the mean
  // over all 10 places, as FastALPR gives it.
  const A = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_', place = (c, p) => { const v = new Array(A.length).fill((1 - p) / (A.length - 1)); v[A.indexOf(c)] = p; return v; };
  const answer = (text, sure) => [...text.padEnd(10, '_')].flatMap((c, i) => place(c, sure[i] ?? 1));
  const read = plateText(answer('AB12', [0.9, 0.8, 0.9, 0.6]));
  assert.deepEqual([read.text, read.chars, read.conf], ['AB12', [0.9, 0.8, 0.9, 0.6], 0.92]);
  assert.equal(plateText(answer('A_1', [])).text, 'A_1', 'a pad inside the text stays');
  assert.equal(plateText(answer('', [])).text, '', 'all pads: no text');
  // A 4 x 2 picture, red on its left half and blue on its right, stretched to the reader's 128 x 64 input: red,
  // green and blue of each pixel in turn. A box that runs off the picture is cut at its edges.
  const img = { width: 4, height: 2, data: new Uint8Array(4 * 2 * 4) };
  for (let i = 0; i < 8; i++) img.data.set(i % 4 < 2 ? [255, 0, 0, 255] : [0, 0, 255, 255], i * 4);
  const t = cutOf(img, plateRect({ x: 0, y: 0, w: 4, h: 2 }, 4, 2), 128, 64);
  assert.equal(t.length, 128 * 64 * 3);
  assert.deepEqual([[...t.slice(0, 3)], [...t.slice(-3)]], [[255, 0, 0], [0, 0, 255]], 'the left edge red, the right edge blue');
  assert.deepEqual(plateRect({ x: -5, y: -3, w: 100, h: 50 }, 4, 2), [0, 0, 4, 2], 'a box past the picture: the picture');
});
