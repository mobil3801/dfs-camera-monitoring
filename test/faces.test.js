// Face recognition's bookkeeping (server/faces.js), without the models: signatures are given. The same face from one
// frame to the next is one person even when it no longer matches (tracks), without becoming one of their signatures;
// nothing is merged automatically, a person's look-alikes are listed instead; no face found is dropped: one too
// blurred or unsure to recognize anyone by starts an unclear person, whom a clear face of the same visit takes over;
// sightings go after FACE_DAYS, and an unknown person with them. The people seen around an alert. What a person's
// card shows. Each site numbers its own people from 1 and keeps their pictures in its own folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-faces-test-'));
const { db, faceDb } = await import('../server/db.js');
const { recognize, cleanup, similarPeople, facesAround, personView, removePerson, renumber } = await import('../server/faces.js');
const { dayOf, dayStart } = await import('../public/js/time.js');
const { FACE_DAYS, storedPath } = await import('../server/config.js');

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

test('a blurred face that matches nobody is kept as an unclear person nobody is matched to; a clear face of the same visit makes the entry a person', () => {
  reset();
  const x = sig(40), blurred = { ...face(x), blur: 0.8 };
  frame('cA', T0, blurred);
  const [u] = faceDb.people;
  assert.ok(u.unclear && u.sightings.length === 1 && personView(u).unclear, 'the customer is listed, with the picture');
  frame('cB', T0 + 600e3, { ...face(x), score: 0.55 }); // an unsure face is not a clear one either
  assert.equal(faceDb.people.length, 2, 'the same face ten minutes later is not matched to an unclear entry: a second one');
  frame('cA', T0 + 620e3, { ...face(sig(40, 0.6)), blur: 0.8 }); // within the visit, alike as a person's faces must be: the same entry
  frame('cA', T0 + 621e3, { ...face(sig(41), [700, 200, 90, 90]), blur: 0.8 }); // another blurred face: another entry
  assert.deepEqual([faceDb.people.length, faceDb.people[1].sightings.map(s => s.camId), faceDb.people[1].templates.length, !!faceDb.people[2].unclear], [3, ['cA', 'cB'], 1, true]);
  // A clear face that matches the second entry within the visit: it is that person, known by the clear face from here on.
  frame('cB', T0 + 630e3, face(x, [900, 300, 90, 90]));
  const p = faceDb.people[1];
  assert.equal(faceDb.people.length, 3);
  const onB = () => p.sightings.find(s => s.camId === 'cB').n;
  assert.deepEqual([!!p.unclear, p.templates.length, p.sightings.length, onB()], [false, 1, 2, 2]);
  const cover = p.cover;
  frame('cB', T0 + 631e3, { ...face(sig(40, 0.7), [900, 300, 90, 90]), blur: 0.8 }); // matches, but blurred
  assert.equal(p.templates.length, 1, 'not learned');
  assert.equal(p.cover, cover, 'the sharp picture stays the cover');
  assert.equal(onB(), 3, 'still counted as seen');
  assert.ok(u.unclear && faceDb.people.includes(u), 'the entry of ten minutes before stays as it is');
});

test('an unclear entry made a moment before a known person is recognized at the same place becomes their sighting', () => {
  reset();
  frame('cB', T0, face(sig(60)));                                              // known: a clear face on another camera
  frame('cA', T0 + 300e3, { ...face(sig(60, 0.3, 61)), blur: 0.8 });           // coming in: blurred, 0.3 alike, matches nobody
  assert.deepEqual(faceDb.people.map(p => !!p.unclear), [false, true]);
  frame('cA', T0 + 301e3, face(sig(60), [405, 204, 90, 90]));                  // the same place a second later: clearly the known person
  const [k] = faceDb.people;
  assert.equal(faceDb.people.length, 1, 'one entry for the one customer');
  assert.deepEqual(k.sightings.map(s => [s.camId, s.t, s.last, s.n]), [['cA', T0 + 300e3, T0 + 301e3, 2], ['cB', T0, T0, 1]]);
  assert.deepEqual([k.count, k.templates.length, k.firstSeen, k.lastSeen], [2, 1, T0, T0 + 301e3], "the blurred face's signature is not theirs");
});

test('a blurred face where an unclear one was a moment ago is the same entry, and its first clear face there makes it a person', () => {
  reset();
  const T = T0 + 1200e3; // after the frames above: a camera's frames come in the order of their time
  frame('cA', T, { ...face(sig(100)), blur: 0.8 });
  frame('cA', T + 500, { ...face(sig(100, 0.9), [404, 203, 90, 90]), blur: 0.8 });
  assert.deepEqual([faceDb.people.length, faceDb.people[0].sightings[0].n, faceDb.people[0].templates.length], [1, 2, 1]);
  frame('cA', T + 1000, face(sig(100, 0.3), [408, 206, 90, 90])); // clear, 0.3 alike to the blurred signature: here by its place
  const [p] = faceDb.people;
  assert.deepEqual([faceDb.people.length, !!p.unclear, p.templates.length, p.sightings[0].n], [1, false, 1, 3]);
  frame('cB', T + 900e3, face(sig(100, 0.3))); // the clear signature is the one they are known by
  assert.deepEqual([faceDb.people.length, p.sightings.length], [1, 2]);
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

test('each site numbers its own people from 1 and keeps their pictures in its own folder', () => {
  reset(); for (const id of Object.keys(faceDb.seqs)) delete faceDb.seqs[id];
  db.sites.push({ id: 's_u', name: 'Other store' });
  db.cameras.push({ id: 'cU', siteId: 's_u', enabled: true });
  const T = T0 + 3000e3; // after the frames above
  frame('cA', T, face(sig(100)));
  frame('cU', T + 1e3, face(sig(100)));                        // the same face in another site: that site's own person
  frame('cU', T + 2e3, face(sig(110), [1000, 200, 90, 90]));
  frame('cA', T + 3e3, face(sig(120), [1000, 200, 90, 90]));
  frame('cU', T + 60e3, face(sig(130), [200, 500, 90, 90]));
  assert.deepEqual(faceDb.people.map(p => [p.siteId, p.num]), [['s_t', 1], ['s_u', 1], ['s_u', 2], ['s_t', 2], ['s_u', 3]]);
  assert.deepEqual(faceDb.seqs, { s_t: 2, s_u: 3 });
  for (const p of faceDb.people) {
    assert.ok(p.cover && fs.existsSync(storedPath(p.siteId, 'images', p.cover)), `Person #${p.num} of ${p.siteId}: the cover is in the site's folder`);
    assert.equal(fs.existsSync(storedPath(p.siteId === 's_t' ? 's_u' : 's_t', 'images', p.cover)), false, 'and in no other');
  }
  // A number is never given twice in a site: the last person deleted, the next one still gets the next number.
  removePerson(faceDb.people.find(p => p.siteId === 's_u' && p.num === 3));
  frame('cU', T + 120e3, face(sig(140), [600, 500, 90, 90]));
  assert.deepEqual(faceDb.people.filter(p => p.siteId === 's_u').map(p => p.num), [1, 2, 4]);
  // People who come into a site (one site moved into another) get its next numbers, in the order they had.
  const moved = faceDb.people.filter(p => p.siteId === 's_u');
  for (const p of moved) p.siteId = 's_t';
  renumber(moved);
  assert.deepEqual(faceDb.people.map(p => p.num).sort((a, b) => a - b), [1, 2, 3, 4, 5]);
  assert.deepEqual(moved.map(p => p.num), [3, 4, 5]);
});
