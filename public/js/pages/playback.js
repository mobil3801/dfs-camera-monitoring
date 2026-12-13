// Playback: (1) AI timeline of stored analysis frames for any camera; a frame with an alert that has a video clip
// shows the clip (it starts by itself when Playback was opened from an alert), (2) recorder playback straight
// from the DVR/NVR's own recording (Hikvision/Dahua families), or for other cameras (a cloud (UID) recorder's viewer
// window, plain RTSP...) from the recording on this PC (server/recorder.js, its recorded time shaded on the timeline),
// streamed through the server.
import { $, esc, ic, S, api, camOf, camsOfSite, camOptions, frameUrl, fmtT, localDate, drawBoxes, ruleMarks, clipView, clipMarks, onAct, onChange, sevPill } from '../core.js';
import { vidTile, sync } from '../video.js';
import { setTop } from '../app.js';

const PB = { camId: '', date: localDate(Date.now()), mode: 'ai', idx: -1, playing: false, speed: 1, timer: null, data: null, recStart: 0, f: { people: true, vehicles: true, alerts: true, empty: true } };
const DAY = 864e5;

export default {
  title: 'Playback',
  async render(view, [camId, t]) {
    const cams = camsOfSite();
    if (camId && camOf(camId)) { PB.camId = camId; if (t) { PB.date = localDate(+t); PB.jump = +t; PB.autoplay = true; } }
    if (!camOf(PB.camId) || camOf(PB.camId).siteId !== S.site) PB.camId = cams[0]?.id || '';
    setTop({ title: 'Playback' });
    if (!PB.camId) { view.innerHTML = '<div class="card empty">No cameras at this site. <a href="#devices">Add one</a>.</div>'; return; }
    const from = new Date(PB.date + 'T00:00').getTime(), to = from + DAY;
    PB.data = await api(`/playback?camId=${PB.camId}&from=${from}&to=${to}`);
    if (PB.mode === 'rec' && !PB.data.recorderPlayback) PB.mode = 'ai';
    const cam = camOf(PB.camId);
    view.innerHTML = `<div class="toolbar">
      <select data-chg="pb-cam" aria-label="Camera">${camOptions(PB.camId, cams)}</select>
      <label class="row" style="gap:6px">${ic('calendar', 'sm')}<input type="date" value="${PB.date}" max="${localDate(Date.now())}" data-chg="pb-date" aria-label="Date"></label>
      <div class="seg"><button class="${PB.mode === 'ai' ? 'on' : ''}" data-act="pb-mode" data-v="ai">${ic('ai', 'sm')} AI timeline</button><button class="${PB.mode === 'rec' ? 'on' : ''}" data-act="pb-mode" data-v="rec" ${PB.data.recorderPlayback ? '' : `disabled title="${PB.data.playbackSource === 'pc' ? (S.settings.recording?.enabled ? 'Nothing recorded on this PC on this day yet' : 'Turn on Recording on this PC in Settings → Local storage') : 'Needs a Hikvision/ANNKE or Dahua/Amcrest/Lorex recorder channel'}"`}>${ic('recorder', 'sm')} Recorder</button></div>
      ${PB.mode === 'ai' ? `<div class="chips">${[['people', 'People'], ['vehicles', 'Vehicles'], ['alerts', 'Alerts'], ['empty', 'Empty scenes']].map(([k, l]) => `<button class="btn sm ${PB.f[k] ? 'on' : ''}" data-act="pb-filter" data-v="${k}">${l}</button>`).join('')}</div>` : ''}
      <span class="sp"></span><span class="muted small">${PB.data.observations.length} AI frames · ${PB.data.alerts.length} alerts</span></div>
    <section class="card">
      <div style="max-width:1000px;margin:0 auto" id="pbv"></div>
      <div class="row" style="justify-content:center;margin:12px 0" id="pbctl"></div>
      <div class="track" id="pbtrack" role="slider" aria-label="Timeline for ${esc(PB.date)}">${ticks(from)}<div class="ph" id="pbph" style="left:-5px"></div></div>
      <div class="ticks">${[0, 3, 6, 9, 12, 15, 18, 21, 24].map(h => `<span>${String(h).padStart(2, '0')}:00</span>`).join('')}</div>
      <p class="muted small" style="margin:10px 0 0">${PB.mode === 'ai' ? 'Click the timeline to jump. Purple ticks are AI frames with people, amber with vehicles, red are alerts. Frames are kept for ' + S.settings.analysis.retentionDays + ' days (alert frames are kept until the alert is deleted).' : PB.data.playbackSource === 'pc' ? `Click the timeline to play from that time. Video comes from the recording on this PC (shaded: recorded), the same picture as Live View, kept for ${S.settings.recording?.retentionDays} days.` : 'Click the timeline to start recorder playback from that time. Video comes from the DVR/NVR recording; the server transcodes it for the browser.'}</p>
    </section>`;
    $('#pbtrack').addEventListener('click', e => { const b = e.currentTarget.getBoundingClientRect(); seek(from + (e.clientX - b.left) / b.width * DAY); });
    // Recorder mode starts where it was, else 5 minutes before the end of the day's last recorded range (this PC), else noon.
    const last = PB.data.recorded?.at(-1);
    if (PB.mode === 'rec') showRec(cam, PB.recStart && PB.recStart >= from && PB.recStart < to ? PB.recStart : last ? Math.max(last[0], last[1] - 300e3) : Math.min(Date.now() - 600e3, from + 12 * 3600e3));
    else {
      const list = visible();
      PB.idx = PB.jump ? nearest(PB.jump) : list.length - 1; PB.jump = 0;
      showAi();
    }
    return () => stop();
  }
};

