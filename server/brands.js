// DVR / NVR / camera stream URL templates. The one place stream URLs are built.
// Placeholders: {auth} -> "user:pass@" (url-encoded) or "", {user} {pass}, {host}, {port} (RTSP port),
// {ch} 1-based channel, {ch0} 0-based, {ch2} 2-digit 1-based,
// {http} the recorder's HTTP (web) port. `snapshot` is the recorder's HTTP JPEG snapshot of a channel: the AI can use
// it instead of a video stream over remote or slow links (login by Basic or Digest auth, stream.js).
// `http` / `httpSub`: the recorder's live video over HTTP (its web port) of a channel's main / sub stream, where the
// maker documents one (MJPEG or FLV; ffmpeg logs in by Basic or Digest auth). The AI reads it when the RTSP stream
// cannot be reached (stream.js liveSources). Hikvision's and Dahua's are MJPEG of the sub stream only, and Dahua's
// needs that stream encoded as MJPEG on the recorder. Hanwha's (SUNAPI) asks the device for MJPEG. `httpCam` /
// `httpCamSub`: the same for a single camera of the brand (recorder kind 'ipcam'), where the maker documents one only
// for its cameras (Uniview: MJPEG, with the stream's compression set to MJPEG on the camera).
// `maker`: the names a device of the brand gives as its ONVIF manufacturer (brandOf, find-recorder.js).
import { sameHost } from './shared.js';

