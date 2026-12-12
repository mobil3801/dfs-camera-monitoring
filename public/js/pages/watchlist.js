// Watchlist: license plates the AI reads from frames, and recent people/vehicle sightings.
import { esc, ic, S, api, camOf, frameUrl, fmt, ago, onAct, onForm, alertItem } from '../core.js';
import { setTop } from '../app.js';

export default {
  title: 'Watchlist',
  async render(view) {
    setTop({ title: 'Watchlist' });
    const [plates, al, obs] = await Promise.all([api('/plates'), api(`/alerts?siteId=${S.site}&ruleId=plate&status=all&limit=10`), api(`/observations?siteId=${S.site}&limit=120`)]);
    const sightings = obs.filter(o => o.people || o.vehicles).slice(0, 24);
    view.innerHTML = `<div class="note info" style="margin-bottom:14px"><b>How it works:</b> the vision model reads license plates in frames from AI-enabled cameras. When a plate matches this list you get a <b>critical</b> alert. Plate reading needs a camera that sees plates clearly (close, well lit). Face recognition is not included: biometric identification is regulated in many places (for example NYC Admin. Code 22-1201, Illinois BIPA), so check the law before adding it.</div>
    <div class="dgrid">
      <div class="stack">
        <section class="card"><div class="hd"><h3>${ic('vehicles', 'sm')} Watchlist plates</h3></div>
          <form data-form="plate" class="row" style="margin-bottom:12px"><input name="plate" placeholder="Plate, e.g. ABC1234" required maxlength="12" aria-label="Plate"><input name="note" placeholder="Note (reason, vehicle)" style="flex:1" aria-label="Note"><button class="btn primary">${ic('plus', 'sm')} Add plate</button></form>
          ${plates.length ? `<div class="tablewrap"><table><thead><tr><th>Plate</th><th>Note</th><th>Added</th><th></th></tr></thead><tbody>${plates.map(p => `<tr><td class="mono"><b>${esc(p.plate)}</b></td><td>${esc(p.note)}</td><td>${fmt(p.t)}</td><td><button class="iconbtn sm" data-act="plate-del" data-id="${p.id}" aria-label="Remove">${ic('trash', 'sm')}</button></td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">No plates yet.</div>'}</section>
        <section class="card"><div class="hd"><h3>${ic('watchlist', 'sm')} Recent sightings</h3><span class="muted small">people and vehicles seen by AI</span></div>
          <div class="results">${sightings.map(o => `<a class="res" href="#playback/${o.camId}/${o.t}" style="text-decoration:none"><img class="snap" src="${frameUrl(o.frame)}" alt="" loading="lazy" style="border-radius:0"><div><b>${esc(camOf(o.camId)?.name || '')}</b> <small class="muted">${ago(o.t)}</small><br><small>${esc(o.objects.filter(x => x.attributes).map(x => x.label + ': ' + x.attributes).slice(0, 2).join(' · ') || o.description).slice(0, 120)}</small></div></a>`).join('') || '<div class="empty">Nothing yet.</div>'}</div></section>
      </div>
      <section class="card"><div class="hd"><h3>${ic('alerts', 'sm')} Plate matches</h3></div><div class="alist">${al.items.map(a => alertItem(a)).join('') || '<div class="empty">No matches.</div>'}</div></section>
    </div>`;
  }
};
const again = () => window.dispatchEvent(new Event('hashchange'));
onForm('plate', async fd => { await api('/plates', { body: { plate: fd.get('plate'), note: fd.get('note') } }); again(); });
onAct('plate-del', async t => { await api('/plates/' + t.dataset.id, { method: 'DELETE' }); again(); });
