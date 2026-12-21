// Face recognition's bookkeeping (server/faces.js), without the models: signatures are given. The same face from one
// frame to the next is one person even when it no longer matches (tracks), without becoming one of their signatures;
// nothing is merged automatically, a person's look-alikes are listed instead; sightings go after FACE_DAYS, and an
// unknown person with them. The people seen around an alert. What a person's card shows.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-faces-test-'));
const { db, faceDb } = await import('../server/db.js');
const { recognize, cleanup, similarPeople, facesAround, personView } = await import('../server/faces.js');
const { dayOf, dayStart } = await import('../public/js/time.js');
const { FACE_DAYS } = await import('../server/config.js');

const T0 = Date.now() - 3600e3;
db.sites.push({ id: 's_t', name: 'Test' });
db.cameras.push({ id: 'cA', siteId: 's_t', enabled: true }, { id: 'cB', siteId: 's_t', enabled: true });
// A unit signature: cos of the angle to axis i, the rest on axis j.
const sig = (i, c = 1, j = i + 1) => { const e = new Float32Array(512); e[i] = c; e[j] = Math.sqrt(1 - c * c); return e; };
const face = (emb, box = [400, 200, 90, 90]) => ({ box, score: 0.95, frontal: 1, blur: 0.5, emb, thumb: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) });
const frame = (camId, t, ...faces) => recognize({ camId, t, jpeg: Buffer.alloc(0) }, { width: 1280, height: 720, faces });
const reset = () => { faceDb.people.length = 0; };

test('the same face in the next frame stays one person when its signature no longer matches', () => {
  reset();
  frame('cA', T0, face(sig(0)));
  frame('cA', T0 + 1000, face(sig(0, 0.25), [410, 205, 88, 88])); // turned away: 0.25 alike, under the 0.40 a match needs
  assert.equal(faceDb.people.length, 1, 'no second entry');
  assert.equal(faceDb.people[0].templates.length, 1, 'a tracked face is a sighting, not a signature: a wrong track cannot change who they look like');
  // Far from where the face was, or long after: a new person.
  frame('cA', T0 + 2000, face(sig(10), [1000, 200, 90, 90]));
  frame('cA', T0 + 60000, face(sig(20)));
  assert.equal(faceDb.people.length, 3);
});

test('one face that matches two entries is a sighting of the closer one; nothing is merged, the look-alike is listed', () => {
  reset();
  const x = sig(30), y = sig(30, 0.35, 31); // 0.35 alike: two entries
  frame('cA', T0, face(x));
  frame('cB', T0 + 600e3, face(y));
  const [a, b] = faceDb.people;
  const z = new Float32Array(512); z[30] = x[30] * 1.1 + y[30]; z[31] = y[31];
  const n = Math.hypot(z[30], z[31]); z[30] /= n; z[31] /= n; // alike to both, a bit more to x
  frame('cB', T0 + 1200e3, face(z));
  assert.deepEqual(faceDb.people, [a, b], 'still two entries');
  assert.equal(a.sightings.length, 2);
  assert.equal(similarPeople(a)[0].person, b, "a person's page lists the look-alike to merge by hand");
});

test('a signature of another face model matches nothing: a saved person not given a new one yet is not that face', () => {
  reset();
  const old = new Float32Array(128); old[0] = 1; // the model before InsightFace's made 128 numbers
  frame('cA', T0, face(old));
  frame('cA', T0 + 600e3, face(sig(0), [900, 200, 90, 90])); // 512 numbers, the same first one
  assert.equal(faceDb.people.length, 2, 'not matched to the old signature');
  assert.equal(similarPeople(faceDb.people[1]).length, 0, 'and no look-alike of it');
});

test('a blurred face never starts a new person or becomes a signature; a sharp one does, and keeps the picture', () => {
  reset();
  const x = sig(40), blurred = { ...face(x), blur: 0.8 };
  frame('cA', T0, blurred);
  assert.equal(faceDb.people.length, 0, 'nobody new from a smeared face');
  frame('cA', T0 + 60e3, face(x));
  const [p] = faceDb.people, cover = p.cover;
  assert.equal(p.templates.length, 1);
  frame('cA', T0 + 61e3, { ...face(sig(40, 0.7)), blur: 0.8 }); // matches, but blurred
  assert.equal(p.templates.length, 1, 'not learned');
  assert.equal(p.cover, cover, 'the sharp picture stays the cover');
  assert.equal(p.sightings[0].n, 2, 'still counted as seen');
});