export const BRANDS = {
  hikvision: {
    label: 'Hikvision / ANNKE / LTS / HiLook', rtspPort: 554, httpPort: 80, onvifPort: 80, maker: /hikvision|annke|hilook|\blts\b/i,
    main: 'rtsp://{auth}{host}:{port}/Streaming/Channels/{ch}01',
    sub: 'rtsp://{auth}{host}:{port}/Streaming/Channels/{ch}02',
    httpSub: 'http://{auth}{host}:{http}/ISAPI/Streaming/channels/{ch}02/httpPreview',
    snapshot: 'http://{auth}{host}:{http}/ISAPI/Streaming/channels/{ch}01/picture'
  },
  dahua: {
    label: 'Dahua / Amcrest / Lorex', rtspPort: 554, httpPort: 80, onvifPort: 80, maker: /dahua|amcrest|lorex/i,
    main: 'rtsp://{auth}{host}:{port}/cam/realmonitor?channel={ch}&subtype=0',
    sub: 'rtsp://{auth}{host}:{port}/cam/realmonitor?channel={ch}&subtype=1',
    httpSub: 'http://{auth}{host}:{http}/cgi-bin/mjpg/video.cgi?channel={ch}&subtype=1',
    snapshot: 'http://{auth}{host}:{http}/cgi-bin/snapshot.cgi?channel={ch}'
  },
  uniview: {
    label: 'Uniview (UNV)', rtspPort: 554, httpPort: 80, onvifPort: 80, maker: /uniview|\bunv\b/i,
    main: 'rtsp://{auth}{host}:{port}/unicast/c{ch}/s0/live',
    sub: 'rtsp://{auth}{host}:{port}/unicast/c{ch}/s1/live',
    httpCam: 'http://{auth}{host}:{http}/video/mjpeg/stream1',
    httpCamSub: 'http://{auth}{host}:{http}/video/mjpeg/stream2'
  },
  reolink: {
    label: 'Reolink NVR / camera', rtspPort: 554, httpPort: 80, onvifPort: 8000, maker: /reolink/i,
    main: 'rtsp://{auth}{host}:{port}/h264Preview_{ch2}_main',
    sub: 'rtsp://{auth}{host}:{port}/h264Preview_{ch2}_sub',
    http: 'http://{host}:{http}/flv?port=1935&app=bcs&stream=channel{ch0}_main.bcs&user={user}&password={pass}',
    httpSub: 'http://{host}:{http}/flv?port=1935&app=bcs&stream=channel{ch0}_sub.bcs&user={user}&password={pass}',
    snapshot: 'http://{host}:{http}/cgi-bin/api.cgi?cmd=Snap&channel={ch0}&rs=dfs&user={user}&password={pass}'
  },
  hanwha: {
    label: 'Hanwha Vision / Wisenet NVR', rtspPort: 558, httpPort: 80, onvifPort: 80, maker: /hanwha|wisenet|samsung/i,
    main: 'rtsp://{auth}{host}:{port}/LiveChannel/{ch0}/media.smp',
    sub: 'rtsp://{auth}{host}:{port}/LiveChannel/{ch0}/media.smp/profile=2',
    httpSub: 'http://{auth}{host}:{http}/stw-cgi/video.cgi?msubmenu=stream&action=view&Channel={ch0}&CodecType=MJPEG&FrameRate=4',
    snapshot: 'http://{auth}{host}:{http}/stw-cgi/video.cgi?msubmenu=snapshot&action=view&Channel={ch0}'
  },
  axis: {
    label: 'Axis', rtspPort: 554, httpPort: 80, onvifPort: 80, maker: /\baxis\b/i,
    main: 'rtsp://{auth}{host}:{port}/axis-media/media.amp?camera={ch}',
    sub: 'rtsp://{auth}{host}:{port}/axis-media/media.amp?camera={ch}&resolution=640x360',
    http: 'http://{auth}{host}:{http}/axis-cgi/mjpg/video.cgi?camera={ch}',
    httpSub: 'http://{auth}{host}:{http}/axis-cgi/mjpg/video.cgi?camera={ch}&resolution=640x360',
    snapshot: 'http://{auth}{host}:{http}/axis-cgi/jpg/image.cgi?camera={ch}'
  },
  xmeye: {
    label: 'XMeye / Xiongmai (many generic DVRs)', rtspPort: 554, httpPort: 80, onvifPort: 8899,
    main: 'rtsp://{host}:{port}/user={user}&password={pass}&channel={ch}&stream=0.sdp?',
    sub: 'rtsp://{host}:{port}/user={user}&password={pass}&channel={ch}&stream=1.sdp?'
  },
  // Tigersecu Super HD DVR user manual, FAQ 8: rtsp://account:password@dvr_ip/stream_channel, stream main|sub,
  // channel 0-15 = CH1-CH16, TCP only. Remote access: the UID (TIGERSECU HD Viewer / CMS) is a closed P2P cloud;
  // the manual's other ways are IP or DDNS login (free SwiftConn.com hostname) with port forwarding.
  tigersecu: {
    label: 'Tigersecu Super HD DVR', rtspPort: 554, httpPort: 80, onvifPort: 80,
    main: 'rtsp://{auth}{host}:{port}/main_{ch0}',
    sub: 'rtsp://{auth}{host}:{port}/sub_{ch0}',
    note: 'RTSP works over TCP only. The UID / QR code of the TIGERSECU HD Viewer app is a cloud ID and cannot be used here: enter the DVR\'s IP address or its SwiftConn.com hostname.',
    remote: [
      'On the DVR: Main Menu → Network → Network: choose Static IP and note the DVR\'s IP address (port forwarding needs a fixed address).',
      'Main Menu → Network → DDNS: choose SwiftConn.com, leave User and Password empty, check Enable and Apply. The DVR shows its own hostname ending in swiftconn.com (free, from Tigersecu).',
      'On the store router: forward TCP port 554 (RTSP) to the DVR\'s IP. If 554 is already used, forward another outside port to the DVR\'s 554 and enter that port here as the RTSP port.',
      'Here: Host = the swiftconn.com hostname (or the store\'s public IP), RTSP port = the forwarded port, user admin and the DVR password, then Test connection. The "Port 80" in the phone app is the app\'s port, not RTSP.'
    ]
  },
  generic_ch: {
    label: 'Generic DVR (chNN/0 style, Swann and others)', rtspPort: 554, httpPort: 80, onvifPort: 80,
    main: 'rtsp://{auth}{host}:{port}/ch{ch2}/0',
    sub: 'rtsp://{auth}{host}:{port}/ch{ch2}/1'
  },
  // Formats many makers share. Those without {ch} are one camera's own address (a recorder of one channel).
  hikvision_old: {
    label: 'Hikvision (older firmware, h264/chN)', rtspPort: 554, httpPort: 80, onvifPort: 80,
    main: 'rtsp://{auth}{host}:{port}/h264/ch{ch}/main/av_stream',
    sub: 'rtsp://{auth}{host}:{port}/h264/ch{ch}/sub/av_stream'
  },
  tvt: {
    label: 'TVT / Provision-ISR and DVRs built on them', rtspPort: 554, httpPort: 80, onvifPort: 80, maker: /\btvt\b|provision/i,
    main: 'rtsp://{auth}{host}:{port}/chID={ch}&streamType=main',
    sub: 'rtsp://{auth}{host}:{port}/chID={ch}&streamType=sub'
  },
  media_video: {
    label: 'Uniview camera / Sony (media/videoN)', rtspPort: 554, httpPort: 80, onvifPort: 80, maker: /\bsony\b/i,
    main: 'rtsp://{auth}{host}:{port}/media/video1',
    sub: 'rtsp://{auth}{host}:{port}/media/video2'
  },
  tplink: {
    label: 'TP-Link Tapo / VIGI camera', rtspPort: 554, httpPort: 80, onvifPort: 2020, maker: /tp-?link|tapo|vigi/i,
    main: 'rtsp://{auth}{host}:{port}/stream1',
    sub: 'rtsp://{auth}{host}:{port}/stream2'
  },
  foscam: {
    label: 'Foscam camera', rtspPort: 88, httpPort: 88, onvifPort: 888, maker: /foscam/i,
    main: 'rtsp://{auth}{host}:{port}/videoMain',
    sub: 'rtsp://{auth}{host}:{port}/videoSub'
  },
  vivotek: {
    label: 'Vivotek camera', rtspPort: 554, httpPort: 80, onvifPort: 80, maker: /vivotek/i,
    main: 'rtsp://{auth}{host}:{port}/live.sdp',
    sub: 'rtsp://{auth}{host}:{port}/live2.sdp'
  },
  generic_11: {
    label: 'Generic IP camera (/11, /12)', rtspPort: 554, httpPort: 80, onvifPort: 80,
    main: 'rtsp://{auth}{host}:{port}/11',
    sub: 'rtsp://{auth}{host}:{port}/12'
  },
  generic_live: {
    label: 'Generic IP camera (live/ch00_0)', rtspPort: 554, httpPort: 80, onvifPort: 80,
    main: 'rtsp://{auth}{host}:{port}/live/ch00_0',
    sub: 'rtsp://{auth}{host}:{port}/live/ch00_1'
  },
  onvif: {
    label: 'Any ONVIF device (auto-resolve streams)', rtspPort: 0, httpPort: 80, onvifPort: 80, onvif: true
  },
  custom: {
    label: 'Custom RTSP template', rtspPort: 554, httpPort: 80, onvifPort: 80, custom: true,
    main: 'rtsp://{auth}{host}:{port}/your/path?channel={ch}',
    sub: ''
  }
};

