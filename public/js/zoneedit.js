// The zone editor: areas of a camera's picture, marked by clicking their corners on its current picture (polygons
// with corners as fractions of the picture, top-left origin; server: zones.js). Two forms use it, one at a time (a
// dialog each): an alert rule's zones, per camera, numbered or not (pages/rules.js, rule.zones and rule.zoneNums),
// and a camera's staff area (pages/devices.js, camera.ai.staffZones: people.js names who stands in it staff).
// openZones starts a form's copy (Z: zones by camera; cam, the camera being marked; draft, the corners of the zone
// being drawn; nums, the cameras whose zones are numbered 1, 2, 3; snaps, each camera's picture ({ url } or { error }:
// why the server has none), fetched once per open form so switching cameras is instant, one that failed asked for
// again when its camera is picked); zoneField draws the fieldset (#zonefs) for the cameras given, zonePic and
// zoneShow fill it in, zonesOut gives what to save.
import { $, esc, onAct, onChange, toast, camOf } from './core.js';

let Z = { zones: {}, cam: '', draft: [], nums: new Set(), snaps: {}, opts: {} };
// opts: { cams(ids): the cameras the field offers, for the ids the form has; numbering: offer "Number the zones";
// legend, help: the fieldset's title and how-to; none: shown when it offers no camera }.
export function openZones(zones = {}, nums = [], opts = {}) {
  Object.values(Z.snaps).forEach(p => p.then(s => s.url && URL.revokeObjectURL(s.url)));
  Z = { zones: structuredClone(zones), cam: '', draft: [], nums: new Set(nums), snaps: {}, opts };
}
export const zoneCams = ids => Z.opts.cams?.(ids) || [];
const zoneLabel = c => { const n = Z.zones[c.id]?.length || 0; return c.name + (n ? ` · ${n} zone${n === 1 ? '' : 's'}` : ''); };
const zoneSnap = id => Z.snaps[id] ||= fetch(`/api/cameras/${id}/snapshot?w=960&ai=1`)
  .then(async r => r.ok ? { url: URL.createObjectURL(await r.blob()) } : Promise.reject(new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`)))
  .catch(e => { delete Z.snaps[id]; return { error: e.message }; });
// Show the marked camera's picture (and start fetching the other cameras' pictures meanwhile). While it is fetched,
// and when the server has none, the field says so (#zonemsg) instead of staying black.
export function zonePic(ids) {
  const id = Z.cam, say = (text, err) => { const m = $('#zonemsg'); if (m && $('#zonefs img')?.dataset.cam === id) { m.textContent = text; m.hidden = !text; m.classList.toggle('err', !!err); m.classList.toggle('info', !err); } };
  if (id) {
    say('Getting this camera\'s picture…');
    zoneSnap(id).then(s => {
      const img = $('#zonefs img'); if (!img || img.dataset.cam !== id) return;
      if (s.url) { img.src = s.url; say(''); }
      else say(`The server has no picture of ${camOf(id)?.name || 'this camera'} right now, so its zones cannot be placed by eye: ${s.error} Zones already marked are kept. Pick the camera again to retry.`, true);
    });
  }
  ids.forEach(zoneSnap);
}
export function zoneField(ids) {
  const cams = zoneCams(ids), o = Z.opts;
  if (!cams.some(c => c.id === Z.cam)) { Z.cam = cams[0]?.id || ''; Z.draft = []; }
  // One camera: no picker (the camera form's staff area).
  const pick = cams.length > 1 || o.numbering ? `<select data-chg="zone-cam" aria-label="Camera to mark zones on" style="flex:1 1 200px;min-width:0">${cams.map(c => `<option value="${c.id}" ${c.id === Z.cam ? 'selected' : ''}>${esc(zoneLabel(c))}</option>`).join('')}</select>` : '<span class="sp"></span>';
  return `<fieldset id="zonefs"><legend>${o.legend || 'Zones'}</legend>${cams.length ? `<div class="stack">
    <div class="row">${pick}
      <button type="button" class="btn sm" data-act="zone-close">Close zone</button><button type="button" class="btn sm" data-act="zone-undo">Undo</button><button type="button" class="btn sm" data-act="zone-clear">Clear</button></div>
    <div class="zoneed"><img data-cam="${Z.cam}" alt=""><canvas data-act="zone-pt"></canvas></div>
    <div class="note small" id="zonemsg" hidden></div>
    ${o.numbering ? '<label class="ck" id="zonenum" hidden><input type="checkbox" data-chg="zone-num"> Number the zones on this camera 1, 2, 3 (in the order they were drawn)</label>' : ''}
    <div class="chips" id="zonelist"></div>
    <small class="muted">${o.help || ''}</small></div>`
    : `<span class="muted">${o.none || ''}</span>`}</fieldset>`;
}
function paintZones() {
  const cv = $('#zonefs canvas'); if (!cv) return;
  const r = cv.getBoundingClientRect(), dpr = devicePixelRatio || 1, x = cv.getContext('2d');
  cv.width = Math.max(1, r.width * dpr); cv.height = Math.max(1, r.height * dpr); // also clears it
  const path = pts => { x.beginPath(); pts.forEach(([a, b], i) => x[i ? 'lineTo' : 'moveTo'](a * cv.width, b * cv.height)); };
  x.lineWidth = 2 * dpr; x.strokeStyle = '#ffe600'; x.fillStyle = '#ffe60033';
  const zones = Z.zones[Z.cam] || [];
  for (const z of zones) { path(z); x.closePath(); x.fill(); x.stroke(); }
  // Numbered: each zone's number in a box at its top corner, as the AI sees it (server: zones.js label).
  x.font = `700 ${13 * dpr}px system-ui, sans-serif`; x.textAlign = 'center'; x.textBaseline = 'middle';
  if (Z.nums.has(Z.cam)) zones.forEach((z, i) => {
    const [a, b] = z.reduce((m, p) => p[1] < m[1] ? p : m), s = 20 * dpr;
    const bx = Math.min(cv.width - s - 1, Math.max(1, a * cv.width - s / 2)), by = Math.min(cv.height - s - 1, Math.max(1, b * cv.height - s / 2));
    x.fillStyle = '#000'; x.fillRect(bx - dpr, by - dpr, s + 2 * dpr, s + 2 * dpr); x.fillStyle = '#ffe600'; x.fillRect(bx, by, s, s);
    x.fillStyle = '#000'; x.fillText(String(i + 1), bx + s / 2, by + s / 2 + dpr);
  });
  if (!Z.draft.length) return;
  path(Z.draft); x.setLineDash([6 * dpr, 4 * dpr]); x.stroke(); x.setLineDash([]); x.fillStyle = '#ffe600';
  for (const [a, b] of Z.draft) { x.beginPath(); x.arc(a * cv.width, b * cv.height, 4 * dpr, 0, 7); x.fill(); }
}
// After the fieldset is (re)drawn or the zones changed: the picker's zone counts and the picture's marks.
export function zoneShow() {
  const fs = $('#zonefs'); if (!fs) return;
  fs.querySelectorAll('option').forEach(o => { o.textContent = zoneLabel(camOf(o.value)); });
  const n = Z.zones[Z.cam]?.length || 0, num = fs.querySelector('#zonenum'), list = fs.querySelector('#zonelist');
  if (num) { num.hidden = !n; num.querySelector('input').checked = Z.nums.has(Z.cam); }
  // Numbered zones each have a chip to remove it; a camera's staff area (not numbered) has one chip per area.
  if (list) list.innerHTML = (n && (Z.nums.has(Z.cam) || !Z.opts.numbering) ? Z.zones[Z.cam] : []).map((z, i) => `<button type="button" class="chip" data-act="zone-del" data-i="${i}" title="Remove ${Z.opts.numbering ? `zone ${i + 1}` : `area ${i + 1}`}">${Z.opts.numbering ? 'Zone' : 'Area'} ${i + 1} ×</button>`).join('');
  const img = fs.querySelector('img'); if (img && !img.onload) img.onload = paintZones;
  paintZones();
}
function closeZone() {
  if (Z.draft.length >= 3) (Z.zones[Z.cam] ||= []).push(Z.draft);
  Z.draft = []; zoneShow();
}
// What the form saves: a zone still being drawn is finished (3+ corners) or dropped; zoneNums, the numbered
// cameras that have zones.
export function zonesOut() { closeZone(); return { zones: Z.zones, zoneNums: [...Z.nums].filter(id => Z.zones[id]?.length) }; }
onAct('zone-pt', (t, e) => {
  const r = t.getBoundingClientRect(), d = Z.draft;
  const p = [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height].map(n => Math.round(Math.max(0, Math.min(1, n)) * 1000) / 1000);
  // A click on the first corner closes the zone.
  if (d.length >= 3 && Math.hypot((p[0] - d[0][0]) * r.width, (p[1] - d[0][1]) * r.height) < 14) return closeZone();
  d.push(p); paintZones();
});
onAct('zone-close', () => { if (Z.draft.length && Z.draft.length < 3) return toast('A zone needs at least 3 corners.'); closeZone(); });
onAct('zone-undo', () => { if (Z.draft.length) Z.draft.pop(); else { Z.zones[Z.cam]?.pop(); if (!Z.zones[Z.cam]?.length) delete Z.zones[Z.cam]; } zoneShow(); });
onAct('zone-del', t => { Z.zones[Z.cam]?.splice(+t.dataset.i, 1); if (!Z.zones[Z.cam]?.length) delete Z.zones[Z.cam]; zoneShow(); });
onChange('zone-num', t => { if (t.checked) Z.nums.add(Z.cam); else Z.nums.delete(Z.cam); zoneShow(); });
onAct('zone-clear', () => { Z.draft = []; delete Z.zones[Z.cam]; zoneShow(); });
onChange('zone-cam', t => { Z.cam = t.value; Z.draft = []; const img = $('#zonefs img'); img.dataset.cam = Z.cam; img.removeAttribute('src'); zonePic([]); zoneShow(); });
