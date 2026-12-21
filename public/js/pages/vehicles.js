// Vehicles: every license plate the server's plate reader has read (the server's plate log, /api/vehicles: one entry
// per visit of a plate to a camera, kept S.plateDays days after its last sighting), with how often and where each was
// seen, search, camera and date filters (the last 7 days at first, at most S.plateDays back, with the quick ranges
// every date filter has: core.js quickDays). The table lists the LATEST plates the filters match, newest first,
// PER_PAGE to a page, with the pager above and below the table (core.js pager, the server's shared.js paged); when
// more match, it says so, and a narrower filter shows the older ones. Each opened plate links to the plate watchlist.
// Plates are read on the cameras ticked here (plateCameras: the folded "Cameras that read plates" list under the
// switch, saved as analysis.plateCameras; no alert rule and no camera group decides it, so reading plates never needs
// an AI agent), while the site's License plate reading switch is on (platesOn, saved as analysis.plateReading: off
// reads plates on no camera of the site, and the server's plate reader then reads nothing); the switch's row names the
// cameras reading right now (the list's `reading`, server: analyzer.js readsPlates). Each row's picture is the license
// plate alone: the picture the plate was read on, zoomed in on the plate (plateImg; zoomImg in core.js). A reading
// without one (from before such pictures were kept) shows the stored frame zoomed in on the vehicle. The opened plate
// shows the plate's picture, the whole frame with the vehicle marked, and its visits (when, where, how many times).
import { $, esc, ic, S, api, camOf, frameUrl, zoomImg, fmt, fmtSpan, ago, dayOf, addDays, dayStart, dayEnd, onAct, onChange, onForm, modal, toast, confirmBox, debounce, drawBoxes, camOptions, camChecks, platesOn, plateCams, saveSettings, pager, dateField, quickDays, siteCam, lastDays, more } from '../core.js';
import { setTop } from '../app.js';

const LATEST = 100, PER_PAGE = 20; // the table: the latest 100 plates, 20 to a page
const V = { q: '', camId: 'all', from: '', to: '', page: 1, items: [] }; // from, to: the last 7 days (lastDays); page: from 1; a new filter starts again at 1
const oldest = () => addDays(dayOf(), 1 - S.plateDays); // the first day the plate log still holds
const range = () => `siteId=${S.site}&camId=${V.camId}&from=${dayStart(V.from)}&to=${dayEnd(V.to)}`;
const vehicle = v => esc([v.label, v.attributes].filter(Boolean).join(' · '));
// The picture of a sighting, width px wide: the picture its plate was read on, zoomed in on the plate (half the
// plate's size as margin; the whole picture when an older reading gave no place), else the frame zoomed in on the vehicle.
const plateImg = (v, width) => v.shot ? zoomImg(v.shot.frame, v.shot.box, width, 0.5) : zoomImg(v.frame, v.box, width);
// The switch's row: on or off, and (filled by load) which cameras read plates now.
const plateSwitch = () => `<label class="sw"><input type="checkbox" data-chg="veh-plates" ${platesOn() ? 'checked' : ''} aria-label="License plate reading"><span></span></label>
  <b>License plate reading</b><span class="pill ${platesOn() ? 'ok' : ''}">${platesOn() ? 'On' : 'Off'}</span><span class="sp"></span><span class="muted small" id="vreading"></span>`;

// The cameras that read plates: ticked here, saved with their button. Folded, with how many are ticked in its heading.
const plateCameras = (open = false) => { const n = plateCams().length; return `<details class="fold" ${open ? 'open' : ''}><summary><b>Cameras that read plates</b> <span class="muted small">${n ? `${n} camera${n === 1 ? '' : 's'}` : 'none ticked'}</span></summary>
  <form data-form="veh-cams" class="stack" style="margin-top:10px">${camChecks('plateCameras', plateCams(), 'Tick the cameras that see vehicles\' plates. Only these read plates, by the server\'s plate reader, with no AI call.')}
  <div><button class="btn primary sm">Save cameras</button></div></form></details>`; };