// How to reach a recorder from outside its network (brands with their own steps set `remote`). Shown on the recorder
// form and in the error for a phone app's cloud ID (api.js).
const REMOTE_STEPS = [
  'Give the recorder a fixed (static) IP address on the store network.',
  'Set up DDNS on the recorder or the store router (or use the store\'s public IP if it does not change).',
  'On the store router, forward TCP port 554 (RTSP) to the recorder, and its HTTP port too: the AI then reads the recorder over HTTP when RTSP cannot be reached, and can use recorder snapshots.',
  'Here: Host = the DDNS name or public IP, the forwarded ports, the recorder\'s user and password, then Test connection.'
];
export const remoteSteps = brand => BRANDS[brand]?.remote || REMOTE_STEPS;

// The brands whose URL format the recorder search tries (find-recorder.js), in the order of the list above.
export const DETECT_ORDER = Object.keys(BRANDS).filter(k => BRANDS[k].main && !BRANDS[k].custom);
// The brand a device's ONVIF manufacturer name belongs to, or ''.
export const brandOf = maker => DETECT_ORDER.find(k => BRANDS[k].maker?.test(maker || '')) || '';
// Whether the brand's streams are numbered by channel: one without {ch} is a single camera's address.
export const hasChannels = rec => /\{ch[02]?\}/.test(recorderUrl(rec, 1, 'main', true) || '');

