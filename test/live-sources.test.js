// The AI reads whichever live source of a camera answers (server/stream.js liveSources): RTSP, else the recorder's
// HTTP live stream, else its HTTP snapshots once a second. The camera here has an RTSP address on this machine that
// hangs up on every connection, an HTTP live stream URL that answers 404 and a snapshot URL that gives a JPEG, so its
// AI stream must end up on the snapshots, say so, and have named what RTSP and the HTTP stream failed with.
// Run with: npm test
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-live-test-'));
const { db } = await import('../server/db.js');
const { FFMPEG } = await import('../server/config.js');
const { recorderUrl } = await import('../server/brands.js');
const { follow, liveSources, httpStreamUrl, rtspOverHttp, pipelineStats, aiVia, restartProfile, streamCounts, stopAll } = await import('../server/stream.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (what, ok, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (ok()) return; assert.fail(`timed out waiting for ${what}`); };
const listen = srv => new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

// One small gray JPEG, made by the ffmpeg the server uses.
const JPEG = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=160x120', '-frames:v', '1', '-f', 'mjpeg', 'pipe:1']).stdout;
const rtsp = net.createServer(s => s.destroy());
let snaps = 0;
const web = http.createServer((req, res) => {
  if (req.url.startsWith('/snap')) { snaps++; res.writeHead(200, { 'Content-Type': 'image/jpeg' }); return res.end(JPEG); }
  res.writeHead(404); res.end();
});
let unfollow = () => {}, unfollow2 = () => {};
after(() => { unfollow(); unfollow2(); stopAll(); rtsp.close(); web.close(); });

test('brand and recorder HTTP live stream templates', () => {
  const rec = { brand: 'reolink', host: '10.0.0.5', httpPort: 8000, username: 'admin', password: 'p&w', channels: 4 };
  assert.equal(recorderUrl(rec, 2, 'httpSub'), 'http://10.0.0.5:8000/flv?port=1935&app=bcs&stream=channel1_sub.bcs&user=admin&password=p%26w');
  assert.match(recorderUrl(rec, 2, 'http'), /channel1_main\.bcs/);
  // Hikvision documents only the sub stream over HTTP: the main stream's HTTP URL is that one.
  const hik = { brand: 'hikvision', host: '10.0.0.6', httpPort: 80, username: 'admin', password: 'x' };
  assert.equal(recorderUrl(hik, 3, 'http'), 'http://admin:x@10.0.0.6:80/ISAPI/Streaming/channels/302/httpPreview');
  assert.equal(recorderUrl({ brand: 'xmeye', host: 'h' }, 1, 'httpSub'), null, 'a brand without one has none');
  assert.match(recorderUrl({ brand: 'hanwha', host: 'h', httpPort: 80 }, 2, 'http'), /\/stw-cgi\/video\.cgi\?msubmenu=stream&action=view&Channel=1&CodecType=MJPEG/);
  // Uniview documents MJPEG over HTTP for its cameras only.
  assert.equal(recorderUrl({ brand: 'uniview', host: 'h', httpPort: 80, kind: 'ipcam' }, 1, 'httpSub'), 'http://h:80/video/mjpeg/stream2');
  assert.equal(recorderUrl({ brand: 'uniview', host: 'h', httpPort: 80, kind: 'ipcam' }, 1, 'http'), 'http://h:80/video/mjpeg/stream1');
  assert.equal(recorderUrl({ brand: 'uniview', host: 'h', httpPort: 80, kind: 'nvr' }, 1, 'httpSub'), null, 'not for its NVRs');
  assert.equal(recorderUrl({ brand: 'xmeye', host: 'h', httpPort: 81, httpTemplate: 'http://{host}:{http}/live?ch={ch}' }, 5, 'httpSub'), 'http://h:81/live?ch=5', "the recorder's own template");
});

test('the order of a camera\'s live sources', () => {
  db.recorders.push({ id: 'd_onvif', brand: 'onvif', host: '10.0.0.7', onvifPort: 8080, httpPort: 80, httpTemplate: 'http://{host}:{http}/mjpeg/{ch}', username: '', password: '' });
  const cam = { id: 'c_x', sourceType: 'rtsp', recorderId: 'd_onvif', channel: 3, url: 'rtsp://10.0.0.7/main', subUrl: 'rtsp://10.0.0.7/sub', snapUrl: 'http://10.0.0.7:8080/snap/3' };
  assert.equal(httpStreamUrl(cam, 'sub'), 'http://10.0.0.7:8080/mjpeg/3', 'an ONVIF import uses its recorder\'s template at its channel, on the ONVIF port');
  assert.deepEqual(liveSources(cam, 'sub').map(s => [s.via, s.url, s.transport]), [['RTSP', 'rtsp://10.0.0.7/sub', 'tcp'], ['RTSP over HTTP', 'rtsp://10.0.0.7:8080/sub', 'http'],
    ['HTTP stream', 'http://10.0.0.7:8080/mjpeg/3', undefined], ['HTTP snapshots', 'http://10.0.0.7:8080/snap/3', undefined]]);
  // RTSP over HTTP: the same stream on the web port, the login and the rest of the address kept.
  assert.equal(rtspOverHttp('rtsp://admin:p%40ss@10.0.0.1:554/mainStream1', 80), 'rtsp://admin:p%40ss@10.0.0.1:80/mainStream1');
  assert.equal(rtspOverHttp('rtsp://[fe80::1]/s?channel=1&subtype=0', 8080), 'rtsp://[fe80::1]:8080/s?channel=1&subtype=0');
  assert.equal(rtspOverHttp('rtsp://h:80/s', 80), null, 'not when RTSP is already on the web port');
  assert.equal(liveSources({ ...cam, recorderId: undefined }, 'sub').some(s => s.via === 'RTSP over HTTP'), false, 'an RTSP camera of no recorder has no known web port');
  assert.equal(httpStreamUrl({ ...cam, httpUrl: 'http://cam/own' }, 'sub'), 'http://cam/own', 'its own URL first');
  assert.deepEqual(liveSources({ id: 'c_m', sourceType: 'mjpeg', url: 'http://cam/v.mjpg' }, 'sub').map(s => s.type), ['http'], 'a camera that is not RTSP has only its own source');
});

test('the AI reads HTTP snapshots when RTSP and the HTTP live stream fail', async () => {
  const [rp, wp] = [await listen(rtsp), await listen(web)];
  const CAM = 'c_fallback', KEY = `${CAM}:ai`;
  db.cameras.push({ id: CAM, name: 'Fallback', siteId: db.sites[0]?.id, sourceType: 'rtsp', url: `rtsp://127.0.0.1:${rp}/main`, subUrl: `rtsp://127.0.0.1:${rp}/sub`,
    httpUrl: `http://127.0.0.1:${wp}/video.mjpg`, snapUrl: `http://127.0.0.1:${wp}/snap.jpg`, enabled: true, ai: { enabled: true, stream: 'sub' } });
  const errors = []; let frames = 0;
  unfollow = follow(CAM, 'ai', () => { frames++; }, s => { if (s.error) errors.push(s.error); });
  await until('pictures from the snapshots', () => frames >= 2);
  const stat = pipelineStats().find(p => p.key === KEY);
  assert.deepEqual([stat.status, stat.via, aiVia(CAM)], ['live', 'HTTP snapshots', 'HTTP snapshots'], 'it says which source it reads');
  assert.ok(errors.some(e => /^RTSP: /.test(e)), 'what RTSP failed with was said');
  assert.ok(errors.some(e => /HTTP stream: Stream path not found \(404\)/.test(e)), 'and what the HTTP stream failed with');
  // Once a second, not as fast as it can.
  const n = snaps; await sleep(2500);
  assert.ok(snaps - n >= 1 && snaps - n <= 4, `about one snapshot a second (${snaps - n} in 2.5 s)`);
});

test('a camera none of whose sources answers names each, and keeps saying so when the AI\'s watchdog connects it anew', async () => {
  const [rp, wp] = [rtsp.address().port, web.address().port];
  const CAM = 'c_dead', KEY = `${CAM}:ai`, said = [];
  // An ONVIF import, so RTSP over HTTP is tried too, on the recorder's ONVIF (web) port, which answers 404.
  db.recorders.push({ id: 'd_dead', brand: 'onvif', host: '127.0.0.1', onvifPort: wp, username: '', password: '' });
  db.cameras.push({ id: CAM, name: 'Dead', siteId: db.sites[0]?.id, sourceType: 'rtsp', recorderId: 'd_dead', channel: 1, url: `rtsp://127.0.0.1:${rp}/main`, snapUrl: `http://127.0.0.1:${wp}/none.jpg`, enabled: true, ai: { enabled: true, stream: 'sub' } });
  unfollow2 = follow(CAM, 'ai', null, s => said.push(s.error));
  const whole = e => /^RTSP: .* · RTSP over HTTP: .* · HTTP snapshots: Snapshot URL not found \(404\)/.test(e || '');
  await until('a whole round', () => whole(pipelineStats().find(p => p.key === KEY)?.error));
  said.length = 0;
  const tries = streamCounts.restarts;
  restartProfile('ai', [CAM], true);
  // The new pipeline's whole round: RTSP, then the snapshots, then the backoff (a restart counted).
  await until('the new pipeline\'s round', () => streamCounts.restarts > tries);
  assert.ok(said.length && said.every(whole), `every error names both sources: ${JSON.stringify(said)}`);
  assert.ok(whole(pipelineStats().find(p => p.key === KEY)?.error), 'and so does the stream now');
});