export default {
  title: 'Vehicles',
  async render(view) {
    setTop({ title: 'Vehicles', crumb: 'Investigate' });
    lastDays(V); V.camId = siteCam(V.camId);
    view.innerHTML = `<section class="card" style="margin-bottom:14px"><div class="row" id="vplates">${plateSwitch()}</div><div id="vcams" style="margin-top:12px">${plateCameras()}</div></section>
    <div class="note info" style="margin-bottom:14px">${more(`Plates this server's plate reader reads on vehicles, with no AI call, kept ${S.plateDays} days. While License plate reading is on, plates are read on the cameras ticked under <b>Cameras that read plates</b> above, never on other cameras, and no alert rule is needed for it: a rule about vehicles is for alerts the AI judges, and costs AI calls. Off: the plate reader does not run. Reading needs a camera that sees plates clearly (close, well lit). To be alerted on a plate, open it and choose <b>Add to watchlist</b>.`)}</div>
    <section class="card" style="margin-bottom:14px"><form data-form="veh" class="formgrid">
      <label class="f">Plate<input type="search" id="vq" name="q" value="${esc(V.q)}" placeholder="e.g. ABC1234" autocomplete="off"></label>
      <label class="f">Camera<select name="camId">${'<option value="all">All cameras</option>' + camOptions(V.camId)}</select></label>
      ${dateField('From', `name="from" required min="${oldest()}" max="${dayOf()}"`, V.from)}${dateField('To', `name="to" required min="${oldest()}" max="${dayOf()}"`, V.to)}
      ${quickDays(V.from, V.to, oldest(), dayOf())}
    </form></section>
    <div class="toolbar" id="vpage"></div><div id="vlist"><div class="empty"><span class="spin"></span> Loading…</div></div>`;
    const form = $('form[data-form="veh"]');
    form.addEventListener('change', () => form.requestSubmit());
    $('#vq').addEventListener('input', debounce(() => form.requestSubmit(), 300));
    await load();
    // New plates arrive when the server has put them in the plate log (dfs:plate, once the plate reader has read
    // them), and the cameras that read plates change when the AI has read a saved rule's text (dfs:rule: the switch's
    // row names them); reload at most every few seconds.
    const again = debounce(() => { if ($('#vlist')) load(); }, 3000);
    window.addEventListener('dfs:plate', again); window.addEventListener('dfs:rule', again);
    return () => { window.removeEventListener('dfs:plate', again); window.removeEventListener('dfs:rule', again); };
  }
};

async function load() {
  const r = await api(`/vehicles?${range()}&q=${encodeURIComponent(V.q)}&page=${V.page}&limit=${PER_PAGE}&latest=${LATEST}`);
  V.items = r.items; V.page = r.page; // the server keeps the page within the pages there are (fewer plates since)
  if (!$('#vlist')) return;
  const pages = pager(r, 'veh-page', r.matched > r.total ? `latest plates of the ${r.matched} these filters match (search or narrow the days for the older ones)` : r.total === 1 ? 'plate' : 'plates');
  $('#vpage').innerHTML = pages;
  const names = r.reading.map(id => camOf(id)?.name).filter(Boolean);
  $('#vreading').innerHTML = !platesOn() ? `Off for every camera of this site. Plates already read stay ${S.plateDays} days.`
    : names.length ? `Reading now: <b>${names.map(esc).join(', ')}</b>` : '<b>No camera reads plates right now</b>: tick the cameras under Cameras that read plates.';
  $('#vlist').innerHTML = r.items.length ? `<div class="card tablewrap"><table><thead><tr><th>Snapshot</th><th>Plate</th><th>Vehicle</th><th>Camera</th><th>Last seen</th><th>First seen</th><th>Seen</th></tr></thead><tbody>${r.items.map((v, i) => `<tr data-act="veh-open" data-i="${i}" style="cursor:pointer">
      <td style="width:168px">${plateImg(v, 160)}</td>
      <td class="mono"><b>${esc(v.plate)}</b>${v.watch ? ' <span class="pill critical">Watchlist</span>' : ''}</td>
      <td>${vehicle(v)}</td>
      <td>${esc(camOf(v.camId)?.name || 'Deleted camera')}${v.cams.length > 1 ? `<br><small class="muted">+${v.cams.length - 1} more</small>` : ''}</td>
      <td>${fmt(v.lastSeen)}<br><small class="muted">${ago(v.lastSeen)}</small></td><td>${fmt(v.firstSeen)}</td>
      <td class="mono">${v.count}×</td></tr>`).join('')}</tbody></table>${r.pages > 1 ? pages : ''}</div>`
    : `<div class="card empty">${V.q ? 'No plates match this search.' : 'No plates read in this period. Plates read on the cameras ticked above appear here.'}</div>`;
}

onForm('veh', async fd => { Object.assign(V, { q: String(fd.get('q') || ''), camId: String(fd.get('camId')), from: String(fd.get('from')), to: String(fd.get('to')), page: 1 }); await load(); });
// The pager below the table brings its top back into view.
onAct('veh-page', async t => { const below = !!t.closest('#vlist'); V.page = Number(t.dataset.p); await load(); if (below) $('#vpage')?.scrollIntoView({ block: 'start' }); }); // asked before load redraws the table

onChange('veh-plates', async t => {
  try { await saveSettings({ analysis: { plateReading: t.checked } }); toast(t.checked ? 'License plate reading is on' : 'License plate reading is off'); }
  catch (e) { t.checked = !t.checked; return toast(e.message, 'error'); }
  if ($('#vplates')) { $('#vplates').innerHTML = plateSwitch(); load(); }
});

onForm('veh-cams', async fd => {
  await saveSettings({ analysis: { plateCameras: fd.getAll('plateCameras') } });
  const n = plateCams().length; toast(n ? `License plates are read on ${n} camera${n === 1 ? '' : 's'}` : 'No camera reads license plates now');
  if ($('#vcams')) { $('#vcams').innerHTML = plateCameras(true); load(); }
});

onAct('veh-open', async t => {
  const v = V.items[+t.dataset.i]; if (!v) return;
  let r; try { r = await api(`/vehicles/${encodeURIComponent(v.plate)}?${range()}`); } catch (e) { return toast(e.message, 'error'); }
  const s = r.items[0] || v, shot = r.items.find(x => x.shot); // the newest sighting, and the newest that has a plate close-up
  modal(`Plate ${v.plate}`, `${shot ? `<div style="margin-bottom:10px">${plateImg(shot, 320)}</div>` : ''}<div class="vid"><img src="${frameUrl(s.frame)}" alt="" id="vmimg"><canvas class="ov" id="vmov"></canvas></div>
    <dl class="kv"><dt>Vehicle</dt><dd>${vehicle(s)}</dd><dt>Seen</dt><dd>${r.total} time${r.total === 1 ? '' : 's'} on ${v.cams.map(id => esc(camOf(id)?.name || 'Deleted camera')).join(', ')}</dd>
      <dt>Watchlist</dt><dd id="vwatch">${watchCell(v.plate, r.watch)}</dd></dl>
    <div class="tablewrap"><table><thead><tr><th>Seen</th><th>Camera</th><th>Vehicle</th><th>Times</th></tr></thead><tbody>${r.items.map(x => `<tr><td>${fmtSpan(x.firstSeen, x.t)}</td><td>${esc(camOf(x.camId)?.name || 'Deleted camera')}</td><td>${vehicle(x)}</td><td class="mono">${x.count}×</td></tr>`).join('')}</tbody></table></div>`, { wide: true });
  const img = $('#vmimg'); img.onload = () => drawBoxes($('#vmov'), s.box ? [{ label: v.plate, box: s.box }] : [], img.naturalWidth, img.naturalHeight);
});
// A plate's watchlist line in its details: the watchlist entry it matches (server analyzer.js plateWatch: that
// entry's plate may be part of the one read) with a button to remove it, or a button to add the plate. The plate
// watchlist is added to and removed from here only.
function watchCell(plate, w) {
  return w ? `Yes${w.plate !== plate ? ` (as ${esc(w.plate)})` : ''}${w.note ? ' · ' + esc(w.note) : ''} <button class="btn sm" data-act="veh-unwatch" data-id="${esc(w.id)}" data-plate="${esc(plate)}" data-watch="${esc(w.plate)}">${ic('trash', 'sm')} Remove from watchlist</button>`
    : `No <button class="btn sm" data-act="veh-watch" data-plate="${esc(plate)}">${ic('plus', 'sm')} Add to watchlist</button>`;
}
onAct('veh-watch', async t => {
  let w; try { w = await api('/plates', { body: { plate: t.dataset.plate, note: 'Added from Vehicles' } }); } catch (e) { return toast(e.message, 'error'); }
  $('#vwatch').innerHTML = watchCell(t.dataset.plate, w); toast(`${t.dataset.plate} added to the watchlist`); load();
});
onAct('veh-unwatch', async t => {
  if (!await confirmBox(`Remove ${t.dataset.watch} from the watchlist? It no longer raises an alert when it is read.`, { ok: 'Remove', danger: true })) return;
  try { await api('/plates/' + t.dataset.id, { method: 'DELETE' }); } catch (e) { return toast(e.message, 'error'); }
  $('#vwatch').innerHTML = watchCell(t.dataset.plate, null); toast(`${t.dataset.watch} removed from the watchlist`); load();
});
