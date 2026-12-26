import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, imageToPng, money } from '../lib';
import { Icon, Modal, useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';
import { DowntimeBox, useEquipmentDown } from './Upkeep';
import { SupplierCredits } from './Desk';
import { MonthlyBudgets } from './MonthBudgets';

const dollars = (v) => Math.round(Number(String(v).replace(/[^\d.-]/g, '') || 0) * 100);
const today = () => new Date().toLocaleDateString('en-CA');
const addDays = (d, n) => { const x = new Date(`${d}T12:00:00`); x.setDate(x.getDate() + n); return x.toLocaleDateString('en-CA'); };
const pj = (v, d) => { try { return JSON.parse(v); } catch { return d; } };
const when = (sql) => new Date(`${sql.replace(' ', 'T')}Z`).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const fileToDataUrl = (file) => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = no; r.readAsDataURL(file); });

/* ================= Order again (customer account) ================= */
export function AccountOrders({ t = (x) => x }) {
  const nav = useNavigate();
  const [list, setList] = useState(null);
  useEffect(() => { api('/c/orders').then(setList).catch(() => {}); }, []);
  if (!list?.length) return null;
  const again = (o) => { try { localStorage.setItem('bh_reorder', JSON.stringify(o.items)); } catch { /* private */ } nav(`/order${location.search}`); };
  return (
    <div className="card stack">
      <b>{t('Your past orders')}</b>
      {list.slice(0, 5).map((o) => (
        <div key={o.id} className="row" style={{ alignItems: 'flex-start' }}>
          <div className="grow" style={{ fontSize: 14 }}><b>#{o.number}</b> <span className="dim">{new Date(`${o.created_at.replace(' ', 'T')}Z`).toLocaleDateString()}</span><div className="muted">{o.items.map((i) => `${i.qty} ${i.name}`).join(', ')}</div></div>
          {o.items.length > 0 && <button className="btn sm primary" onClick={() => again(o)}>{t('Order again')}</button>}
        </div>
      ))}
    </div>
  );
}
/** On the online order page: add a saved reorder to the cart, skipping anything no longer offered. */
export function useReorder(items, cart, onSkipped) {
  useEffect(() => {
    if (!items) return;
    let saved = null; try { saved = JSON.parse(localStorage.getItem('bh_reorder') || 'null'); localStorage.removeItem('bh_reorder'); } catch { /* none */ }
    if (!saved?.length) return;
    const byId = Object.fromEntries(items.map((i) => [i.id, i])); let skipped = 0;
    for (const l of saved) {
      const m = byId[l.itemId]; if (!m || m.soldOut) { skipped += 1; continue; }
      const opts = (m.groups || []).flatMap((g) => g.options); const mods = (l.mods || []).filter((id) => opts.some((o) => o.id === id));
      const okGroups = (m.groups || []).every((g) => { const n = g.options.filter((o) => mods.includes(o.id)).length; return n >= g.min && n <= g.max; });
      if (!okGroups) { skipped += 1; continue; }
      const extra = opts.filter((o) => mods.includes(o.id)).reduce((a, o) => a + o.price_cents, 0);
      cart.add({ itemId: m.id, qty: l.qty, mods, note: l.note || undefined, name: m.name, modNames: opts.filter((o) => mods.includes(o.id)).map((o) => o.name), unitCents: m.price_cents + extra });
    }
    if (skipped) onSkipped?.();
  }, [Boolean(items)]); // eslint-disable-line react-hooks/exhaustive-deps
}

/* ================= Tip-outs by role ================= */
export function TipOuts() {
  const { settings, reloadSettings } = useCC(); const cur = settings.currency; const toast = useToast();
  const [range, setRange] = useState<any>({ from: addDays(today(), -6), to: today() });
  const [d, reload] = useLive(['shifts', 'orders'], () => api(`/staff/tipouts?from=${range.from}&to=${range.to}`), [range.from, range.to]);
  const [rules, setRules] = useState(() => pj(settings.tipout_rules, []));
  if (!d) return null;
  const roleName = (r) => r ? r[0].toUpperCase() + r.slice(1) : 'No tip-out';
  const saveRules = () => api('/staff/settings', { method: 'PUT', body: { tipout_rules: JSON.stringify(rules.filter((r) => r.from && r.to && Number(r.pct) > 0).map((r) => ({ ...r, pct: Number(r.pct) }))) } }).then(() => { reloadSettings?.(); toast('Tip-out rules saved', 'ok'); reload(); }).catch((e) => toast(e.message, 'err'));
  const setRole = (u, v) => api(`/staff/users/${u.id}/tip-role`, { method: 'PUT', body: { tipRole: v } }).then(reload).catch((e) => toast(e.message, 'err'));
  const csv = () => { const rows = [['Name', 'Role', 'Sales', 'Tips', 'Hours', 'Tips out', 'Tips in', 'Take home'], ...d.people.map((p) => [p.name, p.role, p.salesCents / 100, p.tipsCents / 100, p.hours, p.givesCents / 100, p.getsCents / 100, p.netCents / 100])]; const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([rows.map((r) => r.map((x) => `"${String(x).replace(/"/g, '""')}"`).join(',')).join('\n')], { type: 'text/csv' })); a.download = `tip-outs-${range.from}-to-${range.to}.csv`; a.click(); };
  return (
    <>
      <PageHead title="Tip-outs" sub="Servers keep their own tips and share a percent with bussers, bar and kitchen. Shares are split by hours worked.">
        <input className="input" type="date" style={{ width: 150 }} value={range.from} onChange={(e) => setRange({ ...range, from: e.target.value })} aria-label="From" />
        <input className="input" type="date" style={{ width: 150 }} value={range.to} onChange={(e) => setRange({ ...range, to: e.target.value })} aria-label="To" />
        <button className="btn" onClick={csv} disabled={!d.people.length}>Download CSV</button>
      </PageHead>
      <div className="grid-2" style={{ marginBottom: 18 }}>
        <section className="panel"><div className="panel-h"><h3 className="grow">Rules</h3><button className="btn sm primary" onClick={saveRules}>Save rules</button></div><div className="panel-b stack">
          {rules.map((r, i) => (
            <div key={i} className="row wrap" style={{ gap: 6, fontSize: 14 }}>
              <select className="input" style={{ width: 120 }} value={r.from} onChange={(e) => setRules(rules.map((x, k) => (k === i ? { ...x, from: e.target.value } : x)))} aria-label="Who gives">{d.roles.map((x) => <option key={x} value={x}>{roleName(x)}s</option>)}</select>
              <span>give</span><input className="input" style={{ width: 64 }} inputMode="decimal" value={r.pct} onChange={(e) => setRules(rules.map((x, k) => (k === i ? { ...x, pct: e.target.value } : x)))} aria-label="Percent" /><span>% of</span>
              <select className="input" style={{ width: 100 }} value={r.base || 'sales'} onChange={(e) => setRules(rules.map((x, k) => (k === i ? { ...x, base: e.target.value } : x)))} aria-label="Of what"><option value="sales">sales</option><option value="tips">tips</option></select><span>to</span>
              <select className="input" style={{ width: 120 }} value={r.to} onChange={(e) => setRules(rules.map((x, k) => (k === i ? { ...x, to: e.target.value } : x)))} aria-label="Who gets">{d.roles.map((x) => <option key={x} value={x}>{roleName(x)}s</option>)}</select>
              <button className="btn sm ghost" onClick={() => setRules(rules.filter((_, k) => k !== i))}>Remove</button>
            </div>
          ))}
          <button className="btn" onClick={() => setRules([...rules, { from: 'server', to: 'busser', pct: 2, base: 'sales' }])}>Add a rule</button>
          <span className="dim" style={{ fontSize: 12.5 }}>Common: servers give 1–3% of sales to bussers, 10% of tips to the bar. Use this or the tip pool, not both.</span>
        </div></section>
        <section className="panel"><div className="panel-h"><h3>Who does what</h3></div>
          <table className="list"><tbody>{d.team.map((u) => <tr key={u.id}><td>{u.name}</td><td><select className="input" style={{ height: 32 }} value={u.tip_role} onChange={(e) => setRole(u, e.target.value)} aria-label={`${u.name} tip role`}><option value="">No tip-out</option>{d.roles.map((x) => <option key={x} value={x}>{roleName(x)}</option>)}</select></td></tr>)}</tbody></table>
        </section>
      </div>
      <section className="panel">
        {d.people.length === 0 ? <div className="panel-b muted">Set roles and rules to see tip-outs for these days.</div> : (
          <table className="list"><thead><tr><th>Name</th><th>Role</th><th>Sales</th><th>Tips</th><th>Hours</th><th>Tips out</th><th>Tips in</th><th>Take home</th></tr></thead>
            <tbody>{d.people.map((p) => <tr key={p.userId}><td><b>{p.name}</b></td><td className="muted">{roleName(p.role)}</td><td className="num">{money(p.salesCents, cur)}</td><td className="num">{money(p.tipsCents, cur)}</td><td className="num">{p.hours}</td><td className="num">{p.givesCents ? `−${money(p.givesCents, cur)}` : '—'}</td><td className="num">{p.getsCents ? `+${money(p.getsCents, cur)}` : '—'}</td><td className="num"><b>{money(p.netCents, cur)}</b></td></tr>)}</tbody></table>
        )}
      </section>
    </>
  );
}