test("a person's card shows the sighting that ended last, not the best picture; a limited user only what they may see", () => {
  reset();
  frame('cA', T0, face(sig(50)));                // the best picture: a big face
  frame('cB', T0 + 5e3, face(sig(50), [400, 200, 60, 60]));
  frame('cA', T0 + 20e3, face(sig(50)));          // the visit on cA goes on after the one on cB began
  const [p] = faceDb.people, v = personView(p);
  assert.equal(p.sightings[0].camId, 'cB', 'the sighting that started last');
  assert.deepEqual([v.last.camId, v.last.t, v.lastCamId], ['cA', T0 + 20e3, 'cA'], 'the one that ended last');
  assert.equal(v.last.thumb, p.sightings.find(s => s.camId === 'cA').thumb);
  assert.notEqual(v.last.thumb, v.cover);
  const onlyB = personView(p, true, s => s.camId === 'cB');
  assert.deepEqual([onlyB.last.camId, onlyB.sightings.length], ['cB', 1]);
  assert.equal(personView(p, false, () => false).last, null, 'nothing they may see');
  // The Faces page's period (api.js /faces from/to): a visit that overlaps it counts, the one that ended last shows.
  const inPeriod = (from, to) => s => s.t <= to && s.last >= from;
  assert.equal(personView(p, false, inPeriod(T0 + 5e3, T0 + 6e3)).last.camId, 'cA', 'both visits overlap 5-6 s; cA ended last');
  assert.equal(personView(p, false, inPeriod(T0 + 21e3, Infinity)).last, null, 'not seen since: not listed');
  assert.equal(personView(p, false, inPeriod(0, T0 - 1)).last, null, 'not seen before');
});

test(`sightings go after ${FACE_DAYS} days, and an unknown person goes with the last one`, () => {
  reset();
  const old = Date.now() - (FACE_DAYS + 1) * 864e5;
  frame('cA', old, face(sig(70)));
  frame('cA', old, face(sig(80), [100, 100, 90, 90]));
  frame('cA', Date.now(), face(sig(80), [100, 100, 90, 90]));
  frame('cB', old, face(sig(90)));
  const [gone, kept, named] = faceDb.people;
  named.name = 'Sam';
  assert.equal(kept.sightings.length, 2);
  cleanup();
  assert.ok(!faceDb.people.includes(gone), 'unknown, nothing left: deleted');
  assert.equal(kept.sightings.length, 1, 'the old sighting went, the new one stays');
  assert.ok(faceDb.people.includes(named) && named.sightings.length === 0, 'a named person stays without their old sightings');
});

test('the people seen around an alert, nearest first', () => {
  reset();
  // Noon (New York) 4 days ago, then a day and an hour later each time.
  const noon = dayStart(dayOf(Date.now() - 4 * 864e5)) + 12 * 3600e3, at = ts => ts.map(t => ({ t, last: t, n: 1, camId: 'cA', siteId: 's_t' }));
  const often = () => at([0, 1, 2, 3].map(k => noon + k * (864e5 + 3600e3)));
  faceDb.people.push({ id: 'p1', siteId: 's_t', count: 40, sightings: often() }, { id: 'p2', siteId: 's_t', count: 40, list: 'Employee', sightings: often() },
    { id: 'p3', siteId: 's_t', count: 40, sightings: often() }, { id: 'p4', siteId: 's_t', count: 3, sightings: at([noon + 7200e3, noon + 3 * 3600e3]) },
    { id: 'p5', siteId: 's_other', count: 40, sightings: often() });
  // An alert just after noon: p4, seen two hours later, is not around it; the others, seen at noon, are (the site's).
  const T = noon + 90e3;
  assert.deepEqual(facesAround({ time: T, siteId: 's_t' }).map(x => x.person.id), ['p1', 'p2', 'p3']);
  faceDb.people.find(p => p.id === 'p4').sightings.push(...at([T + 30e3]));
  assert.deepEqual(facesAround({ time: T, siteId: 's_t' }).map(x => x.person.id), ['p4', 'p1', 'p2', 'p3'], 'seen 30 s after it: nearest');
  reset();
});
