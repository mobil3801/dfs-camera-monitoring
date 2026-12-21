// Faces: the people the face recognition saw in a period (server/faces.js; the last 24 hours at first), the last seen
// first, PER_PAGE to a page with the pager above and below the grid (core.js pager, the server's shared.js paged), the
// face watchlist, uploaded reference photos, and the face recognition settings (one set for every site; a site's own
// are its switch and its cameras). A watchlist person raises a critical alert when seen again. A person's page lists
// the people who look most like them (possible duplicates) to merge with one click. An unclear person is a face too
// blurred, small or turned to recognize anyone by: listed with its picture, never matched to (server faces.js).
import { $, esc, ic, S, api, camOf, camChecks, camsOfSite, frameUrl, fmt, ago, dayOf, addDays, dayStart, dayEnd, dayTime, onAct, onChange, onForm, modal, closeModal, toast, confirmBox, cap, debounce, saveSettings, savedToast, pager, can, dateField } from '../core.js';
import { setTop, refresh } from '../app.js';

const PER_PAGE = 300;
// page: from 1; a new filter, period or search starts again at 1. from/fromT, to/toT: the Custom period (New York day
// and time).
const F = { filter: 'all', q: '', page: 1, period: '24h', from: dayOf(), fromT: '00:00', to: dayOf(), toT: '23:59' };
const FILTERS = [['all', 'All faces'], ['watch', 'Watchlist'], ['named', 'Named'], ['unknown', 'Unknown'], ['unclear', 'Unclear']];
// Any time also lists the people added from a photo and never seen (no sighting falls in a period).
const PERIODS = [['24h', 'Last 24 hours'], ['today', 'Today'], ['yesterday', 'Yesterday'], ['custom', 'Custom'], ['any', 'Any time']];
// The period's first and last moment (ms, 0 when open), worked out at each load: the last 24 hours move on.
function periodRange(now = Date.now()) {
  const today = dayOf(now), yesterday = addDays(today, -1);
  return { '24h': [now - 864e5, 0], today: [dayStart(today), 0], yesterday: [dayStart(yesterday), dayEnd(yesterday)],
    custom: [dayTime(F.from, F.fromT), dayTime(F.to, F.toT) + 59999], any: [0, 0] }[F.period];
}
const STATUS = { off: 'Off', downloading: 'Downloading face models (about 40 MB, once)…', starting: 'Starting…', ready: 'Running', error: 'Error' };
let lists = [], lastStatus = null;
// A person's group (their "list"). These are the one-click choices of a person's popup (markAs), each with how the
// watchlist treats it, and the choices of its Group field (groupInput), a dropdown: no group, these, then any other
// group the site already uses from before the field was a dropdown (one of each, whatever its letter case). Employee is staff (the person tracker names them so, server people.js) and stays
// off the watchlist: the clerk seen every 5 minutes would be an alert all day. The others go on it at their severity.
// The Watchlist page shows the watchlist people grouped by it (watchlist.js); an alert's people around it take
// Shoplifter (alerts.js).
export const GROUPS = [
  { name: 'Employee', watch: false }, { name: 'VIP customer', watch: true, severity: 'info' }, { name: 'Official person', watch: true, severity: 'info' },
  { name: 'Blacklisted', watch: true, severity: 'critical' }, { name: 'Banned', watch: true, severity: 'critical' },
  { name: 'Shoplifter', watch: true, severity: 'critical' }, { name: 'Dangerous', watch: true, severity: 'critical' }];