/* ================= Nutrition (Purchasing tab) ================= */
export function Nutrition() {
  const { reloadSettings } = useCC(); const toast = useToast();
  const [d, reload] = useLive(['menu'], () => api('/staff/nutrition'));
  if (!d) return null;
  const put = (path, body) => api(path, { method: 'PUT', body }).then(reload).catch((e) => toast(e.message, 'err'));
  const num = (v) => (v === '' ? null : Number(v));
  return (
    <>
      <label className="row" style={{ fontSize: 14, marginBottom: 12 }}><input type="checkbox" checked={d.show} onChange={(e) => api('/staff/settings', { method: 'PUT', body: { show_calories: e.target.checked ? '1' : '0' } }).then(() => { reloadSettings?.(); reload(); })} />Show calories on customer menus, the kiosk and labels</label>
      <div className="grid-2">
        <section className="panel"><div className="panel-h"><h3>Calories per ingredient unit</h3></div>
          {d.ingredients.length === 0 ? <div className="panel-b muted">Add ingredients and recipes to work out calories, or type them per dish.</div> : <table className="list"><tbody>{d.ingredients.map((g) => <tr key={g.id}><td>{g.name}</td><td className="muted">per {g.unit}</td><td><input className="input" style={{ width: 90, height: 32 }} inputMode="decimal" defaultValue={g.kcal ?? ''} onBlur={(e) => String(g.kcal ?? '') !== e.target.value && put(`/staff/ingredients/${g.id}/kcal`, { kcal: num(e.target.value) })} aria-label={`${g.name} calories`} /></td></tr>)}</tbody></table>}
        </section>
        <section className="panel"><div className="panel-h"><h3>Calories per dish</h3></div>
          <table className="list"><tbody>{d.items.map((m) => <tr key={m.id}><td>{m.name}<div className="dim" style={{ fontSize: 12 }}>{m.calories !== null ? 'Typed in' : m.computed !== null ? 'From the recipe' : m.hasRecipe ? 'Recipe missing some calories' : 'No recipe'}</div></td>
            <td><input className="input" style={{ width: 90, height: 32 }} inputMode="numeric" placeholder={m.computed ?? ''} defaultValue={m.calories ?? ''} onBlur={(e) => String(m.calories ?? '') !== e.target.value && put(`/staff/menu/${m.id}/calories`, { calories: num(e.target.value) })} aria-label={`${m.name} calories`} /></td></tr>)}</tbody></table>
        </section>
      </div>
      <p className="dim" style={{ fontSize: 12.5 }}>Typed-in numbers win over recipe math. Chains with 20 or more locations must post calories on menus; for everyone else it's optional.</p>
    </>
  );
}

