// Minimal ONVIF support: WS-Discovery on the LAN, and stream and snapshot URI resolution (Media service)
// using WS-Security UsernameToken digest auth. Works with most cameras, DVRs and NVRs that enable ONVIF.
import dgram from 'node:dgram';
import crypto from 'node:crypto';
import { urlHost, retargetUrl } from './brands.js';

const tag = (xml, name) => { const m = new RegExp(`<(?:\\w+:)?${name}\\b[^>]*>([\\s\\S]*?)</(?:\\w+:)?${name}>`).exec(xml); return m ? m[1].trim() : ''; };
const all = (xml, name) => [...xml.matchAll(new RegExp(`<(?:\\w+:)?${name}\\b([^>]*)>([\\s\\S]*?)</(?:\\w+:)?${name}>`, 'g'))].map(m => ({ attrs: m[1], body: m[2] }));
const attr = (attrs, n) => (new RegExp(`${n}="([^"]*)"`).exec(attrs) || [])[1] || '';

export function discover(timeoutMs = 3500) {
  return new Promise(resolve => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const found = new Map();
    const msg = Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<e:Envelope xmlns:e="http://www.w3.org/2003/05/soap-envelope" xmlns:w="http://schemas.xmlsoap.org/ws/2004/08/addressing" xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" xmlns:dn="http://www.onvif.org/ver10/network/wsdl">
<e:Header><w:MessageID>uuid:${crypto.randomUUID()}</w:MessageID><w:To e:mustUnderstand="true">urn:schemas-xmlsoap-org:ws:2005:04:discovery</w:To><w:Action e:mustUnderstand="true">http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</w:Action></e:Header>
<e:Body><d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe></e:Body></e:Envelope>`);
    sock.on('message', (data, rinfo) => {
      try { // a malformed reply from one device must not take the server down
      const xml = data.toString();
      const xaddrs = tag(xml, 'XAddrs').split(/\s+/).filter(Boolean);
      const scopes = decodeURIComponent(tag(xml, 'Scopes'));
      const pick = k => (new RegExp(`onvif://www.onvif.org/${k}/([^\\s]+)`).exec(scopes) || [])[1] || '';
      const x = xaddrs.find(a => a.includes(rinfo.address)) || xaddrs[0] || `http://${rinfo.address}/onvif/device_service`;
      found.set(rinfo.address, { address: rinfo.address, xaddr: x, name: pick('name').replace(/_/g, ' '), hardware: pick('hardware'), port: Number(new URL(x).port) || 80 });
      } catch { /* skip this reply */ }
    });
    // The socket is closed once (the time is up, or it failed) and nothing is sent on it after that: a send on a
    // closed socket throws, and from a timer that would take the server down.
    let open = true, again = null;
    const finish = () => { if (!open) return; open = false; clearTimeout(again); try { sock.close(); } catch { /* ignore */ } resolve([...found.values()]); };
    const probe = () => { if (!open) return; try { sock.send(msg, 3702, '239.255.255.250'); } catch { finish(); } };
    sock.on('error', finish);
    sock.bind(0, () => {
      try { sock.setBroadcast(true); } catch { return finish(); }
      probe();
      again = setTimeout(probe, 600);
    });
    // Listen for 1 to 15 seconds, whatever was asked for.
    setTimeout(finish, Math.min(15000, Math.max(1000, Number(timeoutMs) || 3500)));
  });
}

function security(user, pass) {
  if (!user) return '';
  const nonce = crypto.randomBytes(16), created = new Date().toISOString();
  const digest = crypto.createHash('sha1').update(Buffer.concat([nonce, Buffer.from(created), Buffer.from(pass || '')])).digest('base64');
  return `<Security s:mustUnderstand="1" xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd"><UsernameToken><Username>${esc(user)}</Username><Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">${digest}</Password><Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">${nonce.toString('base64')}</Nonce><Created xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">${created}</Created></UsernameToken></Security>`;
}
const esc = s => String(s).replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));

