// The bank note close-up (server/closeup.js): where the cash area is cut (around the rule's zones on the camera and
// the people at them, else around the people in view), how a bank note found in the close-up is put back on the frame, and what the
// prompt tells the model about the second picture. The cut itself is a plate-zoom style crop (stream.js grabOnce).
// Also which labels of the model's objects are cash marks (rules-catalog.js, the cash rule's track.match), and how
// the model's boxes are read: [x, y, w, h], or two corners as some models give them (public/js/boxes.js normBox).
import test from 'node:test';
import assert from 'node:assert/strict';
import { cashArea, meets, toFrame, closeUpText, videoText, videoSpec, HELD_KEY, HELD_TEXT, TAKEN_KEY, TAKEN_TEXT, BANKNOTES_KEY } from '../server/closeup.js';
import { centerIn, normBox, cornerBoxes } from '../public/js/boxes.js';
import { RULE_GUIDES } from '../server/rules-catalog.js';

const near = (a, b, what) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < 0.002, `${what}: ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`));

test('the cash area: around the zones (the registers), with a fifth of their size on each side', () => {
  // Two register zones, as on the live site's COUNTER-REG01: together x 0.026-0.474, y 0.423-0.803.
  const zones = [[[0.474, 0.768], [0.286, 0.803], [0.223, 0.423], [0.448, 0.439]], [[0.217, 0.721], [0.075, 0.768], [0.026, 0.495], [0.173, 0.449]]];
  const w = 0.448, h = 0.38; // their size: the area reaches past the left edge, so it starts at 0
  near(cashArea(zones, [[0.6, 0.1, 0.3, 0.8]]), [0, 0.423 - h * 0.2, 0.474 + w * 0.2, h * 1.4], 'zones (a person away from them does not count)');
  // A small zone gets at least 5 % of the picture on each side; nothing reaches past the picture's edges.
  near(cashArea([[[0.9, 0.9], [0.95, 0.9], [0.95, 0.95]]]), [0.85, 0.85, 0.15, 0.15], 'a small zone in a corner');
});

