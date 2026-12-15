// A stream that cannot be read (server/stream.js): it says 'error' with the reason, and keeps saying so while it
// tries again and when it is only connected anew (the AI's watchdog), so nothing that reads the status (the server's
// health, the pages' online counts) takes a retry for a stream that is fine. It starts fresh when the camera's
// settings changed. The camera here is an RTSP address on this machine that hangs up on every connection, so each
// try fails at once. Run with: npm test
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-stream-test-'));
const { db } = await import('../server/db.js');
const { follow, restartProfile, restartCamera, pipelineStats, cameraStatus, streamCounts, stopAll } = await import('../server/stream.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (what, ok, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (ok()) return; assert.fail(`timed out waiting for ${what}`); };
const device = net.createServer(s => s.destroy());
const CAM = 'c_unreachable', KEY = `${CAM}:sub`;
const stat = () => pipelineStats().find(p => p.key === KEY);
let unfollow = () => {};
after(() => { unfollow(); stopAll(); device.close(); });

test('a stream that cannot be read stays "error" while it retries and when it is connected anew; new settings start it fresh', async () => {
  await new Promise(r => device.listen(0, '127.0.0.1', r));
  db.cameras.push({ id: CAM, name: 'Unreachable', siteId: db.sites[0]?.id, sourceType: 'rtsp', url: `rtsp://127.0.0.1:${device.address().port}/none`, enabled: true, ai: { enabled: false } });
  const seen = [], said = [];
  unfollow = follow(CAM, 'sub', null, s => { seen.push(s.status); said.push(s.error); });
  assert.deepEqual(seen, ['starting'], 'before its first try has ended it is starting');
  await until('the first failure', () => seen.includes('error'));
  assert.ok(stat().error, 'with the reason');

  // Two more tries (2 s and 4 s after the failures before them): the stream never says it is starting again.
  const tries = streamCounts.restarts;
  await until('two more tries', () => streamCounts.restarts >= tries + 2);
  assert.deepEqual(seen.filter(s => s !== 'error'), ['starting'], 'no status but error since the first failure');
  assert.deepEqual([stat().status, cameraStatus(CAM).status], ['error', 'error'], 'the stream and its camera count as not delivering');

  // Connected anew with nothing changed (the AI's watchdog): the new pipeline is the same failed stream.
  const why = stat().error;
  seen.length = said.length = 0;
  restartProfile('sub', [CAM], true);
  await until('the new pipeline', () => seen.length);
  assert.deepEqual([seen[0], said[0]], ['error', why], 'still error, with what it failed with');
  await until('its first try', () => streamCounts.restarts >= tries + 3);
  assert.ok(seen.every(s => s === 'error'), 'and through its tries');

  // The camera's settings changed: what the old address failed with says nothing about the new one.
  seen.length = 0;
  restartCamera(CAM);
  await until('the pipeline of the new settings', () => seen.length);
  assert.equal(seen[0], 'starting', 'a fresh start');
});
