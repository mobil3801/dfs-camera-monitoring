// The cash path (server/track.js), on made-up pictures: a bank note the AI marked, followed frame after frame by its
// template, tied to the hand that holds it (the person tracker's poses: server/people.js hands), followed with that
// hand once it is out of sight in it, and where it ends: inside a register zone (into the register: normal, no look
// asked for) or out of sight with the hand outside them (reported with its path in words, for a look at once). Also
// what every look's prompt says about it (cashText), and the marks the live tiles and the alert clips draw: the hand
// it is in and what became of it. Run with: npm test
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-track-test-'));
process.env.DATA_DIR = DATA;
const { noteLook, trackFrame, onMovement, cashText, cashInHand, cashStatus, marksBetween, notePeople, noteItems, peopleAt, itemsAt, itemTaken, noteIncident, incidentPeople, namedIn, personPath, personKey, noteAlert } = await import('../server/track.js');
await (await import('../server/cv.js')).loadCv(); // the template matching is OpenCV's: loaded first, so a look's marks are taken at once
const { follow, forgetPeople } = await import('../server/people.js');
const { encode, TRACK_W: W, TRACK_H: H } = await import('../server/motion.js');

// The server modules keep timers of their own: the test ends the process itself.
after(() => setTimeout(() => { fs.rmSync(DATA, { recursive: true, force: true }); process.exit(); }, 200));

const T0 = 1_800_000_000_000, CELL = 4, NOTE_W = 24, NOTE_H = 16;
// The bank note: 24 x 16 pixels of black and white 4-pixel cells, on an even gray scene (nothing else there looks
// like it, so where the template finds it is where it is).
const note = (() => { let s = 11; const r = () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32; return Array.from({ length: (NOTE_W / CELL) * (NOTE_H / CELL) }, () => (r() < 0.5 ? 30 : 230)); })();
// A tracker picture (480 x 270 gray) with the bank note's middle at p (fractions), or without it (null).
function frame(p) {
  const d = new Uint8Array(W * H).fill(128);
  if (p) {
    const x0 = Math.round(p[0] * W - NOTE_W / 2), y0 = Math.round(p[1] * H - NOTE_H / 2);
    for (let y = 0; y < NOTE_H; y++) for (let x = 0; x < NOTE_W; x++) d[(y0 + y) * W + x0 + x] = note[Math.floor(y / CELL) * (NOTE_W / CELL) + Math.floor(x / CELL)];
  }
  return d;
}
// The AI's frame: that picture as a JPEG.
const jpegOf = g => { const rgba = new Uint8Array(W * H * 4); g.forEach((v, i) => { rgba.set([v, v, v, 255], i * 4); }); return encode(rgba, W, H, 92); };
// The AI's cash mark around p, tied to the cash rule, followed by the tracker.
const cashMark = p => ({ label: 'cash', box: [p[0] - NOTE_W / W / 2, p[1] - NOTE_H / H / 2, NOTE_W / W, NOTE_H / H], rules: ['r_cash'], track: true });
// Person A, whose right wrist is at `wrist` (vis: how well the pose model sees it; the elbow it does not see, so
// the hand is the wrist). Their torso is 0.3 of the picture's height: the hand holds cash within half of it.
const pose = (wrist, vis) => [[0.35, 0.2, 0.9], [0.3, 0.3, 0.9], [0.4, 0.3, 0.9], [0.28, 0.45, 0.9], [0.42, 0.45, 0.1], [0.28, 0.6, 0.9], [wrist[0], wrist[1], vis], [0.31, 0.6, 0.9], [0.39, 0.6, 0.9], [0.31, 0.8, 0.9], [0.39, 0.8, 0.9], [0.31, 0.95, 0.9], [0.39, 0.95, 0.9]];
const seePerson = (cam, wrist, t, vis = 0.9) => follow(cam, [{ label: 'person', score: 0.9, box: [0.25, 0.15, 0.2, 0.82], pose: { kp: pose(wrist, vis) } }], t, 16 / 9, [], [], { pocket: true });
const lerp = (a, b, s) => [a[0] + (b[0] - a[0]) * s, a[1] + (b[1] - a[1]) * s];
// The register: a zone at the top right (x 0.65-0.85, y 0.2-0.5).
const REGISTER = [[0.65, 0.2], [0.85, 0.2], [0.85, 0.5], [0.65, 0.5]];
const reports = [];
onMovement((camId, m) => reports.push({ camId, ...m }));
const reportsOf = cam => reports.filter(r => r.camId === cam);
const objectsOf = (cam, to) => marksBetween(cam, T0, to).flatMap(m => m.objects);

