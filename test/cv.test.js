// The server's picture work on OpenCV (server/cv.js): a picture prepared for a detection model (scaled into the top
// left of its square, blue-green-red planes, the rest padded; a part of it with black past the picture's edge; a warp),
// the cash path tracker's template matching (found where it moved, on a big mark too, nothing on a flat one), and what
// the camera health service reads of a picture (sharpness, light, color, outline). Run with: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadCv, Picture, GrayPicture, healthOf, EDGE_W, EDGE_H } from '../server/cv.js';

await loadCv();
const rgba = (w, h, at) => { const data = new Uint8Array(w * h * 4); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set([...at(x, y), 255], (y * w + x) * 4); return { width: w, height: h, data }; };
const using = (img, fn) => { const pic = new Picture(img); try { return fn(pic); } finally { pic.free(); } };

test('a picture for a detection model: scaled into the top left of its square, blue-green-red planes, the rest padded', () => {
  // 4 x 2 pixels: red on the left, blue on the right. Into an 8 x 8 square: twice the size, 4 rows, then padding.
  const img = rgba(4, 2, x => x < 2 ? [200, 0, 0] : [0, 0, 100]);
  using(img, pic => {
    const { data, scale } = pic.input({ size: 8, pad: 114, order: 'bgr' }), at = (plane, x, y) => data[plane * 64 + y * 8 + x];
    assert.equal(scale, 2);
    assert.deepEqual([at(0, 0, 0), at(1, 0, 0), at(2, 0, 0)], [0, 0, 200], 'a red pixel: blue, green, red');
    assert.deepEqual([at(0, 7, 3), at(2, 7, 3)], [100, 0], 'a blue one');
    assert.deepEqual([at(0, 0, 4), at(1, 7, 7), at(2, 3, 6)], [114, 114, 114], 'below the picture: the padding');
    assert.equal(pic.input({ size: 8 }).data[4 * 8], 0, 'no padding given: zeros');
    // Normalized as a model wants it ((byte x scale - mean) / std), in pixels rather than planes.
    const n = pic.input({ size: [4, 2], layout: 'pixels', scale: 1 / 255, mean: [0.5, 0.5, 0.5], std: [0.5, 0.5, 0.5] }).data;
    assert.deepEqual([...n.slice(0, 3)].map(v => Math.round(v * 100) / 100), [0.57, -1, -1]);
    // A part reaching past the picture: black there.
    const part = pic.input({ rect: [-2, 0, 4, 2], size: [4, 2], u8: true }).data;
    assert.deepEqual([[...part.slice(0, 3)], [...part.slice(6, 9)]], [[0, 0, 0], [200, 0, 0]]);
    // A warp: the picture moved one pixel left (x' = x - 1), its right edge repeated.
    const moved = pic.warp([1, 0, -1, 0, 1, 0], 4, 2);
    try { assert.deepEqual([...moved.rgba().data.slice(4, 8)], [0, 0, 100, 255]); } finally { moved.free(); }
  });
});

test('the cash path tracker\'s template: found where it moved; a big mark at a coarser scale; a flat one matches nothing', () => {
  const W = 120, H = 80;
  // A gray scene with a pattern block (random cells) at (x, y).
  let seed = 7; const r = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32, cells = Array.from({ length: 64 }, () => (r() < 0.5 ? 30 : 230));
  const scene = (bx, by, size = 16) => { const d = new Uint8Array(W * H).fill(128); for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) d[(by + y) * W + bx + x] = cells[Math.floor(y / (size / 8)) * 8 + Math.floor(x / (size / 8))]; return d; };
  let g = new GrayPicture(scene(40, 30), W, H);
  const tp = g.template(40, 30, 16, 16);
  g.free();
  g = new GrayPicture(scene(45, 23), W, H);
  try {
    const m = g.match(tp, 16);
    assert.deepEqual([m.x, m.y], [45, 23]); assert.ok(m.s > 0.99, `matched: ${m.s}`);
    tp.x = m.x; tp.y = m.y; g.blend(tp, 0.5);
    assert.equal(tp.t[0], cells[0], 'it took in the same look: unchanged');
    assert.deepEqual(g.match(tp, 2).s > 0.99, true, 'searched where it is now');
    // Out of reach: not found where it was.
    assert.ok(g.match({ ...tp, x: 10, y: 10 }, 4).s < 0.6);
  } finally { g.free(); }
  // A big mark (48 pixels) as a 24-pixel template on the picture at half its size.
  g = new GrayPicture(scene(20, 10, 48), W, H);
  const big = g.template(20, 10, 24, 24, 2);
  g.free();
  g = new GrayPicture(scene(30, 20, 48), W, H);
  try { const m = g.match(big, 20); assert.deepEqual([m.x, m.y], [30, 20]); assert.ok(m.s > 0.95, `big: ${m.s}`); } finally { g.free(); }
  // A flat template, and a window too small for it.
  g = new GrayPicture(new Uint8Array(W * H).fill(90), W, H);
  try {
    assert.equal(g.match(g.template(10, 10, 16, 16), 8).s, 0);
    assert.equal(g.match({ ...tp, tw: 200 }, 8).s, -1);
  } finally { g.free(); }
  // A decoded color picture is made gray and scaled to the working size.
  g = new GrayPicture(rgba(240, 160, () => [255, 255, 255]), W, H);
  try { assert.deepEqual([g.mat.cols, g.mat.rows, g.mat.data[0]], [W, H, 255]); } finally { g.free(); }
});

test('what the camera health service reads of a picture: sharp detail, light, color, and the outline', () => {
  // Fine stripes (sharp), the same stripes smeared (blurred), a gray picture with no color, and a red one.
  const stripes = rgba(384, 216, (x, y) => (Math.floor(x / 3) + Math.floor(y / 3)) % 2 ? [220, 220, 220] : [30, 30, 30]);
  const soft = rgba(384, 216, (x, y) => { const v = 125 + 40 * Math.sin(x / 20) * Math.sin(y / 20); return [v, v, v]; });
  const sharp = using(stripes, healthOf), blurred = using(soft, healthOf), red = using(rgba(384, 216, () => [200, 20, 20]), healthOf);
  assert.ok(sharp.sharp > blurred.sharp * 20, `sharp ${sharp.sharp}, blurred ${blurred.sharp}`);
  assert.ok(Math.abs(sharp.light - 125) <= 3, `light ${sharp.light}`);
  assert.equal(sharp.color, 0, 'gray: no color (a night picture)');
  assert.ok(red.color > 200, `red: ${red.color}`);
  assert.deepEqual([sharp.edges.length, sharp.near.length], [EDGE_W * EDGE_H, EDGE_W * EDGE_H]);
  const on = a => a.reduce((n, v) => n + v, 0);
  assert.ok(on(sharp.near) >= on(sharp.edges), 'near: the outline widened');
  assert.equal(on(red.edges), 0, 'one color: no outline');
});
