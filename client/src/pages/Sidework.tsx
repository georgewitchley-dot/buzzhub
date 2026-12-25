// Round 29: breakage and glassware par, linen counts, the chemical safety binder (and its public page),
// fryer oil, meal-break compliance, staff tastings, bar bottles by weight, incident reports, sidework
// rotation, and valet / coat check (with the guest's ticket page).
import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { api, imageToPng, money } from '../lib';
import { Icon, Modal, useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';
import { QrModal } from './Waitlist';

const when = (sql: string) => (sql ? new Date(`${String(sql).replace(' ', 'T')}Z`).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
const nice = (d: string) => (d ? new Date(`${d.slice(0, 10)}T12:00:00`).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }) : '');
const dollars = (v: any) => Math.round(Number(String(v).replace(/[^\d.-]/g, '') || 0) * 100);
const run = (toast: any, p: Promise<any>, ok?: string) => p.then((r) => { if (ok) toast(ok, 'ok'); return r; }).catch((e) => { toast(e.message, 'err'); });
const loc = () => localStorage.getItem('bh_loc') || '';
const img = (path: string, v = 0) => `/api${path}?${loc() ? `l=${encodeURIComponent(loc())}&` : ''}v=${v}`;
const Empty = ({ title, children }: { title: string; children?: any }) => <div className="panel empty"><b>{title}</b><span>{children}</span></div>;
const Stats = ({ items }: { items: [any, string][] }) => (
  <div className="grid-2" style={{ gridTemplateColumns: `repeat(${items.length}, 1fr)`, marginBottom: 16 }}>{items.map(([v, l]) => <section key={l} className="panel stat"><b>{v}</b><span>{l}</span></section>)}</div>
);
const fileToData = (file: File) => new Promise<string>((ok, bad) => { const r = new FileReader(); r.onload = () => ok(String(r.result)); r.onerror = bad; r.readAsDataURL(file); });
const nowLocal = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };

/* ================= Breakage and glassware ================= */
const CATS: [string, string][] = [['glass', 'Glassware'], ['plate', 'Plates'], ['bowl', 'Bowls'], ['cutlery', 'Cutlery'], ['other', 'Other']];
export function Breakage() {
  const { can, settings } = useCC();
  const toast = useToast();
  const cur = settings.currency;
  const [w, reload] = useLive(['ware'], () => api('/staff/ware'), []);
  const [rep, reloadRep] = useLive(['ware'], () => (can('manager') ? api('/staff/breakage?days=30') : Promise.resolve(null)), []);
  const [broke, setBroke] = useState<any>(null);
  const [edit, setEdit] = useState<any>(null);
  if (!w) return null;
  const log = () => run(toast, api(`/staff/ware/${broke.id}/broke`, { method: 'POST', body: { qty: Number(broke.qty), ...(broke.note ? { note: broke.note } : {}) } }))
    .then((r) => { if (r) { toast(r.low ? `Logged. ${broke.name} is below par now.` : 'Logged', 'ok'); setBroke(null); reload(); reloadRep(); } });
  const save = () => {
    const body = { name: edit.name, category: edit.category, unitCostCents: dollars(edit.cost), onHand: Number(edit.onHand) || 0, par: Number(edit.par) || 0 };
    run(toast, api(edit.id ? `/staff/ware/${edit.id}` : '/staff/ware', { method: edit.id ? 'PUT' : 'POST', body }), 'Saved').then((r) => { if (r) { setEdit(null); reload(); } });
  };
  return (
    <>
      <PageHead title="Breakage" sub="Log broken glasses and plates as they happen. See what it costs and what to reorder.">
        {can('manager') && <button className="btn primary" onClick={() => setEdit({ name: '', category: 'glass', cost: '', onHand: '', par: '' })}><Icon name="plus" size={14} />Add an item</button>}
      </PageHead>
      {rep && <Stats items={[[rep.totals.count, 'broken in 30 days'], [money(rep.totals.cents, cur), 'cost in 30 days'], [w.reorder.length, 'items below par']]} />}
      {w.reorder.length > 0 && (
        <div className="panel" style={{ padding: '10px 16px', marginBottom: 12, borderLeft: '4px solid var(--amber, #f6ad55)' }}>
          <b>Reorder:</b> {w.reorder.map((x: any) => `${x.need} × ${x.name}`).join(', ')}{can('manager') && <span className="muted"> ({money(w.reorder.reduce((a: number, x: any) => a + x.costCents, 0), cur)})</span>}
        </div>
      )}
      {w.items.length === 0 ? <Empty title="Nothing on the list yet">{can('manager') ? 'Add your glasses, plates and cutlery with how many you have and the par you want to keep.' : 'A manager adds the glasses and plates to track.'}</Empty> : (
        <div className="grid-2">
          <section className="panel"><div className="panel-h"><h3>What you have</h3></div>
            <table className="list"><thead><tr><th>Item</th><th>On hand</th><th>Par</th><th /></tr></thead><tbody>{w.items.map((x: any) => (
              <tr key={x.id}><td>{x.name}<div className="dim" style={{ fontSize: 12 }}>{CATS.find((c) => c[0] === x.category)?.[1]}</div></td><td className="num">{x.low ? <span className="chip amber">{x.onHand}</span> : x.onHand}</td><td className="num dim">{x.par || ''}</td>
                <td className="num"><button className="btn sm" onClick={() => setBroke({ id: x.id, name: x.name, qty: '1', note: '' })}>Broke some</button>
                  {can('manager') && <button className="btn sm ghost" onClick={() => setEdit({ id: x.id, name: x.name, category: x.category, cost: (x.unitCostCents / 100).toFixed(2), onHand: String(x.onHand), par: String(x.par) })}>Edit</button>}</td></tr>
            ))}</tbody></table>
          </section>
          {rep && (
            <section className="panel"><div className="panel-h"><h3>Last 30 days</h3></div>
              {rep.byItem.length === 0 ? <div className="panel-b muted">Nothing broken. Nice.</div> : (
                <table className="list"><tbody>{rep.byItem.map((x: any) => <tr key={x.wareId}><td>{x.name}</td><td className="num">{x.qty}</td><td className="num">{money(x.cents, cur)}</td></tr>)}</tbody></table>
              )}
              {rep.recent.length > 0 && <div className="panel-b stack" style={{ gap: 4, fontSize: 13 }}>{rep.recent.slice(0, 8).map((x: any) => <div key={x.id} className="row"><span className="grow">{x.qty} × {x.name}{x.note ? ` — ${x.note}` : ''}</span><span className="dim">{x.by ? `${x.by.split(' ')[0]}, ` : ''}{when(x.at)}</span></div>)}</div>}
            </section>
          )}
        </div>
      )}
      {broke && (
        <Modal title={`Broke some ${broke.name}`} onClose={() => setBroke(null)} width={400}>
          <label className="field"><span>How many</span><input className="input" type="number" min={1} max={500} value={broke.qty} onChange={(e) => setBroke({ ...broke, qty: e.target.value })} /></label>
          <input className="input" placeholder="What happened (optional)" maxLength={200} value={broke.note} onChange={(e) => setBroke({ ...broke, note: e.target.value })} />
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setBroke(null)}>Cancel</button><button className="btn primary" disabled={!(Number(broke.qty) >= 1)} onClick={log}>Log it</button></div>
        </Modal>
      )}
      {edit && (
        <Modal title={edit.id ? 'Edit item' : 'Add an item'} onClose={() => setEdit(null)} width={460}>
          <label className="field"><span>Name</span><input className="input" maxLength={60} value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} placeholder="Wine glass" /></label>
          <div className="seg" style={{ width: '100%' }}>{CATS.map(([k, l]) => <button key={k} type="button" aria-pressed={edit.category === k} onClick={() => setEdit({ ...edit, category: k })}>{l}</button>)}</div>
          <div className="row">
            <label className="field grow"><span>Cost each ($)</span><input className="input" inputMode="decimal" value={edit.cost} onChange={(e) => setEdit({ ...edit, cost: e.target.value })} /></label>
            <label className="field grow"><span>On hand</span><input className="input" type="number" min={0} value={edit.onHand} onChange={(e) => setEdit({ ...edit, onHand: e.target.value })} /></label>
            <label className="field grow"><span>Par</span><input className="input" type="number" min={0} value={edit.par} onChange={(e) => setEdit({ ...edit, par: e.target.value })} /></label>
          </div>
          <div className="row">{edit.id && <button className="btn ghost" onClick={() => run(toast, api(`/staff/ware/${edit.id}`, { method: 'DELETE' }), 'Removed').then(() => { setEdit(null); reload(); })}>Remove</button>}<span className="grow" /><button className="btn" onClick={() => setEdit(null)}>Cancel</button><button className="btn primary" disabled={!edit.name.trim()} onClick={save}>Save</button></div>
        </Modal>
      )}
    </>
  );
}

