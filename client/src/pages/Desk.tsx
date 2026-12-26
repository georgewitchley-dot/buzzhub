import { useEffect, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import Aurora from '../bits/Aurora';
import { api, applyAccent, imageToPng, money } from '../lib';
import { Icon, Modal, Puck, useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';
import { printPage } from '../printing';

const dollars = (v) => Math.round(Number(String(v).replace(/[^\d.-]/g, '') || 0) * 100);
const pj = (v, d) => { try { return JSON.parse(v); } catch { return d; } };
const fileToDataUrl = (file) => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = no; r.readAsDataURL(file); });

/* ================= Allergen chart (staff + public /allergens) ================= */
function ChartTable({ d }: { d?: any; }) {
  const cats = [...new Set<any>(d.items.map((i) => i.category))];
  return (
    <div className="allergen-chart">
      <table className="list"><thead><tr><th>Dish</th>{d.allergens.map((a) => <th key={a} style={{ textAlign: 'center', textTransform: 'capitalize' }}>{a}</th>)}<th>Diet</th></tr></thead>
        <tbody>{cats.map((c) => [<tr key={c} className="cat-row"><td colSpan={d.allergens.length + 2}><b>{c}</b></td></tr>, ...d.items.filter((i) => i.category === c).map((i) => (
          <tr key={i.id}><td>{i.name}</td>{d.allergens.map((a) => <td key={a} style={{ textAlign: 'center' }}>{i.allergens.includes(a) ? <b aria-label={`contains ${a}`}>●</b> : ''}</td>)}<td className="muted" style={{ fontSize: 12.5 }}>{i.diet.join(', ')}</td></tr>
        ))])}</tbody></table>
    </div>
  );
}
export function AllergenChart() {
  const toast = useToast();
  const [d] = useLive(['menu'], () => api('/staff/allergen-chart'));
  if (!d) return null;
  const link = `${location.origin}/allergens${localStorage.getItem('bh_loc') ? `?l=${localStorage.getItem('bh_loc')}` : ''}`;
  return (
    <>
      <PageHead title="Allergen chart" sub={`Every dish against every allergen. Updated ${d.updated}.${d.untagged ? ` ${d.untagged} dish${d.untagged === 1 ? ' has' : 'es have'} no allergens marked yet; set them in Menu details.` : ''}`}>
        <button className="btn" onClick={() => { navigator.clipboard?.writeText(link); toast('Customer link copied', 'ok'); }}>Copy customer link</button>
        <button className="btn primary" onClick={() => printPage('Report')}><Icon name="print" size={16} />Print</button>
      </PageHead>
      <section className="panel print-area"><div className="print-only"><h2>{d.business}: allergen chart</h2><p>Updated {d.updated}. Ask staff about cross-contact.</p></div><ChartTable d={d} /></section>
      <p className="dim" style={{ fontSize: 12.5 }}>This chart shows what you've marked in Menu details. Kitchens share equipment, so tell guests with serious allergies to speak with a manager.</p>
    </>
  );
}
export function PublicAllergens() {
  const [d, setD] = useState(null);
  useEffect(() => { api('/public/allergens').then((x) => { setD(x); document.title = `${x.business}: allergens`; }).catch(() => {}); }, []);
  if (!d) return <div className="receipt-page" />;
  return (
    <div className="receipt-page" style={{ padding: 20 }}>
      <h1 style={{ margin: '0 0 4px' }}>{d.business}</h1><p className="muted" style={{ marginTop: 0 }}>Allergen chart, updated {d.updated}. Please tell your server about any serious allergy; our kitchen shares equipment.</p>
      <ChartTable d={d} />
    </div>
  );
}

/* ================= Seating rotation (Waitlist + Floor) ================= */
export function NextUp() {
  const [d] = useLive(['tables', 'guests', 'shifts'], () => api('/staff/rotation').catch(() => null));
  if (!d || !d.servers.length) return null;
  return (
    <div className="next-up row wrap" style={{ gap: 8, marginBottom: 12 }}>
      <span className="muted" style={{ fontSize: 13.5 }}>Seat next:</span>
      {d.nextUp ? <span className="chip teal" title={`Open: ${d.nextUp.open.join(', ')}`}><b>{d.nextUp.name.split(' ')[0]}</b>&nbsp;· tables {d.nextUp.open.slice(0, 4).join(', ')}</span> : <span className="chip">Every section is full</span>}
      {d.order.slice(1, 4).map((id) => { const s = d.servers.find((x) => x.userId === id); return s ? <span key={id} className="chip">{s.name.split(' ')[0]} ({s.coversToday} covers)</span> : null; })}
      {d.unassignedOpen.length > 0 && <span className="dim" style={{ fontSize: 12.5 }}>Open, no server: {d.unassignedOpen.slice(0, 6).join(', ')}</span>}
    </div>
  );
}