// What an unclear person is (a card's hint, a person's page).
const UNCLEAR = 'Too blurred, small or turned away to recognize this person by: no face of a later visit is matched to this entry.';
const groupOf = name => GROUPS.find(g => g.name.toLowerCase() === String(name || '').trim().toLowerCase());
const groupEffect = g => g.watch ? `on the watchlist, a${g.severity === 'info' ? 'n' : ''} ${g.severity} alert when seen` : 'known as staff, no alerts';
// Puts a person in one of GROUPS (on or off the watchlist as it says); returns that group.
export async function markAs(id, name) {
  const g = groupOf(name);
  await api('/faces/' + id, { method: 'PUT', body: { list: g.name, watch: g.watch, ...(g.watch && { severity: g.severity }) } });
  return g;
}
const groupInput = (value = '') => `<select name="list"><option value="">No group</option>${[...GROUPS.map(g => g.name), ...lists, value].filter((l, i, all) => l && all.findIndex(x => x.toLowerCase() === l.toLowerCase()) === i).map(l => `<option value="${esc(l)}" ${l.toLowerCase() === value.toLowerCase() ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;

export default {
  title: 'Faces',
  async render(view, [id]) {
    setTop({ title: 'Faces', crumb: 'Investigate', actions: `<button class="btn primary" data-act="face-add">${ic('plus', 'sm')} Add photo to watchlist</button><button class="btn" data-act="face-settings">${ic('settings', 'sm')} Settings</button>` });
    const r = await load(), oldest = addDays(dayOf(), 1 - r.status.faceDays); // sightings are kept faceDays days
    const day = (label, name) => dateField(label, `name="${name}" required min="${oldest}" max="${dayOf()}"`, F[name]);
    const time = (label, name) => `<label class="f">${label}<input type="time" name="${name}" value="${esc(F[name])}" required></label>`;
    view.innerHTML = `<div id="fstatus">${statusCard(r.status)}</div>
    <div class="toolbar"><div class="seg syscharts">${PERIODS.map(([k, l]) => `<button class="${F.period === k ? 'on' : ''}" data-act="face-period" data-v="${k}">${l}</button>`).join('')}</div></div>
    <section class="card" id="fcustom" style="margin-bottom:12px" ${F.period === 'custom' ? '' : 'hidden'}><form data-form="face-period" class="formgrid">
      ${day('From', 'from')}${time('From time', 'fromT')}${day('To', 'to')}${time('To time', 'toT')}</form></section>
    <div class="toolbar"><div class="seg">${FILTERS.map(([k, l]) => `<button class="${F.filter === k ? 'on' : ''}" data-act="face-filter" data-v="${k}">${l}</button>`).join('')}</div>
      <input type="search" id="fq" placeholder="Search name, group or note" value="${esc(F.q)}" aria-label="Search faces" style="max-width:260px"><div id="fpage" style="display:contents"></div></div>
    <div id="fgrid"></div>`;
    grid(r);
    const form = $('form[data-form="face-period"]');
    form.addEventListener('change', () => form.requestSubmit());
    $('#fq').addEventListener('input', debounce(async e => { F.q = e.target.value; F.page = 1; grid(await load()); }, 250));
    // A link's person opens in the popup; the link then names the page alone, so drawing the page again does not
    // open the popup a second time (as the alert list does).
    if (id) { openPerson(id); history.replaceState(null, '', '#faces'); }
    // New people and sightings arrive live; redraw at most every few seconds.
    const onFace = debounce(async () => { if (!$('#fgrid')) return; const n = await load(); grid(n); $('#fstatus').innerHTML = statusCard(n.status); }, 3000);
    // The status card, once a minute (the page's status comes every 10 s, and the card's comes with the whole list).
    let statusAt = Date.now();
    const onStatus = async () => { if (!$('#fstatus') || Date.now() - statusAt < 60e3) return; statusAt = Date.now(); const n = await load(), el = $('#fstatus'); if (el) el.innerHTML = statusCard(n.status); };
    window.addEventListener('dfs:face', onFace); window.addEventListener('dfs:status', onStatus);
    return () => { window.removeEventListener('dfs:face', onFace); window.removeEventListener('dfs:status', onStatus); };
  }
};

async function load() {
  const [from, to] = periodRange();
  const r = await api(`/faces?filter=${F.filter}&q=${encodeURIComponent(F.q)}&from=${from}&to=${to}&page=${F.page}&limit=${PER_PAGE}`);
  lists = r.lists; lastStatus = r.status; F.page = r.page; // the server keeps the page within the pages there are (fewer people since)
  return r;
}

function statusCard(st) {
  const f = S.settings.faces || {}, small = st.cameras.filter(c => c.small);
  const watching = st.cameras.length ? `${st.cameras.length} camera${st.cameras.length === 1 ? '' : 's'}` : 'no cameras';
  return `<section class="card" style="margin-bottom:14px"><div class="row">
      <label class="sw"><input type="checkbox" data-chg="faces-on" ${f.enabled ? 'checked' : ''} aria-label="Face recognition"><span></span></label>
      <b>Face recognition</b><span class="pill ${st.status === 'ready' ? 'ok' : st.status === 'error' ? 'critical' : ''}">${STATUS[st.status] || esc(st.status)}</span>
      <span class="sp"></span><span class="muted small">${f.enabled ? `Watching ${watching}${st.workers ? ` with ${st.workers} thread${st.workers === 1 ? '' : 's'}` : ''} · ${st.frames} frames checked · ${st.detections} faces found${st.small ? ` · ${st.small} more under ${f.minFacePx || 20} pixels, left out` : ''}${st.lastFaceAt ? ` · last ${ago(st.lastFaceAt)}` : ''}` : 'Turn on to start finding faces on your cameras.'} · ${st.people} people${st.unclear ? ` (${st.unclear} unclear)` : ''}, ${st.watched} on the watchlist · sightings kept ${st.faceDays} days</span></div>
    ${st.error ? `<div class="note err" style="margin-top:10px">${esc(st.error)}</div>` : ''}
    ${f.enabled && st.late ? `<div class="note err" style="margin-top:10px"><b>The server does not keep up with the cameras:</b> ${st.late} camera picture${st.late === 1 ? ' was' : 's were'} not read since it started, so a face in ${st.late === 1 ? 'it' : 'them'} was missed. Give face recognition more worker threads in Settings (now ${st.workers}), or tick fewer cameras.</div>` : ''}
    ${st.remaking ? `<div class="note" style="margin-top:10px"><b>Reading the saved faces again:</b> ${st.remaking.done} of ${st.remaking.total} people done. The face models changed, so each saved person gets a new signature from their saved pictures. The cameras' faces are read meanwhile: someone whose saved entry is not done yet gets a new entry, which you can merge on their page.</div>` : ''}
    ${f.enabled && small.length ? `<div class="note" style="margin-top:10px"><b>Pictures too small for faces:</b> ${small.map(c => `${esc(camOf(c.id)?.name || c.id)} (${c.w}×${c.h})`).join(', ')}. A face needs about ${f.minFacePx || 40} pixels across to be recognized. Use these cameras' main stream.</div>` : ''}</section>`;
}

function grid(r) {
  const el = $('#fgrid'); if (!el) return;
  const pages = pager(r, 'face-page', r.total === 1 ? 'person' : 'people');
  $('#fpage').innerHTML = pages;
  el.innerHTML = r.items.length ? `<div class="facegrid">${r.items.map(p => faceCard(p)).join('')}</div>${r.pages > 1 ? pages : ''}`
    : `<div class="card empty">${F.period !== 'any' ? `${F.q ? 'No faces match this search' : F.filter === 'watch' ? 'Nobody on the watchlist was seen' : 'No faces seen'} in this period. Pick another period, or <b>Any time</b>.`
      : F.filter === 'watch' ? 'Nobody is on the watchlist yet. Open a face and turn on <b>Watchlist</b>, or add a photo.' : F.q ? 'No faces match this search.' : 'No faces yet. Turn on face recognition and faces seen on your cameras will appear here.'}</div>`;
}

// A person's card (also on the Watchlist page and an alert's people around it) with their group (in the alert's
// severity colour while on the watchlist); a click opens the person (href: a link to their page instead, from another
// page; so never map(faceCard), whose index would become the link). The picture, time and camera are of one sighting:
// `at` (an alert's moment), else the last one; the best picture (cover) only for someone added from a photo or whose
// sightings are gone.
export function faceCard(p, href = '', at = p.last) {
  const cam = camOf(at?.camId), photo = at?.thumb || p.cover, t = at ? at.last || at.t : p.lastSeen;
  return `<${href ? `a href="${href}"` : 'button'} class="fcard ${p.watch ? 'watch' : ''}" ${href ? '' : `data-act="face-open" data-id="${p.id}"`}>
    ${photo ? `<img class="fcover" src="${frameUrl(photo)}" alt="" loading="lazy">` : `<span class="fcover">${ic('user')}</span>`}
    <div><b>${esc(p.label)}</b>${p.watch ? `<span class="pill ${p.severity}">${esc(p.list || 'Watchlist')}</span>` : p.list ? `<span class="pill">${esc(p.list)}</span>` : p.unclear ? `<span class="pill" title="${UNCLEAR}">Unclear</span>` : ''}
    <small class="muted">${t ? `${ago(t)}${cam ? ' · ' + esc(cam.name) : ''}` : 'Added from a photo'}</small>
    <small class="muted">${fmt(t || p.createdAt)}</small></div></${href ? 'a' : 'button'}>`;
}

export async function openPerson(id) {
  let p, like; try { [p, like] = await Promise.all([api('/faces/' + id), api(`/faces/${id}/similar`)]); } catch (e) { return toast(e.message, 'error'); }
  if (!$('#fgrid')) lists = (await api('/faces?limit=1')).lists; // the groups offered, also when opened from the Watchlist page
  modal(p.label, `<div class="facemodal">
    <div class="stack">${p.cover ? `<img class="fcover" src="${frameUrl(p.cover)}" alt="">` : `<span class="fcover">${ic('user')}</span>`}
      <small class="muted">${p.photos} face signature${p.photos === 1 ? '' : 's'} · first seen ${p.firstSeen ? fmt(p.firstSeen) : 'never'}</small>
      ${p.unclear ? `<small class="muted"><b>Unclear face.</b> ${UNCLEAR} If you know who it is, merge it into that person, or name it.</small>` : ''}
      <label class="btn" style="justify-content:center">${ic('plus', 'sm')} Add reference photo<input type="file" accept="image/*" data-chg="face-photo" data-id="${p.id}" hidden></label></div>
    <form data-form="face" data-id="${p.id}" class="stack">
      ${can('watchlist.edit') ? `<div class="stack" style="gap:6px"><span class="muted small">Mark as (one click saves)</span>
        <div class="chips">${GROUPS.map(g => `<button type="button" class="chip ${groupOf(p.list) === g ? 'on' : ''}" data-act="face-group" data-id="${p.id}" data-v="${esc(g.name)}" title="${esc(cap(groupEffect(g)))}">${esc(g.name)}</button>`).join('')}</div></div>` : ''}
      <div class="formgrid"><label class="f">Name<input name="name" value="${esc(p.name)}" placeholder="Person #${p.num}" maxlength="80"></label>
        <label class="f">Group${groupInput(p.list || '')}</label></div>
      <label class="f">Note<input name="note" value="${esc(p.note)}" placeholder="Why this person matters" maxlength="300"></label>
      <div class="row"><label class="ck"><span class="sw"><input type="checkbox" name="watch" ${p.watch ? 'checked' : ''}><span></span></span> Watchlist: alert me when this face is seen</label><span class="sp"></span>
        <label class="f" style="flex-direction:row;align-items:center">Alert severity <select name="severity">${['critical', 'warning', 'info'].map(s => `<option value="${s}" ${p.severity === s ? 'selected' : ''}>${cap(s)}</option>`).join('')}</select></label></div>
      <div class="row"><button class="btn primary">Save</button><span class="sp"></span><button type="button" class="btn" data-act="face-del" data-id="${p.id}">${ic('trash', 'sm')} Delete</button></div>
      <div class="row"><span class="muted small">Same person as Person #</span><input type="number" id="fmerge" min="1" aria-label="Number of the person to merge into" style="width:110px"><button type="button" class="btn" data-act="face-merge" data-id="${p.id}">Merge</button></div>
    </form></div>
  ${like.items.length ? `<h4 style="margin:16px 0 8px">Looks like (${like.items.length})</h4><p class="muted small" style="margin:-4px 0 8px">The people whose faces are most like this one. If one is the same person, merge them: this person's sightings and face signatures move there.</p>
  <div class="sights">${like.items.map(x => `<div class="sight"><button class="fcard" data-act="face-open" data-id="${x.id}" title="Open ${esc(x.label)}">${x.cover ? `<img class="fcover" src="${frameUrl(x.cover)}" alt="" loading="lazy">` : `<span class="fcover">${ic('user')}</span>`}
    <small><b>${esc(x.label)}</b>${x.list ? ' · ' + esc(x.list) : ''}<br>${Math.round(x.sim * 100)}% alike${x.lastSeen ? ` · ${ago(x.lastSeen)}` : ''}</small></button>
    <button class="btn sm" data-act="face-merge" data-id="${p.id}" data-into="${x.id}" data-label="${esc(x.label)}">Merge</button></div>`).join('')}</div>` : ''}
  <h4 style="margin:16px 0 8px">Sightings (${p.sightings.length})</h4>
  ${p.sightings.length ? `<div class="sights">${p.sightings.map(s => `<div class="sight"><img src="${frameUrl(s.thumb)}" alt="" loading="lazy">
    <small><b>${esc(camOf(s.camId)?.name || 'Deleted camera')}</b><br>${fmt(s.t)}${s.n > 1 ? ` · ${s.n} frames` : ''}${s.sim < 1 ? ` · ${Math.round(s.sim * 100)}%` : ''}</small>
    <button class="iconbtn sm" data-act="face-sight-del" data-id="${p.id}" data-t="${s.t}" title="Not this person: remove">${ic('x', 'sm')}</button></div>`).join('')}</div>` : '<p class="muted small">Not seen on a camera yet.</p>'}`, { wide: true });
}

// A picked image file as a JPEG data URL, at most 1600 px on its longest side (keeps uploads small).
async function toJpeg(file, max = 1600) {
  const bmp = await createImageBitmap(file), s = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas'); c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.9);
}

// After a change to a person: the Faces grid, or the page the person was opened from (the Watchlist page).
const redraw = async () => { if (!$('#fgrid')) return refresh(); const r = await load(); grid(r); $('#fstatus').innerHTML = statusCard(r.status); };
// Face recognition settings go through the one settings save (core.js saveSettings).
async function saveFaces(faces) {
  const r = await saveSettings({ faces });
  await redraw();
  return r;
}

onAct('face-filter', t => { F.filter = t.dataset.v; F.page = 1; document.querySelectorAll('[data-act="face-filter"]').forEach(b => b.classList.toggle('on', b === t)); redraw(); });
onAct('face-period', t => {
  F.period = t.dataset.v; F.page = 1;
  document.querySelectorAll('[data-act="face-period"]').forEach(b => b.classList.toggle('on', b === t));
  $('#fcustom')?.toggleAttribute('hidden', F.period !== 'custom');
  redraw();
});
onForm('face-period', async fd => {
  const v = Object.fromEntries(['from', 'fromT', 'to', 'toT'].map(k => [k, String(fd.get(k) || '')]));
  if (!v.from || !v.to || !v.fromT || !v.toT) return;
  if (dayTime(v.from, v.fromT) > dayTime(v.to, v.toT)) return toast('The period ends before it starts', 'error');
  Object.assign(F, v, { page: 1 }); await redraw();
});
// The pager below the grid brings its top back into view.
onAct('face-page', async t => { const below = !!t.closest('#fgrid'); F.page = Number(t.dataset.p); await redraw(); if (below) $('.toolbar')?.scrollIntoView({ block: 'start' }); });
onAct('face-open', t => openPerson(t.dataset.id));
onChange('faces-on', async t => { try { await saveFaces({ enabled: t.checked }); toast(t.checked ? 'Face recognition is on' : 'Face recognition is off'); } catch (e) { t.checked = !t.checked; toast(e.message, 'error'); } });
onForm('face', async (fd, f) => {
  await api('/faces/' + f.dataset.id, { method: 'PUT', body: { name: fd.get('name'), list: fd.get('list'), note: fd.get('note'), severity: fd.get('severity'), watch: fd.get('watch') === 'on' } });
  closeModal(); toast('Saved'); redraw();
});
onAct('face-group', async t => { const g = await markAs(t.dataset.id, t.dataset.v); closeModal(); toast(`${g.name}: ${groupEffect(g)}`); redraw(); });
onAct('face-del', async t => { if (!await confirmBox('Delete this person, their face signatures and all their sightings?', { ok: 'Delete', danger: true })) return; await api('/faces/' + t.dataset.id, { method: 'DELETE' }); closeModal(); redraw(); });
// Merge into a person of the Looks like list (data-into), or into the one whose number was typed.
onAct('face-merge', async t => {
  const num = Number($('#fmerge')?.value), body = t.dataset.into ? { into: t.dataset.into } : { intoNum: num };
  if (!t.dataset.into && !(num > 0)) return toast('Type the number of the person this one is (Person #N).', 'error');
  if (!await confirmBox(`Merge this person into "${t.dataset.label || `Person #${num}`}"? Their sightings and face signatures move there.`, { ok: 'Merge' })) return;
  try { const p = await api(`/faces/${t.dataset.id}/merge`, { body }); toast('Merged'); redraw(); openPerson(p.id); } catch (e) { toast(e.message, 'error'); }
});
onAct('face-sight-del', async t => { await api(`/faces/${t.dataset.id}/sightings/${t.dataset.t}`, { method: 'DELETE' }); t.closest('.sight').remove(); redraw(); });
onChange('face-photo', async t => {
  const file = t.files[0]; if (!file) return;
  try { await api('/faces/enroll', { body: { personId: t.dataset.id, image: await toJpeg(file) } }); toast('Photo added'); openPerson(t.dataset.id); redraw(); }
  catch (e) { toast(e.message, 'error'); }
});

onAct('face-add', () => modal('Add a photo to the watchlist', `<form data-form="face-enroll" class="stack">
  <p class="muted small" style="margin:0">Use a clear, front-facing photo (from an alert snapshot, an ID or a store camera). The largest face in the photo is used. You get an alert as soon as a camera sees this face.</p>
  <label class="f">Photo<input type="file" name="photo" accept="image/*" required></label>
  <div class="formgrid"><label class="f">Name<input name="name" required maxlength="80"></label><label class="f">Group${groupInput()}</label>
    <label class="f">Alert severity<select name="severity">${['critical', 'warning', 'info'].map(s => `<option value="${s}">${cap(s)}</option>`).join('')}</select></label></div>
  <label class="f">Note<input name="note" maxlength="300" placeholder="Why this person is on the watchlist"></label>
  ${S.settings.faces?.enabled ? '' : '<div class="note">Face recognition is off: turn it on so cameras can spot this person.</div>'}
  <div class="row"><button class="btn primary">Add to watchlist</button></div></form>`));
onForm('face-enroll', async fd => {
  const p = await api('/faces/enroll', { body: { image: await toJpeg(fd.get('photo')), name: fd.get('name'), list: fd.get('list'), note: fd.get('note'), severity: fd.get('severity') } });
  closeModal(); toast(`${p.label} is on the watchlist`); Object.assign(F, { filter: 'watch', period: 'any', page: 1 }); location.hash = '#faces/' + p.id;
});

onAct('face-settings', () => {
  const f = S.settings.faces || {};
  modal('Face recognition settings', `<form data-form="face-settings" class="stack">
    ${camChecks('cam', f.cameraIds?.length ? f.cameraIds : camsOfSite().map(c => c.id), 'Cameras used for face recognition', camHint)}
    <div class="row" style="margin-top:-6px"><button type="button" class="btn sm" data-act="face-cams" data-v="1">Select all</button><button type="button" class="btn sm" data-act="face-cams" data-v="">Clear</button><span class="muted small">All ticked also covers cameras you add later.</span></div>
    <div class="formgrid">
      <label class="f">Video stream<select name="stream"><option value="main" ${f.stream !== 'sub' ? 'selected' : ''}>Main (sharper faces)</option><option value="sub" ${f.stream === 'sub' ? 'selected' : ''}>Sub (less CPU)</option></select></label>
      <label class="f">Picture width (pixels) <small>${esc(sizesNow())}</small><select name="frameWidth">${[...new Set([1280, 1920, f.frameWidth])].sort((x, y) => x - y).map(w => `<option value="${w}" ${w === f.frameWidth ? 'selected' : ''}>${w}${w === 1280 ? ' (less CPU)' : w === 1920 ? ' (sharper faces when the camera sends more than 1280)' : ''}</option>`).join('')}</select></label>
      <label class="f">Frames per second per camera<input type="number" name="fps" min="0.2" max="5" step="0.1" value="${f.fps}"></label>
      <label class="f">Smallest face (pixels)<input type="number" name="minFacePx" min="20" max="200" value="${f.minFacePx}"></label>
      <label class="f">Match strictness <small id="fmt">${Math.round(f.matchThreshold * 100)}%</small><input type="range" name="matchThreshold" min="0.3" max="0.7" step="0.01" value="${f.matchThreshold}" oninput="fmt.textContent=Math.round(this.value*100)+'%'"></label>
      <label class="f">Watchlist alert cooldown (s)<input type="number" name="alertCooldownSec" min="10" value="${f.alertCooldownSec}"></label>
      <label class="f">Worker threads <small>0 = automatic</small><input type="number" name="workers" min="0" max="8" value="${f.workers || 0}"></label></div>
    <p class="muted small" style="margin:0">These settings are the same for every site: saved here, they apply to all of them. Only the cameras ticked above are this site's own. Stricter matching means fewer wrong matches but more duplicate entries for the same person (merge them on their page: it lists the people who look most like them). Sightings are kept ${S.faceDays} days, then deleted with their pictures; an unknown person goes with their last sighting, while named, grouped and watchlist people are kept until you delete them.</p>
    <div class="row"><button class="btn primary">Save</button></div></form>`);
});
// The picture sizes the face engine gets now ('now 1280×720'): a camera never sends more than its own video has, so
// a size under the picture width picked is all that camera has.
const sizesNow = () => { const sizes = [...new Set((lastStatus?.cameras || []).filter(c => c.w).map(c => `${c.w}×${c.h}`))]; return sizes.length ? `now ${sizes.join(', ')}` : ''; };
// Why a camera may not suit faces: switched off, or frames too small (as last measured by the face engine).
function camHint(c) {
  const info = lastStatus?.cameras?.find(x => x.id === c.id);
  if (c.enabled === false) return ' <span class="muted small">(camera off)</span>';
  return info?.small ? ` <span class="pill warning">${info.w}×${info.h}: too small for faces</span>` : '';
}
onAct('face-cams', t => t.closest('form').querySelectorAll('input[name=cam]').forEach(x => { x.checked = !!t.dataset.v; }));
onForm('face-settings', async (fd, f) => {
  const cams = fd.getAll('cam');
  if (!cams.length) throw new Error('Tick at least one camera, or turn face recognition off on the Faces page.');
  // Every camera ticked is saved as "all", so cameras added later are watched too.
  const r = await saveFaces({ cameraIds: cams.length === camsOfSite().length ? [] : cams, stream: fd.get('stream'), frameWidth: fd.get('frameWidth'), fps: fd.get('fps'), minFacePx: fd.get('minFacePx'), matchThreshold: fd.get('matchThreshold'), alertCooldownSec: fd.get('alertCooldownSec'), workers: fd.get('workers') });
  savedToast('Face recognition settings saved.', r.notes, f); closeModal();
});