// What was typed as a recorder's address when it is a whole URL (rtsp://user:pass@host:554/path): its login and its
// path, each '' when it has none. The password ends at the last @ before the path, as ffmpeg reads it.
export function typedAddress(v) {
  const m = /^(\w+):\/\/([^/?#]*)(.*)$/.exec(String(v || '').trim());
  if (!m) return { user: '', pass: '', path: '' };
  const at = m[2].lastIndexOf('@'), login = at < 0 ? '' : m[2].slice(0, at), colon = login.indexOf(':');
  const plain = t => { try { return decodeURIComponent(t); } catch { return t; } };
  return { user: plain(colon < 0 ? login : login.slice(0, colon)), pass: colon < 0 ? '' : plain(login.slice(colon + 1)), path: /^rtsp$/i.test(m[1]) && m[3].length > 1 ? m[3] : '' };
}

// IPv6 literals need brackets inside URLs.
export const urlHost = h => (String(h).includes(':') && !String(h).startsWith('[') ? `[${h}]` : String(h));

const pad2 = n => String(n).padStart(2, '0');
export function fillTemplate(tpl, rec, ch) {
  const user = rec.username || '', pass = rec.password || '';
  const auth = user ? `${encodeURIComponent(user)}:${encodeURIComponent(pass)}@` : '';
  const vals = {
    auth, user: encodeURIComponent(user), pass: encodeURIComponent(pass), host: urlHost(rec.host),
    port: rec.rtspPort || 554, http: rec.httpPort || 80, ch, ch0: ch - 1, ch2: pad2(ch)
  };
  return tpl.replace(/\{(\w+)\}/g, (m, k) => (k in vals ? String(vals[k]) : m));
}

// Build the stream URL for one recorder channel. stream: 'main' | 'sub' | 'snapshot' | 'http' | 'httpSub'.
// A recorder's own snapshot template (any brand) overrides the brand's, and its own HTTP stream template the brand's
// `http` and `httpSub`; null when neither exists. 'http' falls back to the sub stream's HTTP URL and 'httpSub' to the
// main one's, as 'sub' falls back to 'main' (stream.js sourceFor).
// raw: the template itself, unfilled.
export function recorderUrl(rec, ch, stream = 'main', raw = false) {
  const b = BRANDS[rec.brand] || BRANDS.custom;
  if (stream === 'snapshot') {
    const tpl = rec.snapshotTemplate || b.snapshot;
    return tpl ? fillTemplate(tpl, rec, ch) : null;
  }
  if (stream === 'http' || stream === 'httpSub') {
    const own = rec.kind === 'ipcam' && (b.httpCam || b.httpCamSub) ? { http: b.httpCam, httpSub: b.httpCamSub } : b;
    const tpl = rec.httpTemplate || (stream === 'http' ? own.http || own.httpSub : own.httpSub || own.http);
    return tpl ? fillTemplate(tpl, rec, ch) : null;
  }
  const tpl = b.custom ? (stream === 'sub' ? rec.subTemplate || rec.mainTemplate : rec.mainTemplate)
                       : (b[stream] || b.main);
  return !tpl ? null : raw ? tpl : fillTemplate(tpl, rec, ch);
}

// Hide passwords in URLs before they reach logs or the browser, and put them back when a masked URL returns.
// The password ends at the last @ before the path (a password may hold one, and ffmpeg reads it so).
const URL_PW = /\/\/([^:@/]+):([^/?#]*)@/, QS_PW = /password=([^&]*)/i;
export const maskUrl = u => String(u || '').replace(URL_PW, '//$1:***@').replace(QS_PW, 'password=***');
export const unmaskUrl = (incoming, old) => {
  if (!incoming || !String(incoming).includes('***') || !old) return incoming;
  // Only into a URL of the same host (shared.js sameHost): one that names another host keeps its "***", and the
  // routes ask for the password to be typed (api.js keptPassword).
  if (!sameHost(old, incoming)) return incoming;
  const pw = URL_PW.exec(old)?.[2] ?? QS_PW.exec(old)?.[1] ?? '';
  // Replacer functions: in a replacement string "$$", "$&" and the like are patterns, and passwords contain "$".
  return String(incoming).replace(':***@', () => `:${pw}@`).replace(/password=\*\*\*/i, () => `password=${pw}`);
};

// Point a device-reported stream or snapshot URI (ONVIF) at the address, port and login the user configured.
// rtspPort is the port to put in the URI (for an HTTP snapshot URI: the HTTP/ONVIF port).
export function retargetUrl(uri, { host, rtspPort, username, password }) {
  try {
    const u = new URL(uri);
    if (host) u.hostname = urlHost(host);
    if (rtspPort) u.port = String(rtspPort);
    u.username = username ? encodeURIComponent(username) : '';
    u.password = username ? encodeURIComponent(password || '') : '';
    return u.toString();
  } catch { return uri; }
}

export const publicBrands = () => Object.fromEntries(Object.entries(BRANDS).map(([k, b]) => [k, {
  label: b.label, rtspPort: b.rtspPort, httpPort: b.httpPort, onvifPort: b.onvifPort,
  onvif: !!b.onvif, custom: !!b.custom, note: b.note || '', main: b.main || '', sub: b.sub || '', snapshot: b.snapshot || '', http: b.httpSub || b.http || '', httpCam: b.httpCamSub || b.httpCam || '', remote: remoteSteps(k)
}]));
