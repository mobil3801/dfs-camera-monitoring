// DVR / NVR / camera stream URL templates. The one place stream URLs are built.
// Placeholders: {auth} -> "user:pass@" (url-encoded) or "", {user} {pass}, {host}, {port} (RTSP port),
// {ch} 1-based channel, {ch0} 0-based, {ch2} 2-digit 1-based, {start}/{end} playback times (format per brand).

export const BRANDS = {
  hikvision: {
    label: 'Hikvision / ANNKE / LTS / HiLook', rtspPort: 554, httpPort: 80, onvifPort: 80,
    main: 'rtsp://{auth}{host}:{port}/Streaming/Channels/{ch}01',
    sub: 'rtsp://{auth}{host}:{port}/Streaming/Channels/{ch}02',
    playback: 'rtsp://{auth}{host}:{port}/Streaming/tracks/{ch}01?starttime={start}&endtime={end}',
    timeFmt: 'hik'
  },
  dahua: {
    label: 'Dahua / Amcrest / Lorex', rtspPort: 554, httpPort: 80, onvifPort: 80,
    main: 'rtsp://{auth}{host}:{port}/cam/realmonitor?channel={ch}&subtype=0',
    sub: 'rtsp://{auth}{host}:{port}/cam/realmonitor?channel={ch}&subtype=1',
    playback: 'rtsp://{auth}{host}:{port}/cam/playback?channel={ch}&subtype=0&starttime={start}&endtime={end}',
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
    sub: 'rtsp://{auth}{host}:{port}/h264Preview_{ch2}_sub'
  },
  hanwha: {
    label: 'Hanwha Vision / Wisenet NVR', rtspPort: 558, httpPort: 80, onvifPort: 80,
    main: 'rtsp://{auth}{host}:{port}/LiveChannel/{ch0}/media.smp',
    sub: 'rtsp://{auth}{host}:{port}/LiveChannel/{ch0}/media.smp/profile=2'
  },
  axis: {
    label: 'Axis', rtspPort: 554, httpPort: 80, onvifPort: 80,
    main: 'rtsp://{auth}{host}:{port}/axis-media/media.amp?camera={ch}',
    sub: 'rtsp://{auth}{host}:{port}/axis-media/media.amp?camera={ch}&resolution=640x360'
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
    note: 'Tigersecu does not publish one RTSP format. Use Auto-detect, ONVIF, or a custom template if this one fails.'
  },
  generic_ch: {
    label: 'Generic DVR (chNN/0 style, Swann and others)', rtspPort: 554, httpPort: 80, onvifPort: 80,
    main: 'rtsp://{auth}{host}:{port}/ch{ch2}/0',
    sub: 'rtsp://{auth}{host}:{port}/ch{ch2}/1'
  },
  onvif: {
    label: 'Any ONVIF device (auto-resolve streams)', rtspPort: 554, httpPort: 80, onvifPort: 80, onvif: true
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
  if (kind === 'hik') // Hikvision expects UTC "YYYYMMDDTHHMMSSZ"
    return `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z`;
  // Dahua expects device-local "YYYY_MM_DD_HH_MM_SS"; we assume the server and recorder share a time zone.
  return `${d.getFullYear()}_${pad2(d.getMonth() + 1)}_${pad2(d.getDate())}_${pad2(d.getHours())}_${pad2(d.getMinutes())}_${pad2(d.getSeconds())}`;
}

export function fillTemplate(tpl, rec, ch, extra = {}) {
  const user = rec.username || '', pass = rec.password || '';
  const auth = user ? `${encodeURIComponent(user)}:${encodeURIComponent(pass)}@` : '';
  const vals = {
    auth, user: encodeURIComponent(user), pass: encodeURIComponent(pass), host: rec.host,
    port: rec.rtspPort || 554, ch, ch0: ch - 1, ch2: pad2(ch), ...extra
  };
  return tpl.replace(/\{(\w+)\}/g, (m, k) => (k in vals ? String(vals[k]) : m));
}

// Build the stream URL for one recorder channel. stream: 'main' | 'sub' | 'playback'.
export function recorderUrl(rec, ch, stream = 'main', playbackStartMs = 0) {
  const b = BRANDS[rec.brand] || BRANDS.custom;
  if (stream === 'playback') {
    if (!b.playback) return null;
    const end = playbackStartMs + 6 * 3600 * 1000;
    return fillTemplate(b.playback, rec, ch, { start: fmtTime(playbackStartMs, b.timeFmt), end: fmtTime(end, b.timeFmt) });
  }
  const tpl = b.custom ? (stream === 'sub' ? rec.subTemplate || rec.mainTemplate : rec.mainTemplate)
                       : (b[stream] || b.main);
  return tpl ? fillTemplate(tpl, rec, ch) : null;
}

// Hide passwords in URLs before they reach logs or the browser.
export const maskUrl = u => String(u || '').replace(/\/\/([^:@/]+):([^@/]*)@/, '//$1:***@').replace(/password=[^&]*/i, 'password=***');

export const publicBrands = () => Object.fromEntries(Object.entries(BRANDS).map(([k, b]) => [k, {
  label: b.label, rtspPort: b.rtspPort, httpPort: b.httpPort, onvifPort: b.onvifPort,
  playback: !!b.playback, onvif: !!b.onvif, custom: !!b.custom, note: b.note || '', main: b.main || '', sub: b.sub || ''
}]));