async function soap(url, body, user, pass) {
  const env = `<?xml version="1.0" encoding="UTF-8"?><s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:tds="http://www.onvif.org/ver10/device/wsdl" xmlns:trt="http://www.onvif.org/ver10/media/wsdl" xmlns:tt="http://www.onvif.org/ver10/schema"><s:Header>${security(user, pass)}</s:Header><s:Body>${body}</s:Body></s:Envelope>`;
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/soap+xml; charset=utf-8' }, body: env, signal: AbortSignal.timeout(8000) });
  const text = await res.text();
  if (!res.ok || /<(\w+:)?Fault\b/.test(text)) {
    const reason = tag(text, 'Text') || tag(text, 'Reason') || `HTTP ${res.status}`;
    throw new Error(/NotAuthorized|Sender not Authorized|401/i.test(reason + res.status) ? 'ONVIF login failed: check username/password (and that the device clock is roughly correct).' : 'ONVIF: ' + reason);
  }
  return text;
}

// Returns device info plus one entry per video source (channel), each with main/sub stream URIs.
export async function probe({ host, port = 80, rtspPort, xaddr, username = '', password = '' }) {
  const deviceUrl = xaddr || `http://${urlHost(host)}:${port}/onvif/device_service`;
  const info = await soap(deviceUrl, '<tds:GetDeviceInformation/>', username, password).catch(e => { throw e; });
  const caps = await soap(deviceUrl, '<tds:GetCapabilities><tds:Category>Media</tds:Category></tds:GetCapabilities>', username, password);
  let mediaUrl = tag(tag(caps, 'Media'), 'XAddr') || deviceUrl.replace(/device_service.*/, 'Media');
  // Devices often report their internal IP; keep the host the user actually reached.
  try { const m = new URL(mediaUrl), d = new URL(deviceUrl); m.hostname = d.hostname; if (d.port) m.port = d.port; mediaUrl = m.toString(); } catch { /* keep */ }
  const profXml = await soap(mediaUrl, '<trt:GetProfiles/>', username, password);
  const profiles = all(profXml, 'Profiles').map(p => {
    const vsc = tag(p.body, 'VideoSourceConfiguration'), enc = tag(p.body, 'VideoEncoderConfiguration');
    return { token: attr(p.attrs, 'token'), name: tag(p.body, 'Name'), source: tag(vsc, 'SourceToken'),
      width: +tag(enc, 'Width') || 0, height: +tag(enc, 'Height') || 0, codec: tag(enc, 'Encoding') };
  }).filter(p => p.token);
  for (const p of profiles) {
    const x = await soap(mediaUrl, `<trt:GetStreamUri><trt:StreamSetup><tt:Stream>RTP-Unicast</tt:Stream><tt:Transport><tt:Protocol>RTSP</tt:Protocol></tt:Transport></trt:StreamSetup><trt:ProfileToken>${esc(p.token)}</trt:ProfileToken></trt:GetStreamUri>`, username, password).catch(() => '');
    const uri = tag(tag(x, 'MediaUri'), 'Uri').replace(/&amp;/g, '&');
    // Devices report their internal address; use the host (and forwarded RTSP port, if set) the user configured.
    p.uri = uri && retargetUrl(uri, { host, rtspPort, username, password });
    // HTTP JPEG snapshot of the profile (optional in ONVIF): lets the AI work over remote or slow links.
    const sx = await soap(mediaUrl, `<trt:GetSnapshotUri><trt:ProfileToken>${esc(p.token)}</trt:ProfileToken></trt:GetSnapshotUri>`, username, password).catch(() => '');
    const snap = tag(tag(sx, 'MediaUri'), 'Uri').replace(/&amp;/g, '&');
    p.snap = snap && retargetUrl(snap, { host, rtspPort: port, username, password });
  }
  // Group by video source: biggest resolution = main, smallest = sub.
  const bySource = new Map();
  for (const p of profiles.filter(p => p.uri)) { const k = p.source || p.token; (bySource.get(k) || bySource.set(k, []).get(k)).push(p); }
  const channels = [...bySource.entries()].map(([source, ps], i) => {
    ps.sort((a, b) => b.width * b.height - a.width * a.height);
    return { channel: i + 1, source, name: ps[0].name || `Channel ${i + 1}`, main: ps[0], sub: ps[ps.length - 1], snap: ps[ps.length - 1].snap || ps[0].snap || '' };
  });
  return { manufacturer: tag(info, 'Manufacturer'), model: tag(info, 'Model'), firmware: tag(info, 'FirmwareVersion'), serial: tag(info, 'SerialNumber'), channels };
}
