// AI Search: natural-language search over everything the vision model has described,
// with optional AI re-ranking by the site's default vision model (through its provider's key).
import { $, esc, ic, S, api, camOf, siteOf, frameUrl, fmt, dayStart, dayEnd, onAct, onForm, modal, drawBoxes, camOptions, dateField, quickDays, siteCam, lastDays } from '../core.js';
import { setTop } from '../app.js';

const SQ = { q: '', camId: 'all', from: '', to: '', ai: true, res: null, site: '' }; // from, to: the last 7 days (lastDays); site: the site res is of

export default {
  title: 'AI Search',
  render(view) {
    setTop({ title: 'AI Search' });
    lastDays(SQ); SQ.camId = siteCam(SQ.camId);
    if (SQ.site !== S.site) { SQ.res = null; SQ.site = S.site; } // another site's results are not this one's
    view.innerHTML = `<section class="card" style="margin-bottom:14px"><form data-form="search" class="stack">
      <div class="formgrid"><label class="f">Site<input value="${esc(siteOf(S.site)?.name || '')}" disabled></label>
        <label class="f">Cameras<select name="camId">${'<option value="all">All cameras</option>' + camOptions(SQ.camId)}</select></label>
        ${dateField('From', 'name="from" required', SQ.from)}${dateField('To', 'name="to" required', SQ.to)}${quickDays(SQ.from, SQ.to)}</div>
      <label class="f">Search query<div class="row"><input id="sq" name="q" value="${esc(SQ.q)}" placeholder="Describe what you're looking for (e.g. person with red jacket, white car)" style="flex:1;min-width:240px" autocomplete="off"><button class="btn primary">${ic('search', 'sm')} Search</button></div></label>
      <div class="row"><label class="ck"><span class="sw"><input type="checkbox" name="ai" ${SQ.ai ? 'checked' : ''} ${S.ai.hasKey ? '' : 'disabled'}><span></span></span> AI re-rank${S.ai.hasKey ? '' : ' (AI is not set up: see Settings → AI models)'}</label><span class="sp"></span>
      <div class="chips"><span class="muted small">Try:</span>${['person in red jacket', 'white car', 'black hoodie', 'person with backpack', 'delivery truck', 'nobody at the counter'].map(s => `<button type="button" class="chip" data-act="search-chip" data-v="${s}">${s}</button>`).join('')}</div></div>
    </form></section><div id="sres">${results()}</div>`;
  }
};

function results() {
  const r = SQ.res;
  if (!r) return `<div class="empty">Search runs over the scene descriptions, objects and tags the AI wrote for every analyzed frame${S.ai.hasKey ? '' : ` (none yet: ${esc(S.ai.missing || 'no AI provider has an API key')})`}.</div>`;
  if (!r.items.length) return `<div class="card empty">No matches.${r.aiError ? ' AI re-rank failed: ' + esc(r.aiError) : ''} Try other words or a wider date range.</div>`;
  return `<p class="muted">${r.items.length} matches${r.aiUsed ? ' · re-ranked by AI' : ''}${r.aiError ? ' · ' + esc(r.aiError) : ''}</p><div class="results">${r.items.map((o, i) => `<button class="res" data-act="search-hit" data-i="${i}"><img class="snap" src="${frameUrl(o.frame)}" alt="" loading="lazy" style="border-radius:0"><div><b>${esc(camOf(o.camId)?.name || '')}</b> <span class="pill ok">${Math.round(o.score * 100)}%</span><br><small class="muted">${fmt(o.t)}</small><br><small>${esc(o.description).slice(0, 110)}</small></div></button>`).join('')}</div>`;
}

async function run() {
  $('#sres').innerHTML = '<div class="empty"><span class="spin"></span> Searching…</div>';
  SQ.res = await api('/search', { body: { q: SQ.q, siteId: S.site, camId: SQ.camId, from: dayStart(SQ.from), to: dayEnd(SQ.to), ai: SQ.ai } });
  $('#sres').innerHTML = results();
}
onForm('search', async fd => { Object.assign(SQ, { q: String(fd.get('q') || ''), camId: String(fd.get('camId')), from: String(fd.get('from')), to: String(fd.get('to')), ai: fd.get('ai') === 'on' }); await run(); });
onAct('search-chip', t => { $('#sq').value = t.dataset.v; $('#sq').form.requestSubmit(); });
// (not 'search-open': that is the top bar's Search button, app.js)
onAct('search-hit', t => {
  const o = SQ.res.items[+t.dataset.i];
  modal(`${camOf(o.camId)?.name || ''} · ${fmt(o.t)}`, `<div class="vid"><img src="${frameUrl(o.frame)}" alt="" id="smimg"><canvas class="ov" id="smov"></canvas></div><p>${esc(o.description)}</p><p class="muted small">${esc(o.objects.map(x => x.label + (x.attributes ? ` (${x.attributes})` : '')).join('; '))}</p>`, { wide: true });
  const img = $('#smimg'); img.onload = () => drawBoxes($('#smov'), o.objects, img.naturalWidth, img.naturalHeight);
});
