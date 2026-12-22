// The cash watch (server/cash-watch.js), with a stand-in for the detector's two models (the palm model's hands and
// the bank note model's scores are given by the test): which hands are drawn and scored, when a hand holds cash, the
// state of the camera's cash, what becomes of cash a hand took from a register zone (into the register: normal;
// handed to another hand: normal; out of sight outside the zones: a look is asked for, once), what every look's
// prompt says about it (watchText), and the check of the AI's own cash marks (cashScores). Run with: npm test
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-cash-watch-test-'));
process.env.DATA_DIR = DATA;
const { cashWatch, cashActive, cashScores, cashEvidence, watchText, watchStatus, STATES } = await import('../server/cash-watch.js');
const { onMovement, marksBetween, watchAt } = await import('../server/track.js');
const { follow } = await import('../server/people.js');
const { useDetector, poolSize, pickThread, queueLimit } = await import('../server/detector.js');

// The server modules keep timers of their own: the test ends the process itself.
after(() => setTimeout(() => { fs.rmSync(DATA, { recursive: true, force: true }); process.exit(); }, 200));

const T0 = 1_800_000_000_000, STEP = 300, JPEG = Buffer.from([1]);
// The register: a zone at the top right (x 0.65-0.85, y 0.2-0.5).
const REGISTER = [[0.65, 0.2], [0.85, 0.2], [0.85, 0.5], [0.65, 0.5]];
const IN = [0.75, 0.35], OUT = [0.4, 0.7];
const opts = (zones = [REGISTER]) => ({ zones, rules: ['r_cash'], label: 'cash' });
// What the models "see" in the next picture: hands [{ at, palm, cash }], and the scores of the cells asked for.
let scene = { hands: [], cells: [] }, fail = false, scored = 0;
useDetector((jpeg, { cash }) => {
  if (fail) throw new Error('no detector');
  const hands = scene.hands.map(h => {
    const asked = cash.all || (cash.score || []).some(p => Math.hypot(p[0] - h.at[0], p[1] - h.at[1]) < 0.15 && !scene.hands.some(o => o !== h && Math.hypot(p[0] - o.at[0], p[1] - o.at[1]) < Math.hypot(p[0] - h.at[0], p[1] - h.at[1]))); // the hand nearest to where one was a picture ago
    if (asked) scored++;
    return { score: h.palm ?? 0.6, box: [h.at[0] - 0.02, h.at[1] - 0.03, 0.04, 0.06], ...(asked && { cash: h.cash ?? 0.05 }) };
  });
  return Object.assign([], { cash: { hands, cells: (cash.cells || []).map((_, i) => scene.cells[i]) } });
});
const reports = [];
onMovement((camId, m) => reports.push({ camId, ...m }));
// One picture of the camera at t with these hands; then the watch's answer is in.
async function see(cam, t, hands, o = opts()) {
  scene = { hands, cells: [] };
  assert.equal(cashWatch(cam, JPEG, t, o), true, 'the picture is taken');
  await new Promise(r => setImmediate(r));
}
const marksAt = (cam, t) => marksBetween(cam, t, t).at(-1)?.objects || [];
const stateAt = (cam, t) => marksAt(cam, t).find(o => o.state)?.state;
const lerp = (a, b, s) => [a[0] + (b[0] - a[0]) * s, a[1] + (b[1] - a[1]) * s];