/* ================= Linen service ================= */
export function Linens() {
  const { settings } = useCC();
  const toast = useToast();
  const cur = settings.currency;
  const [d, reload] = useLive(['linens'], () => api('/staff/linens'), []);
  const [drop, setDrop] = useState<any>(null);
  const [type, setType] = useState<any>(null);
  if (!d) return null;
  const startDrop = () => setDrop({ note: '', lines: Object.fromEntries(d.types.map((t: any) => [t.id, { invoiced: '', received: '', soiled: '' }])) });
  const saveDrop = () => {
    const lines = d.types.map((t: any) => ({ typeId: t.id, ...drop.lines[t.id] })).filter((l: any) => l.invoiced !== '' || l.received !== '' || l.soiled !== '')
      .map((l: any) => ({ typeId: l.typeId, invoiced: Number(l.invoiced) || 0, received: Number(l.received) || 0, soiled: Number(l.soiled) || 0 }));
    run(toast, api('/staff/linens/drops', { method: 'POST', body: { lines, ...(drop.note ? { note: drop.note } : {}) } }))
      .then((r) => { if (r) { toast(r.shortCount ? `Saved. ${r.shortCount} short, worth ${money(r.shortCents, cur)}. Ask for a credit.` : 'Saved. Nothing short.', 'ok'); setDrop(null); reload(); } });
  };
  const saveType = () => run(toast, api(type.id ? `/staff/linens/types/${type.id}` : '/staff/linens/types', { method: type.id ? 'PUT' : 'POST', body: { name: type.name, unitCostCents: dollars(type.cost), par: Number(type.par) || 0 } }), 'Saved').then((r) => { if (r) { setType(null); reload(); } });
  const setL = (id: number, k: string, v: string) => setDrop({ ...drop, lines: { ...drop.lines, [id]: { ...drop.lines[id], [k]: v } } });
  return (
    <>
      <PageHead title="Linen service" sub="Count each delivery against the invoice. Anything short is money the linen company owes you.">
        <button className="btn" onClick={() => setType({ name: '', cost: '', par: '' })}><Icon name="plus" size={14} />Linen type</button>
        {d.types.length > 0 && <button className="btn primary" onClick={startDrop}>Count a delivery</button>}
      </PageHead>
      <Stats items={[[d.totals90.drops, 'deliveries in 90 days'], [d.totals90.short, 'pieces short'], [money(d.totals90.cents, cur), 'to claim back']]} />
      {d.types.length === 0 ? <Empty title="Add your linens first">Napkins, tablecloths, aprons, kitchen towels: with what each costs to replace.</Empty> : (
        <div className="grid-2">
          <section className="panel"><div className="panel-h"><h3>Recent deliveries</h3></div>
            {d.drops.length === 0 ? <div className="panel-b muted">No deliveries counted yet.</div> : d.drops.map((x: any) => (
              <div key={x.id} className="panel-b" style={{ borderTop: '1px solid var(--line)' }}>
                <div className="row"><b className="grow">{when(x.at)}{x.note ? ` · ${x.note}` : ''}</b>{x.shortCount > 0 ? <span className="chip amber">{x.shortCount} short · {money(x.shortCents, cur)}</span> : <span className="chip teal">All there</span>}</div>
                <div className="dim" style={{ fontSize: 13 }}>{x.lines.map((l: any) => `${l.name}: ${l.received}/${l.invoiced}${l.soiled ? `, ${l.soiled} out` : ''}`).join(' · ')}</div>
              </div>
            ))}
          </section>
          <section className="panel"><div className="panel-h"><h3>Linen types</h3></div>
            <table className="list"><thead><tr><th>Type</th><th>Cost</th><th>Par</th><th>Short (90 d)</th><th /></tr></thead><tbody>{d.types.map((t: any) => {
              const s = d.byType90.find((x: any) => x.typeId === t.id);
              return <tr key={t.id}><td>{t.name}</td><td className="num">{money(t.unitCostCents, cur)}</td><td className="num">{t.par || ''}</td><td className="num">{s ? `${s.short} · ${money(s.cents, cur)}` : ''}</td>
                <td className="num"><button className="btn sm ghost" onClick={() => setType({ id: t.id, name: t.name, cost: (t.unitCostCents / 100).toFixed(2), par: String(t.par) })}>Edit</button></td></tr>;
            })}</tbody></table>
          </section>
        </div>
      )}
      {drop && (
        <Modal title="Count a linen delivery" onClose={() => setDrop(null)} width={560}>
          <table className="list"><thead><tr><th /><th>On invoice</th><th>Counted clean</th><th>Soiled sent back</th></tr></thead><tbody>{d.types.map((t: any) => (
            <tr key={t.id}><td>{t.name}</td>{['invoiced', 'received', 'soiled'].map((k) => <td key={k}><input className="input" style={{ width: 80 }} type="number" min={0} value={drop.lines[t.id][k]} onChange={(e) => setL(t.id, k, e.target.value)} /></td>)}</tr>
          ))}</tbody></table>
          <input className="input" placeholder="Note (driver, invoice number)" maxLength={200} value={drop.note} onChange={(e) => setDrop({ ...drop, note: e.target.value })} />
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setDrop(null)}>Cancel</button><button className="btn primary" onClick={saveDrop}>Save</button></div>
        </Modal>
      )}
      {type && (
        <Modal title={type.id ? 'Edit linen type' : 'Add a linen type'} onClose={() => setType(null)} width={420}>
          <label className="field"><span>Name</span><input className="input" maxLength={60} value={type.name} onChange={(e) => setType({ ...type, name: e.target.value })} placeholder="Black napkin" /></label>
          <div className="row"><label className="field grow"><span>Replacement cost ($)</span><input className="input" inputMode="decimal" value={type.cost} onChange={(e) => setType({ ...type, cost: e.target.value })} /></label>
            <label className="field grow"><span>Par</span><input className="input" type="number" min={0} value={type.par} onChange={(e) => setType({ ...type, par: e.target.value })} /></label></div>
          <div className="row">{type.id && <button className="btn ghost" onClick={() => run(toast, api(`/staff/linens/types/${type.id}`, { method: 'DELETE' }), 'Removed').then(() => { setType(null); reload(); })}>Remove</button>}<span className="grow" /><button className="btn" onClick={() => setType(null)}>Cancel</button><button className="btn primary" disabled={!type.name.trim()} onClick={saveType}>Save</button></div>
        </Modal>
      )}
    </>
  );
}

