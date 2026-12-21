// The recorder search (server/find-recorder.js): from an address and a login alone it finds the ports that answer,
// the brand's stream format or ONVIF, and the number of channels. The device here is made of three stand-ins: what
// answers on each port, what ONVIF says, and which stream addresses give a picture.
// Run with: npm test
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-find-test-'));
const { findRecorder, portKind, tcpCheck } = await import('../server/find-recorder.js');
const { typedAddress, brandOf, hasChannels } = await import('../server/brands.js');
const { stopAll } = await import('../server/stream.js');
after(() => stopAll());

const rec = { host: '203.0.113.7', username: 'admin', password: 'pw' };
const ports = map => async (host, p) => map[p] || null;
const noOnvif = async () => { throw new Error('ONVIF: HTTP 404'); };
const picture = { jpeg: Buffer.from([0xff, 0xd8]), info: { codec: 'h264', width: 640, height: 360 } };
const notFound = () => { throw new Error('Stream path not found (404): wrong brand template, channel number or URL path.'); };

test('a Hikvision NVR behind forwarded ports: brand, both ports and 8 channels', async () => {
  const grab = async src => { const m = /:5554\/Streaming\/Channels\/(\d+)02$/.exec(src.url); return m && +m[1] <= 8 ? picture : notFound(); };
  const r = await findRecorder(rec, { grab, probe: noOnvif, kind: ports({ 5554: 'rtsp', 8080: 'http' }) });
  assert.equal(r.ok, true);
  assert.deepEqual({ ...r.found, name: undefined }, { brand: 'hikvision', kind: 'nvr', rtspPort: 5554, httpPort: 8080, onvifPort: 80, channels: 8, transport: 'tcp', name: undefined });
  assert.ok(r.steps.at(-1).ok);
});

test('an unknown make that speaks ONVIF is saved as ONVIF with its own channels', async () => {
  const ch = n => ({ channel: n, name: 'CH' + n, main: { uri: `rtsp://admin:pw@203.0.113.7:554/s${n}` }, sub: { uri: `rtsp://admin:pw@203.0.113.7:554/s${n}b` }, snap: '' });
  const probe = async ({ port }) => { if (port !== 8000) throw new Error('ONVIF: HTTP 404'); return { manufacturer: 'Acme', model: 'X16', channels: [1, 2, 3, 4, 5, 6].map(ch) }; };
  const grab = async src => /:8554\/s1b$/.test(src.url) ? picture : notFound();
  const r = await findRecorder(rec, { grab, probe, kind: ports({ 8554: 'rtsp', 80: 'http', 8000: 'http' }) });
  assert.deepEqual(r.found, { brand: 'onvif', kind: 'nvr', onvifPort: 8000, rtspPort: 8554, channels: 6, transport: 'tcp', name: 'Acme X16' });
  assert.equal(r.ok, true);
});

test('ONVIF names a known maker: its own format is used, with the ONVIF channel count', async () => {
  const probe = async () => ({ manufacturer: 'Dahua', model: 'NVR4108', channels: Array.from({ length: 8 }, (_, i) => ({ channel: i + 1, main: { uri: 'rtsp://x/1' }, sub: { uri: 'rtsp://x/2' } })) });
  let looks = 0;
  const grab = async src => { looks++; return /realmonitor\?channel=1&subtype=1$/.test(src.url) ? picture : notFound(); };
  const r = await findRecorder(rec, { grab, probe, kind: ports({ 554: 'rtsp', 80: 'http' }) });
  assert.equal(r.found.brand, 'dahua'); assert.equal(r.found.channels, 8); assert.equal(r.found.name, 'Dahua NVR4108');
  assert.equal(looks, 1);
});

test('a refused login stops the search at the second refusal', async () => {
  let looks = 0;
  const grab = async () => { looks++; throw new Error('Login failed: check the username and password (401 Unauthorized).'); };
  const r = await findRecorder(rec, { grab, probe: noOnvif, kind: ports({ 554: 'rtsp', 80: 'http' }) });
  assert.equal(r.found, undefined); assert.equal(looks, 2); assert.match(r.error, /refused the username or password/);
});

test('a whole rtsp:// address: its login, and its path when no brand format answers', async () => {
  assert.deepEqual(typedAddress('rtsp://viewer:p%40ss@cam.example:8554/live/stream?x=1'), { user: 'viewer', pass: 'p@ss', path: '/live/stream?x=1' });
  assert.deepEqual(typedAddress('192.168.1.64:554'), { user: '', pass: '', path: '' });
  const grab = async src => /:8554\/live\/stream\?x=1$/.test(src.url) ? picture : notFound();
  const r = await findRecorder({ ...rec, rtspPort: 8554 }, { path: '/live/stream?x=1', grab, probe: noOnvif, kind: ports({ 8554: 'rtsp' }) });
  assert.equal(r.found.brand, 'custom'); assert.equal(r.found.mainTemplate, 'rtsp://{auth}{host}:{port}/live/stream?x=1');
  assert.equal(r.found.channels, 1); assert.equal(r.found.kind, 'ipcam');
});

test('only the web port answers: the brand is found by its HTTP snapshot', async () => {
  const grab = async src => src.type === 'snapshot' && /:8080\/cgi-bin\/snapshot\.cgi\?channel=[1-4]$/.test(src.url) ? picture : notFound();
  const r = await findRecorder(rec, { grab, probe: noOnvif, kind: ports({ 8080: 'http' }) });
  assert.equal(r.ok, false);
  assert.deepEqual([r.found.brand, r.found.httpPort, r.found.rtspPort, r.found.channels], ['dahua', 8080, 554, 4]);
});

test('nothing answers, and nothing gives video', async () => {
  const none = await findRecorder(rec, { grab: notFound, probe: noOnvif, kind: ports({}) });
  assert.equal(none.found, undefined); assert.match(none.error, /Cannot reach 203\.0\.113\.7/);
  const mute = await findRecorder(rec, { grab: async () => notFound(), probe: noOnvif, kind: ports({ 554: 'rtsp' }) });
  assert.equal(mute.found, undefined); assert.match(mute.error, /none of the known stream formats/);
  assert.ok(mute.steps.some(s => !s.ok && /formats: Stream path not found/.test(s.msg)));
});

test('brand helpers and what answers on a port', async () => {
  assert.equal(brandOf('HIKVISION'), 'hikvision'); assert.equal(brandOf('Acme'), '');
  assert.equal(hasChannels({ brand: 'hikvision' }), true); assert.equal(hasChannels({ brand: 'tplink' }), false);
  const rtsp = net.createServer(s => s.once('data', () => s.end('RTSP/1.0 200 OK\r\nCSeq: 1\r\n\r\n')));
  const web = http.createServer((q, s) => s.end('ok'));
  const listen = srv => new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  const [a, b] = [await listen(rtsp), await listen(web)];
  assert.equal(await portKind('127.0.0.1', a), 'rtsp');
  assert.equal(await portKind('127.0.0.1', b), 'http');
  assert.equal(await tcpCheck('127.0.0.1', b), true);
  rtsp.close(); web.close();
  assert.equal(await tcpCheck('127.0.0.1', a), false);
});