function visible() {
  return PB.data.observations.filter(o => (PB.f.people && o.people > 0) || (PB.f.vehicles && o.vehicles > 0) || (PB.f.empty && !o.people && !o.vehicles) || (PB.f.alerts && PB.data.alerts.some(a => a.frame === o.frame)));
}
function ticks(from) {
  const pos = t => ((t - from) / DAY * 100).toFixed(3);
  const obs = PB.mode === 'ai' ? visible() : PB.data.observations;
  const recd = PB.mode === 'rec' ? (PB.data.recorded || []).map(([a, b]) => `<b class="recd" style="left:${pos(Math.max(a, from))}%;width:${Math.max(0.1, (Math.min(b, from + DAY) - Math.max(a, from)) / DAY * 100).toFixed(3)}%"></b>`).join('') : '';
  return recd + obs.map(o => `<i class="${o.vehicles && !o.people ? 'veh' : ''}" style="left:${pos(o.t)}%;height:${Math.min(40, 8 + (o.people + o.vehicles) * 6)}px"></i>`).join('')
    + (PB.f.alerts || PB.mode === 'rec' ? PB.data.alerts.map(a => `<i class="al" style="left:${pos(a.time)}%" title="${esc(a.title)}"></i>`).join('') : '');
}
function nearest(t) { const l = visible(); let best = -1, d = Infinity; l.forEach((o, i) => { const x = Math.abs(o.t - t); if (x < d) { d = x; best = i; } }); return best; }
function seek(t) { if (PB.mode === 'rec') return showRec(camOf(PB.camId), Math.min(t, Date.now() - 30e3)); PB.idx = nearest(t); showAi(); }
function setPh(t) { const from = new Date(PB.date + 'T00:00').getTime(); const ph = $('#pbph'); if (ph) ph.style.left = ((t - from) / DAY * 100) + '%'; }