/* ================= Chemical safety binder ================= */
const HAZ: Record<string, [string, string]> = { none: ['No hazard', ''], irritant: ['Irritant', 'amber'], corrosive: ['Corrosive', 'rose'], flammable: ['Flammable', 'rose'], toxic: ['Toxic', 'rose'], oxidizer: ['Oxidizer', 'amber'] };
function ChemCard({ c, sheetUrl, onEdit }: { c: any; sheetUrl: string; onEdit?: () => void }) {
  return (
    <section className="panel"><div className="panel-h"><h3 className="grow">{c.name}</h3>{c.hazard !== 'none' && <span className={`chip ${HAZ[c.hazard][1]}`}>{HAZ[c.hazard][0]}</span>}</div>
      <div className="panel-b stack" style={{ gap: 6, fontSize: 14 }}>
        {(c.maker || c.useFor) && <div className="muted">{[c.maker, c.useFor].filter(Boolean).join(' · ')}</div>}
        {c.location && <div><b>Kept:</b> {c.location}</div>}
        {c.ppe && <div><b>Wear:</b> {c.ppe}</div>}
        {c.firstAid && <div><b>First aid:</b> {c.firstAid}</div>}
        <div className="row">{c.sheet ? <a className="btn sm" href={sheetUrl} target="_blank" rel="noreferrer">Safety data sheet</a> : <span className="dim">No safety sheet uploaded</span>}<span className="grow" />{onEdit && <button className="btn sm ghost" onClick={onEdit}>Edit</button>}</div>
      </div>
    </section>
  );
}
export function Chemicals() {
  const { can } = useCC();
  const toast = useToast();
  const [list, reload] = useLive(['chemicals'], () => api('/staff/chemicals'), []);
  const [edit, setEdit] = useState<any>(null);
  const [qr, setQr] = useState(false);
  const [v, setV] = useState(0);
  if (!list) return null;
  const save = async () => {
    const body = { name: edit.name, maker: edit.maker, useFor: edit.useFor, hazard: edit.hazard, ppe: edit.ppe, firstAid: edit.firstAid, location: edit.location };
    const r = await run(toast, api(edit.id ? `/staff/chemicals/${edit.id}` : '/staff/chemicals', { method: edit.id ? 'PUT' : 'POST', body }));
    if (!r) return;
    if (edit.file) await run(toast, api(`/staff/chemicals/${edit.id || r.id}/sheet`, { method: 'PUT', body: { file: edit.file } }));
    toast('Saved', 'ok'); setEdit(null); setV(Date.now()); reload();
  };
  return (
    <>
      <PageHead title="Chemical safety" sub="Every cleaning product, what to wear and what to do if it splashes, with its safety data sheet.">
        {can('manager') && <button className="btn" onClick={() => setQr(true)}><Icon name="qr" size={14} />QR for the wall</button>}
        {can('manager') && <button className="btn primary" onClick={() => setEdit({ name: '', maker: '', useFor: '', hazard: 'none', ppe: '', firstAid: '', location: '', file: '' })}><Icon name="plus" size={14} />Add a product</button>}
      </PageHead>
      {list.length === 0 ? <Empty title="No products yet">Add each chemical you use and upload the safety data sheet from the supplier. Post the QR code in the dish pit so anyone can open it on their phone.</Empty> : (
        <div className="settings-grid">{list.map((c: any) => <ChemCard key={c.id} c={c} sheetUrl={img(`/staff/chemicals/${c.id}/sheet`, v)} onEdit={can('manager') ? () => setEdit({ ...c, file: '' }) : undefined} />)}</div>
      )}
      {qr && <QrModal src="/staff/chemicals-qr" title="Safety sheets QR" note="Print this and post it where chemicals are kept. It opens the safety sheets on any phone, no login needed." onClose={() => setQr(false)} />}
      {edit && (
        <Modal title={edit.id ? 'Edit product' : 'Add a product'} onClose={() => setEdit(null)} width={520}>
          <div className="row"><label className="field grow"><span>Product</span><input className="input" maxLength={80} value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} placeholder="Quat sanitizer" /></label>
            <label className="field grow"><span>Maker</span><input className="input" maxLength={80} value={edit.maker} onChange={(e) => setEdit({ ...edit, maker: e.target.value })} /></label></div>
          <div className="row"><label className="field grow"><span>Used for</span><input className="input" maxLength={120} value={edit.useFor} onChange={(e) => setEdit({ ...edit, useFor: e.target.value })} placeholder="Wiping prep tables" /></label>
            <label className="field grow"><span>Kept where</span><input className="input" maxLength={80} value={edit.location} onChange={(e) => setEdit({ ...edit, location: e.target.value })} placeholder="Under the dish pit" /></label></div>
          <label className="field"><span>Hazard</span><select className="input" value={edit.hazard} onChange={(e) => setEdit({ ...edit, hazard: e.target.value })}>{Object.entries(HAZ).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}</select></label>
          <label className="field"><span>What to wear</span><input className="input" maxLength={200} value={edit.ppe} onChange={(e) => setEdit({ ...edit, ppe: e.target.value })} placeholder="Gloves and goggles" /></label>
          <label className="field"><span>First aid</span><textarea className="input" rows={2} maxLength={500} value={edit.firstAid} onChange={(e) => setEdit({ ...edit, firstAid: e.target.value })} placeholder="Eyes: rinse with water for 15 minutes" /></label>
          <label className="btn ghost"><input type="file" accept="application/pdf,image/png,image/jpeg" style={{ display: 'none' }} onChange={(e) => { const f = e.target.files?.[0]; if (!f) return; if (f.size > 1_400_000) { toast('That file is too big. Keep it under 1.4 MB.', 'err'); return; } fileToData(f).then((file) => setEdit({ ...edit, file })); }} /><Icon name="plus" size={14} />{edit.file ? 'Sheet ready to upload' : edit.sheet ? 'Replace the safety sheet' : 'Upload the safety sheet (PDF or photo)'}</label>
          <div className="row">{edit.id && <button className="btn ghost" onClick={() => run(toast, api(`/staff/chemicals/${edit.id}`, { method: 'DELETE' }), 'Removed').then(() => { setEdit(null); reload(); })}>Remove</button>}<span className="grow" /><button className="btn" onClick={() => setEdit(null)}>Cancel</button><button className="btn primary" disabled={!edit.name.trim()} onClick={save}>Save</button></div>
        </Modal>
      )}
    </>
  );
}
/** The public page behind the QR code on the wall. */
export function PublicSds() {
  const [d, setD] = useState<any>(null);
  const l = new URLSearchParams(window.location.search).get('l');
  const q = l ? `?l=${encodeURIComponent(l)}` : '';
  useEffect(() => { fetch(`/api/public/sds${q}`).then((r) => r.json()).then(setD).catch(() => setD({ list: [] })); }, [q]);
  if (!d) return null;
  return (
    <div className="public-page" style={{ maxWidth: 720, margin: '0 auto', padding: 20 }}>
      <h1 style={{ fontSize: 24 }}>{d.business ? `${d.business}: ` : ''}chemical safety sheets</h1>
      <p className="muted">If a chemical gets in someone's eyes or mouth, follow the first aid here and call Poison Control (US: 1-800-222-1222). Call 911 if they can't breathe.</p>
      <div className="stack">{d.list.map((c: any) => <ChemCard key={c.id} c={c} sheetUrl={`/api/public/sds/${c.id}/sheet${q}`} />)}</div>
    </div>
  );
}

/* ================= Fryer oil ================= */
const OIL: [string, string][] = [['test', 'Test strip'], ['filter', 'Filtered'], ['change', 'Changed oil'], ['topup', 'Topped up']];
export function FryerOil() {
  const { can, settings } = useCC();
  const toast = useToast();
  const cur = settings.currency;
  const [d, reload] = useLive(['oil', 'equipment'], () => api('/staff/oil?days=30'), []);
  const [f, setF] = useState<any>(null);
  if (!d) return null;
  const save = () => run(toast, api('/staff/oil', { method: 'POST', body: { equipmentId: f.equipmentId, kind: f.kind, ...(f.kind === 'test' ? { tpm: Number(f.tpm) } : {}), ...((f.kind === 'change' || f.kind === 'topup') && f.liters ? { liters: Number(f.liters) } : {}), ...(f.cost ? { costCents: dollars(f.cost) } : {}), ...(f.note ? { note: f.note } : {}) } }))
    .then((r) => { if (r) { toast(r.needsChange ? 'Saved. That reading is over the limit: change the oil.' : 'Saved', r.needsChange ? 'err' : 'ok'); setF(null); reload(); } });
  return (
    <>
      <PageHead title="Fryer oil" sub={`Test strips, filtering and oil changes for each fryer. Change the oil at ${d.tpmMax}% or more.`} />
      <Stats items={[[d.totals.changes, 'oil changes in 30 days'], [`${d.totals.liters} L`, 'oil used'], [money(d.totals.costCents, cur), 'oil cost'], [money(d.totals.perWeekCents, cur), 'per week']]} />
      {d.fryers.length === 0 ? <Empty title="No fryers found">Add your fryers in Equipment (with "fry" in the name) and they show up here.</Empty> : (
        <div className="settings-grid" style={{ marginBottom: 16 }}>{d.fryers.map((x: any) => (
          <section key={x.id} className="panel" style={x.needsChange ? { borderColor: 'var(--rose, #f56565)' } : undefined}><div className="panel-h"><h3 className="grow">{x.name}</h3>{x.needsChange && <span className="chip rose">Change the oil</span>}</div>
            <div className="panel-b stack" style={{ gap: 6, fontSize: 14 }}>
              <div>Last change: {x.lastChange ? `${x.daysSinceChange === 0 ? 'today' : `${x.daysSinceChange} day${x.daysSinceChange === 1 ? '' : 's'} ago`}` : <span className="dim">not logged</span>}</div>
              <div>Last test: {x.lastTpm !== null ? `${x.lastTpm}% (${when(x.lastTestAt)})` : <span className="dim">none since the change</span>}</div>
              <div className="row wrap">{OIL.map(([k, l]) => <button key={k} className="btn sm" onClick={() => setF({ equipmentId: x.id, name: x.name, kind: k, tpm: '', liters: '', cost: '', note: '' })}>{l}</button>)}</div>
            </div>
          </section>
        ))}</div>
      )}
      {d.recent.length > 0 && (
        <section className="panel"><div className="panel-h"><h3>Log</h3></div><table className="list"><tbody>{d.recent.map((x: any) => (
          <tr key={x.id}><td>{when(x.at)}</td><td>{x.fryer}</td><td>{OIL.find((o) => o[0] === x.kind)?.[1]}{x.tpm !== null ? ` · ${x.tpm}%` : ''}{x.liters ? ` · ${x.liters} L` : ''}{x.note ? <div className="dim" style={{ fontSize: 12 }}>{x.note}</div> : null}</td><td className="num">{x.costCents ? money(x.costCents, cur) : ''}</td><td className="muted">{x.by?.split(' ')[0]}</td>
            <td className="num">{can('manager') && <button className="btn sm ghost" aria-label="Delete" onClick={() => run(toast, api(`/staff/oil/${x.id}`, { method: 'DELETE' })).then(reload)}><Icon name="x" size={12} /></button>}</td></tr>
        ))}</tbody></table></section>
      )}
      {f && (
        <Modal title={`${f.name}: ${OIL.find((o) => o[0] === f.kind)?.[1].toLowerCase()}`} onClose={() => setF(null)} width={420}>
          {f.kind === 'test' && <label className="field"><span>Test strip reading (% polar materials)</span><input className="input" inputMode="decimal" autoFocus value={f.tpm} onChange={(e) => setF({ ...f, tpm: e.target.value })} /></label>}
          {(f.kind === 'change' || f.kind === 'topup') && <label className="field"><span>Litres of oil</span><input className="input" inputMode="decimal" value={f.liters} onChange={(e) => setF({ ...f, liters: e.target.value })} /></label>}
          {(f.kind === 'change' || f.kind === 'topup') && can('manager') && <label className="field"><span>Oil cost ($)</span><input className="input" inputMode="decimal" value={f.cost} onChange={(e) => setF({ ...f, cost: e.target.value })} /></label>}
          <input className="input" placeholder="Note (optional)" maxLength={200} value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} />
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setF(null)}>Cancel</button><button className="btn primary" disabled={f.kind === 'test' && f.tpm === ''} onClick={save}>Save</button></div>
        </Modal>
      )}
    </>
  );
}
export function OilPanel({ f, setF }: { f?: any; setF?: any }) {
  return (
    <section className="panel"><div className="panel-h"><h3>Fryer oil</h3></div><div className="panel-b stack">
      <label className="field"><span>Change the oil when the test strip reads this % or more</span><input className="input" type="number" min={10} max={40} value={f.oil_tpm_max} onChange={(e) => setF({ ...f, oil_tpm_max: e.target.value })} /></label>
      <span className="dim" style={{ fontSize: 12.5 }}>Many health departments use 24 to 27%. A reading at or over this sends managers an alert.</span>
    </div></section>
  );
}

