// The CPU tuning (server/tuning.js): the layouts measured on a processor, the one chosen from the measurements, and
// that the choice is kept for that processor only. The detector itself is not run: a stand-in gives each layout's
// numbers. Run with: npm test
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-tuning-test-'));
process.env.DATA_DIR = DATA;
const { candidates, choose, tune, savedTuning, processor } = await import('../server/tuning.js');
after(() => fs.rmSync(DATA, { recursive: true, force: true }));

test('the layouts measured: model threads of 1, 2 or 4, at most the cores less two in all, and what the memory holds', () => {
  const eight = candidates(8, 32000);
  assert.deepEqual(eight.filter(c => c.threads === 1).map(c => c.workers), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(eight.filter(c => c.threads === 2).map(c => c.workers), [1, 2, 3]);
  assert.deepEqual(eight.filter(c => c.threads === 4).map(c => c.workers), [1]);
  assert.ok(eight.every(c => c.threads * c.workers <= 6));
  assert.deepEqual(candidates(2, 32000), [{ threads: 1, workers: 1 }, { threads: 1, workers: 2 }, { threads: 2, workers: 1 }], 'a small server: two threads in all');
  assert.deepEqual(candidates(8, 8000).map(c => c.workers), [1, 2, 1, 2, 1], '8 GB: two detector threads at most (1.7 GB each, half the memory)');
  assert.deepEqual(candidates(8, 3000), [{ threads: 1, workers: 1 }, { threads: 2, workers: 1 }, { threads: 4, workers: 1 }], 'always one');
});

test('the choice: the most pictures a second; within 5 % of it, the quickest picture, then the fewest threads', () => {
  const r = (threads, workers, perSecond, ms) => ({ threads, workers, perSecond, ms });
  assert.deepEqual(choose([r(1, 2, 30, 60), r(2, 2, 45, 44), r(1, 4, 44, 80), r(2, 3, 46, 60)]), r(2, 2, 45, 44), '45 is within 5 % of 46, and quicker');
  assert.deepEqual(choose([r(1, 1, 20, 50), r(2, 1, 20, 50)]), r(1, 1, 20, 50), 'the same: the fewer threads');
  assert.equal(choose([r(1, 1, 0, 0)]), null, 'nothing ran');
});

test('a tuning is saved for its processor and read back; a failed layout counts as none', async () => {
  assert.equal(savedTuning(), null, 'never tuned');
  const t = await tune(async (threads, workers) => { if (threads === 4) throw new Error('too many'); return { perSecond: Math.min(threads * workers, 3) * 10 + threads, ms: 40 * threads }; });
  assert.deepEqual([t.cpu, t.cores], [processor().cpu, processor().cores]);
  assert.ok(t.results.some(x => x.error === 'too many' && x.perSecond === 0));
  assert.deepEqual(savedTuning(), t);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(DATA, 'tuning.json'), 'utf8')).workers, t.workers);
  await assert.rejects(tune(async () => { throw new Error('no model'); }), /could not be measured: no model/);
});
