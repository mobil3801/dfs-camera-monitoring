// Face recognition's bookkeeping (server/faces.js), without the models: signatures are given. The same face from one
// frame to the next is one person even when it no longer matches (tracks); one face that matches two unknown entries
// merges them; the dedupe sweep merges unknown entries seen close in time whose signatures are alike, never named or
// watchlist people; sightings go after FACE_DAYS, and an unknown person with them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-faces-test-'));
const { db, faceDb } = await import('../server/db.js');
const { recognize, dedupe, cleanup, similarPeople } = await import('../server/faces.js');
const { FACE_DAYS } = await import('../server/config.js');

const T0 = Date.now() - 3600e3;
db.sites.push({ id: 's_t', name: 'Test' });
db.cameras.push({ id: 'cA', siteId: 's_t', enabled: true }, { id: 'cB', siteId: 's_t', enabled: true });
// A unit signature: cos of the angle to axis i, the rest on axis j.
const sig = (i, c = 1, j = i + 1) => { const e = new Float32Array(128); e[i] = c; e[j] = Math.sqrt(1 - c * c); return e; };
const face = (emb, box = [400, 200, 90, 90]) => ({ box, score: 0.95, frontal: 1, sharp: 80, emb, thumb: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) });
const frame = (camId, t, ...faces) => recognize({ camId, t, jpeg: Buffer.alloc(0) }, { width: 1280, height: 720, faces });
const reset = () => { faceDb.people.length = 0; };

test('the same face in the next frame stays one person when its signature no longer matches', () => {
  reset();
  frame('cA', T0, face(sig(0)));
  frame('cA', T0 + 1000, face(sig(0, 0.25), [410, 205, 88, 88])); // turned away: 0.25 alike, under the 0.40 a match needs
  assert.equal(faceDb.people.length, 1, 'no second entry');
  assert.equal(faceDb.people[0].templates.length, 2, 'the new angle is learned');
  // Far from where the face was, or long after: a new person.
  frame('cA', T0 + 2000, face(sig(10), [1000, 200, 90, 90]));
  frame('cA', T0 + 60000, face(sig(20)));
  assert.equal(faceDb.people.length, 3);
});

test('one face that matches two unknown entries merges them into the older one', () => {
  reset();
  const x = sig(30), y = sig(30, 0.35, 31); // 0.35 alike: two entries
  frame('cA', T0, face(x));
  frame('cB', T0 + 600e3, face(y));
  assert.equal(faceDb.people.length, 2);
  const [older] = faceDb.people;
  const z = new Float32Array(128); z[30] = x[30] + y[30]; z[31] = y[31];
  const n = Math.hypot(z[30], z[31]); z[30] /= n; z[31] /= n; // 0.82 alike to both
  frame('cB', T0 + 1200e3, face(z));
  assert.equal(faceDb.people.length, 1);
  assert.equal(faceDb.people[0], older, 'the older entry keeps its number');
  assert.equal(faceDb.people[0].sightings.length, 3);
});

test('a watchlist or named person is never merged automatically', () => {
  reset();
  const x = sig(40), y = sig(40, 0.35, 41);
  frame('cA', T0, face(x));
  frame('cB', T0 + 600e3, face(y));
  faceDb.people[0].watch = true;
  const z = new Float32Array(128); z[40] = x[40] + y[40]; z[41] = y[41];
  const n = Math.hypot(z[40], z[41]); z[40] /= n; z[41] /= n;
  frame('cB', T0 + 1200e3, face(z));
  assert.equal(faceDb.people.length, 2);
});

test('the dedupe sweep merges alike unknown entries seen close in time, and only those', async () => {
  reset();
  frame('cA', T0, face(sig(50)));
  frame('cB', T0 + 1800e3, face(sig(50, 0.3, 51))); // 0.30 alike: a new entry at the time...
  frame('cA', T0 + 1900e3, face(sig(60)));
  frame('cB', T0 + 3000e3, face(sig(60, 0.3, 61)));
  // ...later each learned a signature that shows they are one person (0.6 alike)
  const [a, b, c, d] = faceDb.people;
  b.templates.push({ t: T0 + 1801e3, e: Buffer.from(sig(50, 0.6, 51).buffer).toString('base64'), pinned: false });
  d.templates.push({ t: T0 + 3001e3, e: Buffer.from(sig(60, 0.6, 61).buffer).toString('base64'), pinned: false });
  c.name = 'Alex'; // named: stays apart
  assert.equal(similarPeople(b)[0].person, a, 'a person page lists the look-alike first');
  await dedupe();
  assert.deepEqual(faceDb.people, [a, c, d]);
  assert.equal(a.sightings.length, 2);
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