/* ================= Meal-break compliance ================= */
const hm12 = (t: string) => { const [h, m] = t.split(':').map(Number); return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`; };
export function BreakCompliance() {
  const [weeks, setWeeks] = useState(2);
  const [d] = useLive(['shifts'], () => api(`/staff/breaks/compliance?weeks=${weeks}`), [weeks]);
  if (!d) return null;
  return (
    <>
      <PageHead title="Missed meal breaks" sub={`Finished shifts over ${d.afterHours} hours with no break or a break under ${d.minMinutes} minutes, ${nice(d.from)} to today. Change both in Settings, Team.`}>
        <div className="seg">{[1, 2, 4, 8].map((n) => <button key={n} type="button" aria-pressed={weeks === n} onClick={() => setWeeks(n)}>{n} week{n === 1 ? '' : 's'}</button>)}</div>
      </PageHead>
      {d.minorAfterHours > 0 && <div className="dim" style={{ fontSize: 12.5, margin: '-4px 0 10px' }}>Staff under 18 have their own rule: a {d.minorMinMinutes}-minute break after {d.minorAfterHours} hours. Change it in Settings, Staff under 18.</div>}
      <Stats items={[[d.longShifts, 'long shifts'], [d.missed.length, 'missed or short breaks'], [d.longShifts ? `${Math.round(((d.longShifts - d.missed.length) * 100) / d.longShifts)}%` : '–', 'got their break']]} />
      {d.missed.length === 0 ? <Empty title="No missed breaks">Everyone who worked a long shift got their break.</Empty> : (
        <>
          <div className="grid-2">
            <section className="panel"><div className="panel-h"><h3>By person</h3></div><table className="list"><tbody>{d.byPerson.map((x: any) => <tr key={x.userId}><td>{x.name}</td><td className="num">{x.missed} of {x.shifts} long shifts</td></tr>)}</tbody></table>
              <div className="panel-b dim" style={{ fontSize: 12.5 }}>Rules differ by state. Some states owe a penalty hour of pay for each missed meal break, so check yours.</div></section>
            <section className="panel"><div className="panel-h"><h3>By week</h3></div><table className="list"><tbody>{d.byWeek.map((w: any) => (
              <tr key={w.weekStart}><td>Week of {nice(w.weekStart)}<div className="dim" style={{ fontSize: 12.5 }}>{w.people.length ? w.people.map((p: any) => `${p.name} (${p.missed})`).join(', ') : 'No missed breaks'}</div></td>
                <td className="num">{w.missed} of {w.longShifts} long shifts</td></tr>
            ))}</tbody></table></section>
          </div>
          <section className="panel"><div className="panel-h"><h3>Shifts</h3></div><table className="list"><thead><tr><th>Day</th><th>Who</th><th>Clocked</th><th className="num">Hours</th><th>Break</th></tr></thead><tbody>{d.missed.map((x: any) => (
            <tr key={x.shiftId}><td>{nice(x.date)}</td><td>{x.name}{x.minor && <> <span className="chip amber" title={x.reason}>Under 18</span></>}{x.minor && <div className="dim" style={{ fontSize: 12.5 }}>{x.reason}</div>}</td><td>{hm12(x.start)}–{hm12(x.end)}</td><td className="num">{x.hours}</td><td>{x.problem === 'none' ? <span className="chip rose">No break</span> : <span className="chip amber">{x.breakMinutes} min</span>}</td></tr>
          ))}</tbody></table></section>
        </>
      )}
    </>
  );
}

/* ================= Staff tastings ================= */
const Stars = ({ v, set }: { v: number; set: (n: number) => void }) => (
  <span className="row" style={{ gap: 2 }}>{[1, 2, 3, 4, 5].map((n) => <button key={n} type="button" className="btn ghost sm" style={{ padding: '2px 6px', color: n <= v ? 'var(--amber, #f6ad55)' : 'var(--dim, #888)' }} aria-label={`${n} of 5`} onClick={() => set(n)}>★</button>)}</span>
);
export function Tastings() {
  const { can, settings } = useCC();
  const toast = useToast();
  const [list, reload] = useLive(['tastings'], () => api('/staff/tastings'), []);
  const [vote, setVote] = useState<any>(null);
  const [add, setAdd] = useState<any>(null);
  if (!list) return null;
  const sendVote = () => run(toast, api(`/staff/tastings/${vote.id}/vote`, { method: 'POST', body: { taste: vote.taste, look: vote.look, value: vote.value, wouldOrder: vote.wouldOrder, ...(vote.comment ? { comment: vote.comment } : {}) } }), 'Thanks for tasting').then((r) => { if (r) { setVote(null); reload(); } });
  const create = () => run(toast, api('/staff/tastings', { method: 'POST', body: { name: add.name, ...(add.notes ? { notes: add.notes } : {}), ...(add.price ? { priceCents: dollars(add.price) } : {}) } }), 'Tasting started').then((r) => { if (r) { setAdd(null); reload(); } });
  const close = (id: number, decision: string) => run(toast, api(`/staff/tastings/${id}/close`, { method: 'POST', body: { decision } }), 'Closed').then(reload);
  const DEC: Record<string, string> = { launch: 'Going on the menu', rework: 'Back to the kitchen', drop: 'Dropped' };
  return (
    <>
      <PageHead title="Tastings" sub="Try new dishes as a team before they go on the menu. Score taste, looks and value.">
        {can('manager') && <button className="btn primary" onClick={() => setAdd({ name: '', notes: '', price: '' })}><Icon name="plus" size={14} />New tasting</button>}
      </PageHead>
      {list.length === 0 ? <Empty title="No tastings yet">{can('manager') ? 'Start one when a new dish is ready to try. The team gets a notification to score it.' : 'When the kitchen has a new dish to try, it shows up here.'}</Empty> : (
        <div className="settings-grid">{list.map((t: any) => (
          <section key={t.id} className="panel"><div className="panel-h"><h3 className="grow">{t.name}</h3>{t.status === 'closed' ? <span className={`chip ${t.decision === 'launch' ? 'teal' : t.decision === 'drop' ? '' : 'amber'}`}>{DEC[t.decision]}</span> : <span className="chip violet">Open</span>}</div>
            <div className="panel-b stack" style={{ gap: 8, fontSize: 14 }}>
              {(t.notes || t.priceCents !== null) && <div className="muted">{[t.notes, t.priceCents !== null ? `Planned price ${money(t.priceCents, settings.currency)}` : ''].filter(Boolean).join(' · ')}</div>}
              {t.votes > 0 ? <div className="row wrap" style={{ gap: 10 }}><span>Taste <b>{t.avg.taste}</b></span><span>Looks <b>{t.avg.look}</b></span><span>Value <b>{t.avg.value}</b></span><span>Would order <b>{t.wouldOrderPct}%</b></span><span className="dim">{t.votes} vote{t.votes === 1 ? '' : 's'}</span></div> : <div className="dim">No scores yet.</div>}
              {t.comments?.length > 0 && <div className="stack" style={{ gap: 4, fontSize: 13 }}>{t.comments.map((c: any, i: number) => <div key={i}><b>{c.name.split(' ')[0]}:</b> {c.comment}</div>)}</div>}
              <div className="row wrap">
                {t.status === 'open' && <button className="btn sm primary" onClick={() => setVote({ id: t.id, name: t.name, taste: t.mine?.taste || 0, look: t.mine?.look || 0, value: t.mine?.value || 0, wouldOrder: t.mine?.wouldOrder ?? true, comment: t.mine?.comment || '' })}>{t.mine ? 'Change my score' : 'Score it'}</button>}
                {t.status === 'open' && can('manager') && <><span className="grow" />{Object.entries({ launch: 'Launch', rework: 'Rework', drop: 'Drop' }).map(([k, l]) => <button key={k} className="btn sm ghost" onClick={() => close(t.id, k)}>{l}</button>)}</>}
              </div>
            </div>
          </section>
        ))}</div>
      )}
      {vote && (
        <Modal title={`Score ${vote.name}`} onClose={() => setVote(null)} width={420}>
          {[['taste', 'Taste'], ['look', 'Looks'], ['value', 'Value for the price']].map(([k, l]) => <div key={k} className="row"><span className="grow">{l}</span><Stars v={vote[k]} set={(n) => setVote({ ...vote, [k]: n })} /></div>)}
          <label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={vote.wouldOrder} onChange={(e) => setVote({ ...vote, wouldOrder: e.target.checked })} />I would order this</label>
          <textarea className="input" rows={2} maxLength={300} placeholder="What would make it better?" value={vote.comment} onChange={(e) => setVote({ ...vote, comment: e.target.value })} />
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setVote(null)}>Cancel</button><button className="btn primary" disabled={!vote.taste || !vote.look || !vote.value} onClick={sendVote}>Send</button></div>
        </Modal>
      )}
      {add && (
        <Modal title="New tasting" onClose={() => setAdd(null)} width={420}>
          <label className="field"><span>Dish</span><input className="input" maxLength={80} value={add.name} onChange={(e) => setAdd({ ...add, name: e.target.value })} /></label>
          <label className="field"><span>Notes</span><input className="input" maxLength={500} value={add.notes} onChange={(e) => setAdd({ ...add, notes: e.target.value })} placeholder="Braised 6 hours, pickled onion" /></label>
          <label className="field"><span>Planned price ($)</span><input className="input" inputMode="decimal" value={add.price} onChange={(e) => setAdd({ ...add, price: e.target.value })} /></label>
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setAdd(null)}>Cancel</button><button className="btn primary" disabled={!add.name.trim()} onClick={create}>Start</button></div>
        </Modal>
      )}
    </>
  );
}

/* ================= Bar bottles by weight ================= */
export function BarInventory() {
  const { settings } = useCC();
  const toast = useToast();
  const cur = settings.currency;
  const [bottles, reload] = useLive(['bar'], () => api('/staff/bar/bottles'), []);
  const [rep, reloadRep] = useLive(['bar'], () => api('/staff/bar/report'), []);
  const [counts] = useLive(['bar'], () => api('/staff/bar/counts'), []);
  const [menu] = useLive(['menu'], () => api('/staff/menu'), []);
  const [edit, setEdit] = useState<any>(null);
  const [count, setCount] = useState<any>(null);
  const [recv, setRecv] = useState<any>(null);
  if (!bottles || !rep) return null;
  const save = () => {
    const body = { name: edit.name, sizeMl: Number(edit.sizeMl), fullG: Number(edit.fullG), emptyG: Number(edit.emptyG), costCents: dollars(edit.cost), pourMl: Number(edit.pourMl) || 44, itemId: edit.itemId ? Number(edit.itemId) : null };
    run(toast, api(edit.id ? `/staff/bar/bottles/${edit.id}` : '/staff/bar/bottles', { method: edit.id ? 'PUT' : 'POST', body }), 'Saved').then((r) => { if (r) { setEdit(null); reload(); } });
  };
  const saveCount = () => {
    const lines = bottles.map((b: any) => ({ bottleId: b.id, ...count.lines[b.id] })).filter((l: any) => l.full !== '' || l.partialG !== '').map((l: any) => ({ bottleId: l.bottleId, full: Number(l.full) || 0, partialG: Number(l.partialG) || 0 }));
    run(toast, api('/staff/bar/counts', { method: 'POST', body: { lines, ...(count.note ? { note: count.note } : {}) } }), 'Count saved').then((r) => { if (r) { setCount(null); reloadRep(); } });
  };
  const ml = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(2)} L` : `${Math.round(v)} ml`);
  return (
    <>
      <PageHead title="Bar inventory" sub="Weigh open bottles on a kitchen scale. Each count shows what was poured, what it cost and how it matches sales.">
        <button className="btn" onClick={() => setEdit({ name: '', sizeMl: '750', fullG: '', emptyG: '', cost: '', pourMl: '44', itemId: '' })}><Icon name="plus" size={14} />Bottle</button>
        {bottles.length > 0 && <button className="btn" onClick={() => setRecv({ bottleId: bottles[0].id, qty: '1' })}>Bottles arrived</button>}
        {bottles.length > 0 && <button className="btn primary" onClick={() => setCount({ note: '', lines: Object.fromEntries(bottles.map((b: any) => [b.id, { full: '', partialG: '' }])) })}>Count the bar</button>}
      </PageHead>
      {rep.ready && rep.totals && <Stats items={[[money(rep.totals.usedCostCents, cur), 'poured, at cost'], [money(rep.totals.salesCents, cur), 'sold of linked drinks'], [rep.totals.pourCostPct !== null ? `${rep.totals.pourCostPct}%` : '–', 'pour cost'], [ml(rep.totals.varianceMl), 'not matched to sales']]} />}
      {bottles.length === 0 ? <Empty title="Add your bottles">For each spirit: bottle size, what a full and an empty bottle weigh, the cost, and the drink it goes into.</Empty> : (
        <div className="grid-2">
          <section className="panel"><div className="panel-h"><h3>{rep.ready ? `Between the last two counts (${when(rep.from)} to ${when(rep.to)})` : 'Usage'}</h3></div>
            {!rep.ready ? <div className="panel-b muted">Count the bar twice (for example Monday and next Monday) to see usage. Log bottles that arrive in between.</div> : (
              <table className="list"><thead><tr><th>Bottle</th><th>Used</th><th>Cost</th><th>Sold</th><th>Gap</th></tr></thead><tbody>{rep.lines.map((x: any) => (
                <tr key={x.bottleId}><td>{x.name}{x.item && <div className="dim" style={{ fontSize: 12 }}>{x.item}</div>}</td><td className="num">{ml(x.usedMl)}</td><td className="num">{money(x.usedCostCents, cur)}</td><td className="num">{x.soldPours ?? ''}</td>
                  <td className="num">{x.varianceMl === null ? '' : <span className={x.varianceMl > 100 ? 'chip rose' : ''}>{ml(x.varianceMl)}</span>}</td></tr>
              ))}</tbody></table>
            )}
          </section>
          <section className="panel"><div className="panel-h"><h3>Bottles</h3></div>
            <table className="list"><thead><tr><th>Bottle</th><th>Pour</th><th>Cost / pour</th><th>Pour cost</th><th /></tr></thead><tbody>{bottles.map((b: any) => (
              <tr key={b.id}><td>{b.name}<div className="dim" style={{ fontSize: 12 }}>{b.sizeMl} ml · {b.itemName || 'no drink linked'}</div></td><td className="num">{b.pourMl} ml</td><td className="num">{money(b.pourCostCents, cur)}</td><td className="num">{b.pourCostPct !== null ? `${b.pourCostPct}%` : ''}</td>
                <td className="num"><button className="btn sm ghost" onClick={() => setEdit({ id: b.id, name: b.name, sizeMl: String(b.sizeMl), fullG: String(b.fullG), emptyG: String(b.emptyG), cost: (b.costCents / 100).toFixed(2), pourMl: String(b.pourMl), itemId: b.itemId ? String(b.itemId) : '' })}>Edit</button></td></tr>
            ))}</tbody></table>
            {counts?.length > 0 && <div className="panel-b dim" style={{ fontSize: 13 }}>Last counts: {counts.slice(0, 4).map((c: any) => `${when(c.at)} (${ml(c.totalMl)})`).join(' · ')}</div>}
          </section>
        </div>
      )}
      {edit && (
        <Modal title={edit.id ? 'Edit bottle' : 'Add a bottle'} onClose={() => setEdit(null)} width={500}>
          <label className="field"><span>Name</span><input className="input" maxLength={80} value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} placeholder="House vodka" /></label>
          <div className="row">
            <label className="field grow"><span>Size (ml)</span><input className="input" type="number" value={edit.sizeMl} onChange={(e) => setEdit({ ...edit, sizeMl: e.target.value })} /></label>
            <label className="field grow"><span>Full weight (g)</span><input className="input" inputMode="decimal" value={edit.fullG} onChange={(e) => setEdit({ ...edit, fullG: e.target.value })} /></label>
            <label className="field grow"><span>Empty bottle (g)</span><input className="input" inputMode="decimal" value={edit.emptyG} onChange={(e) => setEdit({ ...edit, emptyG: e.target.value })} /></label>
          </div>
          <div className="row">
            <label className="field grow"><span>Bottle cost ($)</span><input className="input" inputMode="decimal" value={edit.cost} onChange={(e) => setEdit({ ...edit, cost: e.target.value })} /></label>
            <label className="field grow"><span>Pour (ml)</span><input className="input" inputMode="decimal" value={edit.pourMl} onChange={(e) => setEdit({ ...edit, pourMl: e.target.value })} /></label>
          </div>
          <label className="field"><span>Drink on the menu it goes into</span><select className="input" value={edit.itemId} onChange={(e) => setEdit({ ...edit, itemId: e.target.value })}><option value="">None</option>{(menu || []).map((m: any) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
          <div className="row">{edit.id && <button className="btn ghost" onClick={() => run(toast, api(`/staff/bar/bottles/${edit.id}`, { method: 'DELETE' }), 'Removed').then(() => { setEdit(null); reload(); })}>Remove</button>}<span className="grow" /><button className="btn" onClick={() => setEdit(null)}>Cancel</button><button className="btn primary" disabled={!edit.name.trim() || !edit.fullG || !edit.emptyG} onClick={save}>Save</button></div>
        </Modal>
      )}
      {count && (
        <Modal title="Count the bar" onClose={() => setCount(null)} width={560}>
          <p className="muted" style={{ margin: 0, fontSize: 14 }}>Count the sealed bottles, then put the open one on the scale and type its weight in grams.</p>
          <table className="list"><thead><tr><th /><th>Sealed</th><th>Open bottle (g)</th></tr></thead><tbody>{bottles.map((b: any) => (
            <tr key={b.id}><td>{b.name}</td>{['full', 'partialG'].map((k) => <td key={k}><input className="input" style={{ width: 90 }} inputMode="decimal" value={count.lines[b.id][k]} onChange={(e) => setCount({ ...count, lines: { ...count.lines, [b.id]: { ...count.lines[b.id], [k]: e.target.value } } })} /></td>)}</tr>
          ))}</tbody></table>
          <input className="input" placeholder="Note (optional)" maxLength={200} value={count.note} onChange={(e) => setCount({ ...count, note: e.target.value })} />
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setCount(null)}>Cancel</button><button className="btn primary" onClick={saveCount}>Save count</button></div>
        </Modal>
      )}
      {recv && (
        <Modal title="Bottles arrived" onClose={() => setRecv(null)} width={400}>
          <label className="field"><span>Bottle</span><select className="input" value={recv.bottleId} onChange={(e) => setRecv({ ...recv, bottleId: Number(e.target.value) })}>{bottles.map((b: any) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></label>
          <label className="field"><span>How many</span><input className="input" type="number" min={1} value={recv.qty} onChange={(e) => setRecv({ ...recv, qty: e.target.value })} /></label>
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setRecv(null)}>Cancel</button><button className="btn primary" onClick={() => run(toast, api('/staff/bar/received', { method: 'POST', body: { bottleId: recv.bottleId, qty: Number(recv.qty) } }), 'Logged').then((r) => { if (r) setRecv(null); })}>Save</button></div>
        </Modal>
      )}
    </>
  );
}

