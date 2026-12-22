// The bank note close-up (server/closeup.js): where the cash area is cut (around the rule's zones on the camera and
// the people at them, else around the people in view), how a bank note found in the close-up is put back on the frame, and what the
// prompt tells the model about the second picture. The cut itself is a plate-zoom style crop (stream.js grabOnce).
// Also which labels of the model's objects are cash marks (rules-catalog.js, the cash rule's track.match), and how
// the model's boxes are read: [x, y, w, h], or two corners as some models give them (public/js/boxes.js normBox).
import test from 'node:test';
import assert from 'node:assert/strict';
import { cashArea, meets, toFrame, closeUpText, stripText, videoText, HELD_KEY, heldText, TAKEN_KEY, TAKEN_TEXT, BANKNOTES_KEY } from '../server/closeup.js';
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

test('the prompt says what the motion strip is, where it was cut from, and that boxes stay in the first picture', () => {
  const text = stripText([0.2, 0.4, 0.5, 0.4], 'third');
  assert.match(text, /^The third picture is a motion strip: six moments half a second apart around the first picture's moment/);
  assert.match(text, /top row .* before it, the bottom row .* after it/, 'which moments are before the frame and which after it');
  assert.match(text, /from x 0\.2, y 0\.4 to x 0\.7, y 0\.8/, 'the same words for the part as the close-up');
  assert.match(text, /pocket, a waistband/);
  assert.match(text, /only when the bottom row shows it inside or gone/, 'how it ended decides, not where the hand went');
  assert.match(text, /while it still holds the item hid nothing/);
  assert.match(text, /Every box you give is in the first picture/);
  assert.match(stripText(null), /^The second picture .* the whole picture/);
});

test('with the motion strip a theft rule says, before its verdict, whether the item is still in a hand afterwards', () => {
  assert.match(HELD_KEY, /"inHandAfter": true\|false/);
  assert.match(heldText(), /"inHandAfter", before "matched"/);
  assert.match(heldText(), /still seen in a person's hand, outside any bag, pocket or clothing, in the motion strip's bottom row/);
  assert.match(heldText(true), /outside any bag, pocket or clothing, in the video's last seconds, after the first picture's moment; false when/, 'the same question of the look\'s video');
});

test('the prompt says what the look\'s video is: slowed, how its seconds map to real time, and where the picture\'s moment is in it', () => {
  const text = videoText([0.2, 0.4, 0.5, 0.4], { frames: 15, seconds: 5, at: 10 });
  assert.match(text, /^With the pictures comes a short video of this camera in slow motion: 15 moments, 0\.3 s apart, each held for one second of the video/);
  assert.match(text, /Its first 10 seconds are the 3\.3 s before the first picture's moment, the second after those is that moment, and its last 4 seconds are the 1\.3 s after it/);
  assert.match(text, /from x 0\.2, y 0\.4 to x 0\.7, y 0\.8/, 'the same words for the part as the strip');
  assert.match(text, /only when the video's last seconds show it inside or gone/, 'how it ended decides');
  assert.match(text, /while it still holds the item hid nothing/); assert.match(text, /Every box you give is in the first picture/);
  assert.doesNotMatch(text, /picture is a motion strip|bottom row/, 'it is no picture');
  assert.match(videoText(null, { frames: 15, seconds: 5, at: 10 }), /the whole picture/);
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
