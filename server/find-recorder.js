// Finds how to connect a DVR, NVR or IP camera of any make from its address and login alone: which of the usual
// ports answer and as what, whether the device speaks ONVIF, which brand's stream format gives video, and how many
// channels it has. The Add DVR / NVR form and its "Auto-detect" button both run it (api.js POST /recorders/test with
// autodetect), so a recorder is set up without knowing its brand, its ports or its URL format.
import net from 'node:net';
import { BRANDS, DETECT_ORDER, brandOf, hasChannels, recorderUrl, retargetUrl, urlHost } from './brands.js';
import { grabOnce } from './stream.js';
import { probe as onvifProbe } from './onvif.js';
import { mapLimit } from './shared.js';

// The ports recorders and cameras use, most usual first: for video (RTSP) and for their web page, ONVIF and HTTP video.
export const RTSP_PORTS = [554, 8554, 10554, 5554, 1554, 558, 88];
export const WEB_PORTS = [80, 8080, 8000, 8899, 81, 8081, 2020, 888, 85, 8888, 5000];

// What answers on a port: 'rtsp', 'http', 'open' (it connects and says neither) or null (no connection).
// ask: false only checks that it connects.
export function portKind(host, port, { ask = true, timeout = 3000 } = {}) {
  return new Promise(resolve => {
    const s = net.connect({ host, port, timeout });
    let wait = null, up = false;
    const done = kind => { clearTimeout(wait); s.destroy(); resolve(kind); };
    s.on('connect', () => {
      up = true;
      if (!ask) return done('open');
      s.write(`OPTIONS rtsp://${urlHost(host)}:${port}/ RTSP/1.0\r\nCSeq: 1\r\n\r\n`);
      wait = setTimeout(() => done('open'), 2000);
    });
    s.on('data', d => { const t = d.toString('latin1', 0, 8); done(/^RTSP\//.test(t) ? 'rtsp' : /^HTTP\//.test(t) ? 'http' : 'open'); });
    s.on('timeout', () => done(up ? 'open' : null));
    s.on('error', () => done(up ? 'open' : null));
    s.on('close', () => done(up ? 'open' : null));
  });
}
export const tcpCheck = (host, port, timeout = 3000) => portKind(host, port, { ask: false, timeout }).then(Boolean);

// A recorder refuses a wrong login on every address alike, and locks its account after a few of them: the search
// stops at the second refusal.
const LOGIN = /login failed/i, MAX_LOGINS = 2;
// Channels are counted block by block, up to the last block that shows video: recorders are built in these sizes.
const BLOCKS = [[2, 4], [5, 8], [9, 16], [17, 32], [33, 64]];

// rec: a recorder as normRecorder leaves it (host, login, and whatever ports and brand were given: those are tried
// first). path: the path of a whole rtsp:// address typed as the host (brands.js typedAddress), tried last.
// grab, probe, kind: the device calls, for the tests.
// Returns { steps, found, ok, jpeg, stream, onvif, error }. found: the settings to save (brand, kind, ports,
// channels, transport, name, and mainTemplate for a typed path), absent when nothing answered. ok: RTSP gave video.
// jpeg: the picture of channel 1. onvif: the device's answer (onvif.js probe) when it speaks ONVIF.
export async function findRecorder(rec, { path = '', grab = grabOnce, probe = onvifProbe, kind = portKind } = {}) {
  const out = { steps: [], ok: false };
  const say = (ok, msg) => out.steps.push({ ok, msg });
  const base = { ...rec, transport: rec.transport || 'tcp' };
  const given = [rec.rtspPort, rec.httpPort, rec.onvifPort].map(Number).filter(Boolean);
  const ports = [...new Set([...given, ...RTSP_PORTS, ...WEB_PORTS])];
  const kinds = await Promise.all(ports.map(p => kind(rec.host, p)));
  const is = (p, k) => kinds[ports.indexOf(p)] === k;
  const open = ports.filter((p, i) => kinds[i]);
  const rtsp = open.filter(p => is(p, 'rtsp') || (is(p, 'open') && (RTSP_PORTS.includes(p) || p === Number(rec.rtspPort)))).slice(0, 3);
  const web = open.filter(p => !rtsp.includes(p)).slice(0, 4);
  if (!open.length) {
    say(false, `No usual recorder port answers on ${rec.host} (video: ${RTSP_PORTS.join(', ')}; web: ${WEB_PORTS.join(', ')})`);
    out.error = `Cannot reach ${rec.host} from this server.`;
    return out;
  }
  say(true, `${rec.host} answers on ${[rtsp.length && `video port ${rtsp.join(', ')}`, web.length && `web port ${web.join(', ')}`].filter(Boolean).join(' and ')}`);

  let logins = 0;
  const refused = e => { if (LOGIN.test(e.message)) logins++; return logins >= MAX_LOGINS; };
  const loginError = 'The recorder refused the username or password. Check them (the search stopped, so the recorder does not lock the account).';

  // ONVIF: the device names itself, its channels and its own stream addresses, whatever its make.
  let info = null, onvifPort = 0;
  for (const p of web) {
    try {
      info = await probe({ host: rec.host, port: p, username: rec.username, password: rec.password });
      if (!info.channels.length) { info = null; continue; }
      onvifPort = p; out.onvif = info;
      say(true, `ONVIF on port ${p}: ${`${info.manufacturer} ${info.model}`.trim() || 'device'}, ${info.channels.length} channel${info.channels.length === 1 ? '' : 's'}`);
      break;
    } catch (e) { info = null; if (LOGIN.test(e.message)) { say(false, `ONVIF on port ${p}: ${e.message}`); break; } }
  }
  const name = info ? `${info.manufacturer} ${info.model}`.trim() : '';

  // One picture of a channel: over RTSP, or the brand's HTTP snapshot where only the web port answers.
  const look = (cfg, ch, width = 640) => grab(cfg.snap
    ? { type: 'snapshot', url: recorderUrl(cfg, ch, 'snapshot') }
    : { type: 'rtsp', url: recorderUrl(cfg, ch, 'sub') || recorderUrl(cfg, ch, 'main'), transport: cfg.transport }, { width, timeoutMs: 8000 });
  const label = cfg => cfg.mainTemplate ? 'The typed address' : BRANDS[cfg.brand].label;
  // Tries the settings two at a time, in order; the first that gives a picture wins. Failures are told by reason.
  async function firstOf(list, where) {
    const why = new Map();
    let hit = null;
    for (let i = 0; i < list.length && !hit && logins < MAX_LOGINS; i += 2) {
      const got = await Promise.all(list.slice(i, i + 2).map(cfg => look(cfg, 1).then(v => ({ cfg, v }), e => ({ cfg, e }))));
      for (const g of got) {
        if (g.v) hit ||= g;
        else { refused(g.e); why.set(g.e.message, [...(why.get(g.e.message) || []), label(g.cfg)]); }
      }
    }
    if (!hit) for (const [msg, who] of why) say(false, `${where}, ${who.length > 3 ? `${who.length} formats` : who.join(', ')}: ${msg}`);
    return hit;
  }
  async function countChannels(cfg) {
    if (!hasChannels(cfg)) return 1;
    let top = 1;
    for (const [a, b] of BLOCKS) {
      const seen = await mapLimit(Array.from({ length: b - a + 1 }, (_, i) => a + i), 6, ch => look(cfg, ch, 160).then(() => true, () => false));
      if (!seen.some(Boolean)) break;
      top = b;
    }
    return top;
  }
  // The settings to save for a brand's format that gave a picture.
  async function byBrand({ cfg, v }) {
    const channels = info && cfg.brand === brandOf(info.manufacturer) ? info.channels.length : await countChannels(cfg);
    const webPort = cfg.snap ? cfg.httpPort : web.includes(Number(rec.httpPort)) ? Number(rec.httpPort) : web[0] || BRANDS[cfg.brand].httpPort;
    out.found = { brand: cfg.brand, kind: channels > 1 ? (rec.kind === 'dvr' ? 'dvr' : 'nvr') : 'ipcam', rtspPort: cfg.rtspPort, httpPort: webPort, onvifPort: onvifPort || BRANDS[cfg.brand].onvifPort,
      channels, transport: base.transport, name, ...(cfg.mainTemplate && { mainTemplate: cfg.mainTemplate, subTemplate: '' }) };
    out.ok = !cfg.snap; out.jpeg = v.jpeg; out.stream = v.info;
    say(true, `${label(cfg)}: ${cfg.snap ? `pictures over the web port ${webPort}` : `video on port ${cfg.rtspPort}${v.info ? ` (${v.info.codec} ${v.info.width}x${v.info.height})` : ''}`}, ${channels} channel${channels === 1 ? '' : 's'}`);
    return out;
  }

  const hint = info ? brandOf(info.manufacturer) : '';
  const own = BRANDS[rec.brand]?.main && !BRANDS[rec.brand].custom ? rec.brand : '';
  const brands = [...new Set([hint, own, ...DETECT_ORDER].filter(Boolean))];
  // 1. The maker's own format, when ONVIF named a maker the list knows: it also gives the AI the brand's HTTP video.
  if (hint) for (const port of rtsp) {
    const hit = await firstOf([{ ...base, brand: hint, rtspPort: port }], `Port ${port}`);
    if (hit) return byBrand(hit);
    if (logins >= MAX_LOGINS) { out.error = loginError; return out; }
  }
  // 2. The stream addresses the device gave over ONVIF, on its own port and then on each video port that answers
  // (a port forward seldom keeps the device's own port).
  if (info) {
    const c = info.channels[0], uris = [...new Set([c.sub.uri, ...rtsp.map(p => retargetUrl(c.sub.uri, { ...rec, rtspPort: p }))])];
    const found = { brand: 'onvif', kind: info.channels.length > 1 ? (rec.kind === 'dvr' ? 'dvr' : 'nvr') : 'ipcam', onvifPort, rtspPort: '', channels: info.channels.length, transport: base.transport, name };
    for (const url of uris) {
      try {
        const v = await grab({ type: 'rtsp', url, transport: base.transport }, { width: 640, timeoutMs: 8000 });
        const port = url === c.sub.uri ? '' : Number(new URL(url).port);
        out.found = { ...found, rtspPort: port }; out.ok = true; out.jpeg = v.jpeg; out.stream = v.info;
        say(true, `ONVIF video${port ? ` on port ${port}` : ''}${v.info ? ` (${v.info.codec} ${v.info.width}x${v.info.height})` : ''}`);
        return out;
      } catch (e) { say(false, `ONVIF video: ${e.message}`); out.error = e.message; if (refused(e)) break; }
    }
    if (logins >= MAX_LOGINS) { out.error = loginError; return out; }
    // No video over RTSP: the device is saved as ONVIF all the same, and the AI reads it over its web port
    // (the caller checks what answers there: api.js httpSteps).
    out.found = found;
    return out;
  }
  // 3. Every brand's format on each video port that answers, then a typed path.
  for (const port of rtsp) {
    const list = brands.filter(b => b !== hint).map(brand => ({ ...base, brand, rtspPort: port }));
    if (path) list.push({ ...base, brand: 'custom', mainTemplate: 'rtsp://{auth}{host}:{port}' + path, subTemplate: '', rtspPort: port });
    const hit = await firstOf(list, `Port ${port}`);
    if (hit) return byBrand(hit);
    if (logins >= MAX_LOGINS) { out.error = loginError; return out; }
  }
  // 4. Only a web port answers (a remote recorder with one port forwarded): the brands' HTTP snapshots.
  for (const port of rtsp.length ? [] : web) {
    const list = brands.filter(b => BRANDS[b].snapshot).map(brand => ({ ...base, brand, httpPort: port, rtspPort: Number(rec.rtspPort) || BRANDS[brand].rtspPort, snap: true }));
    const hit = await firstOf(list, `Web port ${port}`);
    if (hit) return byBrand(hit);
    if (logins >= MAX_LOGINS) { out.error = loginError; return out; }
  }
  out.error = rtsp.length ? 'The recorder answers, but none of the known stream formats gave video. Turn on ONVIF on the recorder (it works with any make), or paste its full rtsp:// address as the address.'
    : `Only the web port answers on ${rec.host}, and it gave no picture. Forward the recorder's RTSP port (554) too, or turn on ONVIF on the recorder.`;
  return out;
}
