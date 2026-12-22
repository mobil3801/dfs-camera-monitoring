// The marks on the pictures a look gives the vision AI (server/look-marks.js): what the server's own detectors found,
// each as a box with its name, on the look's frame and on the moments of the motion strip; the words that say what
// the boxes are; and the AI's own boxes made as large as what the detector found. No model and no picture: the
// detector's objects, the tracker's people and the cash watch's hands are given as they would give them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { lookMarks, stripMarks, legend, fitBoxes, things, thingMarks, inRegion, personName, ITEM_NAME, thingName, MARK_COLORS } from '../server/look-marks.js';
import { handBox, between, HAND_BOX } from '../public/js/boxes.js';

const VEHICLES = new Set(['car', 'truck']), BAGS = new Set(['backpack', 'handbag']);
const det = (label, box, score = 0.8) => ({ label, box, score });
const A = [0.1, 0.2, 0.1, 0.5], B = [0.6, 0.2, 0.1, 0.5], CAR = [0.3, 0.6, 0.3, 0.3];

test('every detection of a frame is a named box: people with their letter, staff as employees, items, hands, vehicles', () => {
  const found = lookMarks({
    objects: [det('person', A), det('person', B), det('person', [0.85, 0.1, 0.05, 0.2]), det('car', CAR), det('backpack', [0.12, 0.3, 0.05, 0.1]), det('knife', [0.5, 0.5, 0.02, 0.05]), det('bottle', [0.4, 0.1, 0.02, 0.05])],
    people: [{ id: 'A', box: [0.11, 0.21, 0.1, 0.5] }, { id: 'B', box: B, staff: true }],
    items: [{ name: 'Merchandise', who: 'A', box: [0.16, 0.4, 0.02, 0.04] }],
    watch: [{ id: 'h3', hand: true, box: [0.2, 0.4, 0.04, 0.04], pct: 4 }, { id: 'h4', hand: true, box: [0.6, 0.4, 0.04, 0.04], pct: 90 }, { id: 'c4', cash: true, box: [0.59, 0.39, 0.06, 0.06], note: '90%' }, { id: 'h5', hand: true, box: [0.7, 0.4, 0.04, 0.04], pct: 2, holds: 'lottery ticket' }],
    vehicles: VEHICLES, bags: BAGS, wanted: ['knife'], plates: [{ box: CAR, plate: 'ABC1234' }]
  });
  const by = t => found.marks.find(m => m.text === t);
  assert.deepEqual(found.marks.map(m => m.text), ['PERSON A', 'EMPLOYEE B', 'PERSON', 'CAR ABC1234', 'BAG', 'KNIFE?', 'MERCHANDISE A', 'HAND 3 4%', 'HAND 4 CASH 90%', 'HAND 5 LOTTERY TICKET']);
  assert.deepEqual(by('PERSON A').box, A, "the detector's own box of this frame, not the tracker's of a moment before");
  assert.deepEqual([by('PERSON A').rgb, by('EMPLOYEE B').rgb], [MARK_COLORS.person, MARK_COLORS.staff]);
  assert.deepEqual(by('HAND 3 4%').box, handBox([0.2, 0.4, 0.04, 0.04]), 'a hand: a little larger than the palm, and no more');
  assert.ok(HAND_BOX <= 1.25 && by('HAND 4 CASH 90%').box[2] === 0.06, 'a hand that holds cash is drawn as its cash alone');
  assert.ok(!found.marks.some(m => /BOTTLE/.test(m.text)), 'goods on a shelf are not boxed');
  assert.deepEqual([...found.kinds].sort(), ['bag', 'cash', 'hand', 'holds', 'item', 'letters', 'person', 'plate', 'staff', 'vehicle', 'weapon']);
  // A place the AI already found nobody at is not boxed; an unsure vehicle neither.
  const doubted = lookMarks({ objects: [det('person', A), det('car', CAR, 0.3)], people: [], doubted: [A], vehicles: VEHICLES });
  assert.deepEqual(doubted.marks, []); assert.equal(doubted.kinds.size, 0);
  // The detector gave nothing in time: the tracker's people, where it had them.
  assert.deepEqual(lookMarks({ objects: null, people: [{ id: 'A', box: A, staff: true }] }).marks, [{ box: A, rgb: MARK_COLORS.staff, text: 'EMPLOYEE A' }]);
  assert.deepEqual(lookMarks().marks, []);
});

test('the names: a person or an employee, merchandise, a thing by its plain name', () => {
  assert.deepEqual([personName(false), personName(true), ITEM_NAME], ['Person', 'Employee', 'Merchandise']);
  assert.deepEqual(['car', 'backpack', 'baseball bat'].map(thingName), ['car', 'bag', 'bat']);
  const opts = { vehicles: VEHICLES, bags: BAGS, wanted: ['knife'], plates: [{ box: CAR, plate: 'ABC1234' }, { box: [0, 0, 0.1, 0.1], plate: 'ZZZ' }] };
  assert.deepEqual(thingMarks([det('car', CAR), det('truck', [0.7, 0.6, 0.2, 0.3]), det('handbag', [0.1, 0.1, 0.05, 0.05]), det('knife', [0.5, 0.5, 0.02, 0.05]), det('person', A)], opts).map(x => x.label), ['Car · ABC1234', 'Truck', 'Bag', 'Knife?']);
  assert.equal(things([det('car', CAR)], opts)[0].kind, 'vehicle');
});

