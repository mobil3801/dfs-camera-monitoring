// What keeps the server's one thread free (server/storage.js, server/db.js, server/metrics.js): a file saved without
// waiting for the disk is still whole, backed up and never an older version over a newer one; a long list of records
// is written a slice at a time and reads back as it was; and a held-up thread is measured and named by the function
// that holds it. Run with: npm test
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-storage-test-'));
process.env.DATA_DIR = DATA;
const { writeFileAtomic, writeFileAtomicAsync } = await import('../server/storage.js');
const { posLog, savePos, flushAll, db, saveDb } = await import('../server/db.js');
const { DB_DIR } = await import('../server/config.js');
const { measureThread } = await import('../server/metrics.js');
after(() => setTimeout(() => { fs.rmSync(DATA, { recursive: true, force: true }); process.exit(); }, 200));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const leftovers = dir => fs.readdirSync(dir).filter(f => f.endsWith('.tmp'));

test('a file saved without waiting for the disk: whole, the old version kept as .bak, text piece by piece', async () => {
  const file = path.join(DATA, 'out', 'a.json');
  assert.equal(await writeFileAtomicAsync(file, 'one', { backup: true }), file);
  async function* pieces() { yield 't'; await sleep(5); yield 'w'; yield 'o'; }
  await writeFileAtomicAsync(file, pieces(), { backup: true });
  assert.equal(fs.readFileSync(file, 'utf8'), 'two');
  assert.equal(fs.readFileSync(file + '.bak', 'utf8'), 'one');
  // unique: never over an existing file.
  const second = await writeFileAtomicAsync(file, Buffer.from('three'), { unique: true });
  assert.equal(path.basename(second), 'a-1.json');
  assert.equal(fs.readFileSync(file, 'utf8'), 'two');
  assert.deepEqual(leftovers(path.dirname(file)), []);
});

test('a write overtaken by a newer one is dropped: the file never goes back to an older version', async () => {
  const file = path.join(DATA, 'out', 'b.json');
  let newest = 1;
  const slow = writeFileAtomicAsync(file, 'older', { backup: true, current: () => newest === 1 });
  newest = 2; writeFileAtomic(file, 'newer', { backup: true }); // written at once meanwhile (a settings save, the server ending)
  assert.equal(await slow, null);
  assert.equal(fs.readFileSync(file, 'utf8'), 'newer');
  assert.deepEqual(leftovers(path.dirname(file)), []);
});

test('a long list of records is saved a slice at a time and reads back as it is; a save at once overtakes it', async () => {
  const record = i => ({ id: `t_${i}`, t: 1_800_000_000_000 - i, siteId: 's', type: 'sale', total: i / 100, items: [{ name: `item "${i}" \u00e9`, price: i / 100 }], note: 'x'.repeat(60) });
  posLog.items = Array.from({ length: 30000 }, (_, i) => record(i));
  posLog.extra = { kept: true }; // what a store holds beside its records is written with them
  savePos();
  let turns = 0; const beat = setInterval(() => turns++, 1);
  await sleep(2600); clearInterval(beat);
  const file = path.join(DB_DIR, 'pos.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), posLog);
  assert.ok(turns > 50, `the thread stayed free while it was written (${turns} turns)`);
  // More records, saved, and the server ends before that write is due: the file has them all.
  posLog.items.unshift(record('new'));
  savePos(); flushAll();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).items[0].id, 't_new');
  await sleep(300);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).items.length, 30001, 'no older version after it');
  // db.json (not a record list) goes the same way, whole.
  db.audit.unshift({ t: 1, msg: 'kept', type: 'activity', user: 'test', ip: '' });
  saveDb(0); await sleep(300);
  assert.equal(JSON.parse(fs.readFileSync(path.join(DB_DIR, 'db.json'), 'utf8')).audit[0].msg, 'kept');
  assert.ok(fs.existsSync(path.join(DB_DIR, 'db.json.bak')));
  assert.deepEqual(leftovers(DB_DIR), []);
});

test('a held-up thread is measured: the function that holds it is named with its share', async () => {
  function holdsTheThread(ms) { const until = Date.now() + ms; let n = 0; while (Date.now() < until) n += Math.sqrt(n + 1); return n; }
  const busy = setInterval(() => holdsTheThread(40), 50);
  const b = await measureThread(600);
  clearInterval(busy);
  assert.ok(b && b.busy >= 40, `busy most of the time (${b?.busy}%)`);
  assert.match(b.top[0].what, /^storage\.test\.js holdsTheThread, line \d+$/);
  assert.ok(b.top[0].share >= 40, `its share of the time (${b.top[0].share}%)`);
  // A file written and flushed on the thread: the app's function that did the disk's work, and who called it.
  function savesOnTheThread() { for (let i = 0; i < 40; i++) writeFileAtomic(path.join(DATA, 'out', 'c.bin'), Buffer.alloc(2e6, i)); }
  const m = measureThread(400); await sleep(20); savesOnTheThread();
  const w = (await m).top.find(x => /^storage\.js commitTemp, line \d+$/.test(x.what));
  assert.ok(w && w.share >= 15 && w.in === 'fsync' && w.from === 'storage.test.js savesOnTheThread', `the flush is in the list, with its caller (${JSON.stringify((await m).top)})`);
});
