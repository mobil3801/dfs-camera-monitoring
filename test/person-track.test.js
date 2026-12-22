// The person track review (server/person-track.js; analyzer.js trackSheet): which of the tracker's pictures of a
// person make their sheet, how each is cut around them, what the prompt says about it, and the sheet itself, cut by
// ffmpeg from pictures the server holds with a cut that moves from picture to picture (stream.js grabOnce: follow).
// Run with: npm test
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-person-track-test-'));
process.env.DATA_DIR = DATA;
const { TRACK, trackMoments, trackWindow, trackTile, trackText } = await import('../server/person-track.js');
const { grabOnce } = await import('../server/stream.js');
const { encode, decode } = await import('../server/motion.js');

// The server modules keep timers of their own: the test ends the process itself.
after(() => setTimeout(() => { fs.rmSync(DATA, { recursive: true, force: true }); process.exit(); }, 200));

const T0 = 1_800_000_000_000, box = [0.4, 0.2, 0.1, 0.5];
const path2 = (n, stepMs) => Array.from({ length: n }, (_, k) => ({ t: T0 + k * stepMs, box }));

test('the moments of a sheet: evenly over the person\'s time in view, the first and the last picture always among them', () => {
  assert.equal(trackMoments(path2(3, 1000)), null, 'three pictures are no track');
  assert.equal(trackMoments(path2(5, 500)), null, 'two seconds are no track');
  assert.deepEqual(trackMoments(path2(5, 1000)).map(m => m.t - T0), [0, 1000, 2000, 3000, 4000], 'fewer pictures than the sheet holds: all of them');
  const picked = trackMoments(path2(41, 500)).map(m => (m.t - T0) / 1000);
  assert.equal(picked.length, TRACK.frames);
  assert.equal(picked[0], 0); assert.equal(picked.at(-1), 20);
  assert.ok(picked.every((v, k) => !k || (v - picked[k - 1] >= 1.5 && v - picked[k - 1] <= 2)), `about 1.8 s apart: ${picked}`);
  // A gap in the pictures (the person behind a shelf): no picture twice, none out of order.
  const gap = [...path2(6, 500), ...path2(6, 500).map(m => ({ ...m, t: m.t + 15000 }))], g = trackMoments(gap).map(m => m.t);
  assert.equal(new Set(g).size, 12); assert.deepEqual(g, [...g].sort((a, b) => a - b));
});

test('the cut of each moment: one window for all, the person in its middle, kept inside the picture', () => {
  const w = trackWindow([[0.4, 0.2, 0.1, 0.5], [0.5, 0.2, 0.1, 0.5], [0.9, 0.5, 0.1, 0.5]]);
  assert.deepEqual(w.size, [0.13, 0.65], 'the person\'s box with room around it');
  assert.deepEqual(w.at[0], [0.385, 0.125]); assert.deepEqual(w.at[1], [0.485, 0.125]);
  assert.deepEqual(w.at[2], [0.87, 0.35], 'at the picture\'s edge the window stays inside it');
  // One picture whose box took in two people does not shrink the person in every moment.
  const odd = trackWindow([[0.4, 0.2, 0.1, 0.5], [0.4, 0.2, 0.1, 0.5], [0.3, 0.2, 0.4, 0.5]]);
  assert.equal(odd.size[0], 0.195, 'at most half again the usual size');
  assert.equal(trackWindow([[0.1, 0, 0.8, 1], [0.1, 0, 0.8, 1]]), null, 'someone who fills the picture gets no sheet');
  // How wide a moment is on the sheet: twice the window in the picture, 160 to 224 px, and 420 px high at most.
  assert.equal(trackTile({ size: [0.2, 0.5] }, [640, 360]), 224, '128 px wide in a 640 x 360 picture: twice that, at most 224');
  assert.equal(trackTile({ size: [0.15, 0.4] }, [640, 360]), 192);
  assert.equal(trackTile({ size: [0.122, 0.65] }, [640, 360]), 140, 'a tall, narrow window: no higher than 420 px');
  assert.equal(trackTile({ size: [0.08, 0.3] }, [1920, 1080]), 200, 'a sharper picture is not enlarged beyond what fits');
  assert.equal(trackTile({ size: [0.03, 0.12] }, [640, 360]), 0, 'under 24 px wide: no sheet');
});

test('what the prompt says about the track: a video of one person, the oldest moment first', () => {
  const text = trackText({ who: 'B', frames: 12, seconds: 19.6, left: false });
  assert.match(text, /^With the first picture comes a short video: the track of one person, person B,/);
  assert.match(text, /It is 12 moments of their last 20 seconds up to the first picture's moment, about 2 s apart, the oldest first, each held for one second of the video\./);
  assert.doesNotMatch(text, /left the view|the server has drawn|picture is the track|reading order/);
  const left = trackText({ who: 'B', frames: 6, seconds: 8, left: true, marked: true, items: true });
  assert.match(left, /^With the first picture comes a short video: .* and who has left the view since\./);
  assert.match(left, /person B is the one in the middle\), and a red box around merchandise/);
});

test('a sheet cut from the tracker\'s pictures: each moment where the person was in that very picture', async () => {
  // Six pictures 320 x 180, gray, with a red "person" 32 x 90 that walks from the left to the right.
  const W = 320, H = 180, PW = 32, PH = 90, xs = [0.1, 0.2, 0.3, 0.5, 0.7, 0.8];
  const jpegs = xs.map(x => {
    const d = new Uint8Array(W * H * 4).fill(128);
    for (let i = 3; i < d.length; i += 4) d[i] = 255;
    for (let y = 45; y < 45 + PH; y++) for (let px = Math.round(x * W); px < Math.round(x * W) + PW; px++) d.set([220, 30, 30, 255], (y * W + px) * 4);
    return encode(d, W, H, 92);
  });
  const win = trackWindow(xs.map(x => [x, 0.25, PW / W, PH / H]));
  const { jpeg } = await grabOnce({ type: 'jpegs', jpegs }, { width: 80, region: [0, 0, ...win.size], follow: win.at, strip: { frames: 6, seconds: 1, cols: 3 }, timeoutMs: 20000 });
  const img = decode(jpeg), tileW = 80, tileH = img.height / 2;
  assert.equal(img.width, 3 * tileW, 'three to a row, nothing between them');
  // The person is in the middle of every tile, wherever they stood in the picture.
  for (let k = 0; k < 6; k++) {
    const x = (k % 3) * tileW + tileW / 2, y = Math.floor(k / 3) * tileH + tileH / 2, o = (Math.round(y) * img.width + Math.round(x)) * 4;
    assert.ok(img.data[o] > 170 && img.data[o + 1] < 90, `moment ${k + 1}: red in the middle (${img.data[o]}, ${img.data[o + 1]}, ${img.data[o + 2]})`);
    const edge = (Math.round(y) * img.width + (k % 3) * tileW + 3) * 4;
    assert.ok(Math.abs(img.data[edge] - 128) < 30 && Math.abs(img.data[edge + 1] - 128) < 30, `moment ${k + 1}: the background at its edge`);
  }
});