/* ================= Injury and incident reports ================= */
const INC: Record<string, string> = { injury: 'Staff injury', guest_injury: 'Guest injury', property: 'Damage or break-in', security: 'Security or conduct', other: 'Something else' };
const TREAT: Record<string, string> = { none: 'No treatment', first_aid: 'First aid on site', clinic: 'Went to a clinic', ambulance: 'Ambulance called' };
export function Incidents() {
  const { can } = useCC();
  const toast = useToast();
  const [all, setAll] = useState(false);
  const [d, reload] = useLive(['incidents'], () => api(`/staff/incidents${all ? '?status=all' : ''}`), [all]);
  const [form, setForm] = useState<any>(null);
  const [open, setOpen] = useState<number | null>(null);
  if (!d) return null;
  const submit = () => run(toast, api('/staff/incidents', { method: 'POST', body: { kind: form.kind, happenedAt: form.happenedAt, place: form.place, description: form.description, injured: form.injured, treatment: form.treatment, witnesses: form.witnesses.filter((w: any) => w.name.trim()) } }))
    .then(async (r) => { if (!r) return; for (const p of form.photos) await run(toast, api(`/staff/incidents/${r.id}/photos`, { method: 'POST', body: { image: p } })); toast('Report sent to the managers', 'ok'); setForm(null); reload(); });
  return (
    <>
      <PageHead title="Incident reports" sub={can('manager') ? 'Injuries, damage and anything else that may need a record for insurance or workers’ comp.' : 'Report an injury or anything else that happened. Managers are told right away.'}>
        {can('manager') && <label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />Show closed</label>}
        <button className="btn primary" onClick={() => setForm({ kind: 'injury', happenedAt: nowLocal(), place: '', description: '', injured: '', treatment: 'none', witnesses: [{ name: '', phone: '' }], photos: [] })}><Icon name="plus" size={14} />Report something</button>
      </PageHead>
      {d.list.length === 0 ? <Empty title={all ? 'No reports' : 'Nothing open'}>Use Report something as soon as it happens, while people still remember the details.</Empty> : (
        <section className="panel"><table className="list"><thead><tr><th>When</th><th>What</th><th>Who was hurt</th><th>Reported by</th><th /></tr></thead><tbody>{d.list.map((x: any) => (
          <tr key={x.id} onClick={() => setOpen(x.id)} style={{ cursor: 'pointer' }}><td>{nice(x.happenedAt)} {x.happenedAt.slice(11)}</td><td>{INC[x.kind]}{x.place ? <div className="dim" style={{ fontSize: 12 }}>{x.place}</div> : null}</td>
            <td>{x.injured}{x.treatment !== 'none' && <div><span className={`chip ${x.treatment === 'ambulance' || x.treatment === 'clinic' ? 'rose' : 'amber'}`}>{TREAT[x.treatment]}</span></div>}</td><td className="muted">{x.by}</td>
            <td className="num">{x.status === 'open' ? <span className="chip amber">Open</span> : <span className="chip teal">Closed</span>}</td></tr>
        ))}</tbody></table></section>
      )}
      {form && (
        <Modal title="Report something" onClose={() => setForm(null)} width={560}>
          <label className="field"><span>What happened</span><select className="input" value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>{Object.entries(INC).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
          <div className="row"><label className="field grow"><span>When</span><input className="input" type="datetime-local" value={form.happenedAt} onChange={(e) => setForm({ ...form, happenedAt: e.target.value })} /></label>
            <label className="field grow"><span>Where</span><input className="input" maxLength={100} value={form.place} onChange={(e) => setForm({ ...form, place: e.target.value })} placeholder="Walk-in, patio, bar" /></label></div>
          <label className="field"><span>Describe it</span><textarea className="input" rows={4} maxLength={2000} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="What happened, step by step" /></label>
          {(form.kind === 'injury' || form.kind === 'guest_injury') && <div className="row">
            <label className="field grow"><span>Who was hurt</span><input className="input" maxLength={100} value={form.injured} onChange={(e) => setForm({ ...form, injured: e.target.value })} /></label>
            <label className="field grow"><span>Treatment</span><select className="input" value={form.treatment} onChange={(e) => setForm({ ...form, treatment: e.target.value })}>{Object.entries(TREAT).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label></div>}
          <div className="stack" style={{ gap: 6 }}><span className="dim" style={{ fontSize: 13 }}>Witnesses</span>{form.witnesses.map((w: any, i: number) => (
            <div key={i} className="row"><input className="input grow" placeholder="Name" maxLength={60} value={w.name} onChange={(e) => setForm({ ...form, witnesses: form.witnesses.map((x: any, j: number) => (j === i ? { ...x, name: e.target.value } : x)) })} />
              <input className="input" style={{ width: 150 }} placeholder="Phone" maxLength={30} value={w.phone} onChange={(e) => setForm({ ...form, witnesses: form.witnesses.map((x: any, j: number) => (j === i ? { ...x, phone: e.target.value } : x)) })} /></div>
          ))}{form.witnesses.length < 10 && <button type="button" className="btn ghost sm" onClick={() => setForm({ ...form, witnesses: [...form.witnesses, { name: '', phone: '' }] })}>Add a witness</button>}</div>
          <div className="row"><label className="btn ghost"><input type="file" accept="image/*" capture="environment" style={{ display: 'none' }} onChange={(e) => { const f = e.target.files?.[0]; if (f && form.photos.length < 6) imageToPng(f, 1100, 'image/jpeg').then((p) => setForm({ ...form, photos: [...form.photos, p] })).catch(() => toast('That picture could not be read', 'err')); }} /><Icon name="plus" size={14} />Photo</label>
            {form.photos.map((p: string, i: number) => <img key={i} src={p} alt="" style={{ height: 40, borderRadius: 6 }} />)}</div>
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setForm(null)}>Cancel</button><button className="btn primary" disabled={!form.description.trim() || !form.happenedAt} onClick={submit}>Send report</button></div>
        </Modal>
      )}
      {open && <IncidentDetail id={open} onClose={() => { setOpen(null); reload(); }} />}
    </>
  );
}
function IncidentDetail({ id, onClose }: { id: number; onClose: () => void }) {
  const { can } = useCC();
  const toast = useToast();
  const [d, reload] = useLive(['incidents'], () => api(`/staff/incidents/${id}`), [id]);
  const [note, setNote] = useState('');
  const [closeNote, setCloseNote] = useState('');
  if (!d) return null;
  return (
    <Modal title={`${INC[d.kind]}, ${nice(d.happenedAt)} ${d.happenedAt.slice(11)}`} onClose={onClose} width={620}>
      <div className="stack" style={{ gap: 6, fontSize: 14 }}>
        {d.place && <div><b>Where:</b> {d.place}</div>}
        {d.injured && <div><b>Who was hurt:</b> {d.injured} · {TREAT[d.treatment]}</div>}
        <div style={{ whiteSpace: 'pre-wrap' }}>{d.description}</div>
        {d.witnesses.length > 0 && <div><b>Witnesses:</b> {d.witnesses.map((w: any) => `${w.name}${w.phone ? ` (${w.phone})` : ''}`).join(', ')}</div>}
        <div className="dim">Reported by {d.by} on {when(d.at)}</div>
        {d.photoIds.length > 0 && <div className="row wrap">{d.photoIds.map((p: number) => <a key={p} href={img(`/staff/incidents/${id}/photos/${p}`)} target="_blank" rel="noreferrer"><img src={img(`/staff/incidents/${id}/photos/${p}`)} alt="" style={{ height: 90, borderRadius: 6 }} /></a>)}</div>}
        {d.notes.length > 0 && <div className="stack" style={{ gap: 4 }}><b>Follow-up</b>{d.notes.map((n: any) => <div key={n.id}>{n.body} <span className="dim">— {n.by?.split(' ')[0]}, {when(n.at)}</span></div>)}</div>}
        {d.status === 'closed' && <div><span className="chip teal">Closed</span> {d.closedBy} on {when(d.closedAt)}{d.closedNote ? `: ${d.closedNote}` : ''}</div>}
      </div>
      {can('manager') && d.status === 'open' && (
        <>
          <div className="row"><input className="input grow" placeholder="Add a follow-up note (called the insurer, doctor's note received)" maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} /><button className="btn" disabled={!note.trim()} onClick={() => run(toast, api(`/staff/incidents/${id}/notes`, { method: 'POST', body: { body: note } })).then((r) => { if (r) { setNote(''); reload(); } })}>Add</button></div>
          <div className="row"><input className="input grow" placeholder="Closing note" maxLength={1000} value={closeNote} onChange={(e) => setCloseNote(e.target.value)} /><button className="btn primary" onClick={() => run(toast, api(`/staff/incidents/${id}/close`, { method: 'POST', body: closeNote ? { note: closeNote } : {} }), 'Closed').then((r) => { if (r) onClose(); })}>Close the report</button></div>
        </>
      )}
      <div className="row"><span className="grow" /><button className="btn" onClick={() => window.print()}><Icon name="print" size={14} />Print</button></div>
    </Modal>
  );
}

