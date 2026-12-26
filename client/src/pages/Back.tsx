import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, money } from '../lib';
import { Icon, Modal, useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';
import { DeliveryCheck } from './Upkeep';
import { PaymentCosts } from './Field';
import { MenuEngineering } from './House';
import { PriceWatch } from './Plus';
import { PriceCreep } from './PriceCreep';
import { SupplierScorecard } from './SupplierScorecard';
import { Nutrition } from './Owner';
import { PriceCompare } from './Smart';
import { Transfers } from './Desk';
import { PayrollFiles } from './Crew';
import { PayAdjustments } from './CrewPath';

const dayLabel = (d) => new Date(`${d}T12:00:00`).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
const num = (v) => Number(String(v).replace(/[^\d.-]/g, '')) || 0;
const r2 = (n) => Math.round(n * 100) / 100;

/* ================= Insights ================= */
export function Insights() {
  const { settings, user } = useCC();
  const cur = settings.currency;
  const toast = useToast();
  const [d] = useLive(['orders'], () => api('/staff/insights'));
  if (!d) return null;
  const t = d.today;
  const max = Math.max(1, ...d.history.map((x) => x.salesCents), t.salesCents);
  const send = async () => { try { const r = await api('/staff/insights/send', { method: 'POST' }); toast(r.sent ? 'Sent to your phone' : `Not sent: turn on alerts on your phone first. "${r.text}"`, r.sent ? 'ok' : 'err'); } catch (e) { toast(e.message, 'err'); } };
  return (
    <>
      <PageHead title="Insights" sub={`${d.settings.summary ? `Owners get a summary on their phone at ${new Date(2000, 0, 1, d.settings.hour).toLocaleTimeString([], { hour: 'numeric' })}.` : 'The daily summary is off.'} ${d.settings.alerts ? 'Managers are alerted about unusual voids, refunds, discounts and slow tickets.' : ''}`}>
        {user.role === 'owner' && <button className="btn" onClick={send}><Icon name="bell" size={16} />Send today so far to my phone</button>}
      </PageHead>
      <div className="kpis">
        <div className="kpi"><div className="v">{money(t.salesCents, cur)}</div><div className="l">Sales today{t.changePct !== null ? `, ${t.changePct >= 0 ? '+' : ''}${t.changePct}% vs last ${new Date(`${t.day}T12:00:00`).toLocaleDateString([], { weekday: 'long' })}` : ''}</div></div>
        <div className="kpi"><div className="v">{t.orders}</div><div className="l">Orders, {money(t.avgCents, cur)} average</div></div>
        <div className="kpi"><div className="v" style={{ color: t.laborPct > 35 ? 'var(--dirty)' : undefined }}>{t.laborPct === null ? 'No sales' : `${t.laborPct}%`}</div><div className="l">Labor ({t.laborHours} hours)</div></div>
        <div className="kpi"><div className="v">{t.rating ? `${t.rating}★` : 'None'}</div><div className="l">Guest rating today ({t.ratings})</div></div>
      </div>
      <div className="grid-2" style={{ marginTop: 18 }}>
        <section className="panel"><div className="panel-h"><h3>Last 14 days</h3></div>
          <table className="list"><thead><tr><th>Day</th><th>Sales</th><th /><th>vs week before</th><th>Labor</th><th>Voids</th><th>Rating</th></tr></thead>
            <tbody>{[t, ...d.history].map((x) => (
              <tr key={x.day}><td>{x.day === t.day ? 'Today' : dayLabel(x.day)}</td><td className="num">{money(x.salesCents, cur)}</td>
                <td style={{ width: '24%' }}><div className="bar"><i style={{ width: `${(x.salesCents / max) * 100}%` }} /></div></td>
                <td className="num" style={{ color: x.changePct < -10 ? 'var(--dirty)' : x.changePct > 10 ? 'var(--seated)' : undefined }}>{x.changePct === null ? '' : `${x.changePct >= 0 ? '+' : ''}${x.changePct}%`}</td>
                <td className="num muted">{x.laborPct === null || !x.laborCents ? '' : `${x.laborPct}%`}</td><td className="num muted">{x.voids || ''}</td><td className="num muted">{x.rating ? `${x.rating}★` : ''}</td></tr>
            ))}</tbody></table>
        </section>
        <div className="stack">
          <section className="panel"><div className="panel-h"><h3>Today in short</h3></div><div className="panel-b stack" style={{ gap: 8, fontSize: 14.5 }}>
            <div>Best sellers: {t.top.length ? t.top.map((x) => `${x.name} (${x.qty})`).join(', ') : 'none yet'}</div>
            <div>Guests in line: {t.guests} parties, {t.covers} people</div>
            <div>Kitchen time: {t.kitchenMinutes ? `${t.kitchenMinutes} minutes per ticket` : 'no tickets yet'}</div>
            <div>Tips: {money(t.tipsCents, cur)}</div>
            <div>Voids: {t.voids} ({money(t.voidCents, cur)}), refunds: {t.refunds} ({money(t.refundCents, cur)})</div>
          </div></section>
          <section className="panel"><div className="panel-h"><h3>Alerts</h3></div>
            {d.alerts.length ? <table className="list"><tbody>{d.alerts.map((a) => <tr key={a.id}><td className="muted" style={{ whiteSpace: 'nowrap' }}>{new Date(`${a.at.replace(' ', 'T')}Z`).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</td><td><b>{a.title.split(': ').slice(1).join(': ') || a.title}</b><div className="dim" style={{ fontSize: 13 }}>{a.body}</div></td></tr>)}</tbody></table>
              : <div className="panel-b muted">Nothing unusual. You'll be alerted when someone voids a lot, refunds run high, discounts climb or the kitchen falls behind.</div>}
          </section>
        </div>
      </div>
      <PaymentCosts />
    </>
  );
}

/* ================= Purchasing: ingredients, recipes, suppliers, orders ================= */
function IngredientModal({ ing, suppliers, currency, onClose }: { ing?: any; suppliers?: any; currency?: any; onClose?: any; }) {
  const toast = useToast();
  const [f, setF] = useState(ing ? { name: ing.name, unit: ing.unit, cost: (ing.cost_cents / 100).toFixed(2), low: String(ing.low_raw ?? ing.lowMark ?? 0), par: ing.par ?? '', supplierId: ing.supplier_id || '', track: ing.stock !== null, code: ing.supplier_code || '' } : { name: '', unit: 'each', cost: '', low: '0', par: '', supplierId: '', track: true, code: '' });
  const save = async () => {
    const body = { name: f.name, unit: f.unit, costCents: r2(num(f.cost) * 100), low: num(f.low), par: f.par === '' ? null : num(f.par), supplierId: f.supplierId ? Number(f.supplierId) : null, track: f.track, supplierCode: f.code || '' };
    try { await api(ing ? `/staff/ingredients/${ing.id}` : '/staff/ingredients', { method: ing ? 'PUT' : 'POST', body }); onClose(); } catch (e) { toast(e.message, 'err'); }
  };
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  return (
    <Modal title={ing ? `Edit ${ing.name}` : 'Add an ingredient'} onClose={onClose} width={520}>
      <div className="row"><label className="field grow"><span>Name</span><input className="input" value={f.name} onChange={set('name')} maxLength={60} placeholder="Beef patty" /></label>
        <label className="field" style={{ width: 120 }}><span>Counted in</span><input className="input" value={f.unit} onChange={set('unit')} maxLength={12} placeholder="each, lb, oz" /></label></div>
      <div className="row"><label className="field grow"><span>Cost per {f.unit || 'unit'} ({currency})</span><input className="input" inputMode="decimal" value={f.cost} onChange={set('cost')} /></label>
        <label className="field grow"><span>Supplier</span><select className="input" value={f.supplierId} onChange={set('supplierId')}><option value="">None</option>{suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label></div>
      {f.supplierId && <label className="field"><span>Supplier's item code (optional)</span><input className="input" value={f.code} onChange={set('code')} maxLength={40} placeholder="Goes on the order spreadsheet" /></label>}
      <label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={f.track} onChange={(e) => setF({ ...f, track: e.target.checked })} />Track how much is on hand</label>
      {f.track && <div className="row"><label className="field grow"><span>Warn me at</span><input className="input" inputMode="decimal" value={f.low} onChange={set('low')} /></label>
        <label className="field grow"><span>Order up to (optional)</span><input className="input" inputMode="decimal" value={f.par} onChange={set('par')} /></label></div>}
      <button className="btn primary lg block" disabled={!f.name || !f.unit} onClick={save}>{ing ? 'Save' : 'Add ingredient'}</button>
    </Modal>
  );
}
function RecipeModal({ item, ingredients, currency, onClose }: { item?: any; ingredients?: any; currency?: any; onClose?: any; }) {
  const toast = useToast();
  const [lines, setLines] = useState(item.lines.map((l) => ({ ingredientId: l.ingredientId, qty: String(l.qty) })));
  const byId = Object.fromEntries(ingredients.map((g) => [g.id, g]));
  const cost = lines.reduce((a, l) => a + (byId[l.ingredientId]?.cost_cents || 0) * num(l.qty), 0);
  const pct = item.priceCents ? Math.round((cost / item.priceCents) * 1000) / 10 : 0;
  const save = async () => { try { await api(`/staff/recipes/${item.id}`, { method: 'PUT', body: { lines: lines.filter((l) => l.ingredientId && num(l.qty) > 0).map((l) => ({ ingredientId: Number(l.ingredientId), qty: num(l.qty) })) } }); toast(`${item.name} recipe saved`, 'ok'); onClose(); } catch (e) { toast(e.message, 'err'); } };
  return (
    <Modal title={`What goes into ${item.name}`} onClose={onClose} width={560}>
      {lines.map((l, i) => (
        <div key={i} className="row">
          <select className="input grow" value={l.ingredientId} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, ingredientId: Number(e.target.value) } : x)))} aria-label="Ingredient"><option value="">Pick an ingredient</option>{ingredients.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}</select>
          <input className="input" style={{ width: 90 }} inputMode="decimal" value={l.qty} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, qty: e.target.value } : x)))} aria-label="Amount" />
          <span className="muted" style={{ width: 50 }}>{byId[l.ingredientId]?.unit || ''}</span>
          <button className="btn ghost sm" onClick={() => setLines(lines.filter((_, j) => j !== i))} aria-label="Remove"><Icon name="x" size={15} /></button>
        </div>
      ))}
      <button className="btn sm" onClick={() => setLines([...lines, { ingredientId: '', qty: '1' }])}>Add an ingredient</button>
      <div className="totals"><div><span>Cost to make</span><span>{money(Math.round(cost), currency)}</span></div><div><span>Menu price</span><span>{money(item.priceCents, currency)}</span></div><div className="grand"><span>Food cost</span><span style={{ color: pct > 35 ? 'var(--dirty)' : undefined }}>{pct}%</span></div></div>
      <button className="btn primary lg block" onClick={save}>Save recipe</button>
    </Modal>
  );
}
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const niceDay = (d) => new Date(`${d}T12:00:00`).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
function SupplierModal({ sup, onClose }: { sup?: any; onClose?: any; }) {
  const toast = useToast();
  const [f, setF] = useState(sup ? { ...sup, days: sup.deliveryDays || [], lead: String(sup.leadDays ?? 1), csv: sup.attachCsv !== false } : { name: '', email: '', phone: '', notes: '', days: [], lead: '1', csv: true });
  const save = async () => { try { await api(sup ? `/staff/suppliers/${sup.id}` : '/staff/suppliers', { method: sup ? 'PUT' : 'POST', body: { name: f.name, email: f.email || '', phone: f.phone || undefined, notes: f.notes || undefined, deliveryDays: f.days, leadDays: Number(f.lead) || 0, attachCsv: f.csv } }); onClose(); } catch (e) { toast(e.message, 'err'); } };
  const toggleDay = (i) => setF({ ...f, days: f.days.includes(i) ? f.days.filter((x) => x !== i) : [...f.days, i].sort() });
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  return (
    <Modal title={sup ? `Edit ${sup.name}` : 'Add a supplier'} onClose={onClose} width={480}>
      <label className="field"><span>Name</span><input className="input" value={f.name} onChange={set('name')} maxLength={60} /></label>
      <div className="row"><label className="field grow"><span>Email for orders</span><input className="input" type="email" value={f.email || ''} onChange={set('email')} /></label><label className="field grow"><span>Phone</span><input className="input" value={f.phone || ''} onChange={set('phone')} /></label></div>
      <label className="field"><span>Notes</span><input className="input" value={f.notes || ''} onChange={set('notes')} maxLength={200} placeholder="Order by 2 PM" /></label>
      <div className="field"><span>Delivery days</span><div className="row wrap" style={{ gap: 6 }}>{WEEKDAYS.map((d, i) => <button key={d} type="button" className={`chip${f.days.includes(i) ? ' teal' : ''}`} aria-pressed={f.days.includes(i)} onClick={() => toggleDay(i)}>{d}</button>)}</div></div>
      <label className="field"><span>Days from ordering to the earliest delivery</span><select className="input" value={f.lead} onChange={set('lead')}>{Array.from({ length: 15 }, (_, i) => <option key={i} value={i}>{i === 0 ? 'Same day' : i === 1 ? '1 day' : `${i} days`}</option>)}</select></label>
      <span className="dim" style={{ fontSize: 12.5 }}>{f.days.length ? 'An order without an expected date gets the first delivery day that is far enough away.' : 'Pick the days they deliver and new orders get an expected date on their own.'}</span>
      <label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={f.csv} onChange={(e) => setF({ ...f, csv: e.target.checked })} />Attach the order as a spreadsheet when it is emailed</label>
      <button className="btn primary lg block" disabled={!f.name} onClick={save}>Save supplier</button>
    </Modal>
  );
}
function NewPoModal({ data, po, currency, onClose }: { data?: any; po?: any; currency?: any; onClose?: any; }) {
  const toast = useToast();
  const [supplierId, setSupplierId] = useState(po?.supplierId || data.suppliers[0]?.id || '');
  const [lines, setLines] = useState(po?.lines || [{ ingredientId: '', qty: '1' }]);
  const [notes, setNotes] = useState('');
  const [expectedOn, setExpectedOn] = useState('');
  const byId = Object.fromEntries(data.ingredients.map((g) => [g.id, g]));
  const nextDelivery = data.suppliers.find((s) => String(s.id) === String(supplierId))?.nextDelivery;
  const total = lines.reduce((a, l) => a + (byId[l.ingredientId]?.cost_cents || 0) * num(l.qty), 0);
  const save = async () => { try { const r = await api('/staff/purchase-orders', { method: 'POST', body: { supplierId: Number(supplierId), notes: notes || undefined, expectedOn: expectedOn || null, lines: lines.filter((l) => l.ingredientId && num(l.qty) > 0).map((l) => ({ ingredientId: Number(l.ingredientId), qty: num(l.qty) })) } }); toast(r.unusual?.length ? `Saved as a draft. Check it before sending: ${r.unusual.map((u) => u.text).join(' ')}` : 'Order saved as a draft', 'ok'); onClose(); } catch (e) { toast(e.message, 'err'); } };
  return (
    <Modal title="New supplier order" onClose={onClose} width={560}>
      <label className="field"><span>Supplier</span><select className="input" value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>{data.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
      {lines.map((l, i) => (
        <div key={i} className="row">
          <select className="input grow" value={l.ingredientId} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, ingredientId: Number(e.target.value) } : x)))} aria-label="Ingredient"><option value="">Pick an ingredient</option>{data.ingredients.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}</select>
          <input className="input" style={{ width: 90 }} inputMode="decimal" value={l.qty} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, qty: e.target.value } : x)))} aria-label="Quantity" />
          <span className="muted" style={{ width: 50 }}>{byId[l.ingredientId]?.unit || ''}</span>
          <button className="btn ghost sm" onClick={() => setLines(lines.filter((_, j) => j !== i))} aria-label="Remove"><Icon name="x" size={15} /></button>
        </div>
      ))}
      <button className="btn sm" onClick={() => setLines([...lines, { ingredientId: '', qty: '1' }])}>Add a line</button>
      <label className="field"><span>Notes for the supplier</span><input className="input" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={300} /></label>
      <label className="field"><span>Expected delivery (optional)</span><input className="input" type="date" value={expectedOn} onChange={(e) => setExpectedOn(e.target.value)} /></label>
      {!expectedOn && nextDelivery && <span className="dim" style={{ fontSize: 12.5 }}>Left empty, it is expected on their next delivery day: {niceDay(nextDelivery)}.</span>}
      <div className="totals"><div className="grand"><span>Estimated cost</span><span>{money(Math.round(total), currency)}</span></div></div>
      <button className="btn primary lg block" disabled={!supplierId} onClick={save}>Save order</button>
    </Modal>
  );
}
// The day a supplier order should arrive. Past it and not received, the order shows Late.
function ExpectedModal({ po, onClose }: { po?: any; onClose?: any; }) {
  const toast = useToast();
  const [day, setDay] = useState(po.expectedOn || '');
  const save = async (v: string | null) => { try { await api(`/staff/purchase-orders/${po.id}/expected`, { method: 'PUT', body: { expectedOn: v } }); toast(v ? 'Expected date saved' : 'Expected date removed', 'ok'); onClose(); } catch (e) { toast(e.message, 'err'); } };
  return (
    <Modal title={`When should order ${po.id} arrive?`} onClose={onClose} width={420}>
      <p className="muted" style={{ margin: 0, fontSize: 14 }}>If it is not received by then, it shows as late, you get one alert, and the supplier scorecard counts it.</p>
      <label className="field"><span>Expected delivery</span><input className="input" type="date" value={day} onChange={(e) => setDay(e.target.value)} /></label>
      <div className="row"><button className="btn primary lg grow" disabled={!day} onClick={() => save(day)}>Save date</button>{po.expectedOn && <button className="btn ghost" onClick={() => save(null)}>No date</button>}</div>
    </Modal>
  );
}
const poDay = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
function ReceiveModal({ po, currency, onClose }: { po?: any; currency?: any; onClose?: any; }) {
  const toast = useToast();
  const [lines, setLines] = useState(po.lines.map((l) => ({ lineId: l.id, name: l.name, unit: l.unit, qty: String(l.qty), cost: (l.cost_cents / 100).toFixed(2) })));
  const save = async () => { try { const r = await api(`/staff/purchase-orders/${po.id}/receive`, { method: 'POST', body: { lines: lines.map((l) => ({ lineId: l.lineId, qty: num(l.qty), costCents: r2(num(l.cost) * 100) })) } });
    // a line charged above a price the supplier agreed to (Supplier contracts) is flagged
    if (r.overContractText) toast(`Delivery received. ${r.overContractText}`, 'err'); else toast('Delivery received. Stock updated.', 'ok'); onClose(); } catch (e) { toast(e.message, 'err'); } };
  return (
    <Modal title={`Receive order ${po.id} from ${po.supplier?.name}`} onClose={onClose} width={560}>
      <p className="muted" style={{ margin: 0, fontSize: 14 }}>Enter what actually arrived and what it cost per unit. Stock and costs update for food cost.</p>
      {lines.map((l, i) => (
        <div key={l.lineId} className="row"><span className="grow">{l.name}</span>
          <input className="input" style={{ width: 80 }} inputMode="decimal" value={l.qty} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, qty: e.target.value } : x)))} aria-label={`${l.name} received`} /><span className="muted" style={{ width: 40 }}>{l.unit}</span>
          <input className="input" style={{ width: 90 }} inputMode="decimal" value={l.cost} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, cost: e.target.value } : x)))} aria-label={`${l.name} cost per unit`} /><span className="muted">each</span></div>
      ))}
      <p className="dim" style={{ margin: 0, fontSize: 12.5 }}>Something short, damaged or wrong? After you mark it received, tap Problems on the order to log it with a photo.</p>
      <button className="btn primary lg block" onClick={save}>Mark received</button>
    </Modal>
  );
}
// Round 62: the supplier's answer from the link in the order email ("Confirmed by supplier Mar 3, delivering Mar 6").
// Round 63: one reminder goes out by itself 2 days after the email ("Reminder sent Mar 3"); managers can send one now.
function SupplierConfirmLine({ po, emailOn, onDone }: { po: any; emailOn?: boolean; onDone?: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const sc = po.supplierConfirm;
  if (!sc || po.status === 'cancelled') return null;
  const copy = () => { navigator.clipboard?.writeText(`${window.location.origin}${sc.path}`).then(() => toast('Link copied. Send it to your supplier.', 'ok')).catch(() => toast('Could not copy the link', 'err')); };
  const remind = async () => {
    setBusy(true);
    try { await api(`/staff/purchase-orders/${po.id}/confirm-reminder`, { method: 'POST', body: {} }); toast(`Reminder sent to ${po.supplier?.name || 'the supplier'}`, 'ok'); onDone?.(); } catch (e: any) { toast(e.message, 'err'); }
    setBusy(false);
  };
  const canSend = !sc.confirmed && sc.emailedOn && sc.canRemind && emailOn && po.supplier?.email;
  return (
    <div style={{ fontSize: 12.5, marginTop: 4 }}>
      {sc.confirmed ? <span className="chip teal" title={sc.note ? `Their note: ${sc.note}` : undefined}>{sc.text}</span>
        : <span className="dim">{sc.text}{po.status === 'sent' && <> · <button className="btn sm ghost" onClick={copy}>Copy their link</button></>}</span>}
      {sc.confirmed && sc.note && <div className="dim">"{sc.note}"</div>}
      {!sc.confirmed && sc.reminderText && <div className="dim">{sc.reminderText}</div>}
      {canSend && <div><button className="btn sm ghost" disabled={busy} onClick={remind}>{sc.reminderText ? 'Remind them again' : 'Send a reminder'}</button></div>}
    </div>
  );
}
// Round 63: the follow-ups on an open credit request ("Follow-up 2 sent Mar 10"), and a button to send one now.
function CreditRequestLine({ po, emailOn, onDone }: { po: any; emailOn?: boolean; onDone?: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const cr = po.creditRequest;
  if (!cr) return null;
  const follow = async () => {
    setBusy(true);
    try { await api(`/staff/purchase-orders/${po.id}/credit-request/followup`, { method: 'POST', body: {} }); toast(`Follow-up sent to ${po.supplier?.name || 'the supplier'}`, 'ok'); onDone?.(); } catch (e: any) { toast(e.message, 'err'); }
    setBusy(false);
  };
  return (
    <div style={{ fontSize: 12.5, marginTop: 4 }}>
      <span className={`chip ${cr.status === 'credited' ? 'teal' : cr.status === 'declined' ? '' : 'amber'}`}>{cr.text}</span>
      {cr.followupText && <div className="dim">{cr.followupText}</div>}
      {cr.status === 'open' && cr.nextFollowupOn && <div className="dim">Next follow-up {poDay(cr.nextFollowupOn)}</div>}
      {cr.canFollowUp && emailOn && po.supplier?.email && <div><button className="btn sm ghost" disabled={busy} onClick={follow}>Follow up now</button></div>}
    </div>
  );
}
// Round 63: the two automatic emails to suppliers, on or off.
function SupplierChaseSettings() {
  const { settings, reloadSettings } = useCC() as any;
  const toast = useToast();
  const set = async (key: string, on: boolean) => {
    try { await api('/staff/settings', { method: 'PUT', body: { [key]: on ? '1' : '0' } }); toast(on ? 'Turned on' : 'Turned off', 'ok'); reloadSettings?.(); } catch (e: any) { toast(e.message, 'err'); }
  };
  const box = (key: string, label: string) => (
    <label className="row" style={{ gap: 6, fontSize: 13.5 }}><input type="checkbox" checked={settings[key] !== '0'} onChange={(e) => set(key, e.target.checked)} />{label}</label>
  );
  return (
    <div className="panel-b" style={{ display: 'grid', gap: 4 }}>
      {box('supplier_confirm_reminder', 'Remind a supplier once when an emailed order is not confirmed after 2 days')}
      {box('supplier_credit_followup', 'Email a supplier again every 7 days while a credit you asked for is open (up to 3 times)')}
    </div>
  );
}
// Round 62: ask the supplier for a credit when a delivery came short.
function CreditAskModal({ po, currency, onClose }: { po: any; currency?: any; onClose: any }) {
  const toast = useToast();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const short = po.lines.filter((l: any) => (l.received_qty ?? l.qty) < l.qty).map((l: any) => ({ name: l.name, unit: l.unit, missing: r2(l.qty - (l.received_qty ?? l.qty)), cents: Math.round(r2(l.qty - (l.received_qty ?? l.qty)) * l.cost_cents) }));
  const total = short.reduce((a: number, l: any) => a + l.cents, 0);
  const ask = async () => {
    setBusy(true);
    try { await api(`/staff/purchase-orders/${po.id}/credit-request`, { method: 'POST', body: { note } }); toast(`Credit asked for. ${po.supplier?.name} got an email.`, 'ok'); onClose(); } catch (e: any) { toast(e.message, 'err'); }
    setBusy(false);
  };
  return (
    <Modal title={`Ask ${po.supplier?.name || 'the supplier'} for a credit`} onClose={onClose} width={480}>
      <p className="muted" style={{ margin: 0, fontSize: 14 }}>We email the supplier what was missing from order {po.id}, with prices and the total.</p>
      <table className="list"><tbody>{short.map((l: any, i: number) => <tr key={i}><td>{l.name}</td><td className="num">{l.missing} {l.unit} missing</td><td className="num">{money(l.cents, currency)}</td></tr>)}
        <tr><td><b>Total</b></td><td /><td className="num"><b>{money(total, currency)}</b></td></tr></tbody></table>
      <label className="field"><span>Note for the supplier (optional)</span><textarea className="input" rows={2} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} /></label>
      <button className="btn primary lg block" disabled={busy} onClick={ask}>Email the credit request</button>
    </Modal>
  );
}
function CreditSettleModal({ po, currency, onClose }: { po: any; currency?: any; onClose: any }) {
  const toast = useToast();
  const cr = po.creditRequest;
  const [amount, setAmount] = useState((cr.totalCents / 100).toFixed(2));
  const [note, setNote] = useState('');
  const settle = async (status: 'credited' | 'declined') => {
    try {
      await api(`/staff/purchase-orders/${po.id}/credit-request`, { method: 'PUT', body: { status, note, ...(status === 'credited' ? { amountCents: Math.round(num(amount) * 100) } : {}) } });
      toast(status === 'credited' ? 'Saved. The credit is in Supplier credits, ready to take off their next bill.' : 'Saved as declined', 'ok'); onClose();
    } catch (e: any) { toast(e.message, 'err'); }
  };
  return (
    <Modal title={`Credit for order ${po.id}`} onClose={onClose} width={420}>
      <p className="muted" style={{ margin: 0, fontSize: 14 }}>You asked for {money(cr.totalCents, currency)}. When the supplier agrees, enter what they credited. It goes into Supplier credits on the Supplier bills page, where you can take it off their next bill.</p>
      <label className="field"><span>Amount credited</span><input className="input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
      <label className="field"><span>Note (optional)</span><input className="input" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} /></label>
      <div className="row"><button className="btn primary lg grow" disabled={!(num(amount) > 0)} onClick={() => settle('credited')}>Mark credited</button><button className="btn ghost" onClick={() => settle('declined')}>They said no</button></div>
    </Modal>
  );
}
export function Purchasing() {
  const { settings } = useCC();
  const cur = settings.currency;
  const toast = useToast();
  const [tab, setTab] = useState(() => new URLSearchParams(window.location.search).get('tab') || 'stock');
  const [d, reload] = useLive(['menu'], () => api('/staff/ingredients'));
  const [pos, reloadPos] = useLive(['menu', 'purchasing'], () => api('/staff/purchase-orders'));
  const [modal, setModal] = useState(null);
  const [qty, setQty] = useState<any>({});
  if (!d || !pos) return null;
  const close = () => { setModal(null); reload(); reloadPos(); };
  const count = async (g, mode) => { try { await api(`/staff/ingredients/${g.id}/count`, { method: 'POST', body: { qty: num(qty[g.id]), mode } }); setQty({ ...qty, [g.id]: '' }); reload(); } catch (e) { toast(e.message, 'err'); } };
  const send = async (po, sure = false) => { if (!sure && po.unusual?.length) { setModal({ kind: 'odd', po }); return; } setModal(null); try { const r = await api(`/staff/purchase-orders/${po.id}/send`, { method: 'POST', body: { email: true } }); toast(r.emailed ? `Emailed to ${po.supplier.name}` : 'Marked as sent. Call or text it to your supplier.', 'ok'); reloadPos(); } catch (e) { toast(e.message, 'err'); } };
  const low = d.ingredients.filter((g) => g.low);
  const fromSuggested = (supplierId) => ({ supplierId, lines: pos.suggested.filter((s) => !supplierId || s.supplierId === supplierId).map((s) => ({ ingredientId: s.ingredientId, qty: String(s.qty) })) });
  return (
    <>
      <PageHead title="Purchasing" sub={`Food cost over the last 30 days: ${d.foodCostPct === null ? 'add recipes to see it' : `${d.foodCostPct}% (your target is ${d.target}%)`}. ${low.length} ingredient${low.length === 1 ? '' : 's'} running low.`}>
        <div className="seg">{[['stock', 'Ingredients'], ['recipes', 'Recipes and food cost'], ['orders', 'Supplier orders'], ['eng', 'Menu engineering'], ['watch', 'Price watch'], ['nutrition', 'Calories'], ['compare', 'Compare suppliers'], ['transfers', 'Transfers']].map(([k, l]) => <button key={k} aria-pressed={tab === k} onClick={() => setTab(k)}>{l}</button>)}</div>
      </PageHead>
      {tab === 'stock' && (
        <section className="panel"><div className="panel-h"><h3 className="grow">Ingredients</h3><button className="btn sm" onClick={() => setModal({ kind: 'sup' })}>Add supplier</button><button className="btn sm primary" onClick={() => setModal({ kind: 'ing' })}>Add ingredient</button></div>
          {d.ingredients.length === 0 ? <div className="panel-b muted">Add what you buy, like patties, buns, milk or shampoo. Then set what goes into each menu item, and stock goes down with every sale.</div> : (
            <table className="list"><thead><tr><th>Ingredient</th><th>On hand</th><th>Cost</th><th>Used, 7 days</th><th>Lasts about</th><th>Supplier</th><th>Count, add or waste</th><th /></tr></thead>
              <tbody>{d.ingredients.map((g) => (
                <tr key={g.id}><td><b>{g.name}</b></td>
                  <td>{g.stock === null ? <span className="dim">Not tracked</span> : <span className={`chip ${g.low ? 'rose' : 'teal'}`}>{g.stock} {g.unit}</span>}
                    {g.heldFor?.map((x: any) => <div key={x.holdId} className="dim" style={{ fontSize: 12 }} title="Set aside for a catering event. It is not counted as available until the event is over or the hold is released.">Held for {x.name}: {x.qty} {g.unit} ({x.eventDate})</div>)}
                    {g.held > 0 && g.available !== null && <div className="dim" style={{ fontSize: 12 }}>{g.available} {g.unit} free to use</div>}</td>
                  <td className="num muted">{money(Math.round(g.cost_cents), cur)} / {g.unit}</td><td className="num">{g.used7}</td>
                  <td className="muted">{g.daysLeft === null ? '' : `${g.daysLeft} day${g.daysLeft === 1 ? '' : 's'}`}</td><td className="muted">{g.supplier || ''}</td>
                  <td>{g.stock !== null && <div className="row" style={{ gap: 4 }}><input className="input" style={{ width: 70, height: 32 }} inputMode="decimal" value={qty[g.id] || ''} onChange={(e) => setQty({ ...qty, [g.id]: e.target.value })} placeholder="Qty" aria-label={`Quantity of ${g.name}`} />
                    <button className="btn sm" disabled={!qty[g.id]} onClick={() => count(g, 'set')}>Count</button><button className="btn sm ghost" disabled={!qty[g.id]} onClick={() => count(g, 'add')}>Add</button><button className="btn sm ghost" disabled={!qty[g.id]} onClick={() => count(g, 'waste')}>Waste</button></div>}</td>
                  <td style={{ textAlign: 'right' }}><button className="btn sm ghost" onClick={() => setModal({ kind: 'ing', ing: g })}>Edit</button></td></tr>
              ))}</tbody></table>
          )}
          {d.suppliers.length > 0 && <div className="panel-b row wrap" style={{ gap: 6 }}><span className="muted">Suppliers:</span>{d.suppliers.map((s) => <button key={s.id} className="chip" onClick={() => setModal({ kind: 'sup', sup: s })} title={s.nextDelivery ? `Delivers ${s.deliveryDays.map((x) => WEEKDAYS[x]).join(', ')}. Next delivery ${niceDay(s.nextDelivery)}.` : undefined}>{s.name}{s.nextDelivery ? ` · next ${niceDay(s.nextDelivery)}` : ''}</button>)}</div>}
        </section>
      )}
      {tab === 'recipes' && (
        <section className="panel"><table className="list"><thead><tr><th>Item</th><th>Price</th><th>Cost to make</th><th>Food cost</th><th>Profit each</th><th>Sold, 30 days</th><th /></tr></thead>
          <tbody>{d.items.map((m) => (
            <tr key={m.id}><td><b>{m.name}</b><div className="dim" style={{ fontSize: 12.5 }}>{m.lines.length ? m.lines.map((l) => `${l.qty} ${l.unit} ${l.name}`).join(', ') : 'No recipe yet'}</div></td>
              <td className="num">{money(m.priceCents, cur)}</td><td className="num">{m.lines.length ? money(m.costCents, cur) : ''}</td>
              <td>{m.costPct !== null && <span className={`chip ${m.costPct > d.target + 5 ? 'rose' : m.costPct > d.target ? 'amber' : 'teal'}`}>{m.costPct}%</span>}</td>
              <td className="num">{m.lines.length ? money(m.profitCents, cur) : ''}</td><td className="num muted">{m.sold30}</td>
              <td style={{ textAlign: 'right' }}><button className="btn sm ghost" disabled={!d.ingredients.length} onClick={() => setModal({ kind: 'recipe', item: m })}>{m.lines.length ? 'Edit recipe' : 'Add recipe'}</button></td></tr>
          ))}</tbody></table></section>
      )}
      {tab === 'eng' && <MenuEngineering />}
      {tab === 'watch' && <><PriceCreep /><SupplierScorecard /><PriceWatch /></>}
      {tab === 'nutrition' && <Nutrition />}
      {tab === 'compare' && <PriceCompare />}
      {tab === 'transfers' && <Transfers />}
      {tab === 'orders' && <div className="row" style={{ marginBottom: 10 }}><button className="btn" onClick={() => api('/staff/purchase-orders/auto', { method: 'POST' }).then((r) => { toast(r.made.length ? `${r.made.length} draft order${r.made.length === 1 ? '' : 's'} made for low stock` : 'Nothing is low, or it is already on order', 'ok'); reloadPos?.(); }).catch((e) => toast(e.message, 'err'))}>Make orders for low stock</button></div>}
      {tab === 'orders' && (
        <>
          {pos.suggested.length > 0 && (
            <section className="panel" style={{ marginBottom: 18 }}><div className="panel-h"><h3 className="grow">Suggested order</h3><button className="btn sm primary" disabled={!d.suppliers.length} onClick={() => setModal({ kind: 'po', po: fromSuggested(pos.suggested[0].supplierId || d.suppliers[0]?.id) })}>Start an order from this</button></div>
              <div className="panel-b muted" style={{ fontSize: 14 }}>{pos.suggested.map((s) => `${s.qty} ${s.unit} ${s.name} (have ${s.stock}${s.held ? `, ${s.held} held for catering` : ''})`).join(', ')}</div></section>
          )}
          <section className="panel"><div className="panel-h"><h3 className="grow">Supplier orders</h3><button className="btn sm primary" disabled={!d.suppliers.length} onClick={() => setModal({ kind: 'po' })}>New order</button></div>
            {pos.emailEnabled && <SupplierChaseSettings />}
            {pos.orders.length === 0 ? <div className="panel-b muted">{d.suppliers.length ? 'No orders yet.' : 'Add a supplier first, from the Ingredients tab.'}</div> : (
              <table className="list"><thead><tr><th>Order</th><th>Supplier</th><th>Items</th><th>Cost</th><th>Expected</th><th>Status</th><th /></tr></thead>
                <tbody>{pos.orders.map((po) => (
                  <tr key={po.id}><td className="num">#{po.id}<div className="dim" style={{ fontSize: 12 }}>{new Date(`${po.created_at.replace(' ', 'T')}Z`).toLocaleDateString()}</div></td><td>{po.supplier?.name}</td>
                    <td className="muted" style={{ fontSize: 13.5 }}>{po.lines.map((l) => `${l.received_qty ?? l.qty} ${l.unit} ${l.name}`).join(', ')}</td><td className="num">{money(po.totalCents, cur)}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>{po.expectedOn ? <>{poDay(po.expectedOn)}{po.late && <> <span className="chip rose">Late</span></>}</> : <span className="dim">Not set</span>}
                      {po.status !== 'cancelled' && <div><button className="btn sm ghost" onClick={() => setModal({ kind: 'expected', po })}>{po.expectedOn ? 'Change' : 'Set date'}</button></div>}</td>
                    <td><span className={`chip ${po.status === 'received' ? 'teal' : po.status === 'sent' ? 'amber' : po.status === 'cancelled' ? '' : 'blue'}`} style={{ textTransform: 'capitalize' }}>{po.status === 'draft' ? 'Draft' : po.status}</span>
                      {po.unusual?.length > 0 && <div><span className="chip amber" title={po.unusual.map((u) => u.text).join(' ')}>Check amounts</span></div>}
                      <SupplierConfirmLine po={po} emailOn={pos.emailEnabled} onDone={reloadPos} />
                      <CreditRequestLine po={po} emailOn={pos.emailEnabled} onDone={reloadPos} /></td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      {po.status === 'draft' && <button className="btn sm" onClick={() => send(po)}>{pos.emailEnabled && po.supplier?.email ? 'Email it' : 'Mark sent'}</button>}
                      {['draft', 'sent'].includes(po.status) && <button className="btn sm primary" onClick={() => setModal({ kind: 'recv', po })}>Receive</button>}
                      {['sent', 'received'].includes(po.status) && <button className="btn sm ghost" onClick={() => setModal({ kind: 'issues', po })}>Problems</button>}
                      {po.canAskCredit && <button className="btn sm" onClick={() => setModal({ kind: 'credit', po })}>Ask for a credit</button>}
                      {po.creditRequest?.status === 'open' && <button className="btn sm" onClick={() => setModal({ kind: 'credit-settle', po })}>Mark credited</button>}
                      {['draft', 'sent'].includes(po.status) && <button className="btn sm ghost danger" onClick={() => api(`/staff/purchase-orders/${po.id}/cancel`, { method: 'POST' }).then(reloadPos)}>Cancel</button>}
                    </td></tr>
                ))}</tbody></table>
            )}
          </section>
        </>
      )}
      {modal?.kind === 'ing' && <IngredientModal ing={modal.ing} suppliers={d.suppliers} currency={cur} onClose={close} />}
      {modal?.kind === 'sup' && <SupplierModal sup={modal.sup} onClose={close} />}
      {modal?.kind === 'recipe' && <RecipeModal item={modal.item} ingredients={d.ingredients} currency={cur} onClose={close} />}
      {modal?.kind === 'po' && <NewPoModal data={d} po={modal.po} currency={cur} onClose={close} />}
      {modal?.kind === 'recv' && <ReceiveModal po={modal.po} currency={cur} onClose={close} />}
      {modal?.kind === 'expected' && <ExpectedModal po={modal.po} onClose={close} />}
      {modal?.kind === 'credit' && <CreditAskModal po={modal.po} currency={cur} onClose={close} />}
      {modal?.kind === 'credit-settle' && <CreditSettleModal po={modal.po} currency={cur} onClose={close} />}
      {modal?.kind === 'odd' && (
        <Modal title="This order looks bigger than usual" onClose={() => setModal(null)} width={460}>
          <div className="stack">
            {modal.po.unusual.map((u, i) => <div key={i}>{u.text}</div>)}
            <div className="dim" style={{ fontSize: 13 }}>Send anyway? If it is right, go ahead. It is noted in the activity log.</div>
            <div className="row"><span className="grow" /><button className="btn" onClick={() => setModal(null)}>Go back</button><button className="btn primary" onClick={() => send(modal.po, true)}>Send anyway</button></div>
          </div>
        </Modal>
      )}
      {modal?.kind === 'issues' && <DeliveryCheck po={modal.po} onClose={close} />}
    </>
  );
}