test('a hand is drawn and scored once it has moved, and holds cash from a half', async () => {
  const cam = 'c_hand'; let t = T0;
  // Something the palm model takes for a hand, on a still thing: neither drawn nor scored.
  for (let i = 0; i < 4; i++) { t += STEP; await see(cam, t, [{ at: OUT }], opts([])); }
  assert.deepEqual(marksAt(cam, t).map(o => o.state || o.label), ['idle']);
  assert.equal(scored, 0);
  assert.equal(cashActive(cam, t), false);
  // It moves: a hand, drawn with its number, then scored.
  t += STEP; await see(cam, t, [{ at: [0.45, 0.7] }], opts([]));
  const first = marksAt(cam, t).find(o => o.hand);
  assert.deepEqual({ label: first.label, id: first.id, pct: first.pct, hot: first.hot, rules: first.rules }, { label: 'hand 1', id: 'h1', pct: undefined, hot: undefined, rules: ['r_cash'] });
  assert.equal(cashActive(cam, t), true);
  t += STEP; await see(cam, t, [{ at: [0.5, 0.7], cash: 0.1 }], opts([]));
  assert.equal(marksAt(cam, t).find(o => o.hand).pct, 10);
  assert.equal(stateAt(cam, t), 'idle');
  assert.match(watchText(cam, t), /Now: hand 1, at the bottom center \(50%, 70%\), holds no bank notes the model can see \(what is in and around it is 10% like bank notes/, 'the AI is told what the hand does not hold');
  assert.match(watchText(cam, t), /It has seen no bank notes in any hand here in the last half minute/);
  // It picks up bank notes: red, with the cash's box around it, and the state says cash is in view.
  for (let i = 0; i < 5; i++) { t += STEP; await see(cam, t, [{ at: [0.5, 0.7], cash: 0.95 }], opts([])); }
  const marks = marksAt(cam, t), hand = marks.find(o => o.hand), cash = marks.find(o => o.cash);
  assert.equal(hand.hot, true); assert.ok(hand.pct >= 50);
  assert.deepEqual({ label: cash.label, id: cash.id, note: cash.note }, { label: 'cash', id: 'c1', note: `${hand.pct}%` });
  assert.ok(cash.box[2] > hand.box[2] && Math.abs(cash.box[0] + cash.box[2] / 2 - 0.5) < 0.002, 'the cash box is around the hand');
  assert.deepEqual(marks.find(o => o.state), { label: 'cash', rules: ['r_cash'], note: STATES.view, state: 'view' });
  assert.match(watchText(cam, t), /hand 1 holds bank notes \(\d+% like bank notes to the server's model\) at the bottom center/);
});

test('cash put into the register is normal: no look is asked for', async () => {
  const cam = 'c_register'; let t = T0;
  for (let i = 0; i <= 4; i++) { t += STEP; await see(cam, t, [{ at: lerp(OUT, IN, i / 4), cash: 0.9 }]); }
  assert.equal(stateAt(cam, t), 'inside');
  for (let i = 0; i < 5; i++) { t += STEP; await see(cam, t, [{ at: IN, cash: 0.02 }]); }
  assert.equal(stateAt(cam, t), 'stored');
  assert.equal(reports.filter(r => r.camId === cam).length, 0);
  assert.match(watchText(cam, t), /hand 1 held bank notes that went out of sight inside a register zone .* \(into the register or the cash drawer: normal\)/);
  for (let i = 0; i < 12; i++) { t += STEP; await see(cam, t, [{ at: IN, cash: 0.02 }]); }
  assert.equal(stateAt(cam, t), 'idle');
  assert.equal(watchStatus(cam).register, 1);
});

test('cash taken from a register zone that goes out of sight outside it: a look is asked for, once', async () => {
  const cam = 'c_taken'; let t = T0;
  await see(cam, t, [{ at: lerp(IN, OUT, 0.2) }]);
  for (let i = 0; i < 4; i++) { t += STEP; await see(cam, t, [{ at: IN, cash: 0.9 }]); }           // takes bank notes at the register
  for (let i = 1; i <= 4; i++) { t += STEP; await see(cam, t, [{ at: lerp(IN, OUT, i / 4), cash: 0.9 }]); } // carries them away
  assert.equal(stateAt(cam, t), 'outside');
  assert.equal(reports.filter(r => r.camId === cam).length, 0, 'cash in a hand in plain sight is no reason for a look');
  for (let i = 0; i < 12; i++) { t += STEP; await see(cam, t, [{ at: OUT, cash: 0.03 }]); }        // the hand closes: out of sight
  const mine = reports.filter(r => r.camId === cam);
  assert.equal(mine.length, 1);
  assert.deepEqual({ id: mine[0].id, label: mine[0].label, end: mine[0].end }, { id: 'h1', label: 'cash', end: 'hand' });
  assert.match(mine[0].reason, /^the server's hand and cash detector .* saw hand 1 held bank notes inside a register zone .* and took them out of the register zones, where they went out of sight .* at the bottom center \(40%, 70%\), while the hand stayed in view .*; no hand nearby showed them afterwards$/);
  assert.match(watchText(cam, t), /Now: hand 1, at the bottom center \(40%, 70%\), outside the register zones, holds no bank notes the model can see [^.]*\. Before: hand 1 held bank notes inside a register zone/);
  const s = watchStatus(cam);
  assert.deepEqual({ held: s.held, lost: s.lost, reported: s.reported, handed: s.handed }, { held: 1, lost: 1, reported: 1, handed: 0 });
});

test('cash handed to another hand is no reason for a look', async () => {
  const cam = 'c_handed'; let t = T0;
  const other = [0.45, 0.75];
  await see(cam, t, [{ at: lerp(IN, OUT, 0.2) }, { at: [0.3, 0.9] }]);
  for (let i = 0; i < 4; i++) { t += STEP; await see(cam, t, [{ at: IN, cash: 0.9 }, { at: lerp([0.3, 0.9], other, i / 3) }]); }
  for (let i = 1; i <= 4; i++) { t += STEP; await see(cam, t, [{ at: lerp(IN, OUT, i / 4), cash: 0.9 }, { at: other }]); }
  assert.equal(stateAt(cam, t - STEP * 2) === 'outside' || stateAt(cam, t) === 'outside', true);
  // The customer's hand takes the change: the first hand shows none, the other one does.
  for (let i = 0; i < 10; i++) { t += STEP; await see(cam, t, [{ at: OUT, cash: 0.03 }, { at: other, cash: 0.92 }]); }
  assert.equal(reports.filter(r => r.camId === cam).length, 0);
  assert.equal(watchStatus(cam).handed, 1);
  assert.match(watchText(cam, t), /hand 2 showed bank notes there right after \(handed over, as with a customer's change\)/);
  // The customer puts it away: that hand never held cash inside a register zone, so nothing is reported.
  for (let i = 0; i < 12; i++) { t += STEP; await see(cam, t, [{ at: OUT, cash: 0.03 }, { at: other, cash: 0.02 }]); }
  assert.equal(reports.filter(r => r.camId === cam).length, 0);
  assert.equal(stateAt(cam, t - STEP * 6), 'lost');
});

test("the AI's cash marks are scored by the bank note model; without the model nothing is known", async () => {
  scene = { hands: [], cells: [0.93, 0.04] };
  assert.deepEqual(await cashScores(JPEG, [[0.1, 0.8, 0.05, 0.05], [0.5, 0.4, 0.1, 0.05]]), [0.93, 0.04]);
  assert.equal(await cashScores(JPEG, []), null);
  fail = true;
  assert.equal(await cashScores(JPEG, [[0.1, 0.8, 0.05, 0.05]]), null);
  fail = false;
});

test('a hand that holds still is drawn when it is on a person the tracker follows', async () => {
  const cam = 'c_still'; let t = T0;
  const clerk = { label: 'person', score: 0.9, box: [0.55, 0.4, 0.3, 0.5] };
  // A clerk with a phone in both hands: the palm model finds the hand, which never moves.
  for (let i = 0; i < 4; i++) { t += STEP; follow(cam, [clerk], t); await see(cam, t, [{ at: [0.7, 0.6], cash: 0.03 }], opts([])); }
  const hand = marksAt(cam, t).find(o => o.hand);
  assert.ok(hand, 'drawn, though it has not moved');
  assert.deepEqual([hand.label, hand.pct, hand.hot], ['hand 1', 3, undefined]);
  assert.equal(marksAt(cam, t).some(o => o.cash), false, 'a phone is no cash: no cash box');
  // What the palm model takes for a hand on the counter, on nobody, is still not one.
  await see(cam, t += STEP, [{ at: [0.7, 0.6], cash: 0.03 }, { at: [0.1, 0.1] }], opts([]));
  assert.deepEqual(marksAt(cam, t).filter(o => o.hand).map(o => o.label), ['hand 1']);
  // The look's picture gets the hand as it stood then (analyzer.js lookDrawn draws it for the AI).
  assert.deepEqual(watchAt(cam, t).map(o => [o.label, o.pct]), [['hand 1', 3]]);
  assert.deepEqual(watchAt(cam, t - 60e3), [], 'nothing from long before');
});

test('the cameras take turns: one refused a picture gets the next before a camera that just had one', async () => {
  const a = 'c_turn_a', b = 'c_turn_b'; let t = T0 + 1e6;
  await see(a, t += STEP, []); await see(b, t += STEP, []);
  // The detector refuses camera A's picture (busy): its turn is still owed.
  fail = true;
  assert.equal(cashWatch(a, JPEG, t += STEP, opts()), true);
  await new Promise(r => setImmediate(r));
  fail = false;
  assert.equal(cashWatch(b, JPEG, t += STEP, opts()), false, 'B had the last picture: A goes first');
  await see(a, t += 10, []);
  await see(b, t += 10, []);
  assert.deepEqual([watchStatus(a).pictures, watchStatus(b).pictures], [2, 2]);
});

test('a cash alert needs bank notes the server saw: in a hand lately, or in the picture at its hands or around its people', async () => {
  const cam = 'c_proof', t = T0 + 2e6, person = [0.5, 0.3, 0.3, 0.5];
  // A clerk holding a phone: a hand that is no cash, and nothing like bank notes around the person.
  scene = { hands: [{ at: [0.7, 0.6], cash: 0.03 }], cells: Array(12).fill(0.2) };
  assert.equal(await cashEvidence(cam, JPEG, t, { people: [person] }), false, 'looked everywhere: none');
  // Without the models, nothing is known: the alert goes out.
  fail = true;
  assert.equal(await cashEvidence(cam, JPEG, t, { people: [person] }), null);
  fail = false;
  // Bank notes in a hand of the picture, though that hand never moved.
  scene = { hands: [{ at: [0.7, 0.6], cash: 0.9 }], cells: [] };
  assert.equal(await cashEvidence('c_proof_hand', JPEG, t), true);
  // No hand found (small, far), but a cut around the person looks like bank notes.
  scene = { hands: [], cells: [0.1, 0.1, 0.45] };
  assert.equal(await cashEvidence('c_proof_cut', JPEG, t, { people: [person] }), true);
  // Seen once, it counts for a minute: cash already in a pocket at the look's moment.
  scene = { hands: [], cells: [] };
  assert.equal(await cashEvidence('c_proof_cut', JPEG, t + 50e3, { people: [] }), true);
  assert.equal(await cashEvidence('c_proof_cut', JPEG, t + 70e3, { people: [] }), false);
  // A mark of the AI's the bank note model is sure of counts too.
  assert.equal(await cashEvidence('c_proof_mark', JPEG, t, { sure: true }), true);
  // And cash the watch saw in a hand a moment before.
  let u = t; const hot = 'c_proof_hot';
  for (let i = 0; i < 5; i++) { u += STEP; await see(hot, u, [{ at: lerp(OUT, IN, i / 4), cash: 0.95 }]); }
  scene = { hands: [], cells: [] };
  assert.equal(await cashEvidence(hot, JPEG, u + 20e3), true);
});

// The detector's threads (server/detector.js; here because this file loads that module): how many a server runs,
// which one a picture goes to, and when one more picture is refused.
test('the detector runs a thread for every four cores, three at most; a picture goes to the thread with the fewest waiting, and is refused by its priority', () => {
  assert.deepEqual([1, 2, 4, 7, 8, 12, 16, 64].map(n => poolSize(n, 32000)), [1, 1, 1, 1, 2, 3, 3, 3]);
  assert.deepEqual([4000, 8000, 32000].map(mb => poolSize(12, mb)), [1, 2, 3], 'no more than half the memory holds (1.7 GB a thread)');
  assert.equal(pickThread([2, 0, 1], 2), 1);
  assert.equal(pickThread([1, 1], 2), 0);
  assert.equal(pickThread([], 2), -1);
  assert.equal(pickThread([Infinity, 1], 2), 1);   // a thread that loads its models gets no picture
  assert.equal(pickThread([Infinity], 6), -1);
  const [check, low, cash] = [queueLimit(false, false), queueLimit(true, false), queueLimit(true, true)];
  assert.ok(low < cash && cash < check);
  assert.equal(pickThread([low, low], low), -1);   // the tracker's picture: every thread has enough waiting
  assert.equal(pickThread([low, low], cash), 0);   // the cash watch's still goes
  assert.equal(pickThread([cash, cash], cash), -1);
  assert.equal(pickThread([cash, low], check), 1); // the check's own waits behind them
});