/* ================= Delivery credits (Supplier bills) ================= */
export function SupplierCredits() {
  const { settings } = useCC(); const cur = settings.currency; const toast = useToast();
  const [list, reload] = useLive(['bills'], () => api('/staff/supplier-credits'));
  const [bills] = useLive(['bills'], () => api('/staff/supplier-bills?status=open'));
  const [f, setF] = useState(null);
  if (!list || !bills) return null;
  const save = () => api('/staff/supplier-credits', { method: 'POST', body: { supplierId: Number(f.supplierId), amountCents: dollars(f.amount), reason: f.reason, items: f.items ? f.items.split('\n').map((l) => { const m = /^\s*(\d+(?:\.\d+)?)\s+(.+)$/.exec(l); return m ? { qty: Number(m[1]), name: m[2].trim() } : { qty: 0, name: l.trim() }; }).filter((x) => x.name) : [], adjustStock: f.adjust } }).then((r) => { toast(r.appliedTo ? 'Credit saved and taken off the open bill' : 'Credit saved', 'ok'); setF(null); reload(); }).catch((e) => toast(e.message, 'err'));
  const apply = (c, billId) => api(`/staff/supplier-credits/${c.id}/apply`, { method: 'POST', body: { billId } }).then((r) => { toast(`${money(r.usedCents, cur)} taken off the bill`, 'ok'); reload(); }).catch((e) => toast(e.message, 'err'));
  const open = list.filter((c) => c.status === 'open');
  return (
    <section className="panel" style={{ marginTop: 18 }}>
      <div className="panel-h"><h3 className="grow">Credits from suppliers</h3>{open.length > 0 && <span className="chip amber">{money(open.reduce((a, c) => a + c.amount_cents, 0), cur)} not used yet</span>}<button className="btn sm primary" disabled={!bills.suppliers.length} onClick={() => setF({ supplierId: bills.suppliers[0]?.id, amount: '', reason: 'short', items: '', adjust: true })}>Log a credit</button></div>
      {list.length === 0 ? <div className="panel-b muted">When a delivery is short, damaged or wrong, log the credit here. It's taken off that supplier's next bill.</div> : (
        <table className="list"><tbody>{list.slice(0, 30).map((c) => {
          const options = bills.bills.filter((b) => b.supplier_id === c.supplier_id && b.status === 'open');
          return (<tr key={c.id}><td><b>{c.supplier}</b><div className="dim" style={{ fontSize: 12, textTransform: 'capitalize' }}>{c.reason}{c.items.length ? `: ${c.items.map((i) => `${i.qty || ''} ${i.name}`.trim()).join(', ')}` : ''}</div></td><td className="num">{money(c.amount_cents, cur)}</td>
            <td>{c.status === 'applied' ? <span className="chip teal">Used on bill {c.bill_id}</span> : options.length ? <select className="input" style={{ height: 32 }} defaultValue="" onChange={(e) => e.target.value && apply(c, Number(e.target.value))} aria-label="Apply to bill"><option value="">Take off a bill…</option>{options.map((b) => <option key={b.id} value={b.id}>{b.number || `#${b.id}`}, owes {money(b.owedCents, cur)}</option>)}</select> : <span className="dim">Waiting for their next bill</span>}</td>
            <td style={{ textAlign: 'right' }}>{c.status === 'open' && <button className="btn sm ghost" onClick={() => api(`/staff/supplier-credits/${c.id}/void`, { method: 'POST' }).then(reload)}>Void</button>}</td></tr>);
        })}</tbody></table>
      )}
      {f && (
        <Modal title="Log a supplier credit" onClose={() => setF(null)} width={480}>
          <div className="row"><label className="field grow"><span>Supplier</span><select className="input" value={f.supplierId} onChange={(e) => setF({ ...f, supplierId: e.target.value })}>{bills.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label><label className="field"><span>Credit amount</span><input className="input" style={{ width: 110 }} inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></label></div>
          <div className="row wrap" style={{ gap: 6 }}>{['short', 'damaged', 'wrong item', 'quality', 'price error', 'returned', 'other'].map((r) => <button key={r} className={`btn sm ${f.reason === r ? 'primary' : ''}`} onClick={() => setF({ ...f, reason: r })} style={{ textTransform: 'capitalize' }}>{r}</button>)}</div>
          <label className="field"><span>What was affected (one per line, like "10 Beef patty")</span><textarea className="input" rows={3} value={f.items} onChange={(e) => setF({ ...f, items: e.target.value })} /></label>
          <label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={f.adjust} onChange={(e) => setF({ ...f, adjust: e.target.checked })} />Take those amounts off stock (if they were already received)</label>
          <button className="btn primary lg block" disabled={!dollars(f.amount)} onClick={save}>Save credit</button>
        </Modal>
      )}
    </section>
  );
}

/* ================= Sales tax ================= */
// Month by month (GET /staff/reports/sales-tax, owners and managers): taxable sales, tax from paid orders, tax on
// catering events, the rate(s) in effect, refunds listed apart. Print (print CSS) and a CSV download.
const ym = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
const monthName = (m: string) => new Date(`${m}-15T12:00:00`).toLocaleDateString([], { month: 'long', year: 'numeric' });
export function SalesTax() {
  const { settings } = useCC(); const cur = settings.currency;
  const now = new Date(); const y0 = now.getFullYear();
  const last12 = { from: ym(new Date(y0, now.getMonth() - 11, 1)), to: ym(now) };
  const [p, setP] = useState<any>(last12);
  const [err, setErr] = useState('');
  const qs = `from=${p.from}&to=${p.to}`;
  const [d] = useLive(['orders', 'menu'], () => api(`/staff/reports/sales-tax?${qs}`).then((x) => { setErr(''); return x; }).catch((e) => { setErr(e.message); return null; }), [qs]);
  const t = d?.totals;
  const rates = (rs: number[]) => rs.map((r) => `${r}%`).join(', ');
  const quick = [['Last 12 months', last12], ['This year', { from: `${y0}-01`, to: ym(now) }], ['Last year', { from: `${y0 - 1}-01`, to: `${y0 - 1}-12` }]] as const;
  return (
    <div className="sales-tax">
      <PageHead title="Sales tax" sub={d ? d.text : 'Month by month: taxable sales and the tax you collected on orders and catering.'}>
        <div className="seg">{quick.map(([l, v]) => <button key={l} aria-pressed={p.from === v.from && p.to === v.to} onClick={() => setP(v)}>{l}</button>)}</div>
        <input className="input" type="month" style={{ width: 150 }} value={p.from} max={p.to} onChange={(e) => e.target.value && setP({ ...p, from: e.target.value })} aria-label="From month" />
        <input className="input" type="month" style={{ width: 150 }} value={p.to} min={p.from} onChange={(e) => e.target.value && setP({ ...p, to: e.target.value })} aria-label="To month" />
        <button className="btn" onClick={() => printPage('Sales tax')}><Icon name="print" size={16} />Print</button>
        <a className="btn" href={`/api/staff/reports/sales-tax?${qs}&format=csv`}>Download CSV</a>
      </PageHead>
      {err && <div className="panel empty"><b>{err}</b></div>}
      <TaxFiling />
      <AccountantPack />
      {d && <>
        <div className="print-only" style={{ marginBottom: 8 }}><b>{settings.business_name}</b>: sales tax, {monthName(d.from)} to {monthName(d.to)}</div>
        <div className="kpis" style={{ marginBottom: 18 }}>
          <div className="kpi"><div className="v" style={{ fontSize: '1.7rem' }}>{money(t.taxCents, cur)}</div><div className="l">Tax collected</div></div>
          <div className="kpi"><div className="v" style={{ fontSize: '1.7rem' }}>{money(t.totalTaxableCents, cur)}</div><div className="l">Taxable sales</div></div>
          <div className="kpi"><div className="v" style={{ fontSize: '1.7rem' }}>{money(t.cateringTaxCents, cur)}</div><div className="l">Of it on catering</div></div>
          <div className="kpi"><div className="v" style={{ fontSize: '1.7rem' }}>{rates(t.rates)}</div><div className="l">Tax rate{t.rates.length === 1 ? '' : 's'}</div></div>
        </div>
        <section className="panel"><table className="list"><thead><tr><th>Month</th><th>Orders</th><th>Taxable sales</th><th>Non-taxable</th><th>Tax on orders</th><th>Tax on catering</th><th>Total tax</th><th>Rate</th><th>Refunds</th></tr></thead>
          <tbody>{d.months.map((m: any) => <tr key={m.month} title={m.text}><td>{monthName(m.month)}</td><td className="num">{m.orders}</td><td className="num">{money(m.totalTaxableCents, cur)}</td>
            <td className="num muted">{money(m.exemptCents, cur)}</td><td className="num">{money(m.orderTaxCents, cur)}</td>
            <td className="num">{money(m.cateringTaxCents, cur)}{m.cateringEvents > 0 && <div className="dim" style={{ fontSize: 11.5 }}>{m.cateringEvents} event{m.cateringEvents === 1 ? '' : 's'}</div>}</td>
            <td className="num"><b>{money(m.taxCents, cur)}</b></td><td className="num muted">{rates(m.rates)}</td><td className="num muted">{m.refundsCents ? money(m.refundsCents, cur) : '-'}</td></tr>)}
            <tr><td><b>Total</b></td><td className="num"><b>{t.orders}</b></td><td className="num"><b>{money(t.totalTaxableCents, cur)}</b></td><td className="num muted">{money(t.exemptCents, cur)}</td>
              <td className="num"><b>{money(t.orderTaxCents, cur)}</b></td><td className="num"><b>{money(t.cateringTaxCents, cur)}</b></td><td className="num"><b>{money(t.taxCents, cur)}</b></td>
              <td className="num muted">{rates(t.rates)}</td><td className="num muted">{t.refundsCents ? money(t.refundsCents, cur) : '-'}</td></tr></tbody></table></section>
        <p className="dim" style={{ fontSize: 12.5 }}>{d.note}{d.serviceTaxed ? ' Catering tax includes the tax on service charges.' : ''} Tips and service fees on orders are not counted as taxable sales. This report helps you file; it isn't tax advice.</p>
      </>}
    </div>
  );
}

/* Filing reminders (round 58): how often sales tax is filed and the day it is due, the next due date with the tax
   collected, and "Mark as filed" (owners). GET /staff/reports/sales-tax/periods, POST /staff/reports/sales-tax/filed. */
const FILING = [['off', 'Off'], ['monthly', 'Every month'], ['quarterly', 'Every quarter'], ['yearly', 'Every year']] as const;
const dueWhen = (n: number) => (n === 0 ? 'today' : n === 1 ? 'tomorrow' : n > 0 ? `in ${n} days` : `${-n} day${n === -1 ? '' : 's'} ago`);
function TaxFiling() {
  const toast = useToast();
  const { settings, reloadSettings, user } = useCC() as any; const cur = settings.currency;
  const owner = user?.role === 'owner';
  const ro = user?.role === 'accountant'; // read-only (round 60)
  const [d, reload] = useLive(['orders', 'menu'], () => api('/staff/reports/sales-tax/periods').catch(() => null), [settings.sales_tax_filing, settings.sales_tax_due_day]);
  const [all, setAll] = useState(false);
  const save = async (body: any) => {
    try { await api('/staff/settings', { method: 'PUT', body }); toast('Saved.', 'ok'); reloadSettings?.(); reload(); } catch (e: any) { toast(e.message, 'err'); }
  };
  const filed = async (p: any) => {
    if (!confirm(`Mark sales tax for ${p.label} (${money(p.taxCents, cur)}) as filed?`)) return;
    try { await api('/staff/reports/sales-tax/filed', { method: 'POST', body: { period: p.period } }); toast(`${p.label} marked as filed.`, 'ok'); reload(); } catch (e: any) { toast(e.message, 'err'); }
  };
  const mode = settings.sales_tax_filing || 'off';
  const day = Number(settings.sales_tax_due_day || 20);
  const n = d?.next;
  const tone = (p: any) => (p.status === 'filed' ? 'teal' : p.status === 'late' ? 'rose' : p.status === 'due' ? 'amber' : '');
  const word = (p: any) => (p.status === 'filed' ? 'Filed' : p.status === 'open' ? 'Still running' : p.status === 'late' ? 'Late' : p.status === 'due' ? 'Due soon' : 'Not filed');
  return (
    <section className="panel no-print" style={{ marginBottom: 18 }}>
      <div className="panel-h"><h3 className="grow">Filing</h3>
        <select className="input" style={{ width: 160, height: 34 }} value={mode} disabled={ro} onChange={(e) => save({ sales_tax_filing: e.target.value })} aria-label="How often you file sales tax">
          {FILING.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
        {mode !== 'off' && <label className="row" style={{ gap: 6, fontSize: 14 }}>Due on day
          <select className="input" style={{ width: 70, height: 34 }} value={day} disabled={ro} onChange={(e) => save({ sales_tax_due_day: e.target.value })} aria-label="Day of the month it is due">
            {Array.from({ length: 28 }, (_, i) => i + 1).map((x) => <option key={x} value={x}>{x}</option>)}</select>of the next month</label>}
      </div>
      <div className="panel-b stack">
        {mode === 'off' ? <span className="muted">Pick how often you file sales tax and we will remind you 5 days before it is due and on the day, with the tax you collected.</span>
          : n && <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
            <div className="grow"><b style={{ fontSize: 17 }}>{n.label}: {money(n.taxCents, cur)}</b>
              <div className="dim" style={{ fontSize: 13 }}>{n.ended ? `Due ${n.dueLabel} (${dueWhen(n.daysLeft)}).` : `So far. Due ${n.dueLabel}, after the period ends.`}</div></div>
            {n.status !== 'open' && <span className={`chip ${tone(n)}`}>{word(n)}</span>}
            {owner && n.ended && !n.filed && <button className="btn primary" onClick={() => filed(n)}>Mark as filed</button>}
          </div>}
        {mode !== 'off' && d?.periods?.length > 0 && <>
          <button className="btn sm ghost" style={{ alignSelf: 'flex-start' }} onClick={() => setAll(!all)}>{all ? 'Hide earlier periods' : 'Earlier periods'}</button>
          {all && <table className="list"><thead><tr><th>Period</th><th>Due</th><th>Tax collected</th><th></th><th></th></tr></thead>
            <tbody>{d.periods.map((p: any) => <tr key={p.period} title={p.text}><td>{p.label}</td><td className="muted">{p.dueLabel}</td><td className="num">{money(p.taxCents, cur)}</td>
              <td>{p.status !== 'open' && <span className={`chip ${tone(p)}`}>{word(p)}</span>}{p.filed && p.filedBy && <div className="dim" style={{ fontSize: 11.5 }}>by {p.filedBy}</div>}</td>
              <td>{owner && p.ended && !p.filed && <button className="btn sm" onClick={() => filed(p)}>Mark as filed</button>}</td></tr>)}</tbody></table>}
        </>}
      </div>
    </section>
  );
}

/* Monthly accountant summary (round 59, owners): the accountant's email, on/off, a preview of last month's email and
   "Send now". GET /staff/accountant-pack?month=, POST /staff/accountant-pack. The numbers go in the email as plain tables,
   with links to the spreadsheets, which need a sign-in; round 60: the three spreadsheets are attached too. An accountant
   signed in to BuzzHub sees the preview only. */
function AccountantPack() {
  const toast = useToast();
  const { settings, reloadSettings, user } = useCC() as any; const cur = settings.currency;
  const accountant = user?.role === 'accountant';
  const owner = user?.role === 'owner';
  const [month, setMonth] = useState('');
  const [d, reload] = useLive(['orders', 'emails'], () => (owner || accountant ? api(`/staff/accountant-pack${month ? `?month=${month}` : ''}`).catch(() => null) : Promise.resolve(null)), [month, owner, accountant, settings.accountant_email, settings.accountant_pack]);
  const [email, setEmail] = useState<string | null>(null);
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!owner && !accountant) return null;
  const save = async (body: any) => {
    try { await api('/staff/settings', { method: 'PUT', body }); toast('Saved.', 'ok'); setEmail(null); reloadSettings?.(); reload(); } catch (e: any) { toast(e.message, 'err'); }
  };
  const send = async () => {
    if (!d || !confirm(`Email the ${d.label} summary to ${settings.accountant_email} now?`)) return;
    setBusy(true);
    try { await api('/staff/accountant-pack', { method: 'POST', body: { month: d.month } }); toast('Sent to your accountant.', 'ok'); reload(); } catch (e: any) { toast(e.message, 'err'); }
    setBusy(false);
  };
  const on = settings.accountant_pack === '1';
  const val = email ?? (settings.accountant_email || '');
  return (
    <section className="panel no-print" style={{ marginBottom: 18 }}>
      <div className="panel-h"><h3 className="grow">Monthly summary for your accountant</h3>
        <label className="row" style={{ gap: 6, fontSize: 14 }}><input type="checkbox" checked={on} disabled={!settings.accountant_email || accountant} onChange={(e) => save({ accountant_pack: e.target.checked ? '1' : '0' })} />Email it on the 1st</label>
      </div>
      <div className="panel-b stack">
        <span className="muted">On the 1st of each month we email your accountant one summary of the month before: sales after discounts, sales tax, refunds, tips, payroll and catering, with the spreadsheets attached.</span>
        {!accountant && <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <input className="input grow" type="email" placeholder="Accountant's email" value={val} onChange={(e) => setEmail(e.target.value)} maxLength={200} aria-label="Accountant's email" />
          {email !== null && email.trim() !== (settings.accountant_email || '') && <button className="btn primary" onClick={() => save({ accountant_email: email.trim() })}>Save</button>}
        </div>}
        {d && <div className="row" style={{ gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
          <input className="input" type="month" style={{ width: 160 }} value={d.month} onChange={(e) => e.target.value && setMonth(e.target.value)} aria-label="Month" />
          <div className="grow" style={{ fontSize: 14 }}>
            <b>{d.label}:</b> sales after discounts {money(d.sales.netCents, cur)}, tax {money(d.tax.taxCents, cur)}, payroll {money(d.payroll.totalCents, cur)}
            <div className="dim" style={{ fontSize: 12.5 }}>{d.sent ? (d.sent.status === 'sent' ? `Sent to ${d.sent.to} ${d.sent.auto ? 'automatically' : `by ${d.sent.by || 'an owner'}`}.` : `Last try failed: ${d.sent.error}. See Sent emails.`) : 'Not sent yet.'}</div>
          </div>
          <button className="btn" onClick={() => setShow(true)}>Preview</button>
          {!accountant && <button className="btn primary" disabled={busy || !settings.accountant_email || !d.emailEnabled} onClick={send}>{busy ? 'Sending…' : 'Send now'}</button>}
        </div>}
        {d && !d.emailEnabled && !accountant && <span className="dim" style={{ fontSize: 12.5 }}>Email is not set up yet. Add the email (SMTP) settings in Railway to send it.</span>}
      </div>
      {show && d && <Modal title={d.subject} onClose={() => setShow(false)} width={640}>
        <div className="stack">
          <div className="dim" style={{ fontSize: 13 }}>To: {settings.accountant_email || 'add an email first'}</div>
          <pre style={{ whiteSpace: 'pre-wrap', fontSize: 12.5, maxHeight: 420, overflow: 'auto', margin: 0 }}>{d.text}</pre>
          {d.attachments?.length > 0 && <div className="dim" style={{ fontSize: 13 }}>Attached: {d.attachments.map((x: any) => `${x.filename} (${Math.max(1, Math.round(x.size / 1024))} KB)`).join(', ')}</div>}
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>{d.downloads.map((x: any) => <a key={x.path} className="btn sm" href={x.path}>{x.label} (CSV)</a>)}</div>
          <span className="dim" style={{ fontSize: 12.5 }}>{d.note}</span>
        </div>
      </Modal>}
    </section>
  );
}

/* ================= Stock transfers (Purchasing tab) ================= */
export function Transfers() {
  const toast = useToast();
  const [d, reload] = useLive(['menu'], () => api('/staff/transfers'));
  const [f, setF] = useState<any>({ to: '', lines: {}, note: '' });
  if (!d) return null;
  if (!d.locations.length) return <div className="panel empty"><b>Only one location</b><span>Add another location to move stock between them.</span></div>;
  const lines = Object.entries<any>(f.lines).filter(([, q]) => Number(q) > 0).map(([id, q]) => ({ ingredientId: Number(id), qty: Number(q) }));
  const send = () => api('/staff/transfers', { method: 'POST', body: { to: f.to || d.locations[0].slug, lines, note: f.note || undefined } }).then(() => { toast('Stock moved', 'ok'); setF({ to: f.to, lines: {}, note: '' }); reload(); }).catch((e) => toast(e.message, 'err'));
  return (
    <div className="grid-2">
      <section className="panel"><div className="panel-h"><h3 className="grow">Send stock to</h3><select className="input" style={{ width: 180, height: 34 }} value={f.to || d.locations[0].slug} onChange={(e) => setF({ ...f, to: e.target.value })} aria-label="Location">{d.locations.map((l) => <option key={l.slug} value={l.slug}>{l.name}</option>)}</select></div>
        <table className="list"><tbody>{d.ingredients.map((g) => <tr key={g.id}><td>{g.name}<div className="dim" style={{ fontSize: 12 }}>{g.stock === null ? 'Not tracked' : `${g.stock} ${g.unit} here`}</div></td><td><input className="input" style={{ width: 90, height: 32 }} inputMode="decimal" placeholder="0" value={f.lines[g.id] || ''} onChange={(e) => setF({ ...f, lines: { ...f.lines, [g.id]: e.target.value.replace(/[^\d.]/g, '') } })} aria-label={`${g.name} to send`} /></td><td className="muted">{g.unit}</td></tr>)}</tbody></table>
        <div className="panel-b stack"><input className="input" placeholder="Note (optional)" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} maxLength={200} /><button className="btn primary lg block" disabled={!lines.length} onClick={send}>Move {lines.length} item{lines.length === 1 ? '' : 's'}</button></div>
      </section>
      <section className="panel"><div className="panel-h"><h3>Transfers</h3></div>
        {d.history.length === 0 ? <div className="panel-b muted">None yet.</div> : <table className="list"><tbody>{d.history.map((t) => <tr key={t.id}><td>{t.direction === 'out' ? `To ${t.other_name}` : `From ${t.other_name}`}<div className="dim" style={{ fontSize: 12 }}>{t.lines.map((l) => `${l.qty} ${l.unit} ${l.name}`).join(', ')}</div></td><td className="muted" style={{ fontSize: 12.5 }}>{new Date(`${t.at.replace(' ', 'T')}Z`).toLocaleDateString()}<div>{t.user_name}</div></td></tr>)}</tbody></table>}
      </section>
    </div>
  );
}

/* ================= Staff certificates ================= */
// A phone photo of a renewed certificate is shrunk to a JPEG under the 1 MB the server takes; a PDF goes as it is.
const renewalPhoto = async (f: File) => {
  if (f.type === 'application/pdf') { const d = String(await fileToDataUrl(f)); if (d.length > 1_330_000) throw new Error('That PDF is too big (1 MB at most). Send a photo instead.'); return d; }
  for (const [m, q] of [[1800, 0.8], [1400, 0.7], [1100, 0.6], [800, 0.5]] as const) { const d = await imageToPng(f, m, 'image/jpeg', q); if (d.length <= 1_300_000) return d; }
  throw new Error('That photo is too big. Try again a little closer.');
};
const RENEWAL_STATUS = { pending: 'Waiting for a manager', approved: 'Approved', rejected: 'Not accepted' };

/** Staff: send a photo of a renewed certificate with the new expiry date; see what happened to the last ones. */
function SendRenewal({ mine, kinds, pick, onClose }: { mine: any[]; kinds: string[]; pick?: number | null; onClose: () => void }) {
  const toast = useToast();
  const first = mine.find((c) => c.id === pick) || mine[0];
  const [f, setF] = useState<any>({ pick: first ? String(first.id) : 'other', kind: kinds[0], expires: '', file: null });
  const [busy, setBusy] = useState(false);
  const send = async () => {
    if (!f.file) { toast('Add a photo of the renewed certificate', 'err'); return; }
    setBusy(true);
    try {
      const photo = await renewalPhoto(f.file);
      const r = await api('/staff/me/certificates/renewal', { method: 'POST', body: { ...(f.pick === 'other' ? { kind: f.kind } : { certificateId: Number(f.pick) }), expires: f.expires, photo } });
      toast(r.text, 'ok'); onClose();
    } catch (e) { toast(e.message, 'err'); setBusy(false); }
  };
  return (
    <Modal title="Send renewed certificate" onClose={onClose} width={460}>
      <div className="stack">
        <label className="field"><span>Which one did you renew?</span><select className="input" value={f.pick} onChange={(e) => setF({ ...f, pick: e.target.value })}>
          {mine.map((c) => <option key={c.id} value={c.id}>{c.kind}{c.expires ? ` (ends ${c.expires})` : ''}</option>)}<option value="other">Another one</option></select></label>
        {f.pick === 'other' && <label className="field"><span>Type</span><select className="input" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>{kinds.map((k) => <option key={k}>{k}</option>)}</select></label>}
        <label className="field"><span>New expiry date</span><input className="input" type="date" value={f.expires} onChange={(e) => setF({ ...f, expires: e.target.value })} /></label>
        <label className="field"><span>Photo of the new certificate</span><input type="file" accept="image/*,application/pdf" capture="environment" onChange={(e) => setF({ ...f, file: e.target.files?.[0] || null })} /></label>
        <span className="dim" style={{ fontSize: 12.5 }}>A manager checks it, then your certificate is updated. You get an alert either way.</span>
        <button className="btn primary lg block" disabled={busy || !f.expires} onClick={send}>{busy ? 'Sending…' : 'Send it'}</button>
      </div>
    </Modal>
  );
}

/** Managers: renewed certificates staff sent, with the photo, to approve or turn back with a reason. */
function PendingRenewals() {
  const toast = useToast();
  const [d, reload] = useLive(['certs'], () => api('/staff/certificates/renewals'));
  const [rej, setRej] = useState<any>(null);
  if (!d || d.renewals.length === 0) return null;
  const approve = (r) => api(`/staff/certificates/renewals/${r.id}/approve`, { method: 'POST', body: {} }).then((x) => { toast(x.text, 'ok'); reload(); }).catch((e) => toast(e.message, 'err'));
  const reject = () => api(`/staff/certificates/renewals/${rej.id}/reject`, { method: 'POST', body: { reason: rej.reason } }).then((x) => { toast(x.text, 'ok'); setRej(null); reload(); }).catch((e) => toast(e.message, 'err'));
  return (
    <section className="panel" style={{ marginBottom: 18 }}>
      <div className="panel-h"><h3 className="grow">Renewed certificates to check</h3><span className="chip amber">{d.renewals.length}</span></div>
      <div className="panel-b stack" style={{ gap: 12 }}>
        {d.renewals.map((r) => (
          <div key={r.id} className="row wrap" style={{ gap: 12, alignItems: 'flex-start' }}>
            <a href={r.photo} target="_blank" rel="noreferrer" title="Open the photo">
              {r.isPdf ? <span className="btn sm">Open the PDF</span> : <img src={r.photo} alt={`${r.name}'s renewed ${r.kind}`} style={{ width: 120, height: 90, objectFit: 'cover', borderRadius: 8, border: '1px solid var(--line)' }} />}
            </a>
            <div className="grow" style={{ fontSize: 14 }}>
              <b>{r.name}: {r.kind}</b>
              <div className="muted">New expiry {r.expires}{r.oldExpires ? `, was ${r.oldExpires}` : ', none on file yet'}</div>
            </div>
            <div className="row" style={{ gap: 6 }}>
              <button className="btn sm primary" onClick={() => approve(r)}>Approve</button>
              <button className="btn sm ghost" onClick={() => setRej({ id: r.id, name: r.name, reason: '' })}>Reject</button>
            </div>
          </div>
        ))}
      </div>
      {rej && (
        <Modal title={`Turn back ${rej.name.split(' ')[0]}'s certificate`} onClose={() => setRej(null)} width={420}>
          <label className="field"><span>Why? They see this in their alert</span><input className="input" value={rej.reason} maxLength={200} placeholder="The photo is blurry" onChange={(e) => setRej({ ...rej, reason: e.target.value })} /></label>
          <button className="btn primary block" disabled={!rej.reason.trim()} onClick={reject}>Send it back</button>
        </Modal>
      )}
    </section>
  );
}

/** Staff: the renewed certificates they sent lately and what happened to them. */
function MyRenewals() {
  const [d] = useLive(['certs'], () => api('/staff/me/certificates/renewals'));
  if (!d || d.renewals.length === 0) return null;
  return (
    <section className="panel" style={{ marginBottom: 18 }}><div className="panel-h"><h3>Renewals you sent</h3></div>
      <div className="panel-b stack" style={{ gap: 6 }}>{d.renewals.slice(0, 5).map((r) => (
        <div key={r.id} className="row wrap" style={{ fontSize: 14 }}><b className="grow">{r.kind}, good until {r.expires}</b>
          <span className={`chip ${r.status === 'approved' ? 'teal' : r.status === 'rejected' ? 'rose' : 'amber'}`}>{RENEWAL_STATUS[r.status] || r.status}</span>
          {r.reason && <span className="muted">“{r.reason}”</span>}</div>
      ))}</div>
    </section>
  );
}

export function Certificates() {
  const { can, user, reloadSettings } = useCC(); const toast = useToast();
  const [d, reload] = useLive(['certs'], () => api('/staff/certificates'));
  const [f, setF] = useState(null);
  const [renew, setRenew] = useState<any>(false);
  // A certificate reminder links here with ?renew=<certificate id>: open the send form for that certificate.
  const [params, setParams] = useSearchParams();
  useEffect(() => {
    const id = Number(params.get('renew'));
    if (!id) return;
    setRenew(id);
    const next = new URLSearchParams(params); next.delete('renew'); setParams(next, { replace: true });
  }, [params]);
  if (!d) return null;
  const save = async () => { try { const r = await api('/staff/certificates', { method: 'POST', body: { userId: f.userId ? Number(f.userId) : undefined, kind: f.kind, number: f.number || undefined, issued: f.issued || '', expires: f.expires || '' } }); if (f.file) await api(`/staff/certificates/${r.id}/photo`, { method: 'PUT', body: { dataUrl: await fileToDataUrl(f.file) } }); setF(null); reload(); } catch (e) { toast(e.message, 'err'); } };
  const toggleReq = (k) => { const next = d.required.includes(k) ? d.required.filter((x) => x !== k) : [...d.required, k]; api('/staff/settings', { method: 'PUT', body: { required_certs: JSON.stringify(next) } }).then(() => { reloadSettings?.(); reload(); }); };
  const days = (n) => `${n} day${n === 1 ? '' : 's'}`;
  const chip = (c) => (c.daysLeft === null ? <span className="chip">No expiry</span> : c.daysLeft < 0 ? <span className="chip rose">Expired {days(-c.daysLeft)} ago</span> : c.daysLeft === 0 ? <span className="chip rose">Expires today</span> : c.daysLeft <= 30 ? <span className="chip amber">Expires in {days(c.daysLeft)}</span> : <span className="chip teal">Good to {c.expires}</span>);
  // expired ones and the ones running out in the next 30 days, soonest first (the list comes sorted by expiry date)
  const soon = d.certificates.filter((c) => c.daysLeft !== null && c.daysLeft <= 30);
  return (
    <>
      <PageHead title="Certificates" sub="Food handler cards, alcohol server permits and other required training. Managers and the person get a reminder 30 and 7 days before one expires, and on the day.">
        <button className="btn" onClick={() => setRenew(true)}>Send renewed certificate</button>
        <button className="btn primary" onClick={() => setF({ userId: can('manager') ? d.team[0]?.id : '', kind: d.kinds[0], number: '', issued: '', expires: '' })}>{can('manager') ? 'Add a certificate' : 'Add mine'}</button>
      </PageHead>
      {can('manager') && <PendingRenewals />}
      <MyRenewals />
      {renew && <SendRenewal mine={d.certificates.filter((c) => c.user_id === user.id)} kinds={d.kinds} pick={typeof renew === 'number' ? renew : null} onClose={() => setRenew(false)} />}
      {can('manager') && <section className="panel" style={{ marginBottom: 18 }}><div className="panel-h"><h3>Required for everyone</h3></div><div className="panel-b row wrap" style={{ gap: 6 }}>{d.kinds.filter((k) => k !== 'Other').map((k) => <button key={k} className={`chip ${d.required.includes(k) ? 'teal' : ''}`} style={{ border: 0, cursor: 'pointer' }} aria-pressed={d.required.includes(k)} onClick={() => toggleReq(k)}>{k}</button>)}</div>
        {d.missing.length > 0 && <div className="panel-b" style={{ paddingTop: 0 }}><b className="rose-text">Missing:</b> <span className="muted">{d.missing.map((m) => `${m.name} (${m.kind})`).join(', ')}</span></div>}</section>}
      {soon.length > 0 && <section className="panel" style={{ marginBottom: 18 }}><div className="panel-h"><h3 className="grow">Expiring soon</h3><span className="muted" style={{ fontSize: 13 }}>Expired, or running out in the next 30 days</span></div>
        <div className="panel-b stack" style={{ gap: 6 }}>{soon.map((c) => <div key={c.id} className="row wrap" style={{ fontSize: 14 }}><b className="grow">{c.name}: {c.kind}</b>{chip(c)}<span className="muted">{c.daysLeft < 0 ? 'Ask for the renewed one' : `Ends ${c.expires}`}</span></div>)}</div></section>}
      <section className="panel">{d.certificates.length === 0 ? <div className="panel-b muted">No certificates on file yet.</div> : (
        <table className="list"><thead><tr><th>Person</th><th>Certificate</th><th>Number</th><th>Status</th><th>Checked</th><th /></tr></thead>
          <tbody>{d.certificates.map((c) => <tr key={c.id}><td><b>{c.name}</b></td><td>{c.kind}</td><td className="muted">{c.number || '—'}</td><td>{chip(c)}</td><td className="muted">{c.verified_name ? `by ${c.verified_name.split(' ')[0]}` : can('manager') ? <button className="btn sm" onClick={() => api(`/staff/certificates/${c.id}/verify`, { method: 'POST' }).then(reload)}>Mark checked</button> : 'Not yet'}</td>
            <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>{c.photo && <a className="btn sm ghost" href={c.photo} target="_blank" rel="noreferrer">View</a>}{(can('manager') || c.user_id === user.id) && <button className="btn sm ghost" onClick={() => confirm('Remove this certificate?') && api(`/staff/certificates/${c.id}`, { method: 'DELETE' }).then(reload)}>Remove</button>}</td></tr>)}</tbody></table>
      )}</section>
      {f && (
        <Modal title="Add a certificate" onClose={() => setF(null)} width={460}>
          {can('manager') && <label className="field"><span>Person</span><select className="input" value={f.userId} onChange={(e) => setF({ ...f, userId: e.target.value })}>{d.team.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></label>}
          <label className="field"><span>Type</span><select className="input" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>{d.kinds.map((k) => <option key={k}>{k}</option>)}</select></label>
          <div className="row"><label className="field grow"><span>Number</span><input className="input" value={f.number} onChange={(e) => setF({ ...f, number: e.target.value })} maxLength={40} /></label><label className="field grow"><span>Issued</span><input className="input" type="date" value={f.issued} onChange={(e) => setF({ ...f, issued: e.target.value })} /></label><label className="field grow"><span>Expires</span><input className="input" type="date" value={f.expires} onChange={(e) => setF({ ...f, expires: e.target.value })} /></label></div>
          <label className="field"><span>Photo or PDF of the card (optional)</span><input type="file" accept="image/png,image/jpeg,image/webp,application/pdf" onChange={(e) => setF({ ...f, file: e.target.files?.[0] })} /></label>
          <button className="btn primary lg block" onClick={save}>Save</button>
        </Modal>
      )}
    </>
  );
}

/* ================= Cash flow ================= */
export function CashFlow() {
  const { settings, reloadSettings, user } = useCC() as any; const cur = settings.currency; const toast = useToast();
  const ro = user?.role === 'accountant'; // read-only (round 61)
  const [days, setDays] = useState(30);
  const [d, reload] = useLive(['bills', 'shifts'], () => api(`/staff/cash-flow?days=${days}`), [days]);
  const [edit, setEdit] = useState(null);
  if (!d) return null;
  const max = Math.max(1, ...d.days.map((x) => Math.abs(x.balanceCents)));
  const saveSetup = () => api('/staff/settings', { method: 'PUT', body: { cash_balance_cents: String(dollars(edit.bal)), cash_balance_on: new Date().toLocaleDateString('en-CA'), fixed_costs: JSON.stringify(edit.fixed.filter((x) => x.name && dollars(x.amount)).map((x) => ({ name: x.name, cents: dollars(x.amount), day: Number(x.day) || 1 }))), payroll_dow: String(edit.payDow), payroll_every: edit.payEvery } }).then(() => { reloadSettings?.(); setEdit(null); reload(); }).catch((e) => toast(e.message, 'err'));
  return (
    <>
      <PageHead title="Cash flow" sub={`Starting from ${money(d.startCents, cur)}${d.asOf ? ` in the bank on ${d.asOf}` : ' (set your bank balance)'}. Expected sales come from the same weekday over the last 8 weeks.`}>
        <div className="seg">{[30, 60, 90].map((n) => <button key={n} aria-pressed={days === n} onClick={() => setDays(n)}>{n} days</button>)}</div>
        {!ro && <button className="btn primary" onClick={() => setEdit({ bal: (d.startCents / 100).toFixed(2), fixed: (d.fixed.length ? d.fixed : [{ name: 'Rent', cents: 0, day: 1 }]).map((x) => ({ name: x.name, amount: (x.cents / 100).toFixed(2), day: x.day })), payDow: Number(settings.payroll_dow ?? 5), payEvery: settings.payroll_every || 'weekly' })}>Bank balance and fixed costs</button>}
      </PageHead>
      <div className="kpis" style={{ marginBottom: 18 }}>
        <div className="kpi"><div className="v" style={{ fontSize: '1.7rem', color: d.low.cents < 0 ? 'var(--dirty)' : undefined }}>{money(d.low.cents, cur)}</div><div className="l">Lowest point, {new Date(`${d.low.date}T12:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric' })}</div></div>
        <div className="kpi"><div className="v" style={{ fontSize: '1.7rem' }}>{money(d.days[d.days.length - 1].balanceCents, cur)}</div><div className="l">In {days} days</div></div>
        <div className="kpi"><div className="v" style={{ fontSize: '1.7rem' }}>{money(d.billsCents, cur)}</div><div className="l">Supplier bills still owed</div></div>
        <div className="kpi"><div className="v" style={{ fontSize: '1.7rem' }}>{money(d.laborPerDayCents, cur)}</div><div className="l">Average labor per day</div></div>
        <div className="kpi"><div className="v" style={{ fontSize: '1.7rem' }}>{money(d.invoicesInCents || 0, cur)}</div><div className="l">Invoices coming in</div></div>
        <div className="kpi"><div className="v" style={{ fontSize: '1.7rem' }}>{money(d.recurringOutCents || 0, cur)}</div><div className="l">Recurring bills going out</div></div>
      </div>
      {(d.overdueInvoices || []).length > 0 && <div className="panel" style={{ marginBottom: 12 }}><b>Late invoice payments: {money(d.overdueInvoicesCents, cur)}</b><div className="dim" style={{ fontSize: 13 }}>Not counted above, since they are already late. {d.overdueInvoices.map((x) => `${x.label.replace(/^Invoice: /, '')} ${money(x.cents, cur)} (due ${new Date(`${x.date}T12:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric' })})`).join(', ')}</div></div>}
      {(d.invoicesNoDate || []).length > 0 && <p className="dim" style={{ fontSize: 13 }}>Not counted, no due date or event date: {d.invoicesNoDate.map((x) => `${x.label.replace(/^Invoice: /, '')} ${money(x.cents, cur)}`).join(', ')}.</p>}
      {d.low.cents < 0 && <div className="ticket-allergy" style={{ marginBottom: 12 }}>You could run short around {new Date(`${d.low.date}T12:00:00`).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' })}. Move a bill, ask a supplier for more time, or plan for the gap.</div>}
      <section className="panel"><div className="cashflow-bars">{d.days.map((x) => <div key={x.date} className={`cf-bar ${x.balanceCents < 0 ? 'neg' : ''}`} style={{ height: `${Math.max(2, Math.abs(x.balanceCents) / max * 100)}%` }} title={`${x.date}: ${money(x.balanceCents, cur)}`} />)}</div>
        <table className="list"><tbody>{d.days.filter((x) => x.items.some((i) => i.cents < 0) || (x.lines || []).length).map((x) => <tr key={x.date}><td>{new Date(`${x.date}T12:00:00`).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}</td><td className="muted" style={{ fontSize: 13 }}>{x.items.filter((i) => i.cents < 0 || (x.lines || []).some((l) => l.kind === 'invoice' && l.label === i.label)).map((i) => (i.cents < 0 ? `${i.label} ${money(-i.cents, cur)}` : `${i.label} +${money(i.cents, cur)}`)).join(', ')}</td><td className="num"><b style={{ color: x.balanceCents < 0 ? 'var(--dirty)' : undefined }}>{money(x.balanceCents, cur)}</b></td></tr>)}</tbody></table>
      </section>
      <p className="dim" style={{ fontSize: 12.5 }}>An estimate, not a guarantee. Payroll uses the schedule where there is one, otherwise your average labor. Invoices count on their due dates (payment plans on each payment's date; a deposit the day before the event). Recurring bills count on every due date, autopay ones too.</p>
      {edit && (
        <Modal title="Bank balance and fixed costs" onClose={() => setEdit(null)} width={520}>
          <label className="field"><span>Money in the bank today</span><input className="input" inputMode="decimal" value={edit.bal} onChange={(e) => setEdit({ ...edit, bal: e.target.value })} /></label>
          <div className="row"><label className="field grow"><span>Payday</span><select className="input" value={edit.payDow} onChange={(e) => setEdit({ ...edit, payDow: Number(e.target.value) })}>{['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].map((x, i) => <option key={x} value={i}>{x}</option>)}</select></label><label className="field grow"><span>How often</span><select className="input" value={edit.payEvery} onChange={(e) => setEdit({ ...edit, payEvery: e.target.value })}><option value="weekly">Every week</option><option value="biweekly">Every 2 weeks</option></select></label></div>
          <b>Fixed monthly costs</b>
          {edit.fixed.map((x, i) => <div key={i} className="row"><input className="input grow" placeholder="Rent, loan, insurance" value={x.name} onChange={(e) => setEdit({ ...edit, fixed: edit.fixed.map((y, k) => (k === i ? { ...y, name: e.target.value } : y)) })} aria-label="Name" /><input className="input" style={{ width: 100 }} inputMode="decimal" placeholder="Amount" value={x.amount} onChange={(e) => setEdit({ ...edit, fixed: edit.fixed.map((y, k) => (k === i ? { ...y, amount: e.target.value } : y)) })} aria-label="Amount" /><input className="input" style={{ width: 70 }} type="number" min={1} max={28} value={x.day} onChange={(e) => setEdit({ ...edit, fixed: edit.fixed.map((y, k) => (k === i ? { ...y, day: e.target.value } : y)) })} aria-label="Day of month" /><button className="btn sm ghost" onClick={() => setEdit({ ...edit, fixed: edit.fixed.filter((_, k) => k !== i) })}>Remove</button></div>)}
          <button className="btn" onClick={() => setEdit({ ...edit, fixed: [...edit.fixed, { name: '', amount: '', day: 1 }] })}>Add a cost</button>
          <button className="btn primary lg block" onClick={saveSetup}>Save</button>
        </Modal>
      )}
    </>
  );
}

/* ================= Delivery zones (map editor) ================= */
export function DeliveryZones() {
  const { settings } = useCC(); const cur = settings.currency; const toast = useToast();
  const [d, reload] = useLive([], () => api('/staff/delivery-zones'));
  const [draft, setDraft] = useState(null); // { id?, name, fee, min, points: [] }
  const el = useRef<any>(null); const map = useRef<any>(null); const layers = useRef<any>(null); const draftRef = useRef<any>(null);
  draftRef.current = draft;
  useEffect(() => {
    if (!d || map.current || !el.current) return;
    map.current = L.map(el.current).setView(d.zones[0]?.points[0] || [40.7128, -74.006], 12);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(map.current);
    layers.current = L.layerGroup().addTo(map.current);
    map.current.on('click', (e) => { if (draftRef.current) setDraft({ ...draftRef.current, points: [...draftRef.current.points, [Math.round(e.latlng.lat * 1e5) / 1e5, Math.round(e.latlng.lng * 1e5) / 1e5]] }); });
    if (d.address && !d.zones.length) api('/staff/delivery-zones/geocode', { method: 'POST', body: { address: d.address } }).then((p) => map.current?.setView([p.lat, p.lng], 13)).catch(() => {});
  }, [d]);
  useEffect(() => {
    if (!layers.current || !d) return;
    layers.current.clearLayers();
    const colors = ['#ffb020', '#3cb4a0', '#6aa5ff', '#e5534b', '#b38cff'];
    d.zones.filter((z) => !draft || z.id !== draft.id).forEach((z, i) => L.polygon(z.points, { color: z.color || colors[i % colors.length], weight: 2, fillOpacity: z.active ? 0.18 : 0.05 }).bindTooltip(`${z.name}: ${money(z.fee_cents, cur)} fee, ${money(z.min_cents, cur)} min`).addTo(layers.current));
    if (draft?.points.length) { L.polygon(draft.points, { color: '#ffffff', dashArray: '6 6', weight: 2, fillOpacity: 0.12 }).addTo(layers.current); draft.points.forEach((p) => L.circleMarker(p, { radius: 5, color: '#fff' }).addTo(layers.current)); }
  }, [d, draft, cur]);
  if (!d) return null;
  const save = () => api(draft.id ? `/staff/delivery-zones/${draft.id}` : '/staff/delivery-zones', { method: draft.id ? 'PUT' : 'POST', body: { name: draft.name, points: draft.points, feeCents: dollars(draft.fee), minCents: dollars(draft.min) } }).then(() => { setDraft(null); reload(); }).catch((e) => toast(e.message, 'err'));
  return (
    <>
      <PageHead title="Delivery zones" sub="Draw the areas you deliver to. Each zone has its own fee and minimum. Addresses outside every zone are offered pickup instead. With no zones, your regular delivery fee applies everywhere.">
        {!draft && <button className="btn primary" onClick={() => setDraft({ name: `Zone ${d.zones.length + 1}`, fee: '3.99', min: '15', points: [] })}>Draw a zone</button>}
      </PageHead>
      {draft && <section className="panel" style={{ marginBottom: 12 }}><div className="panel-b row wrap">
        <span className="muted grow" style={{ fontSize: 14 }}>Click the map to add corners ({draft.points.length} so far, at least 3).</span>
        <input className="input" style={{ width: 140 }} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} aria-label="Zone name" />
        <label className="row" style={{ fontSize: 13 }}>Fee <input className="input" style={{ width: 80 }} inputMode="decimal" value={draft.fee} onChange={(e) => setDraft({ ...draft, fee: e.target.value })} /></label>
        <label className="row" style={{ fontSize: 13 }}>Minimum <input className="input" style={{ width: 80 }} inputMode="decimal" value={draft.min} onChange={(e) => setDraft({ ...draft, min: e.target.value })} /></label>
        <button className="btn" disabled={!draft.points.length} onClick={() => setDraft({ ...draft, points: draft.points.slice(0, -1) })}>Undo corner</button>
        <button className="btn ghost" onClick={() => setDraft(null)}>Cancel</button><button className="btn primary" disabled={draft.points.length < 3 || !draft.name} onClick={save}>Save zone</button>
      </div></section>}
      <div ref={el} className="zone-map" />
      {d.zones.length > 0 && <section className="panel" style={{ marginTop: 12 }}><table className="list"><tbody>{d.zones.map((z) => <tr key={z.id} style={{ opacity: z.active ? 1 : 0.5 }}><td><b>{z.name}</b></td><td className="num">{money(z.fee_cents, cur)} fee</td><td className="num">{money(z.min_cents, cur)} minimum</td>
        <td style={{ textAlign: 'right' }}><button className="btn sm ghost" onClick={() => setDraft({ id: z.id, name: z.name, fee: (z.fee_cents / 100).toFixed(2), min: (z.min_cents / 100).toFixed(2), points: z.points })}>Edit</button><button className="btn sm ghost" onClick={() => api(`/staff/delivery-zones/${z.id}`, { method: 'PUT', body: { name: z.name, points: z.points, feeCents: z.fee_cents, minCents: z.min_cents, active: !z.active } }).then(reload)}>{z.active ? 'Turn off' : 'Turn on'}</button><button className="btn sm ghost" onClick={() => confirm(`Delete ${z.name}?`) && api(`/staff/delivery-zones/${z.id}`, { method: 'DELETE' }).then(reload)}>Delete</button></td></tr>)}</tbody></table></section>}
    </>
  );
}
/** Online checkout: shows the zone fee for the typed address, or that it's outside the area. */
export function useDeliveryQuote(address, enabled) {
  const [q, setQ] = useState(null);
  useEffect(() => {
    if (!enabled || !address || address.length < 8) { setQ(null); return undefined; }
    const t = setTimeout(() => api('/o/delivery-quote', { method: 'POST', body: { address } }).then(setQ).catch(() => setQ(null)), 700);
    return () => clearTimeout(t);
  }, [address, enabled]);
  return q;
}

/* ================= Catering follow-up (public /rate/:token + list) ================= */
/** The public rating page. Catering orders use /api/i/<token>/feedback; catering events (Scale for catering) use
 * /api/catering-rate/<token> (route /rate-event/:token). */
export function RateCatering({ event = false }: { event?: boolean } = {}) {
  const { token } = useParams();
  const path = event ? `/catering-rate/${token}` : `/i/${token}/feedback`;
  const [d, setD] = useState(null); const [rating, setRating] = useState(0); const [comment, setComment] = useState(''); const [sent, setSent] = useState(null); const [err, setErr] = useState('');
  useEffect(() => { api(path).then((x) => { setD(x); applyAccent(x.business.accent); }).catch((e) => setErr(e.message)); }, [path]);
  if (!d) return <div className="guest">{err && <main className="guest-in"><h1>{err}</h1></main>}</div>;
  const send = () => api(path, { method: 'POST', body: { rating, comment: comment || undefined } }).then(setSent).catch((e) => setErr(e.message));
  return (
    <div className="guest">
      <div className="guest-bg"><Aurora colorStops={[d.business.accent, '#2a1f55', d.business.accent]} amplitude={0.5} speed={0.3} mouseInteraction={false} /></div>
      <main className="guest-in">
        <Puck state="buzzed" size={44} />
        <h1>{sent || d.rated ? 'Thank you!' : d.name ? `How was your catering, ${d.name.split(' ')[0]}?` : 'How was your catering?'}</h1>
        {sent || d.rated ? (
          <div className="stack" style={{ width: '100%' }}>
            <p>We read every note.</p>
            {sent?.review && <a className="btn primary lg block" href={sent.review} target="_blank" rel="noreferrer">Share it in a review</a>}
            <a className="btn lg block" href={d.rebook}>Plan your next event</a>
          </div>
        ) : (
          <div className="card stack" style={{ width: '100%' }}>
            <span className="muted">{d.title}</span>
            <div className="stars" role="radiogroup" aria-label="Rating">{[1, 2, 3, 4, 5].map((n) => <button key={n} type="button" className={`star ${n <= rating ? 'on' : ''}`} role="radio" aria-checked={n === rating} aria-label={`${n} star${n === 1 ? '' : 's'}`} onClick={() => setRating(n)}>★</button>)}</div>
            <textarea className="input" rows={3} placeholder="Anything we should know? (optional)" value={comment} onChange={(e) => setComment(e.target.value)} maxLength={800} />
            {err && <div className="lock-msg">{err}</div>}
            <button className="btn primary lg block" disabled={!rating} onClick={send}>Send</button>
          </div>
        )}
      </main>
    </div>
  );
}
export function CateringFeedback() {
  const [list] = useLive(['invoices'], () => api('/staff/catering-feedback').catch(() => []));
  const rated = (list || []).filter((f) => f.rating);
  if (!rated.length) return null;
  return (
    <section className="panel" style={{ marginTop: 18 }}><div className="panel-h"><h3 className="grow">Catering ratings</h3><span className="chip teal">{(rated.reduce((a, f) => a + f.rating, 0) / rated.length).toFixed(1)} average</span></div>
      <table className="list"><tbody>{rated.map((f) => <tr key={f.invoice_id}><td><b>{f.customer_name}</b><div className="dim" style={{ fontSize: 12 }}>{f.title}</div></td><td>{'★'.repeat(f.rating)}<span className="dim">{'★'.repeat(5 - f.rating)}</span></td><td className="muted" style={{ fontSize: 13.5 }}>{f.comment}</td></tr>)}</tbody></table>
    </section>
  );
}

/* ================= Settings panel ================= */
export function DeskPanel({ f, setF }: { f?: any; setF?: any; }) {
  const flag = (k) => (e) => setF({ ...f, [k]: e.target.checked ? '1' : '0' });
  return (
    <section className="panel"><div className="panel-h"><h3>Time clock and follow-ups</h3></div><div className="panel-b stack">
      <label className="field"><span>Message on the time clock screen (optional)</span><input className="input" value={f.clock_message} onChange={(e) => setF({ ...f, clock_message: e.target.value })} maxLength={120} placeholder="Wash your hands before your shift" /></label>
      <label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={f.app_punch === '1'} onChange={flag('app_punch')} /> Let staff clock in and out from their own phone (My shifts). Off means PIN at the lock screen or time clock only.</label>
      <label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={f.catering_followup === '1'} onChange={flag('catering_followup')} /> Email catering customers a thank-you and rating request the day after their event</label>
    </div></section>
  );
}