/* ================= Payroll ================= */
export function Payroll() {
  const { settings, user } = useCC() as any;
  const ro = user?.role === 'accountant'; // read-only (round 61)
  const cur = settings.currency;
  const [range, setRange] = useState<any>({ from: '', to: '' });
  const q = new URLSearchParams(Object.entries<any>(range).filter(([, v]) => v));
  const [d] = useLive(['shifts'], () => api(`/staff/payroll${q.size ? `?${q}` : ''}`), [range.from, range.to]);
  if (!d) return null;
  const csv = `/api/staff/payroll?from=${d.from}&to=${d.to}&format=csv`;
  return (
    <>
      <PageHead title="Payroll" sub={`Hours, overtime after ${d.overtimeAfter} hours a week at 1.5×, and tips paid out. Download the file for your payroll service.`}>
        <input className="input" type="date" style={{ width: 150 }} value={range.from || d.from} onChange={(e) => setRange({ ...range, from: e.target.value })} aria-label="From" />
        <input className="input" type="date" style={{ width: 150 }} value={range.to || d.to} onChange={(e) => setRange({ ...range, to: e.target.value })} aria-label="To" />
        <a className="btn primary" href={csv} download>Download CSV</a>
        <PayrollFiles from={d.from} to={d.to} ro={ro} />
      </PageHead>
      <div className="kpis">
        <div className="kpi"><div className="v">{d.totals.hours}</div><div className="l">Hours worked</div></div>
        <div className="kpi"><div className="v" style={{ color: d.totals.overtime ? 'var(--dirty)' : undefined }}>{d.totals.overtime}</div><div className="l">Overtime hours</div></div>
        <div className="kpi"><div className="v">{money(d.totals.tipsCents, cur)}</div><div className="l">Tips paid out</div></div>
        <div className="kpi"><div className="v">{money(d.totals.grossCents, cur)}</div><div className="l">Gross pay</div></div>
      </div>
      <section className="panel" style={{ marginTop: 18 }}>
        {d.people.length === 0 ? <div className="panel-b muted">Nobody clocked in during these days.</div> : (
          <table className="list"><thead><tr><th>Person</th><th>Shifts</th><th>Regular</th><th>Overtime</th><th>Rate</th><th>Regular pay</th><th>Overtime pay</th><th>Tips</th><th>Gross</th></tr></thead>
            <tbody>{d.people.map((p) => (
              <tr key={p.userId}><td>{p.name} <span className="dim" style={{ textTransform: 'capitalize' }}>{p.role}</span>{p.openShift && <span className="chip amber" style={{ marginLeft: 6 }}>On the clock</span>}{!ro && p.noBreak > 0 && <Link to="/break-compliance" className="chip rose" style={{ marginLeft: 6 }} title="See the missed meal breaks report">{p.noBreak} long shift{p.noBreak === 1 ? '' : 's'} without a break</Link>}</td>
                <td className="num">{p.shifts}</td><td className="num">{p.regular}</td><td className="num" style={{ color: p.overtime ? 'var(--dirty)' : undefined }}>{p.overtime}</td>
                <td className="num muted">{money(p.rateCents, cur)}</td><td className="num">{money(p.regularPayCents, cur)}</td><td className="num">{money(p.overtimePayCents, cur)}</td><td className="num">{money(p.tipsCents, cur)}</td><td className="num"><b>{money(p.grossCents, cur)}</b></td></tr>
            ))}</tbody></table>
        )}
      </section>
      {!ro && <PayAdjustments from={d.from} to={d.to} />}
      {!ro && <p className="dim" style={{ fontSize: 13, marginTop: 10 }}>Set hourly pay on the Shifts page. Overtime and break rules are under Settings → Staffing and tips. Check local labor laws: some places also count daily overtime.</p>}
    </>
  );
}
