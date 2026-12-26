// Round 32: recurring bills, the storage map, local events, and void/comp reasons.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, money } from '../lib';
import { Icon, Modal, useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';

const run = (toast: any, p: Promise<any>, ok?: string) => p.then((r) => { if (ok) toast(ok, 'ok'); return r; }).catch((e) => { toast(e.message, 'err'); });
const Empty = ({ title, children }: { title: string; children?: any }) => <div className="panel empty"><b>{title}</b><span>{children}</span></div>;
const Stats = ({ items }: { items: [any, string][] }) => (
  <div className="grid-2" style={{ gridTemplateColumns: `repeat(${items.length}, 1fr)`, marginBottom: 16 }}>{items.map(([v, l]) => <section key={l} className="panel stat"><b>{v}</b><span>{l}</span></section>)}</div>
);
const F = ({ label, children, grow = true }: { label: string; children: any; grow?: boolean }) => <label className={`field${grow ? ' grow' : ''}`}><span>{label}</span>{children}</label>;
const today = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
const nice = (d: string) => (d ? new Date(`${d.slice(0, 10)}T12:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }) : '');
const short = (d: string) => (d ? new Date(`${d.slice(0, 10)}T12:00:00`).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }) : '');
const when = (sql: string) => (sql ? new Date(`${String(sql).replace(' ', 'T')}Z`).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
const cents = (v: string) => Math.round(Number(String(v).replace(/[^\d.]/g, '')) * 100) || 0;

/* ================= Recurring bills ================= */
const CATS: [string, string][] = [['rent', 'Rent'], ['loan', 'Loan'], ['lease', 'Equipment lease'], ['insurance', 'Insurance'], ['utilities', 'Utilities'], ['subscription', 'Software and subscriptions'], ['tax', 'Taxes and licenses'], ['other', 'Other']];
const catName = (c: string) => CATS.find((x) => x[0] === c)?.[1] || c;
const EVERY: Record<string, string> = { weekly: 'Weekly', monthly: 'Monthly', quarterly: 'Every 3 months', yearly: 'Yearly' };
export function RecurringBills() {
  const { settings, user } = useCC() as any; const cur = settings?.currency;
  const ro = user?.role === 'accountant'; // read-only (round 61)
  const toast = useToast();
  const [d, reload] = useLive([], () => api('/staff/recurring-bills'), []);
  const [edit, setEdit] = useState<any>(null);
  const [pay, setPay] = useState<any>(null);
  const [hist, setHist] = useState<any>(null);
  if (!d) return null;
  const save = () => {
    const body = { name: edit.name, category: edit.category, amountCents: cents(edit.amount), every: edit.every, nextDue: edit.nextDue, autopay: edit.autopay, notes: edit.notes };
    run(toast, api(edit.id ? `/staff/recurring-bills/${edit.id}` : '/staff/recurring-bills', { method: edit.id ? 'PUT' : 'POST', body }), 'Saved').then((r) => { if (r) { setEdit(null); reload(); } });
  };
  const markPaid = () => run(toast, api(`/staff/recurring-bills/${pay.bill.id}/paid`, { method: 'POST', body: { paidOn: pay.paidOn, amountCents: cents(pay.amount) } }))
    .then((r) => { if (r) { toast(`Paid. Next due ${nice(r.nextDue)}`, 'ok'); setPay(null); reload(); } });
  const showHist = (b: any) => run(toast, api(`/staff/recurring-bills/${b.id}/payments`)).then((r) => r && setHist({ bill: b, rows: r }));
  const undo = (p: any) => run(toast, api(`/staff/recurring-paid/${p.id}`, { method: 'DELETE' }), 'Payment undone').then((r) => { if (r) { setHist(null); reload(); } });
  const tone: Record<string, string> = { overdue: 'rose', due: 'amber', ok: '' };
  return (
    <>
      <PageHead title="Recurring bills" sub="Rent, loans, leases, insurance and subscriptions: what's due when, and what they cost you each month. Supplier invoices stay in Supplier bills.">
        {!ro && <button className="btn primary" onClick={() => setEdit({ name: '', category: 'rent', amount: '', every: 'monthly', nextDue: today(), autopay: false, notes: '' })}><Icon name="plus" size={14} />Add a bill</button>}
      </PageHead>
      {d.list.length > 0 && <Stats items={[[money(d.monthlyTotalCents, cur), 'a month, all bills'], [money(d.next30Cents, cur), 'due in the next 30 days'], [d.overdue, 'overdue']]} />}
      {d.list.length === 0 ? <Empty title="No recurring bills yet">Add the rent, loan payments, equipment leases, insurance, and software you pay every month or year. You'll get a reminder three days before anything not on autopay is due.</Empty> : (
        <div className="grid-2" style={{ gridTemplateColumns: '2fr 1fr' }}>
          <section className="panel"><table className="list"><thead><tr><th>Bill</th><th className="num">Amount</th><th>Due</th><th className="num">Per month</th><th /></tr></thead><tbody>{d.list.map((b: any) => (
            <tr key={b.id}><td><b>{b.name}</b><div className="dim" style={{ fontSize: 12 }}>{catName(b.category)} · {EVERY[b.every]}{b.autopay ? ' · autopay' : ''}{b.notes ? ` · ${b.notes}` : ''}</div></td>
              <td className="num">{money(b.amountCents, cur)}</td>
              <td><span className={`chip ${tone[b.status]}`}>{b.dueIn < 0 ? `${-b.dueIn}d overdue` : b.dueIn === 0 ? 'Today' : short(b.nextDue)}</span>{b.lastPaid && <div className="dim" style={{ fontSize: 12 }}>paid {nice(b.lastPaid.on)}</div>}</td>
              <td className="num dim">{money(b.monthlyCents, cur)}</td>
              <td className="num" style={{ whiteSpace: 'nowrap' }}>{!ro && <><button className="btn sm primary" onClick={() => setPay({ bill: b, paidOn: today(), amount: (b.amountCents / 100).toFixed(2) })}>Paid</button>
                <button className="btn sm ghost" onClick={() => showHist(b)}>History</button>
                <button className="btn sm ghost" onClick={() => setEdit({ id: b.id, name: b.name, category: b.category, amount: (b.amountCents / 100).toFixed(2), every: b.every, nextDue: b.nextDue, autopay: b.autopay, notes: b.notes })}>Edit</button></>}</td></tr>))}</tbody></table></section>
          <section className="panel"><div className="panel-h"><h3>Each month</h3></div><table className="list"><tbody>{d.byCategory.map((c: any) => <tr key={c.category}><td>{catName(c.category)}</td><td className="num">{money(c.monthlyCents, cur)}</td></tr>)}
            <tr><td><b>Total</b></td><td className="num"><b>{money(d.monthlyTotalCents, cur)}</b></td></tr></tbody></table></section>
        </div>
      )}
      {pay && (
        <Modal title={`Pay ${pay.bill.name}`} onClose={() => setPay(null)} width={400}>
          <div className="muted">Due {nice(pay.bill.nextDue)}. Marking it paid moves the due date to the next one.</div>
          <div className="row"><F label="Paid on"><input className="input" type="date" value={pay.paidOn} onChange={(e) => setPay({ ...pay, paidOn: e.target.value })} /></F>
            <F label="Amount"><input className="input" inputMode="decimal" value={pay.amount} onChange={(e) => setPay({ ...pay, amount: e.target.value })} /></F></div>
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setPay(null)}>Cancel</button><button className="btn primary" disabled={!cents(pay.amount) || !pay.paidOn} onClick={markPaid}>Mark paid</button></div>
        </Modal>
      )}
      {hist && (
        <Modal title={`${hist.bill.name}: payments`} onClose={() => setHist(null)} width={460}>
          {hist.rows.length === 0 ? <div className="muted">Nothing paid yet.</div> : (
            <table className="list"><tbody>{hist.rows.map((p: any, i: number) => <tr key={p.id}><td>Due {nice(p.dueOn)}</td><td className="dim">paid {nice(p.paidOn)}{p.by ? `, ${p.by.split(' ')[0]}` : ''}</td><td className="num">{money(p.amountCents, cur)}</td>
              <td>{i === 0 && <button className="btn sm ghost" onClick={() => undo(p)}>Undo</button>}</td></tr>)}</tbody></table>)}
        </Modal>
      )}
      {edit && (
        <Modal title={edit.id ? 'Edit bill' : 'Add a bill'} onClose={() => setEdit(null)} width={480}>
          <div className="row"><F label="Name"><input className="input" maxLength={60} placeholder="Rent" value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></F>
            <F label="Kind"><select className="input" value={edit.category} onChange={(e) => setEdit({ ...edit, category: e.target.value })}>{CATS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></F></div>
          <div className="row"><F label="Amount"><input className="input" inputMode="decimal" placeholder="4500.00" value={edit.amount} onChange={(e) => setEdit({ ...edit, amount: e.target.value })} /></F>
            <F label="How often"><select className="input" value={edit.every} onChange={(e) => setEdit({ ...edit, every: e.target.value })}>{Object.entries(EVERY).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></F>
            <F label="Next due"><input className="input" type="date" value={edit.nextDue} onChange={(e) => setEdit({ ...edit, nextDue: e.target.value })} /></F></div>
          <label className="row" style={{ gap: 8 }}><input type="checkbox" checked={edit.autopay} onChange={(e) => setEdit({ ...edit, autopay: e.target.checked })} />Paid automatically (no reminder)</label>
          <input className="input" maxLength={300} placeholder="Notes: account number, who to call…" value={edit.notes} onChange={(e) => setEdit({ ...edit, notes: e.target.value })} />
          <div className="row">{edit.id && <button className="btn ghost" onClick={() => run(toast, api(`/staff/recurring-bills/${edit.id}`, { method: 'DELETE' }), 'Removed').then(() => { setEdit(null); reload(); })}>Remove</button>}<span className="grow" />
            <button className="btn" onClick={() => setEdit(null)}>Cancel</button><button className="btn primary" disabled={!edit.name.trim() || !cents(edit.amount) || !edit.nextDue} onClick={save}>Save</button></div>
        </Modal>
      )}
    </>
  );
}

/* ================= Storage map ================= */
export function StorageMap() {
  const toast = useToast();
  const [d, reload] = useLive(['menu'], () => api('/staff/storage-map'), []);
  const [name, setName] = useState('');
  const [place, setPlace] = useState<any>(null);
  if (!d) return null;
  const addArea = () => run(toast, api('/staff/storage-areas', { method: 'POST', body: { name } })).then((r) => { if (r) { setName(''); reload(); } });
  const moveArea = (i: number, dir: number) => { const ids = d.areas.map((a: any) => a.id); const j = i + dir; if (j < 0 || j >= ids.length) return; [ids[i], ids[j]] = [ids[j], ids[i]]; run(toast, api('/staff/storage-areas/order', { method: 'PUT', body: { ids } })).then(reload); };
  const moveItem = (a: any, i: number, dir: number) => { const ids = a.items.map((x: any) => x.ingredientId); const j = i + dir; if (j < 0 || j >= ids.length) return; [ids[i], ids[j]] = [ids[j], ids[i]]; run(toast, api(`/staff/storage-areas/${a.id}/items`, { method: 'PUT', body: { ids } })).then(reload); };
  const savePlace = () => run(toast, api(`/staff/storage-spots/${place.ingredientId}`, { method: 'PUT', body: { areaId: place.areaId ? Number(place.areaId) : null, shelf: place.shelf } })).then((r) => { if (r) { setPlace(null); reload(); } });
  const rename = (a: any) => { const n = prompt('Area name', a.name); if (n && n.trim()) run(toast, api(`/staff/storage-areas/${a.id}`, { method: 'PUT', body: { name: n } })).then(reload); };
  const remove = (a: any) => confirm(`Remove ${a.name}? Its items go back to "not on the map".`) && run(toast, api(`/staff/storage-areas/${a.id}`, { method: 'DELETE' }), 'Removed').then(reload);
  return (
    <>
      <PageHead title="Storage map" sub="Where everything lives, in the order you walk past it. The stock count follows this order, area by area and shelf by shelf, so nobody walks back and forth.">
        <form className="row" onSubmit={(e) => { e.preventDefault(); if (name.trim()) addArea(); }}><input className="input" maxLength={40} placeholder="Walk-in, dry store, bar…" value={name} onChange={(e) => setName(e.target.value)} /><button className="btn primary" disabled={!name.trim()}><Icon name="plus" size={14} />Add area</button></form>
      </PageHead>
      {d.areas.length === 0 && <Empty title="No areas yet">Add the places you count, in the order you walk them: say the walk-in, then the freezer, the dry store, then the bar.</Empty>}
      <div className="grid-2">
        {d.areas.map((a: any, i: number) => (
          <section key={a.id} className="panel"><div className="panel-h"><h3>{i + 1}. {a.name}</h3><span className="grow" />
            <button className="btn sm ghost" disabled={i === 0} onClick={() => moveArea(i, -1)} aria-label="Earlier">↑</button><button className="btn sm ghost" disabled={i === d.areas.length - 1} onClick={() => moveArea(i, 1)} aria-label="Later">↓</button>
            <button className="btn sm ghost" onClick={() => rename(a)}>Rename</button><button className="btn sm ghost" onClick={() => remove(a)}>Remove</button></div>
            {a.items.length === 0 ? <div className="panel-b muted">Nothing here yet. Pick items from "Not on the map".</div> : (
              <table className="list"><tbody>{a.items.map((x: any, k: number) => (
                <tr key={x.ingredientId}><td>{x.name}</td><td className="dim">{x.shelf}</td><td className="num" style={{ whiteSpace: 'nowrap' }}>
                  <button className="btn sm ghost" disabled={k === 0} onClick={() => moveItem(a, k, -1)} aria-label="Earlier">↑</button><button className="btn sm ghost" disabled={k === a.items.length - 1} onClick={() => moveItem(a, k, 1)} aria-label="Later">↓</button>
                  <button className="btn sm ghost" onClick={() => setPlace({ ...x, areaId: String(a.id) })}>Move</button></td></tr>))}</tbody></table>)}
          </section>
        ))}
        {d.unplaced.length > 0 && (
          <section className="panel"><div className="panel-h"><h3>Not on the map</h3><span className="chip amber">{d.unplaced.length}</span></div>
            <table className="list"><tbody>{d.unplaced.map((x: any) => <tr key={x.ingredientId}><td>{x.name}</td><td className="num"><button className="btn sm" disabled={!d.areas.length} onClick={() => setPlace({ ...x, areaId: String(d.areas[0]?.id || ''), shelf: '' })}>Place</button></td></tr>)}</tbody></table>
          </section>
        )}
      </div>
      {place && (
        <Modal title={`Where is ${place.name}?`} onClose={() => setPlace(null)} width={400}>
          <div className="row"><F label="Area"><select className="input" value={place.areaId} onChange={(e) => setPlace({ ...place, areaId: e.target.value })}><option value="">Not on the map</option>{d.areas.map((a: any) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></F>
            <F label="Shelf or spot"><input className="input" maxLength={30} placeholder="Top shelf, left" value={place.shelf || ''} onChange={(e) => setPlace({ ...place, shelf: e.target.value })} /></F></div>
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setPlace(null)}>Cancel</button><button className="btn primary" onClick={savePlace}>Save</button></div>
        </Modal>
      )}
    </>
  );
}

/* ================= Local events ================= */
const EKINDS: [string, string][] = [['concert', 'Concert or show'], ['sports', 'Game or race'], ['festival', 'Festival or fair'], ['convention', 'Convention'], ['holiday', 'Holiday'], ['school', 'School event'], ['other', 'Other']];
const ekName = (k: string) => EKINDS.find((x) => x[0] === k)?.[1] || k;
const lift = (p: number | null) => (p === null || p === undefined ? '' : `${p > 0 ? '+' : ''}${p}%`);
export function LocalEvents() {
  const { settings } = useCC(); const cur = settings?.currency;
  const toast = useToast();
  const [d, reload] = useLive(['events'], () => api('/staff/local-events'), []);
  const [edit, setEdit] = useState<any>(null);
  if (!d) return null;
  const save = () => {
    const body = { name: edit.name, kind: edit.kind, day: edit.day, endDay: edit.endDay && edit.endDay !== edit.day ? edit.endDay : undefined, venue: edit.venue, size: edit.size, notes: edit.notes };
    run(toast, api(edit.id ? `/staff/local-events/${edit.id}` : '/staff/local-events', { method: edit.id ? 'PUT' : 'POST', body }), 'Saved').then((r) => { if (r) { setEdit(null); reload(); } });
  };
  const coming = d.list.filter((e: any) => !e.past); const past = d.list.filter((e: any) => e.past).reverse();
  const row = (e: any) => (
    <tr key={e.id}><td><b>{e.name}</b><div className="dim" style={{ fontSize: 12 }}>{ekName(e.kind)} · {e.size}{e.venue ? ` · ${e.venue}` : ''}{e.notes ? ` · ${e.notes}` : ''}</div></td>
      <td>{short(e.day)}{e.endDay !== e.day ? ` – ${short(e.endDay)}` : ''}</td>
      <td>{e.past ? (e.liftPct === null ? <span className="dim">no sales to compare</span> : <span className={`chip ${e.liftPct >= 10 ? 'teal' : e.liftPct <= -10 ? 'rose' : ''}`}>{lift(e.liftPct)} sales</span>)
        : e.expect ? <span className="chip blue" title={`From ${e.expect.basedOn} past ${ekName(e.kind).toLowerCase()} event${e.expect.basedOn === 1 ? '' : 's'}${e.expect.sameSize ? ' of the same size' : ''}`}>Expect {lift(e.expect.liftPct)}</span> : <span className="dim">no similar events yet</span>}
        {e.history.length > 0 && <div className="dim" style={{ fontSize: 12 }}>{e.history.map((h: any) => `${short(h.day)}: ${money(h.salesCents, cur)} vs ${money(h.usualSalesCents, cur)} usual`).join('; ')}</div>}</td>
      <td className="num"><button className="btn sm ghost" onClick={() => setEdit({ id: e.id, name: e.name, kind: e.kind, day: e.day, endDay: e.endDay, venue: e.venue, size: e.size, notes: e.notes })}>Edit</button></td></tr>
  );
  return (
    <>
      <PageHead title="Local events" sub="Concerts, games, festivals and conventions nearby. After each one you see how sales compared with the same weekday in the four weeks before, so next time you know how many people to schedule.">
        <button className="btn primary" onClick={() => setEdit({ name: '', kind: 'concert', day: today(), endDay: '', venue: '', size: 'medium', notes: '' })}><Icon name="plus" size={14} />Add an event</button>
      </PageHead>
      {d.list.length === 0 ? <Empty title="No events yet">Add what's on nearby. Past events teach the page what to expect from the next one of the same kind.</Empty> : (
        <>
          <section className="panel" style={{ marginBottom: 16 }}><div className="panel-h"><h3>Coming up</h3></div>{coming.length === 0 ? <div className="panel-b muted">Nothing coming up.</div> : <table className="list"><tbody>{coming.map(row)}</tbody></table>}</section>
          {past.length > 0 && <section className="panel"><div className="panel-h"><h3>How past events went</h3></div><table className="list"><tbody>{past.map(row)}</tbody></table></section>}
        </>
      )}
      {edit && (
        <Modal title={edit.id ? 'Edit event' : 'Add an event'} onClose={() => setEdit(null)} width={480}>
          <div className="row"><F label="Name"><input className="input" maxLength={80} placeholder="Home game, Taylor at the arena…" value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></F>
            <F label="Kind"><select className="input" value={edit.kind} onChange={(e) => setEdit({ ...edit, kind: e.target.value })}>{EKINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></F></div>
          <div className="row"><F label="Day"><input className="input" type="date" value={edit.day} onChange={(e) => setEdit({ ...edit, day: e.target.value })} /></F>
            <F label="Last day (if longer)"><input className="input" type="date" value={edit.endDay} min={edit.day} onChange={(e) => setEdit({ ...edit, endDay: e.target.value })} /></F>
            <F label="Size"><select className="input" value={edit.size} onChange={(e) => setEdit({ ...edit, size: e.target.value })}><option value="small">Small</option><option value="medium">Medium</option><option value="large">Large</option></select></F></div>
          <div className="row"><input className="input grow" maxLength={60} placeholder="Where (optional)" value={edit.venue} onChange={(e) => setEdit({ ...edit, venue: e.target.value })} />
            <input className="input grow" maxLength={300} placeholder="Notes (optional)" value={edit.notes} onChange={(e) => setEdit({ ...edit, notes: e.target.value })} /></div>
          <div className="row">{edit.id && <button className="btn ghost" onClick={() => run(toast, api(`/staff/local-events/${edit.id}`, { method: 'DELETE' }), 'Removed').then(() => { setEdit(null); reload(); })}>Remove</button>}<span className="grow" />
            <button className="btn" onClick={() => setEdit(null)}>Cancel</button><button className="btn primary" disabled={!edit.name.trim() || !edit.day} onClick={save}>Save</button></div>
        </Modal>
      )}
    </>
  );
}

/* ================= Voids and comps ================= */
export const REASONS: [string, string][] = [['mistake', 'Rung in by mistake'], ['changed_mind', 'Guest changed their mind'], ['quality', 'Food or drink not right'], ['long_wait', 'Took too long'],
  ['duplicate', 'Duplicate order'], ['test', 'Test or training'], ['vip', 'Regular or VIP'], ['birthday', 'Birthday or celebration'], ['staff_meal', 'Staff meal'], ['other', 'Something else']];
export const reasonName = (r: string) => (r === 'none' ? 'No reason given' : REASONS.find((x) => x[0] === r)?.[1] || r);
const ReasonPick = ({ v, set }: { v: any; set: (v: any) => void }) => (
  <>
    <div className="stack" style={{ gap: 4 }}>{REASONS.map(([k, l]) => <label key={k} className="row" style={{ gap: 8 }}><input type="radio" name="reason" checked={v.reason === k} onChange={() => set({ ...v, reason: k })} />{l}</label>)}</div>
    <input className="input" maxLength={200} placeholder={v.reason === 'other' ? 'Say why' : 'Note (optional)'} value={v.note} onChange={(e) => set({ ...v, note: e.target.value })} />
  </>
);
export function VoidModal({ order, onClose }: { order: any; onClose: () => void }) {
  const toast = useToast();
  const [v, setV] = useState<any>({ reason: '', note: '' });
  const go = () => run(toast, api(`/staff/orders/${order.id}/void`, { method: 'POST', body: v.reason ? v : {} }), `Order #${order.number} voided`).then((r) => r && onClose());
  return (
    <Modal title={`Void order #${order.number}?`} onClose={onClose} width={420}>
      <div className="muted">Why? The reason goes on the voids and comps report.</div>
      <ReasonPick v={v} set={setV} />
      <div className="row"><span className="grow" /><button className="btn" onClick={onClose}>Keep it</button><button className="btn danger" disabled={v.reason === 'other' && !v.note.trim()} onClick={go}>Void order</button></div>
    </Modal>
  );
}
export function CompModal({ order, currency, onClose }: { order: any; currency?: string; onClose: () => void }) {
  const toast = useToast();
  const [v, setV] = useState<any>({ reason: 'quality', note: '', mode: 'amount', amount: '', percent: '100' });
  const go = () => {
    const body: any = { reason: v.reason, note: v.note }; if (v.mode === 'amount') body.amountCents = cents(v.amount); else body.percent = Number(v.percent);
    run(toast, api(`/staff/orders/${order.id}/comp`, { method: 'POST', body })).then((r) => { if (r) { toast(`Comped ${money(r.compCents, currency)}. New total ${money(r.totalCents, currency)}`, 'ok'); onClose(); } });
  };
  return (
    <Modal title={`Comp on order #${order.number}`} onClose={onClose} width={420}>
      <div className="row"><select className="input" value={v.mode} onChange={(e) => setV({ ...v, mode: e.target.value })}><option value="amount">Amount</option><option value="percent">Percent</option></select>
        {v.mode === 'amount' ? <input className="input grow" inputMode="decimal" placeholder="5.00" value={v.amount} onChange={(e) => setV({ ...v, amount: e.target.value })} />
          : <input className="input grow" type="number" min={1} max={100} value={v.percent} onChange={(e) => setV({ ...v, percent: e.target.value })} />}</div>
      <ReasonPick v={v} set={setV} />
      <div className="row"><span className="grow" /><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={(v.mode === 'amount' ? !cents(v.amount) : !(Number(v.percent) >= 1)) || (v.reason === 'other' && !v.note.trim())} onClick={go}>Comp it</button></div>
    </Modal>
  );
}
export function VoidsComps() {
  const { settings, user } = useCC() as any; const cur = settings?.currency;
  const ro = user?.role === 'accountant'; // read-only (round 61)
  const [days, setDays] = useState(30);
  const [d] = useLive(['orders'], () => api(`/staff/voids-comps?days=${days}`), [days]);
  if (!d) return null;
  return (
    <>
      <PageHead title="Voids and comps" sub="Every void and comp with who did it, who approved it, and why. Look for the same person or the same reason coming up again and again.">
        <select className="input" value={days} onChange={(e) => setDays(Number(e.target.value))} style={{ width: 150 }}>{[7, 30, 90].map((n) => <option key={n} value={n}>Last {n} days</option>)}</select>
      </PageHead>
      <Stats items={[[`${d.voids.count} · ${money(d.voids.cents, cur)}`, 'voids'], [`${d.comps.count} · ${money(d.comps.cents, cur)}`, 'comps'], [d.noReason, 'voids with no reason']]} />
      {!d.required && d.noReason > 0 && <div className="dim" style={{ fontSize: 12.5, marginBottom: 12 }}>To make everyone pick a reason, turn on Settings, Payments, Void reasons.</div>}
      <div className="dim" style={{ fontSize: 12.5, marginBottom: 12 }}>Voids, refunds and comps for each person week by week, with who stands out{ro ? '.' : <>: <Link to="/watch-reports#weeks">Staff and guest watch</Link>.</>}</div>
      {d.recent.length === 0 ? <Empty title="No voids or comps">Nothing voided or comped in this period.</Empty> : (
        <>
          <div className="grid-2" style={{ marginBottom: 16 }}>
            <section className="panel"><div className="panel-h"><h3>By person</h3></div><table className="list"><thead><tr><th>Who</th><th className="num">Voids</th><th className="num">Comps</th></tr></thead><tbody>{d.byStaff.map((s: any) => (
              <tr key={s.userId || 0}><td>{s.name}</td><td className="num">{s.voids} <span className="dim">{money(s.voidCents, cur)}</span></td><td className="num">{s.comps} <span className="dim">{money(s.compCents, cur)}</span></td></tr>))}</tbody></table></section>
            <section className="panel"><div className="panel-h"><h3>By reason</h3></div><table className="list"><thead><tr><th>Why</th><th className="num">Voids</th><th className="num">Comps</th></tr></thead><tbody>{d.byReason.map((s: any) => (
              <tr key={s.reason}><td>{reasonName(s.reason)}</td><td className="num">{s.voids} <span className="dim">{money(s.voidCents, cur)}</span></td><td className="num">{s.comps} <span className="dim">{money(s.compCents, cur)}</span></td></tr>))}</tbody></table></section>
          </div>
          <section className="panel"><div className="panel-h"><h3>Each one</h3></div><table className="list"><tbody>{d.recent.map((x: any) => (
            <tr key={x.id}><td><span className={`chip ${x.kind === 'void' ? 'rose' : 'violet'}`}>{x.kind === 'void' ? 'Void' : 'Comp'}</span></td><td>#{x.number ?? x.orderId}</td><td className="num">{money(x.cents, cur)}</td>
              <td>{reasonName(x.reason)}{x.note && <span className="dim"> · {x.note}</span>}</td><td className="dim">{x.by ? x.by.split(' ')[0] : ''}{x.approvedBy ? `, approved by ${x.approvedBy.split(' ')[0]}` : ''}</td><td className="dim">{when(x.at)}</td></tr>))}</tbody></table></section>
        </>
      )}
    </>
  );
}

export function VoidReasonPanel({ f, setF }: { f?: any; setF?: any }) {
  return (
    <section className="panel"><div className="panel-h"><h3>Void reasons</h3></div><div className="panel-b stack">
      <label className="row" style={{ gap: 8 }}><input type="checkbox" checked={f.void_reason_required === '1'} onChange={(e) => setF({ ...f, void_reason_required: e.target.checked ? '1' : '0' })} />Every void needs a reason</label>
      <span className="dim" style={{ fontSize: 12.5 }}>Comps always need a reason. See them all on the Voids and comps page.</span>
    </div></section>
  );
}

/* ================= Close a month (round 62) ================= */
// Round 63: what is still open in the month, with links. Red ones should be finished before closing.
function CloseCheck({ month, owner, onClose }: { month: string; owner: boolean; onClose: (open: number) => void }) {
  const [c] = useLive(['books', 'orders', 'cash', 'bills', 'shifts'], () => api(`/staff/books/close-check?month=${month}`), [month]);
  if (!c) return null;
  return (
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-h"><h3>Before you close {c.label}</h3>{c.blocking > 0 ? <span className="chip rose">{c.blocking} to finish</span> : <span className="chip teal">Ready</span>}</div>
      <div className="panel-b stack">
        <div className="muted">{c.text}</div>
        {c.items.length > 0 && (
          <table className="list"><tbody>{c.items.map((x: any) => (
            <tr key={`${x.kind}:${x.id}`}><td style={{ width: 120 }}>{x.blocking ? <span className="chip rose">Finish first</span> : <span className="chip">Check</span>}</td>
              <td>{x.text}</td><td className="num"><Link className="btn sm ghost" to={x.link}>Open</Link></td></tr>))}</tbody></table>
        )}
        {owner && !c.closed && c.over && (
          <div className="row"><span className="grow" />
            {c.blocking > 0
              ? <button className="btn" onClick={() => onClose(c.blocking)}><Icon name="lock" size={14} />Close anyway</button>
              : <button className="btn primary" onClick={() => onClose(0)}><Icon name="lock" size={14} />Close {c.label}</button>}
          </div>
        )}
        {c.closed && <div><span className="chip green">Closed</span> {c.label} is closed.</div>}
      </div>
    </section>
  );
}

// Round 64: the accountant month pack. A closed month's reports (six spreadsheets) emailed to the accountant(s) in one
// click; owners can also have it go out by itself whenever they close a month. Accountants see what is in it.
function MonthPack({ month, owner, onClose }: { month: string; owner: boolean; onClose: () => void }) {
  const toast = useToast();
  const [p, reload] = useLive(['books', 'settings'], () => api(`/staff/books/month-pack?month=${month}`), [month]);
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  if (!p) return null;
  const send = () => {
    setBusy(true);
    run(toast, api('/staff/books/month-pack/send', { method: 'POST', body: to.trim() ? { month, to: to.trim() } : { month } }))
      .then((r) => { if (r) { toast(r.text, r.failed?.length ? 'err' : 'ok'); setTo(''); reload(); } }).finally(() => setBusy(false));
  };
  const setAuto = (on: boolean) => run(toast, api('/staff/settings', { method: 'PUT', body: { month_pack_auto: on ? '1' : '0' } }), on ? 'The pack will go out when you close a month' : 'Turned off').then(reload);
  const kb = (n: number) => (n < 1024 ? `${n} bytes` : `${Math.round(n / 1024)} KB`);
  return (
    <Modal title={`Books for ${p.label}`} onClose={onClose} width={560}>
      <div className="muted">{owner ? 'Your accountant gets these spreadsheets (CSV files) by email, one per report.' : 'These spreadsheets (CSV files) go to the accountant by email.'}</div>
      <table className="list"><tbody>{p.files.map((f: any) => (
        <tr key={f.key}><td><b>{f.label}</b><div className="dim">{f.filename}</div></td><td className="num dim">{f.rows === 1 ? '1 line' : `${f.rows} lines`}, {kb(f.sizeBytes)}</td></tr>))}</tbody></table>
      <div className="muted">
        Sales tax {money(p.totals.taxCents)} · Supplier bills {money(p.totals.billsCents)} · Deposits {money(p.totals.depositedCents)} · Invoice payments {money(p.totals.invoicePaymentsCents)} · Paid-outs {money(p.totals.paidOutsCents)}
      </div>
      {p.sent
        ? <div><span className="chip green">Sent</span> {when(p.sent.at)} to {p.sent.to.join(', ')}{p.sent.auto ? ' (when the month was closed)' : p.sent.by ? ` by ${p.sent.by}` : ''}{p.sent.times > 1 ? `, ${p.sent.times} times in all` : ''}</div>
        : <div><span className="chip">Not sent yet</span></div>}
      {p.lastError && <div className="dim">Last try did not go out: {p.lastError}</div>}
      {owner && (
        <>
          <div className="muted">{p.text}</div>
          {!p.emailEnabled && <div className="chip rose">Email is not set up yet.</div>}
          <F label="Send to someone else instead (optional)"><input className="input" type="email" maxLength={200} placeholder="name@example.com" value={to} onChange={(e) => setTo(e.target.value)} /></F>
          <label className="row"><input type="checkbox" checked={p.auto} onChange={(e) => setAuto(e.target.checked)} /> Send the pack by itself whenever I close a month</label>
          <div className="row"><span className="grow" /><button className="btn" onClick={onClose}>Close</button>
            <button className="btn primary" disabled={busy || !p.closed || !p.emailEnabled || (!to.trim() && !p.recipients.length)} onClick={send}>{p.sent ? 'Send again' : 'Send to the accountant'}</button></div>
        </>
      )}
    </Modal>
  );
}

// Owners close a finished month so nobody changes money already counted in it; managers and accountants see the list.
export function CloseMonths() {
  const { user } = useCC() as any;
  const owner = user?.role === 'owner';
  const toast = useToast();
  const [d, reload] = useLive(['books'], () => api('/staff/books/closed'), []);
  const [pick, setPick] = useState('');
  const [reopen, setReopen] = useState<any>(null);
  const [pack, setPack] = useState('');
  const canPack = owner || user?.role === 'accountant';
  if (!d) return null;
  // round 63: the checklist shows what is still open; when something must be finished first, closing asks again
  const close = (month: string, label: string, open = 0) => {
    const ask = open
      ? `${open === 1 ? '1 thing is' : `${open} things are`} still open in ${label} (see the list). Close it anyway? Nobody can change its sales, bills, deposits, shifts or tips until you reopen it.`
      : `Close ${label}? Nobody can change its sales, bills, deposits, shifts or tips until you reopen it.`;
    if (!confirm(ask)) return;
    run(toast, api('/staff/books/close', { method: 'POST', body: open ? { month, force: true } : { month } }), `${label} is closed`).then((r) => { if (r) { setPick(''); reload(); if (r.pack) toast(r.pack.text, r.pack.sent ? 'ok' : 'err'); } });
  };
  const target = pick || (!d.lastMonthClosed ? d.lastMonth : '');
  const doReopen = () => run(toast, api('/staff/books/reopen', { method: 'POST', body: { month: reopen.month, reason: reopen.reason } }), `${reopen.label} is open again`)
    .then((r) => { if (r) { setReopen(null); reload(); } });
  const label = (m: string) => (m ? new Date(`${m}-15T12:00:00`).toLocaleDateString([], { month: 'long', year: 'numeric' }) : '');
  return (
    <>
      <PageHead title="Close a month" sub="When a month's books are done, close it. Nobody can then change its sales, voids, comps, tips, bills, deposits, paid-outs, shifts or time off. Refunds still work: they count on the day you give them." />
      {owner && (
        <section className="panel" style={{ marginBottom: 16 }}>
          {!d.lastMonthClosed
            ? <div className="row"><span className="grow"><b>{d.lastMonthLabel}</b> is over. Check the list below, then close it once your accountant has what they need.</span></div>
            : <div className="row"><span className="grow"><span className="chip green">Closed</span> {d.lastMonthLabel} is closed.</span></div>}
          <div className="row" style={{ marginTop: 12 }}><F label="Close an earlier month"><input className="input" type="month" max={d.lastMonth} value={pick} onChange={(e) => setPick(e.target.value)} /></F>
            {pick && <button className="btn ghost" onClick={() => setPick('')}>Back to {d.lastMonthLabel}</button>}</div>
        </section>
      )}
      {target && <CloseCheck month={target} owner={owner} onClose={(open) => close(target, label(target), open)} />}
      {d.months.length === 0 ? <Empty title="No closed months">{owner ? 'Close a month above when its books are done.' : 'The owner has not closed any month yet.'}</Empty> : (
        <section className="panel"><div className="panel-h"><h3>Closed months</h3></div>
          <table className="list"><thead><tr><th>Month</th><th>Closed by</th><th>When</th><th /></tr></thead><tbody>{d.months.map((m: any) => (
            <tr key={m.month}><td><span className="chip">Closed</span> <b>{m.label}</b></td><td>{m.closedBy || ''}</td><td className="dim">{when(m.closedAt)}</td>
              <td className="num">{canPack && <button className="btn sm ghost" onClick={() => setPack(m.month)}>{owner ? 'Send to the accountant' : 'Month pack'}</button>}
                {owner && <button className="btn sm ghost" onClick={() => setReopen({ month: m.month, label: m.label, reason: '' })}>Reopen</button>}</td></tr>))}</tbody></table>
        </section>
      )}
      {d.reopened.length > 0 && (
        <section className="panel" style={{ marginTop: 16 }}><div className="panel-h"><h3>Reopened</h3></div>
          <table className="list"><tbody>{d.reopened.map((m: any, i: number) => (
            <tr key={i}><td><b>{m.label}</b></td><td className="dim">{m.reopenedBy || ''}, {when(m.reopenedAt)}</td><td>{m.reason}</td></tr>))}</tbody></table>
        </section>
      )}
      {pack && <MonthPack month={pack} owner={owner} onClose={() => setPack('')} />}
      {reopen && (
        <Modal title={`Reopen ${reopen.label}`} onClose={() => setReopen(null)} width={440}>
          <div className="muted">Changes to {reopen.label} will be allowed again until you close it. Your accountant may need to know.</div>
          <F label="Why are you reopening it?"><input className="input" maxLength={200} placeholder="A supplier bill was entered twice" value={reopen.reason} onChange={(e) => setReopen({ ...reopen, reason: e.target.value })} /></F>
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setReopen(null)}>Cancel</button><button className="btn primary" disabled={!reopen.reason.trim()} onClick={doReopen}>Reopen</button></div>
        </Modal>
      )}
    </>
  );
}
