// DVR / NVR / camera stream URL templates. The one place stream URLs are built.
// Placeholders: {auth} -> "user:pass@" (url-encoded) or "", {user} {pass}, {host}, {port} (RTSP port),
// {ch} 1-based channel, {ch0} 0-based, {ch2} 2-digit 1-based, {start}/{end} playback times (format per brand),
// {http} the recorder's HTTP (web) port. `snapshot` is the recorder's HTTP JPEG snapshot of a channel: the AI can use
// it instead of a video stream over remote or slow links (login by Basic or Digest auth, stream.js).

export const BRANDS = {
  hikvision: {
    label: 'Hikvision / ANNKE / LTS / HiLook', rtspPort: 554, httpPort: 80, onvifPort: 80,
    main: 'rtsp://{auth}{host}:{port}/Streaming/Channels/{ch}01',
    sub: 'rtsp://{auth}{host}:{port}/Streaming/Channels/{ch}02',
    playback: 'rtsp://{auth}{host}:{port}/Streaming/tracks/{ch}01?starttime={start}&endtime={end}',
    snapshot: 'http://{auth}{host}:{http}/ISAPI/Streaming/channels/{ch}01/picture',
    timeFmt: 'hik'
  },
  dahua: {
    label: 'Dahua / Amcrest / Lorex', rtspPort: 554, httpPort: 80, onvifPort: 80,
    main: 'rtsp://{auth}{host}:{port}/cam/realmonitor?channel={ch}&subtype=0',
    sub: 'rtsp://{auth}{host}:{port}/cam/realmonitor?channel={ch}&subtype=1',
    playback: 'rtsp://{auth}{host}:{port}/cam/playback?channel={ch}&subtype=0&starttime={start}&endtime={end}',
    snapshot: 'http://{auth}{host}:{http}/cgi-bin/snapshot.cgi?channel={ch}',
    timeFmt: 'dahua'
  },
  uniview: {
    label: 'Uniview (UNV)', rtspPort: 554, httpPort: 80, onvifPort: 80,
    main: 'rtsp://{auth}{host}:{port}/unicast/c{ch}/s0/live',
    sub: 'rtsp://{auth}{host}:{port}/unicast/c{ch}/s1/live'
  },
  reolink: {
    label: 'Reolink NVR / camera', rtspPort: 554, httpPort: 80, onvifPort: 8000,
    main: 'rtsp://{auth}{host}:{port}/h264Preview_{ch2}_main',
    sub: 'rtsp://{auth}{host}:{port}/h264Preview_{ch2}_sub',
    snapshot: 'http://{host}:{http}/cgi-bin/api.cgi?cmd=Snap&channel={ch0}&rs=dfs&user={user}&password={pass}'
  },
  hanwha: {
    label: 'Hanwha Vision / Wisenet NVR', rtspPort: 558, httpPort: 80, onvifPort: 80,
    main: 'rtsp://{auth}{host}:{port}/LiveChannel/{ch0}/media.smp',
    sub: 'rtsp://{auth}{host}:{port}/LiveChannel/{ch0}/media.smp/profile=2',
    snapshot: 'http://{auth}{host}:{http}/stw-cgi/video.cgi?msubmenu=snapshot&action=view&Channel={ch0}'
  },
  axis: {
    label: 'Axis', rtspPort: 554, httpPort: 80, onvifPort: 80,
    main: 'rtsp://{auth}{host}:{port}/axis-media/media.amp?camera={ch}',
    sub: 'rtsp://{auth}{host}:{port}/axis-media/media.amp?camera={ch}&resolution=640x360',
    snapshot: 'http://{auth}{host}:{http}/axis-cgi/jpg/image.cgi?camera={ch}'
  },
  xmeye: {
    label: 'XMeye / Xiongmai (many generic DVRs)', rtspPort: 554, httpPort: 80, onvifPort: 8899,
    main: 'rtsp://{host}:{port}/user={user}&password={pass}&channel={ch}&stream=0.sdp?',
    sub: 'rtsp://{host}:{port}/user={user}&password={pass}&channel={ch}&stream=1.sdp?'
  },
  tigersecu: {
    label: 'Tigersecu (verify with Auto-detect)', rtspPort: 554, httpPort: 80, onvifPort: 80,
    main: 'rtsp://{auth}{host}:{port}/ch{ch2}/main',
    sub: 'rtsp://{auth}{host}:{port}/ch{ch2}/sub',
    note: 'Tigersecu does not publish one RTSP format. Use Auto-detect, ONVIF, or a custom template if this one fails. Enter the DVR\'s IP address: the cloud ID in the Tigersecu phone app cannot be used here.'
  },
  generic_ch: {
    label: 'Generic DVR (chNN/0 style, Swann and others)', rtspPort: 554, httpPort: 80, onvifPort: 80,
    main: 'rtsp://{auth}{host}:{port}/ch{ch2}/0',
    sub: 'rtsp://{auth}{host}:{port}/ch{ch2}/1'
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

// Brands tried, in order, by "Auto-detect".
export const AUTODETECT_ORDER = ['hikvision', 'dahua', 'uniview', 'reolink', 'xmeye', 'generic_ch', 'tigersecu', 'axis', 'hanwha'];

const pad2 = n => String(n).padStart(2, '0');
function fmtTime(ms, kind) {
  const d = new Date(ms);
  // Both read the time as device-local (Hikvision too, despite its "Z" suffix); we assume the server and
  // recorder share a time zone. Hikvision: "YYYYMMDDTHHMMSSZ", Dahua: "YYYY_MM_DD_HH_MM_SS".
  if (kind === 'hik')
    return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}T${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}Z`;
  return `${d.getFullYear()}_${pad2(d.getMonth() + 1)}_${pad2(d.getDate())}_${pad2(d.getHours())}_${pad2(d.getMinutes())}_${pad2(d.getSeconds())}`;
}

// IPv6 literals need brackets inside URLs.
export const urlHost = h => (String(h).includes(':') && !String(h).startsWith('[') ? `[${h}]` : String(h));

export function fillTemplate(tpl, rec, ch, extra = {}) {
  const user = rec.username || '', pass = rec.password || '';
  const auth = user ? `${encodeURIComponent(user)}:${encodeURIComponent(pass)}@` : '';
  const vals = {
    auth, user: encodeURIComponent(user), pass: encodeURIComponent(pass), host: urlHost(rec.host),
    port: rec.rtspPort || 554, http: rec.httpPort || 80, ch, ch0: ch - 1, ch2: pad2(ch), ...extra
  };
  return tpl.replace(/\{(\w+)\}/g, (m, k) => (k in vals ? String(vals[k]) : m));
}

// Build the stream URL for one recorder channel. stream: 'main' | 'sub' | 'playback' | 'snapshot'.
// A recorder's own snapshot template (any brand) overrides the brand's; null when neither exists.
export function recorderUrl(rec, ch, stream = 'main', playbackStartMs = 0) {
  const b = BRANDS[rec.brand] || BRANDS.custom;
  if (stream === 'snapshot') {
    const tpl = rec.snapshotTemplate || b.snapshot;
    return tpl ? fillTemplate(tpl, rec, ch) : null;
  }
  if (stream === 'playback') {
    if (!b.playback) return null;
    const end = playbackStartMs + 6 * 3600 * 1000;
    return fillTemplate(b.playback, rec, ch, { start: fmtTime(playbackStartMs, b.timeFmt), end: fmtTime(end, b.timeFmt) });
  }
  const tpl = b.custom ? (stream === 'sub' ? rec.subTemplate || rec.mainTemplate : rec.mainTemplate)
                       : (b[stream] || b.main);
  return tpl ? fillTemplate(tpl, rec, ch) : null;
}

// Hide passwords in URLs before they reach logs or the browser, and put them back when a masked URL returns.
const URL_PW = /\/\/([^:@/]+):([^@/]*)@/, QS_PW = /password=([^&]*)/i;
export const maskUrl = u => String(u || '').replace(URL_PW, '//$1:***@').replace(QS_PW, 'password=***');
export const unmaskUrl = (incoming, old) => {
  if (!incoming || !String(incoming).includes('***') || !old) return incoming;
  const pw = URL_PW.exec(old)?.[2] ?? QS_PW.exec(old)?.[1] ?? '';
  return String(incoming).replace(':***@', `:${pw}@`).replace(/password=\*\*\*/i, `password=${pw}`);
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
  playback: !!b.playback, onvif: !!b.onvif, custom: !!b.custom, note: b.note || '', main: b.main || '', sub: b.sub || '', snapshot: b.snapshot || ''
}]));