test('the motion strip has the same boxes on each of its moments, cut to the part it shows', () => {
  const region = [0, 0, 0.5, 1];
  const marks = stripMarks([
    { people: [{ id: 'A', box: A }, { id: 'B', box: B, staff: true }], items: [{ box: [0.16, 0.4, 0.02, 0.04] }], watch: [{ id: 'h3', hand: true, box: [0.2, 0.4, 0.04, 0.04], pct: 4 }] },
    { people: [] },
    { people: [{ id: 'A', box: [0.2, 0.2, 0.1, 0.5] }] }
  ], region);
  assert.deepEqual(marks.map(m => [m.tile, m.text]), [[0, 'A'], [0, ''], [0, ''], [2, 'A']], 'person B is outside the part the strip shows');
  assert.deepEqual(marks[0].box, [0.2, 0.2, 0.2, 0.5], 'the box as a part of the strip\'s cut');
  assert.deepEqual(marks[3].rgb, MARK_COLORS.person);
  assert.equal(inRegion([0.45, 0.2, 0.2, 0.5], region)[2], 0.1, 'cut at the edge');
  // A person's track sheet: each moment has a cut of its own, which moves with the person.
  const sheet = stripMarks([{ people: [{ id: 'A', box: A }], region: [0, 0, 0.5, 1] }, { people: [{ id: 'A', box: [0.6, 0.2, 0.1, 0.5] }], region: [0.5, 0, 0.5, 1] }]);
  assert.deepEqual(sheet.map(m => [m.tile, m.box[0]]), [[0, marks[0].box[0]], [1, 0.2]], 'the same place in both cuts');
  assert.equal(inRegion(B, region), null); assert.deepEqual(inRegion(B, null), B);
  assert.deepEqual(between([0, 0, 0.1, 0.1], [0.2, 0.4, 0.1, 0.3], 0.5).map(v => Math.round(v * 100) / 100), [0.1, 0.2, 0.1, 0.2]);
});

test('the prompt says what the boxes are, for the kinds that were drawn, and that a box is no evidence', () => {
  assert.equal(legend(new Set()), ''); assert.equal(legend(null), '');
  const text = legend(new Set(['person', 'staff', 'letters', 'hand', 'holds', 'cash']), true);
  assert.match(text, /a white box named PERSON around each person, a violet box named EMPLOYEE around each person the system knows as staff/);
  assert.match(text, /the letter the person tracker follows them under/);
  assert.match(text, /LOTTERY TICKET, SCRATCH CARD, COINS/); assert.match(text, /a green box named HAND, the number, CASH/);
  assert.match(text, /The motion strip has the same boxes/);
  assert.match(text, /not part of the scene: never describe them/); assert.match(text, /no evidence for a rule by itself/); assert.match(text, /without a box was not found by them/);
  assert.doesNotMatch(text, /vehicle|named MERCHANDISE|KNIFE/, 'nothing about kinds that are not on the picture');
  const cars = legend(new Set(['vehicle', 'plate', 'item', 'weapon']));
  assert.match(cars, /a tan box around each vehicle, named by its kind .* and followed by its license plate/); assert.match(cars, /a red box named MERCHANDISE .* around a store item the item tracker saw that person take from its place/); assert.doesNotMatch(cars, /phone/); assert.match(cars, /KNIFE\?/);
  assert.doesNotMatch(cars, /motion strip|PERSON around/);
  const strip = /On the strip a red box is an item in a hand: follow it from moment to moment .*in a store basket, or back on the shelf/;
  assert.match(legend(new Set(['person']), true, true), strip, 'an item on the strip alone'); assert.match(legend(new Set(['item']), true), strip); assert.doesNotMatch(text, strip);
  // The strip as the look's video is called that.
  const video = legend(new Set(['person', 'item']), true, true, true);
  assert.match(video, /The video has the same boxes in the same colors on each of its moments/); assert.match(video, /On the video a red box is an item in a hand/); assert.doesNotMatch(video, /strip/);
});

test("the AI's boxes of people, vehicles and bags take the size the detector found; what it did not find keeps the AI's box", () => {
  const kindOf = l => /person|man/.test(l) ? 'person' : /car/.test(l) ? 'vehicle' : '', kinds = l => l === 'person' ? 'person' : VEHICLES.has(l) ? 'vehicle' : '';
  const loose = [0.05, 0.1, 0.22, 0.7], cash = [0.3, 0.3, 0.05, 0.05], far = [0.8, 0.1, 0.1, 0.3];
  const objects = [{ label: 'man in a red hoodie', box: loose }, { label: 'cash', box: cash }, { label: 'person', box: far }, { label: 'car', box: [0.28, 0.55, 0.4, 0.4] }, { label: 'person' }];
  fitBoxes(objects, [det('person', A), det('person', B), det('car', CAR), det('person', [0.06, 0.1, 0.2, 0.7], 0.2)], kindOf, kinds);
  assert.deepEqual(objects.map(o => o.box), [A, cash, far, CAR, undefined], 'the loose box of the man is the detector\'s box of him; an unsure find fits nothing');
  // One detector's person fits one of the AI's at most: the one it overlaps more.
  const two = [{ label: 'person', box: [0.1, 0.2, 0.12, 0.5] }, { label: 'person', box: [0.08, 0.15, 0.2, 0.6] }];
  fitBoxes(two, [det('person', A)], kindOf, kinds);
  assert.deepEqual(two.map(o => o.box), [A, [0.08, 0.15, 0.2, 0.6]]);
  assert.deepEqual(fitBoxes([{ label: 'person', box: loose }], null, kindOf, kinds)[0].box, loose, 'no detector result: as the AI gave it');
  // A box twice the person's size overlaps it little, but is around them: it fits. One that only brushes them does not.
  const wide = [{ label: 'person', box: [0.05, 0.05, 0.2, 0.9] }, { label: 'person', box: [0.18, 0.2, 0.3, 0.5] }];
  fitBoxes(wide, [det('person', A)], kindOf, kinds);
  assert.deepEqual(wide.map(o => o.box), [A, [0.18, 0.2, 0.3, 0.5]]);
});