/* ================= Manager log book ================= */
export function LogBook() {
  const { can } = useCC(); const toast = useToast();
  const [d, reload] = useLive(['logbook'], () => api('/staff/logbook?days=30'));
  const [f, setF] = useState<any>({ kind: 'note', body: '', mustRead: false, audience: 'managers' });
  const [readers, setReaders] = useState(null);
  if (!d) return null;
  const add = () => api('/staff/logbook', { method: 'POST', body: f }).then(() => { setF({ ...f, body: '', mustRead: false }); reload(); }).catch((e) => toast(e.message, 'err'));
  const kinds = { note: 'Note', incident: 'Incident', maintenance: 'Maintenance', staffing: 'Staffing', guest: 'Guest', 86: '86 / out of' };
  const tone = { incident: 'rose', maintenance: 'amber', staffing: 'blue', guest: 'teal', 86: 'amber' };
  const byDay = d.reduce((a, e) => { (a[e.day] = a[e.day] || []).push(e); return a; }, {});
  return (
    <>
      <PageHead title="Log book" sub="Notes for the next shift: what happened, what's broken, who called out. Must-read notes stay flagged until each person opens them." />
      <section className="panel" style={{ marginBottom: 18 }}><div className="panel-b stack">
        <div className="row wrap" style={{ gap: 6 }}>{Object.entries<any>(kinds).map(([k, l]) => <button key={k} className={`btn sm ${f.kind === k ? 'primary' : ''}`} onClick={() => setF({ ...f, kind: k })}>{l}</button>)}</div>
        <textarea className="input" rows={3} placeholder="What should the next shift know?" value={f.body} onChange={(e) => setF({ ...f, body: e.target.value })} maxLength={2000} />
        <div className="row wrap"><label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={f.mustRead} onChange={(e) => setF({ ...f, mustRead: e.target.checked })} />Must read</label>
          {can('manager') && <label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={f.audience === 'all'} onChange={(e) => setF({ ...f, audience: e.target.checked ? 'all' : 'managers' })} />Whole team can see it</label>}
          <span className="grow" /><button className="btn primary" disabled={!f.body.trim()} onClick={add}>Add to log</button></div>
      </div></section>
      {Object.keys(byDay).length === 0 && <div className="panel empty"><b>Nothing logged yet</b><span>Start each shift by reading the log and end it by writing one line.</span></div>}
      {Object.entries<any>(byDay).map(([day, list]) => (
        <section key={day} className="panel" style={{ marginBottom: 12 }}><div className="panel-h"><h3>{day === today() ? 'Today' : new Date(`${day}T12:00:00`).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' })}</h3></div>
          <div className="panel-b stack">{list.map((e) => (
            <div key={e.id} className="stack" style={{ gap: 4, padding: '6px 0', borderBottom: '1px solid rgba(255,255,255,.06)', opacity: e.read || !e.must_read ? 1 : 1 }}>
              <div className="row" style={{ fontSize: 13 }}><span className={`chip ${tone[e.kind] || ''}`}>{kinds[e.kind]}</span>{e.must_read ? <span className={`chip ${e.read ? '' : 'rose'}`}>{e.read ? 'Read' : 'Must read'}</span> : null}{e.audience === 'all' && <span className="chip">Team</span>}<span className="grow" /><span className="dim">{e.by_name}, {when(e.created_at)}</span></div>
              <div style={{ whiteSpace: 'pre-wrap', fontSize: 15 }}>{e.body}</div>
              <div className="row">{!e.read && <button className="btn sm primary" onClick={() => api(`/staff/logbook/${e.id}/read`, { method: 'POST' }).then(reload)}>Mark read</button>}{can('manager') && e.must_read ? <button className="btn sm ghost" onClick={() => api(`/staff/logbook/${e.id}/readers`).then(setReaders)}>Read by {e.reads}</button> : null}</div>
            </div>
          ))}</div>
        </section>
      ))}
      {readers && <Modal title="Read by" onClose={() => setReaders(null)} width={360}>{readers.length ? readers.map((r) => <div key={r.name} className="row"><span className="grow">{r.name}</span><span className="dim">{when(r.at)}</span></div>) : <span className="muted">Nobody yet.</span>}</Modal>}
    </>
  );
}
export function LogBanner() {
  const nav = useNavigate();
  const [d] = useLive(['logbook'], () => api('/staff/logbook/unread').catch(() => ({ n: 0 })));
  if (!d?.n) return null;
  return <div className="claims"><div className="row claim" role="status" style={{ cursor: 'pointer' }} onClick={() => nav('/logbook')}><Icon name="bell" size={16} /><span className="grow">{d.n} log note{d.n === 1 ? '' : 's'} to read before your shift.</span><button className="btn sm primary">Read now</button></div></div>;
}

/* ================= Required service visits ================= */
// Vendor certificates are shrunk to a JPEG small enough to upload (the server takes up to about 300 KB).
const certPhoto = async (f: Blob) => {
  for (const [m, q] of [[1400, 0.7], [1100, 0.6], [800, 0.5]]) { const d = await imageToPng(f, m, 'image/jpeg', q); if (d.length <= 400000) return d; }
  throw new Error('That photo is too big. Try again a little closer.');
};
const REQ_KINDS = [['hood', 'Hood cleaning'], ['grease_trap', 'Grease trap pumping'], ['fire_suppression', 'Fire suppression inspection'], ['other', 'Something else']];
function RequiredServices({ onOpen }: { onOpen: (id: number) => void }) {
  const { can } = useCC(); const toast = useToast();
  const [d, reload] = useLive(['equipment'], () => api('/staff/required-services'));
  const [add, setAdd] = useState<any>(null);
  if (!d) return null;
  const setup = () => api('/staff/required-services/setup', { method: 'POST', body: {} }).then((r) => { toast(r.added.length ? `Added ${r.added.join(', ')}` : 'They are all on your list already', 'ok'); reload(); }).catch((e) => toast(e.message, 'err'));
  const save = () => api('/staff/required-services', { method: 'POST', body: { kind: add.kind, name: add.name.trim() || undefined, vendor: add.vendor.trim() || undefined, vendorPhone: add.phone.trim() || undefined, everyDays: add.days ? Number(add.days) : undefined, lastVisit: add.last || '' } }).then(() => { setAdd(null); reload(); }).catch((e) => toast(e.message, 'err'));
  const chip = (s) => (s.status === 'never' ? <span className="chip amber">No visit on record</span> : s.status === 'overdue' ? <span className="chip rose">{-s.daysLeft} days overdue</span> : s.status === 'due_soon' ? <span className="chip amber">{s.daysLeft === 0 ? 'Due today' : `Due in ${s.daysLeft} days`}</span> : s.daysLeft === null ? null : <span className="chip teal">{s.daysLeft} days left</span>);
  return (
    <section className="panel">
      <div className="panel-h"><h3 className="grow">Required services</h3>{d.overdue > 0 && <span className="chip rose">{d.overdue} overdue</span>}
        {can('manager') && d.missing.length > 0 && <button className="btn sm primary" onClick={setup}>Add required services</button>}
        {can('manager') && <button className="btn sm ghost" onClick={() => setAdd({ kind: d.missing[0] || 'other', name: '', vendor: '', phone: '', days: '', last: '' })}><Icon name="plus" size={14} />Add one</button>}</div>
      <div className="panel-b stack" style={{ gap: 8 }}>
        {d.services.length === 0 && <span className="muted" style={{ fontSize: 14 }}>Hood cleaning, grease trap pumping and fire suppression inspections are required by your fire marshal and health inspector. Add them to get a reminder before each one is due and keep the vendor's certificate on file.</span>}
        {d.services.map((s) => (
          <div key={s.id} className="row wrap" style={{ gap: 8, fontSize: 14, cursor: 'pointer' }} onClick={() => onOpen(s.id)}>
            <b className="grow">{s.name}</b>{chip(s)}
            <span className="muted">{s.vendor || 'No vendor yet'}{s.vendorPhone ? `, ${s.vendorPhone}` : ''}</span>
            <span className="dim">{s.lastVisit ? `Last visit ${s.lastVisit}` : 'Last visit not entered'}{s.nextDue ? ` · next by ${s.nextDue}` : ''}</span>
            {s.lastCertificate ? <span className="dim">Certificate {s.lastCertificate.number || ''}{s.lastCertificate.hasPhoto && <> <a href={`/api/staff/equipment-events/${s.lastCertificate.eventId}/photo`} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>photo</a></>}</span> : <span className="dim">No certificate on file</span>}
          </div>
        ))}
        {d.services.length > 0 && <span className="dim" style={{ fontSize: 12.5 }}>Tap one to log a visit. Choose "Serviced" and add the certificate number and a photo of the vendor's report.</span>}
      </div>
      {add && <Modal title="Add a required service" onClose={() => setAdd(null)} width={520}>
        <label className="field"><span>Which service</span><select className="input" value={add.kind} onChange={(e) => setAdd({ ...add, kind: e.target.value })}>{REQ_KINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
        {add.kind === 'other' && <label className="field"><span>Name</span><input className="input" value={add.name} onChange={(e) => setAdd({ ...add, name: e.target.value })} maxLength={60} placeholder="Backflow test" /></label>}
        <div className="row"><label className="field grow"><span>Service company</span><input className="input" value={add.vendor} onChange={(e) => setAdd({ ...add, vendor: e.target.value })} maxLength={60} /></label><label className="field grow"><span>Their phone</span><input className="input" type="tel" value={add.phone} onChange={(e) => setAdd({ ...add, phone: e.target.value })} maxLength={30} /></label></div>
        <div className="row"><label className="field grow"><span>Every (days)</span><input className="input" type="number" value={add.days} onChange={(e) => setAdd({ ...add, days: e.target.value })} placeholder={{ hood: '90', grease_trap: '30', fire_suppression: '180' }[add.kind] || '90'} /></label><label className="field grow"><span>Last visit</span><input className="input" type="date" value={add.last} onChange={(e) => setAdd({ ...add, last: e.target.value })} /></label></div>
        <button className="btn primary lg block" disabled={add.kind === 'other' && !add.name.trim()} onClick={save}>Add</button>
      </Modal>}
    </section>
  );
}

/* ================= Equipment ================= */
export function Equipment() {
  const { settings, can } = useCC(); const cur = settings.currency; const toast = useToast();
  const [list, reload] = useLive(['equipment'], () => api('/staff/equipment'));
  const downList = useEquipmentDown();
  const [edit, setEdit] = useState(null);
  const [open, setOpen] = useState(null);
  const [ev, setEv] = useState<any>({ kind: 'issue', notes: '', cost: '', cert: '', photo: null });
  const [detail, reloadDetail] = useLive(['equipment'], () => (open ? api(`/staff/equipment/${open}`) : Promise.resolve(null)), [open]);
  const [claim, setClaim] = useState<any>(null);
  if (!list) return null;
  // what it cost new: typed in dollars, kept in cents
  const priceOf = (x) => (x.purchase_price !== undefined ? (String(x.purchase_price).trim() === '' ? null : dollars(x.purchase_price)) : x.purchase_cents ?? null);
  const startClaim = () => api(`/staff/equipment/${open}/claims`, { method: 'POST', body: { issue: claim.issue, claimNumber: claim.claimNumber || undefined, vendorContact: claim.vendorContact || undefined, openedOn: claim.openedOn || '', vendorEmail: claim.vendorEmail?.trim() || '', remind: claim.remind !== false } })
    .then((r) => { setClaim(null); reloadDetail(); reload(); toast(r.warning || 'Warranty claim started', r.warning ? 'err' : 'ok'); }).catch((e) => toast(e.message, 'err'));
  const replaceCount = list.filter((e) => e.replaceHint).length;
  const save = () => api(edit.id ? `/staff/equipment/${edit.id}` : '/staff/equipment', { method: edit.id ? 'PUT' : 'POST', body: { name: edit.name, location: edit.location || undefined, makeModel: edit.make_model || undefined, serial: edit.serial || undefined, vendor: edit.vendor || undefined, vendorPhone: edit.vendor_phone || undefined, warrantyUntil: edit.warranty_until || '', serviceEveryDays: edit.service_every_days ? Number(edit.service_every_days) : null, lastService: edit.last_service || '', notes: edit.notes || undefined, warrantyNote: edit.warranty_note || undefined, purchaseCents: priceOf(edit), purchasedOn: edit.purchased_on || '' } }).then(() => { setEdit(null); reload(); }).catch((e) => toast(e.message, 'err'));
  const logEv = async () => {
    try {
      const withCert = ev.kind === 'service' || ev.kind === 'repair';
      const photo = withCert && ev.photo ? await certPhoto(ev.photo) : undefined;
      const r = await api(`/staff/equipment/${open}/events`, { method: 'POST', body: { kind: ev.kind, notes: ev.notes || undefined, costCents: dollars(ev.cost), certNumber: (withCert && ev.cert.trim()) || undefined, photo } });
      setEv({ kind: 'issue', notes: '', cost: '', cert: '', photo: null }); reloadDetail(); reload();
      if (r?.warranty) toast(r.warranty, 'ok');
    } catch (e) { toast(e.message, 'err'); }
  };
  const wDay = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
  // Warranty badge: under warranty (amber in its last 30 days), or ended
  const warrantyChip = (e) => (!e.warrantyUntil ? null : e.underWarranty
    ? <span className={`chip ${e.warrantyDaysLeft <= 30 ? 'amber' : 'teal'}`}>Warranty to {wDay(e.warrantyUntil)}{e.warrantyDaysLeft <= 30 ? ` (${e.warrantyDaysLeft === 0 ? 'ends today' : `${e.warrantyDaysLeft} day${e.warrantyDaysLeft === 1 ? '' : 's'} left`})` : ''}</span>
    : <span className="chip">Warranty ended {wDay(e.warrantyUntil)}</span>);
  const dueChip = (e) => (e.dueInDays === null ? null : e.dueInDays < 0 ? <span className="chip rose">Service {-e.dueInDays} days late</span> : e.dueInDays <= 14 ? <span className="chip amber">Service in {e.dueInDays} days</span> : <span className="chip">Next service {e.nextService}</span>);
  const F = (k, label, type = 'text', ph = '') => <label className="field grow"><span>{label}</span><input className="input" type={type} value={edit[k] ?? ''} onChange={(e) => setEdit({ ...edit, [k]: e.target.value })} placeholder={ph} /></label>;
  return (
    <>
      <PageHead title="Equipment" sub="Every machine with its service schedule, warranty, vendor and repair history. Anyone can report a problem; managers get an alert.">
        {can('manager') && <button className="btn primary" onClick={() => setEdit({ name: '' })}>Add equipment</button>}
      </PageHead>
      <RequiredServices onOpen={setOpen} />
      {replaceCount > 0 && <div className="panel-b" style={{ border: '1px solid var(--amber)', borderRadius: 'var(--r-md)', fontSize: 14 }}><b>{replaceCount === 1 ? '1 machine may be worth replacing' : `${replaceCount} machines may be worth replacing`}.</b> Its repairs or its age say so. Open it to see why.</div>}
      {list.length === 0 && <div className="panel empty"><b>No equipment yet</b><span>Add your fridges, ovens, fryers, ice and coffee machines to track service and repairs.</span></div>}
      <div className="grid-2">{list.map((e) => (
        <section key={e.id} className="panel" style={{ cursor: 'pointer' }} onClick={() => setOpen(e.id)}>
          <div className="panel-h"><h3 className="grow">{e.name}</h3>{downList.some((x: any) => x.id === e.id) && <span className="chip rose">Out of service</span>}{e.openIssues > 0 && <span className="chip rose">{e.openIssues} open problem{e.openIssues === 1 ? '' : 's'}</span>}</div>
          <div className="panel-b stack" style={{ gap: 4, fontSize: 14 }}>
            <div className="row wrap" style={{ gap: 6 }}>{dueChip(e)}{warrantyChip(e)}</div>
            {e.vendor && <span className="muted">{e.vendor}{e.vendor_phone ? `, ${e.vendor_phone}` : ''}</span>}
            {can('manager') && e.spentYearCents > 0 && <span className="dim">{money(e.spentYearCents, cur)} on repairs and service this year</span>}
            {e.openClaims > 0 && <span className="chip amber" style={{ alignSelf: 'flex-start' }}>{e.openClaims} warranty claim{e.openClaims === 1 ? '' : 's'} open</span>}
            {e.replaceHint && <span style={{ color: 'var(--amber)' }}>{e.replaceHint}</span>}
          </div>
        </section>
      ))}</div>
      {open && detail && (
        <Modal title={detail.name} onClose={() => { setOpen(null); setClaim(null); }} width={600}>
          <div className="row wrap" style={{ gap: 6 }}>{dueChip(detail)}{detail.location && <span className="chip">{detail.location}</span>}{detail.make_model && <span className="chip">{detail.make_model}</span>}{detail.serial && <span className="chip">SN {detail.serial}</span>}</div>
          {detail.underWarranty && <div className="panel-b" style={{ border: '1px solid var(--teal)', borderRadius: 'var(--r-md)', fontSize: 13.5 }}>
            <b>Under warranty until {wDay(detail.warrantyUntil)}.</b> Call {detail.vendor || 'the vendor'}{detail.vendor_phone ? ` (${detail.vendor_phone})` : ''} before paying for a repair.{detail.warranty_note ? ` ${detail.warranty_note}` : ''}</div>}
          {!detail.underWarranty && detail.warrantyUntil && <div className="dim" style={{ fontSize: 13 }}>Warranty ended {wDay(detail.warrantyUntil)}.{detail.warranty_note ? ` ${detail.warranty_note}` : ''}</div>}
          {detail.replaceHint && <div className="panel-b" style={{ border: '1px solid var(--amber)', borderRadius: 'var(--r-md)', fontSize: 13.5 }}><b>Repair or replace?</b> {detail.replaceHint}</div>}
          {can('manager') && (detail.repairs12mCount > 0 || detail.purchase_cents > 0 || detail.purchased_on) && <div className="dim" style={{ fontSize: 13 }}>
            {detail.repairs12mCount > 0 ? `Repairs and service in the last 12 months: ${money(detail.repairs12mCents, cur)} (${detail.repairs12mCount} time${detail.repairs12mCount === 1 ? '' : 's'}).` : 'No repairs or service in the last 12 months.'}
            {detail.purchase_cents > 0 ? ` Cost ${money(detail.purchase_cents, cur)} new` : ''}{detail.purchased_on ? `${detail.purchase_cents > 0 ? ',' : ' Bought'} on ${wDay(detail.purchased_on)}` : ''}{detail.purchase_cents > 0 || detail.purchased_on ? '.' : ''}</div>}
          <DowntimeBox id={detail.id} onChange={reloadDetail} />
          <WarrantyClaims claims={detail.claims || []} canEdit={can('manager')} cur={cur} onChange={() => { reloadDetail(); reload(); }} wDay={wDay} />
          {can('manager') && !claim && <button className="btn ghost" onClick={() => setClaim({ issue: '', claimNumber: '', vendorContact: [detail.vendor, detail.vendor_phone].filter(Boolean).join(', '), openedOn: today(), vendorEmail: '', remind: true })}>Start a warranty claim</button>}
          {can('manager') && claim && <div className="stack" style={{ gap: 6, border: '1px solid var(--line)', borderRadius: 'var(--r-md)', padding: 10 }}>
            <b>Start a warranty claim</b>
            {!detail.underWarranty && <span className="dim" style={{ fontSize: 13 }}>{detail.warrantyUntil ? `The warranty ended on ${wDay(detail.warrantyUntil)}. You can still ask.` : 'No warranty end date is on file for this machine.'}</span>}
            <input className="input" placeholder="What went wrong?" value={claim.issue} onChange={(e) => setClaim({ ...claim, issue: e.target.value })} maxLength={500} />
            <div className="row"><input className="input grow" placeholder="Claim number (if they gave one)" value={claim.claimNumber} onChange={(e) => setClaim({ ...claim, claimNumber: e.target.value })} maxLength={60} /><input className="input" type="date" value={claim.openedOn} max={today()} onChange={(e) => setClaim({ ...claim, openedOn: e.target.value })} /></div>
            <input className="input" placeholder="Who you spoke to, their phone or email" value={claim.vendorContact} onChange={(e) => setClaim({ ...claim, vendorContact: e.target.value })} maxLength={120} />
            <input className="input" type="email" placeholder="Vendor's email for reminders (optional)" value={claim.vendorEmail} onChange={(e) => setClaim({ ...claim, vendorEmail: e.target.value })} maxLength={120} />
            {claim.vendorEmail?.trim() && <label className="row" style={{ gap: 6, fontSize: 13.5 }}><input type="checkbox" checked={claim.remind !== false} onChange={(e) => setClaim({ ...claim, remind: e.target.checked })} />Email them a polite reminder every 7 days without an answer (up to 4)</label>}
            <div className="row"><button className="btn primary" disabled={!claim.issue.trim()} onClick={startClaim}>Start claim</button><button className="btn ghost" onClick={() => setClaim(null)}>Cancel</button></div>
          </div>}
          {detail.vendor_phone && <a className="btn" href={`tel:${detail.vendor_phone.replace(/[^\d+]/g, '')}`}><Icon name="phone" size={16} />Call {detail.vendor || 'the vendor'}</a>}
          <div className="seg" style={{ width: '100%' }}>{[['issue', 'Report a problem'], ['service', 'Serviced'], ['repair', 'Repaired'], ['note', 'Note']].map(([k, l]) => <button key={k} aria-pressed={ev.kind === k} onClick={() => setEv({ ...ev, kind: k })} style={{ flex: 1 }}>{l}</button>)}</div>
          <div className="row"><input className="input grow" placeholder={ev.kind === 'issue' ? "What's wrong?" : 'What was done?'} value={ev.notes} onChange={(e) => setEv({ ...ev, notes: e.target.value })} maxLength={500} />{can('manager') && ev.kind !== 'issue' && ev.kind !== 'note' && <input className="input" style={{ width: 100 }} inputMode="decimal" placeholder="Cost" value={ev.cost} onChange={(e) => setEv({ ...ev, cost: e.target.value })} />}<button className="btn primary" onClick={logEv}>Save</button></div>
          {(ev.kind === 'service' || ev.kind === 'repair') && <div className="row wrap"><input className="input grow" placeholder="Certificate or report number (optional)" value={ev.cert} onChange={(e) => setEv({ ...ev, cert: e.target.value })} maxLength={60} /><label className="btn ghost"><Icon name="plus" size={16} />{ev.photo ? 'Photo added' : 'Photo of their certificate'}<input type="file" accept="image/*" capture="environment" className="sr" onChange={(e) => setEv({ ...ev, photo: e.target.files?.[0] || null })} /></label></div>}
          <div className="stack" style={{ gap: 6, maxHeight: 280, overflow: 'auto' }}>{detail.events.map((x) => <div key={x.id} className="row" style={{ fontSize: 13.5 }}><span className={`chip ${x.kind === 'issue' ? (x.status === 'open' ? 'rose' : '') : x.kind === 'service' ? 'teal' : 'amber'}`}>{x.kind}</span><span className="grow">{x.notes}{x.cert_number && <span className="dim"> · Cert {x.cert_number}</span>}{x.has_photo ? <> · <a href={`/api/staff/equipment-events/${x.id}/photo`} target="_blank" rel="noreferrer">certificate photo</a></> : null}</span>{x.cost_cents > 0 && <span className="num">{money(x.cost_cents, cur)}</span>}<span className="dim">{x.by_name}, {when(x.at)}</span></div>)}</div>
          {can('manager') && <div className="row"><button className="btn ghost" onClick={() => { setEdit(detail); setOpen(null); }}>Edit details</button><button className="btn ghost" onClick={() => confirm(`Remove ${detail.name}?`) && api(`/staff/equipment/${detail.id}`, { method: 'DELETE' }).then(() => { setOpen(null); reload(); })}>Remove</button></div>}
        </Modal>
      )}
      {edit && (
        <Modal title={edit.id ? `Edit ${edit.name}` : 'Add equipment'} onClose={() => setEdit(null)} width={560}>
          <div className="row">{F('name', 'Name', 'text', 'Walk-in cooler')}{F('location', 'Where', 'text', 'Back of house')}</div>
          <div className="row">{F('make_model', 'Make and model')}{F('serial', 'Serial number')}</div>
          <div className="row">{F('vendor', 'Service company')}{F('vendor_phone', 'Their phone', 'tel')}</div>
          <div className="row">{F('service_every_days', 'Service every (days)', 'number', '90')}{F('last_service', 'Last serviced', 'date')}{F('warranty_until', 'Warranty until', 'date')}</div>
          <label className="field"><span>What the warranty covers, who to call</span><input className="input" value={edit.warranty_note || ''} onChange={(e) => setEdit({ ...edit, warranty_note: e.target.value })} maxLength={300} placeholder="Parts and labor, call the number on the sticker" /></label>
          <div className="row"><label className="field grow"><span>What it cost new</span><input className="input" inputMode="decimal" placeholder="2000" value={edit.purchase_price ?? (edit.purchase_cents != null ? (edit.purchase_cents / 100).toFixed(2) : '')} onChange={(e) => setEdit({ ...edit, purchase_price: e.target.value })} /></label>{F('purchased_on', 'Bought on', 'date')}</div>
          <label className="field"><span>Notes</span><input className="input" value={edit.notes || ''} onChange={(e) => setEdit({ ...edit, notes: e.target.value })} maxLength={500} /></label>
          <button className="btn primary lg block" disabled={!edit.name} onClick={save}>Save</button>
        </Modal>
      )}
      {can('manager') && list.length > 0 && <ReplacePlan />}
      {can('owner') && <ReplaceSettings />}
    </>
  );
}

/* Replacement plan: what to budget for replacing machines in a year (owners and managers), printable. */
function ReplacePlan() {
  const { settings } = useCC(); const cur = settings.currency;
  const thisYear = Number(today().slice(0, 4));
  const [year, setYear] = useState(thisYear);
  const [d] = useLive(['equipment'], () => api(`/staff/equipment/replace-plan?year=${year}`), [year]);
  const print = () => {
    document.body.classList.add('printing-plan');
    const done = () => { document.body.classList.remove('printing-plan'); window.removeEventListener('afterprint', done); };
    window.addEventListener('afterprint', done);
    setTimeout(() => window.print(), 50);
  };
  return (
    <section className="panel replace-plan" style={{ marginBottom: 16 }}>
      <div className="panel-h"><h3 className="grow">Replacement plan for {year}</h3>
        <select className="input no-print" style={{ width: 110 }} value={year} onChange={(e) => setYear(Number(e.target.value))} aria-label="Year">{Array.from({ length: 6 }, (_, i) => thisYear + i).map((y) => <option key={y} value={y}>{y}</option>)}</select>
        <button className="btn sm ghost no-print" disabled={!d?.count} onClick={print}><Icon name="print" size={14} />Print</button></div>
      {!d ? null : d.count === 0 ? <div className="panel-b muted" style={{ fontSize: 14 }}>Nothing to replace in {year}. Machines show up here when their repairs or age say so{d.lifeYears ? `, or when the ${d.lifeYears} years you expect a machine to last run out that year` : ''}. Set "What it cost new" and "Bought on" on each machine so the plan can tell.</div> : (
        <>
          <table className="list"><thead><tr><th>When</th><th>Machine</th><th>Why</th><th>Cost new</th></tr></thead>
            <tbody>{d.items.map((x: any) => (
              <tr key={x.id}><td>{x.monthName}</td><td><b>{x.name}</b>{x.location && <div className="dim" style={{ fontSize: 12 }}>{x.location}</div>}</td>
                <td style={{ fontSize: 13 }}>{x.why}</td>
                <td className="num">{x.needsPrice ? <span className="chip amber">Set the price</span> : money(x.purchaseCents, cur)}</td></tr>
            ))}</tbody>
            <tfoot><tr><td colSpan={3}><b>Budget for {year}</b>{d.noPriceCount > 0 && <span className="dim"> (plus {d.noPriceCount} machine{d.noPriceCount === 1 ? '' : 's'} without a price yet)</span>}</td><td className="num"><b>{money(d.totalCents, cur)}</b></td></tr></tfoot>
          </table>
          <div className="panel-b dim" style={{ fontSize: 12.5 }}>The price is what each machine cost new; a new one may cost more. Change a machine's price or purchase date with Edit details.</div>
        </>
      )}
    </section>
  );
}

/* Repair or replace: when a machine's repairs or age say it may be worth replacing (owners). */
function ReplaceSettings() {
  const { settings } = useCC(); const toast = useToast();
  const [pct, setPct] = useState(String(settings.equipment_replace_pct ?? '50'));
  const [years, setYears] = useState(String(settings.equipment_life_years ?? '0'));
  const save = () => api('/staff/settings', { method: 'PUT', body: { equipment_replace_pct: pct === '' ? '0' : pct, equipment_life_years: years === '' ? '0' : years } })
    .then(() => toast('Saved', 'ok')).catch((e) => toast(e.message, 'err'));
  const check = () => api('/staff/equipment/replace-check', { method: 'POST', body: {} })
    .then((r) => toast(r.count ? `Told you about ${r.count} machine${r.count === 1 ? '' : 's'}` : 'Nothing new to tell you', 'ok')).catch((e) => toast(e.message, 'err'));
  return (
    <section className="panel">
      <div className="panel-h"><h3 className="grow">Repair or replace</h3></div>
      <div className="panel-b stack" style={{ gap: 8, fontSize: 14 }}>
        <span className="muted">You get one alert per machine when it may be cheaper to replace it than keep fixing it. Use 0 to turn either check off.</span>
        <div className="row wrap">
          <label className="field"><span>Repairs in 12 months reach (% of what it cost new)</span><input className="input" inputMode="numeric" value={pct} onChange={(e) => setPct(e.target.value.replace(/\D/g, ''))} style={{ width: 120 }} /></label>
          <label className="field"><span>Or it is this many years old</span><input className="input" inputMode="numeric" value={years} onChange={(e) => setYears(e.target.value.replace(/\D/g, ''))} style={{ width: 120 }} /></label>
        </div>
        <div className="row"><button className="btn primary" onClick={save}>Save</button><button className="btn ghost" onClick={check}>Check now</button></div>
      </div>
    </section>
  );
}

/* Warranty claims on one machine, with their status (managers can change it). */
const CLAIM_STATUS = [['open', 'Open'], ['waiting', 'Waiting on them'], ['approved', 'Approved'], ['denied', 'Turned down'], ['closed', 'Closed']];
function WarrantyClaims({ claims, canEdit, cur, onChange, wDay }: { claims: any[]; canEdit: boolean; cur: string; onChange: () => void; wDay: (d: string) => string }) {
  const toast = useToast();
  const [ed, setEd] = useState<any>(null);
  if (!claims.length) return null;
  const save = () => api(`/staff/equipment-claims/${ed.id}`, { method: 'PUT', body: { status: ed.status, outcome: ed.outcome ?? '', note: ed.note ?? '', refundCents: String(ed.refund ?? '').trim() === '' ? null : dollars(ed.refund), vendorEmail: (ed.vendorEmail ?? '').trim(), remind: ed.remind !== false } })
    .then(() => { setEd(null); onChange(); }).catch((e) => toast(e.message, 'err'));
  const label = (st) => CLAIM_STATUS.find((x) => x[0] === st)?.[1] || st;
  return (
    <div className="stack" style={{ gap: 6 }}>
      <b style={{ fontSize: 14 }}>Warranty claims</b>
      {claims.map((c) => (
        <div key={c.id} className="stack" style={{ gap: 4, fontSize: 13.5, borderTop: '1px solid var(--line)', paddingTop: 6 }}>
          <div className="row wrap" style={{ gap: 6 }}>
            <span className={`chip ${c.stale ? 'rose' : c.status === 'approved' ? 'teal' : c.status === 'denied' ? '' : c.status === 'closed' ? '' : 'amber'}`}>{label(c.status)}</span>
            <span className="grow">{c.issue}{c.claimNumber ? <span className="dim"> · Claim {c.claimNumber}</span> : null}</span>
            {canEdit && ed?.id !== c.id && <button className="btn sm ghost" onClick={() => setEd({ id: c.id, status: c.status, outcome: c.outcome || '', note: c.note || '', refund: c.refundCents != null ? (c.refundCents / 100).toFixed(2) : '', vendorEmail: c.vendorEmail || '', remind: c.remind !== false })}>Update</button>}
          </div>
          <span className="dim">Opened {wDay(c.openedOn)}{c.vendorContact ? ` with ${c.vendorContact}` : ''}{c.byName ? ` by ${c.byName}` : ''}{c.afterWarranty ? ' (after the warranty ended)' : ''}.{c.stale ? ` No answer for ${c.quietDays} days.` : ''}</span>
          {c.vendorEmail && <span className="dim">{c.remind ? (c.nextReminderOn ? `Reminders go to ${c.vendorEmail}, next on ${wDay(c.nextReminderOn)}.` : `Reminders to ${c.vendorEmail} have stopped.`) : `Reminders to ${c.vendorEmail} are off.`}{c.reminderText ? ` ${c.reminderText}.` : ''}</span>}
          {(c.outcome || c.refundCents > 0 || c.note) && <span>{c.outcome}{c.refundCents > 0 ? `${c.outcome ? ' · ' : ''}${money(c.refundCents, cur)} back` : ''}{c.note ? <span className="dim">{c.outcome || c.refundCents > 0 ? ' · ' : ''}{c.note}</span> : null}</span>}
          {ed?.id === c.id && <div className="stack" style={{ gap: 6 }}>
            <div className="seg" style={{ width: '100%', flexWrap: 'wrap' }}>{CLAIM_STATUS.map(([k, l]) => <button key={k} aria-pressed={ed.status === k} onClick={() => setEd({ ...ed, status: k })} style={{ flex: 1 }}>{l}</button>)}</div>
            <div className="row"><input className="input grow" placeholder="What they decided" value={ed.outcome} onChange={(e) => setEd({ ...ed, outcome: e.target.value })} maxLength={300} /><input className="input" style={{ width: 110 }} inputMode="decimal" placeholder="Money back" value={ed.refund} onChange={(e) => setEd({ ...ed, refund: e.target.value })} /></div>
            <input className="input" placeholder="Note (optional)" value={ed.note} onChange={(e) => setEd({ ...ed, note: e.target.value })} maxLength={500} />
            <input className="input" type="email" placeholder="Vendor's email for reminders (optional)" value={ed.vendorEmail} onChange={(e) => setEd({ ...ed, vendorEmail: e.target.value })} maxLength={120} />
            {ed.vendorEmail.trim() && <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={ed.remind !== false} onChange={(e) => setEd({ ...ed, remind: e.target.checked })} />Email them a reminder every 7 days without an answer (up to 4)</label>}
            <div className="row"><button className="btn primary sm" onClick={save}>Save</button><button className="btn ghost sm" onClick={() => setEd(null)}>Cancel</button></div>
          </div>}
        </div>
      ))}
    </div>
  );
}

/* ================= Loyalty tiers ================= */
export function TierChip({ customer }: { customer?: any; }) {
  const { settings } = useCC();
  const [t, setT] = useState(null);
  useEffect(() => { if (customer?.id) api(`/staff/customers/${customer.id}/tier`).then(setT).catch(() => setT(null)); else setT(null); }, [customer?.id]);
  if (!t?.tier && !t?.next) return null;
  return <div className="row wrap" style={{ gap: 6, fontSize: 13 }}>{t.tier && <span className="chip amber">{t.tier.name}{t.tier.pct ? `: ${t.tier.pct}% off` : ''}</span>}{t.tier?.perk && <span className="dim">{t.tier.perk}</span>}{t.next && <span className="dim">{money(t.next.needCents, settings.currency)} more to {t.next.name}</span>}</div>;
}
export function AccountTier() {
  const [d, setD] = useState(null);
  useEffect(() => { api('/c/tier').then(setD).catch(() => {}); }, []);
  if (!d?.tiers?.length || !d.me) return null;
  const top = Math.max(...d.tiers.map((x) => x.minCents));
  return (
    <div className="card stack">
      <div className="row"><b className="grow">{d.me.tier ? `${d.me.tier.name} member` : 'Member levels'}</b>{d.me.tier?.pct ? <span className="chip amber">{d.me.tier.pct}% off every visit</span> : null}</div>
      <div className="meter"><i style={{ width: `${Math.min(100, d.me.spentCents / top * 100)}%` }} /></div>
      <span className="muted" style={{ fontSize: 14 }}>{money(d.me.spentCents)} spent in the last 12 months.{d.me.next ? ` ${money(d.me.next.needCents)} more to reach ${d.me.next.name}.` : ' You are at the top level. Thank you!'}</span>
      {d.me.tier?.perk && <span style={{ fontSize: 14 }}>Your perk: {d.me.tier.perk}</span>}
    </div>
  );
}

/* ================= Call server (floor + kitchen) ================= */
export function TableCalls() {
  const { settings } = useCC();
  const [list, reload] = useLive(['tables'], () => api('/staff/table-calls').catch(() => []));
  if (!list?.length) return null;
  const label = { server: 'needs their server', check: 'wants the check', water: 'would like water', help: 'needs help' };
  return (
    <div className="claims"><div className="row claim" role="status" style={{ background: 'color-mix(in srgb, var(--dirty) 18%, transparent)', flexWrap: 'wrap' }}>
      <Icon name="bell" size={16} /><span className="grow">{list.map((c) => `${settings.unit_label} ${c.label} ${label[c.kind]} (${Math.max(0, Math.round((Date.now() - Date.parse(`${c.at.replace(' ', 'T')}Z`)) / 60000))}m)`).join(' · ')}</span>
      {list.map((c) => <button key={c.id} className="btn sm primary" onClick={() => api(`/staff/table-calls/${c.id}/ack`, { method: 'POST' }).then(reload)}>{settings.unit_label} {c.label}: on it</button>)}
    </div></div>
  );
}

/* Weekly report by email (round 61, owners): up to 5 addresses get last week's report every Monday from 7:00 with a
   spreadsheet attached. Settings weekly_report_emails / weekly_report_mail; GET /staff/weekly-report/email,
   POST /staff/weekly-report/email/send-now. */
function WeeklyMail() {
  const toast = useToast();
  const { settings, reloadSettings, user } = useCC() as any;
  const owner = user?.role === 'owner';
  const [d, reload] = useLive(['emails'], () => (owner ? api('/staff/weekly-report/email').catch(() => null) : Promise.resolve(null)), [owner, settings.weekly_report_emails, settings.weekly_report_mail]);
  const [emails, setEmails] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!owner) return null;
  const save = async (body: any) => {
    try { await api('/staff/settings', { method: 'PUT', body }); toast('Saved.', 'ok'); setEmails(null); reloadSettings?.(); reload(); } catch (e: any) { toast(e.message, 'err'); }
  };
  const sendNow = async () => {
    if (!d || !confirm(`Email the report for ${d.week.from} to ${d.week.to} to ${d.emails.join(', ')} now?`)) return;
    setBusy(true);
    try { const r = await api('/staff/weekly-report/email/send-now', { method: 'POST', body: { week: d.week.from } }); toast(r.failed ? `Sent to ${r.sent} of ${r.sent + r.failed}. See Sent emails.` : 'Sent.', r.failed ? 'err' : 'ok'); reload(); } catch (e: any) { toast(e.message, 'err'); }
    setBusy(false);
  };
  const on = settings.weekly_report_mail === '1';
  const val = emails ?? (settings.weekly_report_emails || '');
  const nice = (x: string) => new Date(`${x}T12:00:00`).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });
  return (
    <section className="panel no-print" style={{ marginTop: 18 }}>
      <div className="panel-h"><h3 className="grow">Weekly report by email</h3>
        <label className="row" style={{ gap: 6, fontSize: 14 }}><input type="checkbox" checked={on} disabled={!settings.weekly_report_emails} onChange={(e) => save({ weekly_report_mail: e.target.checked ? '1' : '0' })} />Email it every Monday</label>
      </div>
      <div className="panel-b stack">
        <span className="muted">Every Monday from 7 AM we email last week's report to the addresses below, with the numbers as a spreadsheet attached. If an email does not go through, we try again (up to 3 times).</span>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <input className="input grow" placeholder="you@example.com, partner@example.com" value={val} onChange={(e) => setEmails(e.target.value)} maxLength={600} aria-label="Email addresses, up to 5" />
          {emails !== null && emails.trim() !== (settings.weekly_report_emails || '') && <button className="btn primary" onClick={() => save({ weekly_report_emails: emails.trim() })}>Save</button>}
        </div>
        <span className="dim" style={{ fontSize: 12.5 }}>Up to 5 addresses, separated by commas.</span>
        {d && <>
          <div className="row" style={{ gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
            <span className="grow" style={{ fontSize: 14 }}>{d.text}{d.nextOn ? ` Next: ${nice(d.nextOn)}.` : ''}{!d.emailEnabled ? ' Email is not set up yet.' : ''}</span>
            <button className="btn primary" disabled={busy || !d.emails.length || !d.emailEnabled} onClick={sendNow}>{busy ? 'Sending…' : 'Send last week now'}</button>
          </div>
          {d.sends.length > 0 && <table className="list"><thead><tr><th>Week</th><th>To</th><th>How it went</th></tr></thead><tbody>
            {d.sends.slice(0, 10).map((x: any, i: number) => <tr key={i}><td>{x.weekFrom} to {x.weekTo}</td><td>{x.to}</td>
              <td>{x.status === 'sent' ? <span className="chip teal">Sent{x.auto ? '' : ` by ${x.by || 'an owner'}`}</span> : <span className="chip rose">{x.attempts >= 3 ? 'Gave up after 3 tries' : `Failed (try ${x.attempts} of 3)`}</span>}</td></tr>)}
          </tbody></table>}
        </>}
      </div>
    </section>
  );
}

/* ================= Weekly report ================= */
export function WeeklyReport() {
  const { settings, user } = useCC() as any; const cur = settings.currency; const toast = useToast();
  const ro = user?.role === 'accountant'; // read-only (round 61)
  const [week, setWeek] = useState('');
  const [d] = useLive([], () => api(`/staff/weekly-report${week ? `?week=${week}` : ''}`), [week]);
  if (!d) return null;
  const n = d.now; const p = d.prev;
  const delta = (a, b) => (b ? Math.round((a - b) / b * 1000) / 10 : null);
  const Row = ({ label, a, b, fmt = (x) => money(x, cur), invert = false }) => { const ch = typeof a === 'number' && typeof b === 'number' ? delta(a, b) : null; const good = ch === null ? null : invert ? ch < 0 : ch > 0; return <tr><td>{label}</td><td className="num"><b>{a === null ? '—' : fmt(a)}</b></td><td className="num muted">{b === null ? '—' : fmt(b)}</td><td className="num">{ch === null ? '' : <span className={`chip ${good ? 'teal' : 'rose'}`}>{ch > 0 ? '+' : ''}{ch}%</span>}</td></tr>; };
  const pct = (x) => `${x}%`;
  return (
    <>
      <PageHead title="Weekly report" sub={`${d.from} to ${d.to}. ${settings.weekly_report === '1' ? `Sent every Monday${settings.report_email ? ` to ${settings.report_email}` : ' to your phone'}.` : 'Turn on the Monday report in Settings.'}`}>
        <button className="btn" onClick={() => setWeek(addDays(d.from, -7))}>Week before</button>
        <button className="btn" disabled={!week} onClick={() => setWeek(addDays(d.from, 7))}>Week after</button>
        {!ro && <button className="btn primary" onClick={() => api('/staff/weekly-report/send', { method: 'POST', body: { week: d.from } }).then((r) => toast(r.emailed ? `Emailed to ${r.emailed} address${r.emailed === 1 ? '' : 'es'}` : 'Sent to your phone', 'ok')).catch((e) => toast(e.message, 'err'))}>Send it now</button>}
      </PageHead>
      <div className="grid-2">
        <section className="panel"><table className="list"><thead><tr><th /><th>This week</th><th>Week before</th><th /></tr></thead><tbody>
          <Row label="Sales" a={n.salesCents} b={p.salesCents} />
          <Row label="Orders" a={n.orders} b={p.orders} fmt={(x) => x} />
          <Row label="Average ticket" a={n.avgCents} b={p.avgCents} />
          <Row label="Tips" a={n.tipsCents} b={p.tipsCents} />
          <Row label="Labor" a={n.laborCents} b={p.laborCents} invert />
          <Row label="Labor % of sales" a={n.laborPct} b={p.laborPct} fmt={pct} invert />
          <Row label="Food cost %" a={n.foodCostPct} b={p.foodCostPct} fmt={pct} invert />
          <Row label="Waste" a={n.wasteCents} b={p.wasteCents} invert />
        </tbody></table></section>
        <section className="panel"><div className="panel-h"><h3>Highlights</h3></div><div className="panel-b stack" style={{ gap: 6, fontSize: 14.5 }}>
          {n.bestDay && <span>Best day: <b>{new Date(`${n.bestDay}T12:00:00`).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' })}</b></span>}
          {n.rating?.n > 0 && <span>Guest rating: <b>{n.rating.r} / 5</b> from {n.rating.n}</span>}
          {n.top.length > 0 && <><b>Top sellers</b>{n.top.map((x) => <div key={x.name} className="row"><span className="grow">{x.name}</span><span className="muted num">{x.q}</span><span className="num" style={{ width: 90, textAlign: 'right' }}>{money(x.c, cur)}</span></div>)}</>}
          {d.billsDue.length > 0 && <><b style={{ marginTop: 8 }}>Supplier bills due soon</b>{d.billsDue.map((b, i) => <div key={i} className="row"><span className="grow">{b.name}</span><span className="muted">{b.due_date}</span><span className="num" style={{ width: 90, textAlign: 'right' }}>{money(b.owed, cur)}</span></div>)}</>}
        </div></section>
      </div>
      <ReportExtras d={d} cur={cur} ro={ro} />
      <WeeklyMail />
    </>
  );
}

/* The weekly report's extra sections: each shows only when there is something to say. */
const COVER_WORDS = { fully: 'approved ahead', partly: 'partly approved ahead', not: 'not approved ahead' };
const WATCH_WORDS = { void: 'voids', refund: 'refunds', comp: 'comps' };
const pts = (x) => `${x > 0 ? '+' : ''}${x} ${Math.abs(x) === 1 ? 'point' : 'points'}`;
function ReportExtras({ d, cur, ro = false }) {
  const ot = d.overtime; const watch = d.watch; const mix = d.menuMix; const locs = d.locations;
  if (!ot && !watch && !mix && !locs) return null;
  const Mix = ({ title, list }) => (list.length ? <><b style={{ marginTop: 6 }}>{title}</b>{list.map((x) => <div key={x.name} className="row"><span className="grow">{x.name}</span><span className="muted num">{x.prevMoneyShare}% → {x.moneyShare}%</span><span className="num" style={{ width: 90, textAlign: 'right', color: x.moneyPoints > 0 ? 'var(--teal)' : 'var(--dirty)' }}>{pts(x.moneyPoints)}</span></div>)}</> : null);
  return (
    <div className="grid-2" style={{ marginTop: 16 }}>
      {ot && <section className="panel"><div className="panel-h"><h3>Overtime</h3></div><div className="panel-b stack" style={{ gap: 6, fontSize: 14.5 }}>
        <span><b>{ot.team.overtime} hours</b> for {ot.team.people} {ot.team.people === 1 ? 'person' : 'people'}, <b>{money(ot.team.overtimeCostCents, cur)}</b> at time and a half{ot.team.overtimePct !== null ? ` (${ot.team.overtimePct}% of labor cost)` : ''}.</span>
        {ot.people.map((p) => <div key={p.userId} className="row"><span className="grow">{p.name}</span><span className="muted num">{p.overtime} h</span><span className={`chip ${p.covered === 'fully' ? 'teal' : p.covered === 'partly' ? 'amber' : 'rose'}`}>{COVER_WORDS[p.covered]}</span></div>)}
        {!ro && <Link to="/overtime-requests" className="dim" style={{ fontSize: 13 }}>Overtime week by week</Link>}
      </div></section>}
      {watch && <section className="panel"><div className="panel-h"><h3>Voids, refunds and comps</h3></div><div className="panel-b stack" style={{ gap: 6, fontSize: 14.5 }}>
        <span>{watch.people.length} {watch.people.length === 1 ? 'person' : 'people'} stood out this week (at least twice the team's share of their sales, 3 or more times).</span>
        {watch.people.map((p) => <div key={p.userId} className="row"><span className="grow">{p.name}</span><span className="muted">{p.flagged.map((k) => WATCH_WORDS[k]).join(', ')}</span><span className="num" style={{ width: 90, textAlign: 'right' }}>{money(p.cents, cur)}</span></div>)}
        {!ro && <Link to="/watch-reports" className="dim" style={{ fontSize: 13 }}>Open Staff watch</Link>}
      </div></section>}
      {mix && <section className="panel"><div className="panel-h"><h3>Menu mix vs the week before</h3></div><div className="panel-b stack" style={{ gap: 6, fontSize: 14.5 }}>
        <span className="dim" style={{ fontSize: 13 }}>Each dish's share of sales this week against the week before.</span>
        <Mix title="Selling more" list={mix.gainers} />
        <Mix title="Selling less" list={mix.losers} />
      </div></section>}
      {locs && <section className="panel"><div className="panel-h"><h3>Labor by location</h3></div><table className="list"><thead><tr><th>Location</th><th className="num">Sales</th><th className="num">Labor</th><th className="num">Labor %</th><th className="num">Target</th></tr></thead>
        <tbody>{locs.map((l) => <tr key={l.slug}><td><b>{l.name}</b>{l.current && <span className="dim" style={{ fontSize: 12 }}> (this one)</span>}</td><td className="num">{money(l.salesCents, cur)}</td><td className="num">{money(l.laborCents, cur)}</td>
          <td className="num">{l.pct === null ? '—' : <span className={`chip ${l.over ? 'rose' : 'teal'}`}>{l.pct}%</span>}</td><td className="num muted">{l.targetPct}%</td></tr>)}</tbody></table></section>}
    </div>
  );
}

/* ================= Supplier bills ================= */
export function SupplierBills() {
  const { settings, user } = useCC() as any; const cur = settings.currency; const toast = useToast();
  const ro = user?.role === 'accountant'; // read-only (round 61)
  const [status, setStatus] = useState('open');
  const [d, reload] = useLive(['bills'], () => api(`/staff/supplier-bills?status=${status}`), [status]);
  const [edit, setEdit] = useState(null);
  const [pay, setPay] = useState(null);
  if (!d) return null;
  const blank = (po?) => { const sup = d.suppliers.find((s) => s.id === po?.supplier_id) || d.suppliers[0]; return { supplierId: sup?.id || '', poId: po?.id ?? null, number: '', billDate: today(), dueDate: addDays(today(), sup?.terms_days ?? 30), amount: po ? (po.totalCents / 100).toFixed(2) : '', category: 'food', note: '' }; };
  const save = async () => { try { const body = { supplierId: Number(edit.supplierId), poId: edit.poId, number: edit.number || undefined, billDate: edit.billDate, dueDate: edit.dueDate, amountCents: dollars(edit.amount), category: edit.category, note: edit.note || undefined }; const r = await api(edit.id ? `/staff/supplier-bills/${edit.id}` : '/staff/supplier-bills', { method: edit.id ? 'PUT' : 'POST', body }); const id = edit.id || r.id; if (edit.file) await api(`/staff/supplier-bills/${id}/photo`, { method: 'PUT', body: { dataUrl: await fileToDataUrl(edit.file) } }); setEdit(null); reload(); } catch (e) { toast(e.message, 'err'); } };
  const doPay = () => api(`/staff/supplier-bills/${pay.bill.id}/pay`, { method: 'POST', body: { amountCents: dollars(pay.amount), method: pay.method, reference: pay.reference || undefined, paidOn: pay.paidOn } }).then(() => { setPay(null); reload(); toast('Payment recorded', 'ok'); }).catch((e) => toast(e.message, 'err'));
  const age = [['current', 'Not due yet'], ['d1_30', '1–30 days late'], ['d31_60', '31–60 days late'], ['d60', 'Over 60 days late']];
  return (
    <>
      <PageHead title="Supplier bills" sub={`${money(d.owedCents, cur)} owed to suppliers, ${money(d.dueWeekCents, cur)} due in the next 7 days. You get a reminder 3 days before each bill is due.`}>
        <div className="seg">{[['open', 'To pay'], ['paid', 'Paid'], ['all', 'All']].map(([k, l]) => <button key={k} aria-pressed={status === k} onClick={() => setStatus(k)}>{l}</button>)}</div>
        {!ro && <a className="btn" href="/api/staff/supplier-bills.csv">Download CSV</a>}
        {!ro && <button className="btn primary" disabled={!d.suppliers.length} onClick={() => setEdit(blank())}>Add a bill</button>}
      </PageHead>
      <div className="kpis" style={{ marginBottom: 18 }}>{age.map(([k, l]) => <div key={k} className="kpi"><div className="v" style={{ fontSize: '1.6rem', color: k !== 'current' && d.aging[k] ? 'var(--dirty)' : undefined }}>{money(d.aging[k], cur)}</div><div className="l">{l}</div></div>)}</div>
      <MonthlyBudgets cur={cur} canEdit={user?.role === 'owner'} />
      {!ro && d.unbilled.length > 0 && status === 'open' && <section className="panel" style={{ marginBottom: 18 }}><div className="panel-h"><h3>Deliveries without a bill yet</h3></div>
        <table className="list"><tbody>{d.unbilled.map((p) => <tr key={p.id}><td>{p.supplier}</td><td className="muted">Order {p.id}, received {p.received_at?.slice(0, 10)}</td><td className="num">{money(p.totalCents, cur)}</td><td style={{ textAlign: 'right' }}><button className="btn sm" onClick={() => setEdit(blank(p))}>Enter the bill</button></td></tr>)}</tbody></table></section>}
      {!ro && d.suppliers.length === 0 && <div className="panel empty"><b>No suppliers yet</b><span>Add suppliers in Purchasing first.</span></div>}
      <section className="panel">
        {d.bills.length === 0 ? <div className="panel-b muted">{status === 'open' ? 'Nothing to pay. Nice.' : 'No bills here.'}</div> : (
          <table className="list"><thead><tr><th>Supplier</th><th>Bill</th><th>Due</th><th>Amount</th><th>Owed</th><th /></tr></thead>
            <tbody>{d.bills.map((b) => (
              <tr key={b.id} style={{ opacity: b.status === 'void' ? 0.5 : 1 }}><td><b>{b.supplier}</b><div className="dim" style={{ fontSize: 12, textTransform: 'capitalize' }}>{b.category}{b.note ? `, ${b.note}` : ''}</div></td>
                <td>{b.number || `#${b.id}`}{b.photo && <> <a href={b.photo} target="_blank" rel="noreferrer" className="dim">copy</a></>}<div className="dim" style={{ fontSize: 12 }}>{b.bill_date}</div></td>
                <td>{b.due_date}{b.status === 'open' && (b.overdueDays ? <div><span className="chip rose">{b.overdueDays} days late</span></div> : b.due_date <= addDays(today(), 7) ? <div><span className="chip amber">Due soon</span></div> : null)}</td>
                <td className="num">{money(b.amount_cents, cur)}</td><td className="num">{b.status === 'paid' ? <span className="chip teal">Paid</span> : <b>{money(b.owedCents, cur)}</b>}</td>
                <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>{!ro && <>{b.status === 'open' && <button className="btn sm primary" onClick={() => setPay({ bill: b, amount: (b.owedCents / 100).toFixed(2), method: 'ach', reference: '', paidOn: today() })}>Pay</button>}<button className="btn sm ghost" onClick={() => setEdit({ id: b.id, supplierId: b.supplier_id, poId: b.po_id, number: b.number || '', billDate: b.bill_date, dueDate: b.due_date, amount: (b.amount_cents / 100).toFixed(2), category: b.category, note: b.note || '' })}>Edit</button>{b.status === 'open' && !b.paidCents && <button className="btn sm ghost" onClick={() => confirm('Void this bill?') && api(`/staff/supplier-bills/${b.id}/void`, { method: 'POST' }).then(reload).catch((e) => toast(e.message, 'err'))}>Void</button>}</>}</td></tr>
            ))}</tbody></table>
        )}
      </section>
      {!ro && <SupplierCredits />}
      {edit && (
        <Modal title={edit.id ? 'Edit bill' : 'Add a supplier bill'} onClose={() => setEdit(null)} width={520}>
          <div className="row"><label className="field grow"><span>Supplier</span><select className="input" value={edit.supplierId} onChange={(e) => { const s = d.suppliers.find((x) => x.id === Number(e.target.value)); setEdit({ ...edit, supplierId: e.target.value, dueDate: addDays(edit.billDate, s?.terms_days ?? 30) }); }}>{d.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label><label className="field"><span>Bill number</span><input className="input" style={{ width: 140 }} value={edit.number} onChange={(e) => setEdit({ ...edit, number: e.target.value })} maxLength={40} /></label></div>
          <div className="row"><label className="field grow"><span>Bill date</span><input className="input" type="date" value={edit.billDate} onChange={(e) => setEdit({ ...edit, billDate: e.target.value })} /></label><label className="field grow"><span>Due</span><input className="input" type="date" value={edit.dueDate} onChange={(e) => setEdit({ ...edit, dueDate: e.target.value })} /></label><label className="field"><span>Amount</span><input className="input" style={{ width: 110 }} inputMode="decimal" value={edit.amount} onChange={(e) => setEdit({ ...edit, amount: e.target.value })} /></label></div>
          <div className="row"><label className="field"><span>Type</span><select className="input" value={edit.category} onChange={(e) => setEdit({ ...edit, category: e.target.value })}>{['food', 'drinks', 'supplies', 'equipment', 'rent', 'utilities', 'services', 'other'].map((c) => <option key={c} value={c}>{c[0].toUpperCase() + c.slice(1)}</option>)}</select></label><label className="field grow"><span>Note</span><input className="input" value={edit.note} onChange={(e) => setEdit({ ...edit, note: e.target.value })} maxLength={300} /></label></div>
          <label className="field"><span>Photo or PDF of the bill (optional)</span><input type="file" accept="image/png,image/jpeg,image/webp,application/pdf" onChange={(e) => setEdit({ ...edit, file: e.target.files?.[0] })} /></label>
          <button className="btn primary lg block" disabled={!edit.supplierId || !dollars(edit.amount)} onClick={save}>Save bill</button>
        </Modal>
      )}
      {pay && (
        <Modal title={`Pay ${pay.bill.supplier}`} onClose={() => setPay(null)} width={440}>
          <span className="muted">{money(pay.bill.owedCents, cur)} owed on {pay.bill.number || `bill #${pay.bill.id}`}. Record it here after you send the money from your bank.</span>
          <div className="row"><label className="field grow"><span>Amount</span><input className="input" inputMode="decimal" value={pay.amount} onChange={(e) => setPay({ ...pay, amount: e.target.value })} /></label><label className="field grow"><span>Paid on</span><input className="input" type="date" value={pay.paidOn} onChange={(e) => setPay({ ...pay, paidOn: e.target.value })} /></label></div>
          <div className="row wrap" style={{ gap: 6 }}>{[['ach', 'Bank transfer'], ['check', 'Check'], ['zelle', 'Zelle'], ['card', 'Card'], ['cash', 'Cash drawer'], ['other', 'Other']].map(([k, l]) => <button key={k} className={`btn sm ${pay.method === k ? 'primary' : ''}`} onClick={() => setPay({ ...pay, method: k })}>{l}</button>)}</div>
          <label className="field"><span>Check or confirmation number (optional)</span><input className="input" value={pay.reference} onChange={(e) => setPay({ ...pay, reference: e.target.value })} maxLength={60} /></label>
          <button className="btn primary lg block" disabled={!dollars(pay.amount)} onClick={doPay}>Record payment</button>
        </Modal>
      )}
    </>
  );
}

/* ================= Settings panel ================= */
export function OwnerPanel({ f, setF }: { f?: any; setF?: any; }) {
  const flag = (k) => (e) => setF({ ...f, [k]: e.target.checked ? '1' : '0' });
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const langs = pj(f.languages, ['en', 'es']);
  const tiers = pj(f.loyalty_tiers, []);
  const setTiers = (t) => setF({ ...f, loyalty_tiers: JSON.stringify(t) });
  const LN = { es: 'Spanish', fr: 'French', zh: 'Chinese', vi: 'Vietnamese' };
  return (
    <section className="panel"><div className="panel-h"><h3>Languages, member levels, reports and reorders</h3></div><div className="panel-b stack">
      <div className="field"><span>Languages customers can pick (English is always on)</span><div className="row wrap">{Object.entries<any>(LN).map(([k, l]) => <label key={k} className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={langs.includes(k)} onChange={(e) => setF({ ...f, languages: JSON.stringify(e.target.checked ? [...langs, k] : langs.filter((x) => x !== k)) })} />{l}</label>)}</div>
        <span className="dim" style={{ fontSize: 12.5 }}>Buttons and messages are translated for you. Translate dish names in Menu details.</span></div>
      <hr className="sep" />
      <b>Member levels</b>
      <span className="muted" style={{ fontSize: 14 }}>Customers with an account move up by what they spend in 12 months. The level's discount is applied at the register when you pick the customer (the better of this or a membership).</span>
      {tiers.map((t, i) => (
        <div key={i} className="row wrap" style={{ gap: 6 }}>
          <input className="input" style={{ width: 110 }} value={t.name} onChange={(e) => setTiers(tiers.map((x, k) => (k === i ? { ...x, name: e.target.value } : x)))} placeholder="Gold" aria-label="Level name" />
          <span className="muted" style={{ fontSize: 13 }}>at</span><input className="input" style={{ width: 90 }} inputMode="decimal" value={(Number(t.minCents) / 100) || ''} onChange={(e) => setTiers(tiers.map((x, k) => (k === i ? { ...x, minCents: dollars(e.target.value) } : x)))} aria-label="Spend to reach" />
          <input className="input" style={{ width: 70 }} inputMode="numeric" value={t.pct ?? ''} onChange={(e) => setTiers(tiers.map((x, k) => (k === i ? { ...x, pct: Number(e.target.value.replace(/\D/g, '')) || 0 } : x)))} placeholder="% off" aria-label="Percent off" />
          <input className="input grow" value={t.perk || ''} onChange={(e) => setTiers(tiers.map((x, k) => (k === i ? { ...x, perk: e.target.value } : x)))} placeholder="Perk, like a free dessert on your birthday" aria-label="Perk" />
          <button className="btn sm ghost" onClick={() => setTiers(tiers.filter((_, k) => k !== i))}>Remove</button>
        </div>
      ))}
      <button className="btn" onClick={() => setTiers([...tiers, { name: tiers.length ? 'Gold' : 'Silver', minCents: tiers.length ? 100000 : 30000, pct: tiers.length ? 10 : 5, perk: '' }])}>Add a level</button>
      <hr className="sep" />
      <label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={f.table_calls === '1'} onChange={flag('table_calls')} /> Guests can call their server, ask for water or the check from the table QR page</label>
      <label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={f.auto_reorder === '1'} onChange={flag('auto_reorder')} /> Draft supplier orders automatically when ingredients run low (you still check and send them)</label>
      <div className="row wrap"><label className="row grow" style={{ fontSize: 14 }}><input type="checkbox" checked={f.weekly_report === '1'} onChange={flag('weekly_report')} /> Weekly report every Monday at</label>
        <select className="input" style={{ width: 110 }} value={f.weekly_report_hour} onChange={set('weekly_report_hour')} aria-label="Report hour">{Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: 'numeric' })}</option>)}</select></div>
      <label className="field"><span>Email the report to (comma-separated, optional)</span><input className="input" value={f.report_email} onChange={set('report_email')} placeholder="owner@example.com, partner@example.com" /></label>
    </div></section>
  );
}
