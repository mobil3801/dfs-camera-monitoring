// The bank note close-up (server/closeup.js): where the cash area is cut (around the rule's zones on the camera,
// else around the people in view), how a bank note found in the close-up is put back on the frame, and what the
// prompt tells the model about the second picture. The cut itself is a plate-zoom style crop (stream.js grabOnce).
import test from 'node:test';
import assert from 'node:assert/strict';
import { cashArea, meets, centerIn, toFrame, closeUpText, BANKNOTES_KEY } from '../server/closeup.js';

const near = (a, b, what) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < 0.002, `${what}: ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`));

test('the cash area: around the zones (the registers), with a fifth of their size on each side', () => {
  // Two register zones, as on the live site's COUNTER-REG01: together x 0.026-0.474, y 0.423-0.803.
  const zones = [[[0.474, 0.768], [0.286, 0.803], [0.223, 0.423], [0.448, 0.439]], [[0.217, 0.721], [0.075, 0.768], [0.026, 0.495], [0.173, 0.449]]];
  const w = 0.448, h = 0.38; // their size: the area reaches past the left edge, so it starts at 0
  near(cashArea(zones, [[0.6, 0.1, 0.3, 0.8]]), [0, 0.423 - h * 0.2, 0.474 + w * 0.2, h * 1.4], 'zones (the people do not count)');
  // A small zone gets at least 5 % of the picture on each side; nothing reaches past the picture's edges.
  near(cashArea([[[0.9, 0.9], [0.95, 0.9], [0.95, 0.95]]]), [0.85, 0.85, 0.15, 0.15], 'a small zone in a corner');
});

test('the cash area without zones: around the people in view, never most of the picture, none without anyone', () => {
  near(cashArea([], [[0.4, 0.3, 0.1, 0.3], [0.55, 0.35, 0.1, 0.2]]), [0.375, 0.27, 0.3, 0.36], 'two people, a tenth more on each side');
  assert.equal(cashArea([], [[0.1, 0.1, 0.7, 0.8]]), null, 'someone filling most of the picture: the frame is as good');
  assert.equal(cashArea([], []), null, 'nobody and no zones');
  assert.equal(cashArea(), null);
});

test('a bank note in the close-up is put back on the frame where it is', () => {
  const region = [0.2, 0.4, 0.5, 0.4];
  near(toFrame([0.5, 0.5, 0.1, 0.1], region), [0.45, 0.6, 0.05, 0.04], 'the middle of the close-up');
  near(toFrame([0, 0, 1, 1], region), region, 'the whole close-up is its region');
  assert.ok(centerIn([0.44, 0.58, 0.02, 0.04], region) && !centerIn([0.05, 0.05, 0.1, 0.1], region), 'a mark inside it, one outside');
  assert.ok(meets([0.1, 0.1, 0.2, 0.4], region) && !meets([0.75, 0.1, 0.1, 0.1], region), 'a person reaching into it, one away from it');
});

test('the prompt says where the close-up comes from and asks for bank notes only', () => {
  const text = closeUpText([0.2, 0.4, 0.5, 0.4]);
  assert.match(text, /from x 0\.2, y 0\.4 to x 0\.7, y 0\.8/);
  assert.match(text, /US dollar bill/);
  assert.match(text, /receipts, lottery or scratch tickets/);
  assert.match(text, /leave those out of "objects"/);
  assert.match(BANKNOTES_KEY, /"banknotes": \[\{"box"/);
});