function showAi() {
  const l = visible(), o = l[PB.idx];
  const v = $('#pbv'); if (!v) return;
  if (!o) { v.innerHTML = `<div class="empty">No AI frames for this camera on ${esc(PB.date)}${S.ai.hasKey ? '' : '. Add an AI provider key and turn AI on for this camera to build a timeline'}.</div>`; $('#pbctl').innerHTML = ''; return; }
  const al = PB.data.alerts.filter(a => a.frame === o.frame);
  const clipA = !PB.playing && al.find(a => a.clip?.status === 'saved'); // the frame slideshow shows stills only
  v.innerHTML = `${clipA ? clipView(clipA.clip, o.frame, `${camOf(o.camId)?.name || ''} · ${fmtT(o.t)}`) : `<div class="vid" style="aspect-ratio:16/9"><img src="${frameUrl(o.frame)}" alt="Frame at ${fmtT(o.t)}" id="pbimg"><canvas class="ov" id="pbov"></canvas><span class="cap">${esc(camOf(o.camId)?.name || '')} · ${fmtT(o.t)}</span></div>`}
    <p style="margin:10px 0 4px">${al.map(a => sevPill(a.severity) + ' <a href="#alerts/' + a.id + '">' + esc(a.title) + '</a> ').join('')}${esc(o.description)}</p>
    <div class="muted small">People ${o.people} · Vehicles ${o.vehicles}${o.tags.length ? ' · ' + esc(o.tags.join(', ')) : ''}</div>`;
  const img = $('#pbimg');
  if (img) img.onload = () => drawBoxes($('#pbov'), S.overlay ? ruleMarks(o.objects, o.camId) : [], img.naturalWidth, img.naturalHeight);
  if (clipA) { clipMarks(v, clipA.clip); if (PB.autoplay) v.querySelector('video.clip').play().catch(() => {}); }
  PB.autoplay = false;
  $('#pbctl').innerHTML = `<button class="btn" data-act="pb-step" data-v="-1" ${PB.idx <= 0 ? 'disabled' : ''}>${ic('prev', 'sm')} Prev</button><button class="btn primary" data-act="pb-play">${PB.playing ? 'Pause' : 'Play'}</button><button class="btn" data-act="pb-step" data-v="1" ${PB.idx >= l.length - 1 ? 'disabled' : ''}>Next ${ic('next', 'sm')}</button><div class="seg">${[1, 2, 4].map(s => `<button class="${PB.speed === s ? 'on' : ''}" data-act="pb-speed" data-v="${s}">${s}×</button>`).join('')}</div><button class="btn" data-act="pb-latest">Latest</button><span class="mono small">${PB.idx + 1} / ${l.length}</span>`;
  setPh(o.t);
}
function showRec(cam, t) {
  PB.recStart = Math.floor(t / 1000) * 1000;
  $('#pbv').innerHTML = vidTile(cam, { profile: 'pb', pb: PB.recStart, overlay: false });
  $('#pbctl').innerHTML = `<button class="btn" data-act="pb-rec" data-v="-60">${ic('prev', 'sm')} 1 min</button><span class="mono">Started at ${fmtT(PB.recStart)}</span><button class="btn" data-act="pb-rec" data-v="60">1 min ${ic('next', 'sm')}</button><a class="btn" href="#live">Go live</a>`;
  setPh(PB.recStart); sync();
}
function stop() { clearInterval(PB.timer); PB.timer = null; PB.playing = false; }
const rerender = () => { const h = '#playback/' + PB.camId; if (location.hash !== h) location.hash = h; else window.dispatchEvent(new Event('hashchange')); };

onAct('pb-step', t => { PB.idx = Math.max(0, Math.min(visible().length - 1, PB.idx + +t.dataset.v)); showAi(); });
onAct('pb-latest', () => { PB.idx = visible().length - 1; showAi(); });
onAct('pb-play', () => {
  if (PB.playing) { stop(); return showAi(); }
  PB.playing = true;
  PB.timer = setInterval(() => { if (PB.idx >= visible().length - 1) { stop(); return showAi(); } PB.idx++; showAi(); }, 1000 / PB.speed);
  showAi();
});
onAct('pb-speed', t => { PB.speed = +t.dataset.v; if (PB.playing) { stop(); document.querySelector('[data-act="pb-play"]')?.click(); } else showAi(); });
onAct('pb-filter', t => { PB.f[t.dataset.v] = !PB.f[t.dataset.v]; rerender(); });
onAct('pb-mode', t => { PB.mode = t.dataset.v; stop(); rerender(); });
onAct('pb-rec', t => showRec(camOf(PB.camId), PB.recStart + +t.dataset.v * 1000));
onChange('pb-cam', t => { PB.camId = t.value; stop(); location.hash = '#playback/' + t.value; });
onChange('pb-date', t => { if (t.value) { PB.date = t.value; stop(); rerender(); } });