/* ================= Sidework rotation ================= */
const SHIFTS: [string, string][] = [['open', 'Opening'], ['mid', 'Mid-shift'], ['close', 'Closing']];
export function SideworkPage() {
  const { can, user } = useCC();
  const toast = useToast();
  const [day, setDay] = useState('');
  const [d, reload] = useLive(['sidework'], () => api(`/staff/sidework${day ? `?day=${day}` : ''}`), [day]);
  const [task, setTask] = useState<any>(null);
  if (!d) return null;
  const done = (a: any) => run(toast, api(`/staff/sidework/${d.day}/${a.taskId}/done`, { method: 'POST', body: { done: !a.done } })).then(reload);
  const assign = () => run(toast, api('/staff/sidework/assign', { method: 'POST', body: { day: d.day } })).then((r) => { if (r) { toast(`Handed out ${r.assigned} job${r.assigned === 1 ? '' : 's'}`, 'ok'); reload(); } });
  const saveTask = () => run(toast, api(task.id ? `/staff/sidework/tasks/${task.id}` : '/staff/sidework/tasks', { method: task.id ? 'PUT' : 'POST', body: { name: task.name, shift: task.shift, area: task.area } }), 'Saved').then((r) => { if (r) { setTask(null); reload(); } });
  const mine = d.assignments.filter((a: any) => a.userId === user.id);
  return (
    <>
      <PageHead title="Sidework" sub="Opening, mid and closing duties handed out in turn, so the same person isn't always stuck rolling silverware.">
        <input className="input" type="date" value={d.day} onChange={(e) => setDay(e.target.value)} aria-label="Day" />
        {can('manager') && <button className="btn" onClick={() => setTask({ name: '', shift: 'close', area: '' })}><Icon name="plus" size={14} />Job</button>}
        {can('manager') && d.tasks.length > 0 && <button className="btn primary" onClick={assign}>Hand out jobs</button>}
      </PageHead>
      {mine.length > 0 && (
        <section className="panel" style={{ marginBottom: 16 }}><div className="panel-h"><h3>Your jobs</h3><span className="dim">{mine.filter((a: any) => a.done).length} of {mine.length} done</span></div>
          <div className="panel-b stack" style={{ gap: 6 }}>{mine.map((a: any) => <label key={a.taskId} className="row" style={{ fontSize: 15 }}><input type="checkbox" checked={a.done} onChange={() => done(a)} /><span className="grow" style={a.done ? { textDecoration: 'line-through', opacity: 0.6 } : undefined}>{a.name}{a.area ? ` · ${a.area}` : ''}</span><span className="dim">{SHIFTS.find((s) => s[0] === a.shift)?.[1]}</span></label>)}</div>
        </section>
      )}
      {d.tasks.length === 0 ? <Empty title="No sidework yet">{can('manager') ? 'Add the jobs for opening, mid and closing. Hand out jobs splits them among the people on the schedule that day, and it moves on one each time.' : 'A manager adds the sidework jobs.'}</Empty> : (
        <div className="settings-grid">{SHIFTS.map(([k, l]) => {
          const tasks = d.tasks.filter((t: any) => t.shift === k); if (!tasks.length) return null;
          return (
            <section key={k} className="panel"><div className="panel-h"><h3>{l}</h3></div><table className="list"><tbody>{tasks.map((t: any) => {
              const a = d.assignments.find((x: any) => x.taskId === t.id);
              return (
                <tr key={t.id}><td>{t.name}{t.area && <div className="dim" style={{ fontSize: 12 }}>{t.area}</div>}</td>
                  <td>{can('manager') ? <select className="input" style={{ minWidth: 130 }} value={a?.userId || ''} onChange={(e) => run(toast, api(`/staff/sidework/${d.day}/${t.id}`, { method: 'PUT', body: { userId: e.target.value ? Number(e.target.value) : null } })).then(reload)}>
                    <option value="">Nobody</option>{[...d.people, ...(a && !d.people.some((p: any) => p.userId === a.userId) ? [{ userId: a.userId, name: a.assignee }] : [])].map((p: any) => <option key={p.userId} value={p.userId}>{p.name}</option>)}</select> : <span>{a?.assignee || <span className="dim">Nobody</span>}</span>}</td>
                  <td className="num">{a && (a.done ? <span className="chip teal" title={`${a.doneBy || ''} ${when(a.doneAt)}`}>Done</span> : (a.userId === user.id || can('manager')) ? <button className="btn sm" onClick={() => done(a)}>Done</button> : <span className="dim">to do</span>)}
                    {can('manager') && <button className="btn sm ghost" onClick={() => setTask({ id: t.id, name: t.name, shift: t.shift, area: t.area })}>Edit</button>}</td></tr>
              );
            })}</tbody></table></section>
          );
        })}</div>
      )}
      {task && (
        <Modal title={task.id ? 'Edit job' : 'Add a sidework job'} onClose={() => setTask(null)} width={420}>
          <label className="field"><span>Job</span><input className="input" maxLength={80} value={task.name} onChange={(e) => setTask({ ...task, name: e.target.value })} placeholder="Roll 100 silverware" /></label>
          <div className="seg" style={{ width: '100%' }}>{SHIFTS.map(([k, l]) => <button key={k} type="button" aria-pressed={task.shift === k} onClick={() => setTask({ ...task, shift: k })}>{l}</button>)}</div>
          <label className="field"><span>Area</span><input className="input" maxLength={40} value={task.area} onChange={(e) => setTask({ ...task, area: e.target.value })} placeholder="Bar, floor, patio" /></label>
          <div className="row">{task.id && <button className="btn ghost" onClick={() => run(toast, api(`/staff/sidework/tasks/${task.id}`, { method: 'DELETE' }), 'Removed').then(() => { setTask(null); reload(); })}>Remove</button>}<span className="grow" /><button className="btn" onClick={() => setTask(null)}>Cancel</button><button className="btn primary" disabled={!task.name.trim()} onClick={saveTask}>Save</button></div>
        </Modal>
      )}
    </>
  );
}