test('cash a hand carries from the counter into a register zone ends in the register: no look asked for', () => {
  const cam = 'c_into', from = [0.3, 0.6], till = [0.75, 0.35];
  forgetPeople(cam);
  let t = T0;
  seePerson(cam, from, t);
  noteLook(cam, jpegOf(frame(from)), t, [cashMark(from)], [REGISTER]);
  // Three seconds: the cashier's right hand takes the note to the register; the pose model sees the hand twice a second.
  for (let i = 1; i <= 15; i++) {
    t += 200; const p = lerp(from, till, i / 15);
    if (i % 2 === 0) seePerson(cam, p, t);
    trackFrame(cam, null, frame(p), t);
    if (i === 8) assert.equal(cashInHand(cam, t), true, 'in the hand on its way');
  }
  // In the drawer: out of sight there, and the hand leaves without it.
  for (let i = 1; i <= 10; i++) { t += 200; if (i % 2 === 0) seePerson(cam, lerp(till, [0.5, 0.7], i / 10), t); trackFrame(cam, null, frame(null), t); }
  assert.deepEqual(reportsOf(cam), [], 'no look: carrying cash to the register is the normal way');
  assert.equal(cashInHand(cam, t), false);
  assert.deepEqual(cashStatus(cam), { now: 0, paths: 1, left: 0, register: 1, hand: 0, gone: 0, reported: 0 });
  const text = cashText(cam, t);
  assert.match(text, /^Cash the server's motion tracker followed on this camera/);
  assert.match(text, /cash 1: marked 5 s ago at the middle left \(30%, 60%\), in person A's right hand, outside the register zones; then \d s ago at the [a-z ]+ \(\d+%, \d+%\), in person A's right hand, inside a register zone; then went out of sight inside a register zone 1 s ago \(into the register or the cash drawer\)\./);
  assert.match(text, /went out of sight inside a register zone went into the register or the drawer: normal/);
  assert.match(text, /no evidence by themselves\.$/);
  assert.equal(cashText(cam, t + 31e3), '', 'half a minute later the prompt says no more about it');
  // What the live tiles and the clips draw: the note in the hand (red, with the hand), then where it ended.
  const marks = objectsOf(cam, t);
  assert.ok(marks.some(o => o.id && o.held && o.note === 'A right hand' && o.at), 'in the hand: held, with where the hand is');
  assert.ok(marks.some(o => o.id && o.dash && o.note === 'into register'), 'where it went into the register');
});

test('cash taken out of the register and out of sight in the hand at the waist: looked at twice, with its path', () => {
  const cam = 'c_out', till = [0.75, 0.35], counter = [0.45, 0.62], waist = [0.38, 0.7];
  forgetPeople(cam);
  let t = T0;
  seePerson(cam, till, t);
  noteLook(cam, jpegOf(frame(till)), t, [cashMark(till)], [REGISTER]);
  // Four seconds: out of the drawer and over the counter, in the right hand.
  for (let i = 1; i <= 20; i++) { t += 200; const p = lerp(till, counter, i / 20); if (i % 2 === 0) seePerson(cam, p, t); trackFrame(cam, null, frame(p), t); }
  const moved = reportsOf(cam);
  assert.equal(moved.length, 1, 'it left the register: a look at once');
  assert.equal(moved[0].end, 'moving');
  assert.match(moved[0].text, /^marked 2 s ago at the middle right \(75%, 35%\), in person A's right hand, inside a register zone; then just now at the [a-z ]+ \(\d+%, \d+%\), in person A's right hand, outside the register zones; now at the [a-z ]+ \(\d+%, \d+%\)$/);
  // The hand closes on it (out of the template's sight) and goes to the waist: the mark goes with the hand.
  for (let i = 1; i <= 6; i++) { t += 200; if (i % 2 === 0) seePerson(cam, lerp(counter, waist, i / 6), t); trackFrame(cam, null, frame(null), t); }
  assert.equal(reportsOf(cam).length, 1, 'carried in the hand: still followed');
  assert.equal(cashInHand(cam, t), true);
  // Into the pocket: the pose model no longer sees the wrist.
  t += 200; seePerson(cam, waist, t, 0.1);
  for (let i = 0; i < 3; i++) { t += 200; trackFrame(cam, null, frame(null), t); }
  const all = reportsOf(cam);
  assert.equal(all.length, 2, 'out of sight with the hand, outside the register: a look at once');
  assert.equal(all[1].end, 'hand');
  assert.match(all[1].text, /^marked 6 s ago at the middle right \(75%, 35%\), in person A's right hand, inside a register zone; then 4 s ago at the [a-z ]+ \(\d+%, \d+%\), in person A's right hand, outside the register zones; then 1 s ago at the middle center \(45%, 62%\), in person A's right hand \(out of sight in it: the tracker followed the hand\), outside the register zones; then went out of sight with person A's right hand just now at the bottom center \(38%, 70%\), outside the register zones$/);
  assert.deepEqual(cashStatus(cam), { now: 0, paths: 1, left: 1, register: 0, hand: 1, gone: 0, reported: 2 });
  assert.match(cashText(cam, t), /may have gone into a pocket, clothing or a bag/);
  const marks = objectsOf(cam, t);
  assert.ok(marks.some(o => o.id && o.held && o.dash && o.note === 'A right hand'), 'out of sight in the hand: dashed, red');
  assert.ok(marks.some(o => o.id && o.held && o.note === 'out of sight · A right hand'), 'where it went out of sight');
});

test('a reported mark that then goes into the register is told too, so its look can be called off', () => {
  const cam = 'c_back', till = [0.75, 0.35], away = [0.45, 0.62];
  let t = T0;
  noteLook(cam, jpegOf(frame(till)), t, [cashMark(till)], [REGISTER]);
  for (let i = 1; i <= 10; i++) { t += 200; trackFrame(cam, null, frame(lerp(till, away, i / 10)), t); }
  for (let i = 1; i <= 10; i++) { t += 200; trackFrame(cam, null, frame(lerp(away, till, i / 10)), t); }
  for (let i = 0; i < 5; i++) { t += 200; trackFrame(cam, null, frame(null), t); }
  assert.deepEqual(reportsOf(cam).map(r => r.end), ['moving', 'register'], 'out of the register and back in');
  assert.match(reportsOf(cam)[0].text, /^marked just now at the middle right \(75%, 35%\), inside a register zone; then just now at the [a-z ]+ \(\d+%, \d+%\), outside the register zones; now at /, 'no hand: nothing said about one');
  assert.ok(objectsOf(cam, t).some(o => o.id && o.note === 'at register' && !o.held), 'in the register in no hand: at register');
});

test('cash the AI marks a little elsewhere on each look, out of the register zone, did not move: no look, nothing in the prompt', () => {
  const cam = 'c_remark', bill = [0.8, 0.35];
  // A model's wide boxes (a quarter of the picture's width) around the same bill lying in the drawer, 7 % farther
  // right each look: the last one's middle is outside the register zone, 14 % from the first.
  const wide = x => ({ ...cashMark([x, bill[1]]), box: [x - 0.125, bill[1] - 0.1, 0.25, 0.2] });
  let t = T0;
  for (const x of [0.73, 0.8, 0.87]) {
    noteLook(cam, jpegOf(frame(bill)), t, [wide(x)], [REGISTER]);
    for (let i = 0; i < 5; i++) { t += 200; trackFrame(cam, null, frame(bill), t); }
  }
  const mark = objectsOf(cam, t).filter(o => o.id).at(-1);
  assert.ok(Math.abs(mark.box[0] + mark.box[2] / 2 - 0.87) < 0.01, 'drawn where the AI marked it last');
  assert.equal(cashText(cam, t), '', 'the AI\'s marks moved, not the cash: nothing to say');
  // The drawer closes over it.
  for (let i = 0; i < 5; i++) { t += 200; trackFrame(cam, null, frame(null), t); }
  assert.deepEqual(reportsOf(cam), [], 'no look asked for');
  assert.deepEqual(cashStatus(cam), { now: 0, paths: 1, left: 0, register: 0, hand: 0, gone: 1, reported: 0 });
  assert.equal(cashText(cam, t), '', 'lost where the AI saw it: nothing about where it went');
});

test('on a camera without register zones, a mark that moves far is reported, and again when it goes out of sight', () => {
  const cam = 'c_nozone', from = [0.2, 0.5], to = [0.4, 0.5];
  let t = T0;
  noteLook(cam, jpegOf(frame(from)), t, [cashMark(from)]);
  for (let i = 1; i <= 10; i++) { t += 200; trackFrame(cam, null, frame(lerp(from, to, i / 10)), t); }
  for (let i = 0; i < 5; i++) { t += 200; trackFrame(cam, null, frame(null), t); }
  const r = reportsOf(cam);
  assert.deepEqual(r.map(x => x.end), ['moving', 'gone']);
  assert.deepEqual(r[0].from.map(v => Math.round(v * 100)), [20, 50]);
  assert.equal(r[1].text, 'marked 3 s ago at the middle left (20%, 50%); then went out of sight just now at the middle center (40%, 50%)', 'no zones: nothing said about them');
});

test('one person\'s path for their track sheet: the pictures the tracker found them in, oldest first', () => {
  const cam = 'c_path', at = k => T0 + 880e3 + k * 1000, a = { id: 'A', since: at(0) }, b = { id: 'B', since: at(1) };
  notePeople(cam, at(0), [{ ...a, box: [0.1, 0.3, 0.1, 0.4] }]);
  notePeople(cam, at(1), [{ ...a, box: [0.2, 0.3, 0.1, 0.4] }, { ...b, box: [0.7, 0.3, 0.1, 0.4] }]);
  notePeople(cam, at(2), [{ ...a, box: [0.2, 0.3, 0.1, 0.4], lost: true }, { ...b, box: [0.6, 0.3, 0.1, 0.4] }]);
  notePeople(cam, at(3), [{ ...a, box: [0.4, 0.3, 0.1, 0.4] }]);
  assert.deepEqual(personPath(cam, personKey(a), at(0), at(3)).map(m => [m.t - at(0), m.box[0]]), [[0, 0.1], [1000, 0.2], [3000, 0.4]], 'not the picture they were only drawn in at their last place');
  assert.deepEqual(personPath(cam, personKey(b), at(0), at(3)).map(m => m.box[0]), [0.7, 0.6]);
  assert.deepEqual(personPath(cam, personKey(a), at(1), at(2)).map(m => m.t), [at(1)], 'only the time asked for');
  assert.equal(peopleAt(cam, at(2)).find(p => p.id === 'A').lost, true);
  assert.deepEqual([...namedIn('the pose model saw person B\'s hand go to the waist; Employee C stood by, person 2 too')], ['B', 'C']);
});

test('where the tracker had the people at a moment: between two of its pictures they are on the way; the held items and the hands nearest it', () => {
  const cam = 'c_at', at = k => T0 + 900e3 + k * 1000;
  notePeople(cam, at(0), [{ id: 'A', since: at(0), box: [0.1, 0.3, 0.1, 0.4] }, { id: 'B', since: at(0), box: [0.7, 0.3, 0.1, 0.4], staff: true }]);
  notePeople(cam, at(1), [{ id: 'A', since: at(0), box: [0.2, 0.3, 0.1, 0.4] }]);
  assert.deepEqual(peopleAt(cam, at(0.4)).map(p => [p.id, p.box[0]]), [['A', 0.14], ['B', 0.7]], 'on the way; one who is in one picture only stays as that one had them');
  assert.deepEqual(peopleAt(cam, at(0.25)).map(p => p.box[0]), [0.125, 0.7]);
  assert.equal(peopleAt(cam, at(0.9)).length, 1, 'nearer the picture without B: B is not there');
  assert.deepEqual(peopleAt(cam, at(0)).find(p => p.id === 'B').staff, true, 'staff are known as staff');
  assert.deepEqual(peopleAt(cam, at(1.4), 500).map(p => p.box[0]), [0.2], 'after the last picture: as it had them, while near enough');
  assert.deepEqual(peopleAt(cam, at(3), 500), [], 'too far from any picture');
  noteItems(cam, at(1), [{ label: 'Merchandise: bottle · A', name: 'Merchandise', who: 'A', box: [0.2, 0.5, 0.02, 0.05] }, { label: 'Merchandise: can in pocket? · A', name: 'Merchandise', who: 'A', box: [0.2, 0.6, 0.02, 0.05], hidden: 'waist' }]);
  assert.deepEqual(itemsAt(cam, at(1.2)).map(i => [i.name, i.who]), [['Merchandise', 'A']], 'the held one, not the one out of sight');
  assert.deepEqual(itemsAt(cam, at(9)), []);
  // An item the tracker follows from picture to picture (its id): where it was seen, on its way between, never a guess.
  const can = (x, o = {}) => ({ id: 7, label: 'Merchandise: can · B', name: 'Merchandise', who: 'B', box: [x, 0.5, 0.02, 0.05], ...o }), xs = t => itemsAt(cam, t).map(i => i.box[0]);
  noteItems(cam, at(20), [can(0.2)]); noteItems(cam, at(20.5), [can(0.9, { unseen: true })]); noteItems(cam, at(21), [can(0.3)]); noteItems(cam, at(22), [can(0.8, { unseen: true })]);
  assert.deepEqual(xs(at(20.4)), [0.24]); assert.deepEqual(xs(at(20.5)), [0.25], 'between the pictures it was seen in, not where the tracker guessed it');
  assert.deepEqual(xs(at(21.9)), [], 'only guessed since: no box for the AI');
  assert.deepEqual(marksBetween(cam, at(20), at(22)).at(-1).objects.map(o => [o.id, o.box[0]]), [['i7', 0.8]], 'the clip draws the guess, under the id its trail goes by');
});

test('whether the item tracker saw merchandise being taken before a look, by the person the look is about', () => {
  const cam = 'c_taken', at = k => T0 + 1500e3 + k * 1000, a = [0.1, 0.3, 0.1, 0.4], b = [0.7, 0.3, 0.1, 0.4];
  const people = (k, staff = false) => notePeople(cam, at(k), [{ id: 'A', since: at(0), box: a }, { id: 'B', since: at(0), box: b, ...(staff && { staff: true }) }]);
  for (let k = 0; k <= 60; k++) people(k, k >= 50);
  const mark = (who, o = {}) => ({ id: 3, label: `Merchandise: can · ${who}`, name: 'Merchandise', who, box: [0.12, 0.5, 0.02, 0.05], ...o });
  assert.equal(itemTaken(cam, at(5), [a]), false, 'nothing taken yet');
  noteItems(cam, at(10), [mark('A')]); noteItems(cam, at(11), [mark('A', { hidden: 'waist' })]); noteItems(cam, at(12), []);
  assert.deepEqual([itemTaken(cam, at(14), [a]), itemTaken(cam, at(14), []), itemTaken(cam, at(8), [a])], [true, true, true], 'by them; by anyone; seen while the look was being answered');
  assert.equal(itemTaken(cam, at(14), [b]), false, 'the other person took it, and stands there');
  assert.equal(itemTaken(cam, at(45), [a]), false, 'too long ago for the clips');
  assert.equal(itemTaken(cam, at(55), [b]), null, 'staff: their items are not followed');
  assert.equal(itemTaken(cam, at(90), [a]), null, 'no picture of the tracker then');
  assert.equal(itemTaken('c_none', at(5), [a]), null);
  // What it says true to is on the alert's clip.
  assert.ok(marksBetween(cam, at(4), at(19)).some(m => m.objects.some(o => o.item && o.name === 'Merchandise')));
});

test('whom an alert is about when the AI tied no person to its rule: named by letter, the only one boxed, the only one in view, who holds an item', () => {
  const cam = 'c_who', at = k => T0 + 2500e3 + k * 1000, a = [0.1, 0.3, 0.1, 0.4], b = [0.7, 0.3, 0.1, 0.4], c = [0.4, 0.3, 0.1, 0.4];
  notePeople(cam, at(0), [{ id: 'A', since: at(0), box: a }, { id: 'B', since: at(0), box: b }, { id: 'C', since: at(0), box: c, staff: true }]);
  const aiB = [0.69, 0.28, 0.12, 0.44], aiC = [0.41, 0.3, 0.1, 0.4]; // the AI's own, rougher boxes of B and of C
  assert.deepEqual(incidentPeople(cam, at(0), 'Person B lowered a can into a jacket pocket.', [aiC, aiB]), [aiB], 'named: the AI\'s own box of them (the very array)');
  assert.equal(incidentPeople(cam, at(0), 'Person B lowered a can into a jacket pocket.', [aiC, aiB])[0], aiB);
  assert.deepEqual(incidentPeople(cam, at(0), 'person A and Employee C stand at the cooler', []), [a, c], 'named and not boxed by the AI: the tracker\'s boxes');
  assert.deepEqual(incidentPeople(cam, at(0), 'A person takes a bottle', [aiC, aiB]), [], 'two boxed, three in view, nobody named, no item: nobody');
  assert.deepEqual(incidentPeople(cam, at(0), 'A person takes a bottle', [aiC]), [aiC], 'the only person the AI boxed');
  // The item tracker follows merchandise in A's hand, then out of sight on A: A is who the alert is about.
  noteItems(cam, at(0), [{ id: 4, label: 'Merchandise: can in pocket? · A', name: 'Merchandise', who: 'A', box: [0.12, 0.5, 0.02, 0.05], hidden: 'waist' }]);
  assert.deepEqual(incidentPeople(cam, at(0), 'A person takes a bottle', [aiC, aiB]), [a]);
  // One customer and a clerk in view: the customer for a rule about customers, nobody for one that may be about staff.
  notePeople(cam, at(60), [{ id: 'B', since: at(0), box: b }, { id: 'C', since: at(0), box: c, staff: true }]);
  assert.deepEqual(incidentPeople(cam, at(60), 'Someone hides a bottle', [], { staff: false }), [b]);
  assert.deepEqual(incidentPeople(cam, at(60), 'Someone pockets cash', []), []);
  assert.deepEqual(incidentPeople('c_none', at(0), 'Person A', []), [], 'no tracker there');
});

test('an alert\'s incident in its clips: a caption at its moment, the person it is about followed by the tracker, a still thing held', () => {
  const cam = 'c_incident', at = k => T0 + 500e3 + k * 1000;
  // Person A walks to the right, person B stands elsewhere; the tracker has a picture of them every second.
  const boxA = k => [0.1 + k * 0.05, 0.3, 0.1, 0.4], boxB = [0.7, 0.3, 0.1, 0.4];
  for (let k = 0; k <= 6; k++) notePeople(cam, at(k), [{ id: 'A', since: at(0), box: boxA(k) }, { id: 'B', since: at(0), box: boxB }]);
  // The look at second 3 ties a person (the AI's own, rougher box of A) to the theft rule and marks a spill.
  const ai = [0.24, 0.28, 0.12, 0.44], spill = [0.5, 0.8, 0.2, 0.1];
  noteLook(cam, null, at(3), [{ label: 'person', box: ai, rules: ['r_theft'] }, { label: 'spill', box: spill, rules: ['r_spill'], still: true }]);
  noteIncident(cam, at(3), 'Shoplifting detection', [ai]);
  noteAlert(cam, at(3), 'Shoplifting detection');
  const marks = marksBetween(cam, at(0), at(6)), sec = m => (m.t - at(0)) / 1000;
  assert.deepEqual(marks.map(sec), [0, 1, 2, 3, 4, 5, 6]);
  for (const m of marks) {
    const people = m.objects.filter(o => o.person), k = sec(m);
    // Person A alone, red with the rule's name, where the tracker had them: before the look too, and after it.
    assert.deepEqual(people, [{ label: 'Person A', box: boxA(k).map(v => Math.round(v * 1000) / 1000), person: true, alert: true, note: 'Shoplifting detection' }], `second ${k}`);
    assert.ok(!m.objects.some(o => o.label === 'person'), 'the tracker\'s box takes the place of the AI\'s own');
    // The caption from the alert's moment; the spill held from its look on.
    assert.equal(m.objects.some(o => o.state === 'alert' && o.note === 'Shoplifting detection'), k >= 3, `caption, second ${k}`);
    assert.equal(m.objects.some(o => o.label === 'spill' && o.still), k >= 3, `spill, second ${k}`);
  }
  // A camera with marks of a look alone is as before: its snapshots, as they are.
  noteLook('c_plain', null, at(1), [{ label: 'person', box: ai, rules: ['r_theft'] }]);
  assert.deepEqual(marksBetween('c_plain', at(0), at(6)), [{ t: at(1), objects: [{ label: 'person', box: ai, rules: ['r_theft'] }] }]);
});