test('the cash area takes in the people at the registers: their hands hold the cash, often outside the zones', () => {
  // The live site's COUNTER-GAS&REG: the zones cover the register machines (x 0.647-0.867, y 0.096-0.548), the
  // cashier stands in front of them and hands the change over below them.
  const zones = [[[0.725, 0.358], [0.647, 0.189], [0.734, 0.096], [0.803, 0.255]], [[0.723, 0.394], [0.801, 0.296], [0.867, 0.466], [0.763, 0.548]]];
  const alone = cashArea(zones), cashier = [0.62, 0.45, 0.2, 0.5];
  near(alone, [0.597, 0.006, 0.32, 0.633], 'the zones alone');
  near(cashArea(zones, [cashier]), [0.597, 0.006, 0.32, 0.994], 'with the cashier: down to the bottom of the picture');
  near(cashArea(zones, [cashier, [0.05, 0.1, 0.1, 0.3]]), [0.597, 0.006, 0.32, 0.994], 'a customer far from the registers is left out');
  near(cashArea(zones, [[0, 0, 0.9, 0.9]]), alone, 'someone filling most of the picture: the zones alone');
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

test('a cash mark is money: the labels models give bank notes are, a cash register, drawer or box is not', () => {
  const { match } = RULE_GUIDES.cash.track;
  for (const label of ['cash', 'money', 'bill', 'dollar bills', 'banknote', 'stack of cash', 'cash in hand', 'us currency']) assert.ok(match.test(label), label);
  for (const label of ['cash register', 'cash drawer', 'cash-box', 'money tray', 'cash counter', 'register', 'receipt', 'lottery ticket']) assert.ok(!match.test(label), label);
});

test('with the look\'s video a theft rule says, before its verdict, whether the item is still in a hand afterwards', () => {
  assert.match(HELD_KEY, /"inHandAfter": true\|false/);
  assert.match(HELD_TEXT, /"inHandAfter", before "matched"/);
  assert.match(HELD_TEXT, /still seen in a person's hand, outside any bag, pocket or clothing, in the video's last seconds, after the first picture's moment; false when/);
});

test('the prompt says what the look\'s video is: slowed, how its seconds map to real time, where the picture\'s moment is in it, and that boxes stay in the first picture', () => {
  const CLIP = { frames: 15, seconds: 5, at: 10 }, text = videoText([0.2, 0.4, 0.5, 0.4], CLIP, true);
  assert.match(text, /^With the first picture comes a short video of this camera in slow motion: 15 moments, 0\.3 s apart, each held for one second of the video/);
  assert.match(text, /Its first 10 seconds are the 3\.3 s before the first picture's moment, the second after those is that moment, and its last 4 seconds are the 1\.3 s after it/);
  assert.match(text, /from x 0\.2, y 0\.4 to x 0\.7, y 0\.8/, 'the same words for the part as the close-up');
  assert.match(text, /what its moments show is evidence like the first picture's/);
  assert.match(text, /pocket, a waistband/);
  assert.match(text, /only when the video's last seconds show it inside or gone/, 'how it ended decides, not where the hand went');
  assert.match(text, /while it still holds the item hid nothing/); assert.match(text, /Every box you give is in the first picture/);
  // A look with no rule about hands: the whole picture, and no words about hiding an item.
  const scene = videoText(null, CLIP);
  assert.match(scene, /the whole picture/); assert.match(scene, /Every box you give is in the first picture/);
  assert.doesNotMatch(scene, /pocket|hid nothing|damaged/);
  // Moments the camera's video was damaged at show the nearest good one again: the prompt says which seconds.
  assert.match(videoText(null, CLIP, false, [3, 4, 5]), /The camera's video was damaged at 3 of its moments \(seconds 4, 5, 6 of the video\): each of those shows the nearest good moment again, and what happened in them is not known\. Its timing is approximate\./);
  assert.match(videoText(null, CLIP, true, [14]), /damaged at 1 of its moments \(second 15 of the video\)/);
  assert.doesNotMatch(text, /where the video of the last look/);
});

test('a look\'s video begins where the camera\'s last look\'s video ended, so no second between two looks goes unshown', () => {
  const CLIP = { frames: 15, seconds: 5, cols: 5, beforeMs: 10 * 5000 / 15, width: 0.6, at: 10, backMs: 15e3 }, t = 1e6;
  const stepOf = s => s.seconds * 1000 / s.frames, first = s => t - s.beforeMs, near = (a, b, why) => assert.ok(Math.abs(a - b) < 1, `${why}: ${a} for ${b}`);
  // No look lately and nothing going on, or one whose video reaches the usual 3.3 s before the frame: as ever.
  assert.equal(videoSpec(CLIP, t), CLIP); assert.equal(videoSpec(CLIP, t, { prev: t - 2000 }), CLIP); assert.equal(videoSpec(CLIP, t, { prev: t - 40e3 }), CLIP);
  // The last look's video ended 11.4 s before the frame (AMOCO ROSEDALE, COOLER, 2026-12-22): this one begins there.
  const s = videoSpec(CLIP, t, { prev: t - 11400 });
  near(first(s), t - 11400, 'begins where the last ended'); assert.equal(s.frames, 15); assert.equal(s.joined, true);
  near(first(s) + s.at * stepOf(s), t, 'the frame\'s moment is one of its moments'); assert.ok(s.at === 13 && stepOf(s) < 900, 'fifteen moments under a second apart, one after the frame');
  near(s.seconds * 1000, 15 * stepOf(s), 'seconds: the time its moments cover, as the cut from the video takes it');
  const text = videoText(null, s);
  assert.match(text, /15 moments, 0\.9 s apart/); assert.match(text, /Its first 13 seconds are the 11\.4 s before the first picture's moment, the second after those is that moment, and its last second is the 0\.9 s after it\./);
  assert.match(text, /It begins where the video of the last look at this camera ended: the two show the camera without a gap\./);
  // 15 s back at most: with a look longer ago than that only while something has been going on, and never more than
  // a second before that began.
  const far = videoSpec(CLIP, t, { prev: t - 40e3, began: t - 60e3 });
  near(first(far), t - 15e3, '15 s at most'); assert.equal(far.joined, false); assert.ok(stepOf(far) < 1200 && far.at === 13);
  near(first(videoSpec(CLIP, t, { prev: t - 40e3, began: t - 6000 })), t - 7000, 'a second before what began');
  near(first(videoSpec(CLIP, t, { prev: t - 9000, began: t - 6000 })), t - 7000, 'the camera was still until then');
  assert.equal(videoSpec(CLIP, t, { prev: t - 9000, began: t - 1000 }), CLIP, 'never less than the usual 3.3 s');
  // Not before the video the server has.
  const short = videoSpec(CLIP, t, { prev: t - 11400, from: t - 8000 });
  near(first(short), t - 8000, 'from where the server has video'); assert.equal(short.joined, false);
  assert.doesNotMatch(videoText(null, short), /where the video of the last look/);
});

test('a theft rule says, before its verdict, whether the item was seen being taken from its place', () => {
  assert.match(TAKEN_KEY, /"taken": true\|false/);
  assert.match(TAKEN_TEXT, /"taken", before "matched"/);
  assert.match(TAKEN_TEXT, /from where the store keeps it \(a shelf, a rack, a cooler, a display, a stack in the aisle\)/);
  assert.match(TAKEN_TEXT, /The person's own things \(a phone, .*\) are never the item/);
});

test('shoplifting: an item no longer seen in a hand, or staff at work, does not count', () => {
  assert.match(RULE_GUIDES.shoplift.no, /no longer seen in a hand/);
  assert.match(RULE_GUIDES.shoplift.no, /behind the counter or register, or one the server names as staff \(recognized by face, or in the staff area the operator marked\)/);
  assert.match(RULE_GUIDES.shoplift.no, /still held in a hand next to, over or in front of an open bag/, 'an item carried by a bag is not hidden in it');
  assert.match(RULE_GUIDES.shoplift.yes, /the hand coming away without it/);
});

test("a model's boxes: [x, y, w, h], or two corners where they are corners (a box past the picture, a reply of them)", () => {
  // As google/gemma-3-27b-it gave them on the live COUNTER cameras: a person's box that runs past the bottom as
  // [x, y, w, h], and a bank note's that is one.
  const corner = [0.249, 0.503, 0.586, 0.997], plain = [0.299, 0.649, 0.097, 0.159];
  near(normBox(corner), [0.249, 0.503, 0.337, 0.494], 'past the picture as [x, y, w, h], a box as corners');
  assert.deepEqual(normBox(plain), plain, 'a box as [x, y, w, h] stays one');
  near(normBox([249, 503, 586, 997]), [0.249, 0.503, 0.337, 0.494], 'on a 0-1000 scale');
  assert.deepEqual(normBox([0.8, 0.5, 0.4, 0.3]), [0.8, 0.5, 0.4, 0.3], 'past the picture but no box as corners: as given');
  // A reply whose boxes are corners: each one that is a box as corners is read so, inside the picture too.
  const reply = [corner, [0.3, 0.3, 0.5, 0.6]];
  assert.equal(cornerBoxes(reply), true);
  near(normBox(reply[1], cornerBoxes(reply)), [0.3, 0.3, 0.2, 0.3], "a reply's other box, as corners");
  // A reply that mixes the two (one box is a box only as [x, y, w, h]): box by box.
  assert.equal(cornerBoxes([corner, plain]), false);
  assert.equal(cornerBoxes([plain, [0.3, 0.3, 0.5, 0.6]]), false, 'no box past the picture: as asked');
  assert.equal(normBox([0.1, 0.2, 0.3]), null);
  assert.equal(normBox([0.1, 0.2, NaN, 0.3]), null);
  assert.equal(normBox('0.1, 0.2, 0.3, 0.4'), null);
});