/* ================= Valet and coat check ================= */
const CLAIM: Record<string, string> = { in: 'Parked', requested: 'Guest asked for it', ready: 'Ready out front', out: 'Gone' };
export function Valet() {
  const toast = useToast();
  const [d, reload] = useLive(['claims'], () => api('/staff/claims'), []);
  const [add, setAdd] = useState<any>(null);
  const [qr, setQr] = useState<number | null>(null);
  const [kind, setKind] = useState<'valet' | 'coat'>('valet');
  if (!d) return null;
  const list = d.active.filter((x: any) => x.kind === kind);
  const status = (x: any, s: string) => run(toast, api(`/staff/claims/${x.id}/status`, { method: 'POST', body: { status: s } })).then(reload);
  const create = () => run(toast, api('/staff/claims', { method: 'POST', body: { kind: add.kind, number: add.number, name: add.name, phone: add.phone, details: add.details, spot: add.spot } }))
    .then((r) => { if (r) { setAdd(null); setQr(r.id); reload(); } });
  const label = (s: string) => (kind === 'coat' ? { in: 'Checked', requested: 'Guest asked for it', ready: 'Ready at the counter', out: 'Returned' }[s] : CLAIM[s]);
  return (
    <>
      <PageHead title={kind === 'valet' ? 'Valet' : 'Coat check'} sub="Every ticket has a link for the guest. They tap Bring my car and you see it here.">
        <div className="seg"><button type="button" aria-pressed={kind === 'valet'} onClick={() => setKind('valet')}>Valet</button><button type="button" aria-pressed={kind === 'coat'} onClick={() => setKind('coat')}>Coat check</button></div>
        <button className="btn primary" onClick={() => setAdd({ kind, number: '', name: '', phone: '', details: '', spot: '' })}><Icon name="plus" size={14} />New ticket</button>
      </PageHead>
      <Stats items={[[list.length, kind === 'valet' ? 'cars parked' : 'coats in'], [list.filter((x: any) => x.status === 'requested').length, 'asked for now'], [d.doneToday[kind], kind === 'valet' ? 'cars returned today' : 'coats returned today']]} />
      {list.length === 0 ? <Empty title="Nothing checked in">Type the number on the paper ticket. Show the guest the QR code, or text them the link.</Empty> : (
        <section className="panel"><table className="list"><thead><tr><th>Ticket</th><th>Guest</th><th>{kind === 'valet' ? 'Car' : 'Item'}</th><th>Status</th><th /></tr></thead><tbody>{list.map((x: any) => (
          <tr key={x.id} style={x.status === 'requested' ? { background: 'rgba(246,173,85,.12)' } : undefined}><td><b style={{ fontSize: 18 }}>#{x.number}</b></td><td>{x.name}{x.phone && <div className="dim" style={{ fontSize: 12 }}>{x.phone}</div>}</td>
            <td>{x.details}{x.spot && <div className="dim" style={{ fontSize: 12 }}>{x.spot}</div>}</td>
            <td><span className={`chip ${x.status === 'requested' ? 'amber' : x.status === 'ready' ? 'teal' : ''}`}>{label(x.status)}</span>{x.requestedAt && x.status === 'requested' && <div className="dim" style={{ fontSize: 12 }}>{when(x.requestedAt)}</div>}</td>
            <td className="num">{x.status !== 'ready' && <button className="btn sm" onClick={() => status(x, 'ready')}>Ready</button>} <button className="btn sm primary" onClick={() => status(x, 'out')}>{kind === 'valet' ? 'Handed over' : 'Returned'}</button> <button className="btn sm ghost" aria-label="Guest link" onClick={() => setQr(x.id)}><Icon name="qr" size={14} /></button></td></tr>
        ))}</tbody></table></section>
      )}
      {add && (
        <Modal title={add.kind === 'valet' ? 'Park a car' : 'Check a coat'} onClose={() => setAdd(null)} width={440}>
          <div className="row"><label className="field" style={{ width: 120 }}><span>Ticket number</span><input className="input" autoFocus maxLength={12} value={add.number} onChange={(e) => setAdd({ ...add, number: e.target.value })} /></label>
            <label className="field grow"><span>Guest name</span><input className="input" maxLength={60} value={add.name} onChange={(e) => setAdd({ ...add, name: e.target.value })} /></label></div>
          <label className="field"><span>Phone (to text them the link)</span><input className="input" inputMode="tel" maxLength={30} value={add.phone} onChange={(e) => setAdd({ ...add, phone: e.target.value })} /></label>
          <label className="field"><span>{add.kind === 'valet' ? 'Car (make, color, plate)' : 'Item'}</span><input className="input" maxLength={120} value={add.details} onChange={(e) => setAdd({ ...add, details: e.target.value })} placeholder={add.kind === 'valet' ? 'Blue Civic, 7ABC123' : 'Black wool coat, umbrella'} /></label>
          {add.kind === 'valet' && <label className="field"><span>Parked at</span><input className="input" maxLength={40} value={add.spot} onChange={(e) => setAdd({ ...add, spot: e.target.value })} placeholder="Lot B, row 3" /></label>}
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setAdd(null)}>Cancel</button><button className="btn primary" disabled={!add.number.trim()} onClick={create}>Save</button></div>
        </Modal>
      )}
      {qr && <ClaimQr id={qr} onClose={() => setQr(null)} />}
    </>
  );
}
function ClaimQr({ id, onClose }: { id: number; onClose: () => void }) {
  const [d] = useLive(['claims'], () => api('/staff/claims'), []);
  const t = d?.active.find((x: any) => x.id === id);
  const sms = t?.phone ? `sms:${t.phone.replace(/[^\d+]/g, '')}?&body=${encodeURIComponent(`Your ${t.kind === 'valet' ? 'valet' : 'coat check'} ticket #${t.number}. Tap when you're ready: ${t.link}`)}` : '';
  return (
    <>
      <QrModal src={`/staff/claims/${id}/qr`} title={`Ticket #${t?.number || ''}`} note={t?.kind === 'coat' ? 'The guest scans this to ask for their coat when they leave.' : 'The guest scans this and taps Bring my car when they are ready to leave.'} onClose={onClose} />
      {sms && <a className="btn" href={sms} style={{ position: 'fixed', bottom: 24, left: '50%', transform: 'translateX(-50%)', zIndex: 1001 }}>Text the link to {t.name || t.phone}</a>}
    </>
  );
}
/** The guest's ticket page. */
export function ClaimPage() {
  const { token } = useParams();
  const l = new URLSearchParams(window.location.search).get('l');
  const q = l ? `?l=${encodeURIComponent(l)}` : '';
  const [d, setD] = useState<any>(null);
  const [err, setErr] = useState('');
  const load = () => fetch(`/api/c/${token}${q}`).then(async (r) => { const j = await r.json(); if (!r.ok) throw new Error(j.error); setD(j); }).catch((e) => setErr(e.message || 'Not found'));
  useEffect(() => { load(); const t = setInterval(load, 8000); return () => clearInterval(t); }, [token]); // eslint-disable-line react-hooks/exhaustive-deps
  const ask = () => fetch(`/api/c/${token}/request${q}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-BuzzHub': '1' }, body: '{}' }).then(load);
  if (err) return <div style={{ padding: 30, textAlign: 'center' }}><h2>Ticket not found</h2><p className="muted">Ask the staff for help.</p></div>;
  if (!d) return null;
  const car = d.kind === 'valet';
  const msg: Record<string, string> = car ? { in: 'Your car is parked safely.', requested: 'We are bringing your car now.', ready: 'Your car is waiting out front.', out: 'Thanks for visiting. Drive safely!' }
    : { in: 'Your things are checked in.', requested: 'We are getting your things now.', ready: 'Your things are ready at the counter.', out: 'Thanks for visiting!' };
  return (
    <div style={{ maxWidth: 420, margin: '0 auto', padding: '40px 20px', textAlign: 'center' }} className="stack">
      <div className="dim">{d.business}</div>
      <h1 style={{ fontSize: 44, margin: 0 }}>#{d.number}</h1>
      <div className="muted">{car ? 'Valet ticket' : 'Coat check ticket'}</div>
      <p style={{ fontSize: 20 }}>{msg[d.status]}</p>
      {d.status === 'in' && <button className="btn primary block" style={{ fontSize: 18, padding: 16 }} onClick={ask}>{car ? 'Bring my car' : "I'm ready to go"}</button>}
    </div>
  );
}

/* ================= Sidework on the lock-screen time card ================= */
export function LockSidework({ items, onToggle }: { items: any[]; onToggle: (taskId: number, done: boolean) => void }) {
  if (!items?.length) return null;
  const left = items.filter((x) => !x.done).length;
  return (
    <div className="stack" style={{ gap: 4 }}>
      <b style={{ fontSize: 14 }}>Your sidework today {left ? <span className="chip amber">{left} to do</span> : <span className="chip teal">All done</span>}</b>
      {items.map((x) => <label key={x.taskId} className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={x.done} onChange={() => onToggle(x.taskId, !x.done)} /><span className="grow">{x.name}{x.area ? ` · ${x.area}` : ''}</span><span className="dim">{SHIFTS.find((s) => s[0] === x.shift)?.[1]}</span></label>)}
    </div>
  );
}
