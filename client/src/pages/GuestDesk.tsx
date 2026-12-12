// Round 35 (guest desk): house accounts, today's waitlist and bookings checked against the guest watch list, check-back
// reminders after food comes out, and the list of guests waiting for a booking time to open.
import { useCallback, useEffect, useState } from 'react';
import { api, money } from '../lib';
import { Modal, useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';

const run = (toast: any, p: Promise<any>, ok?: string) => p.then((r) => { if (ok) toast(ok, 'ok'); return r; }).catch((e) => { toast(e.message, 'err'); });
const Empty = ({ title, children }: { title: string; children?: any }) => <div className="panel empty"><b>{title}</b><span>{children}</span></div>;
const Stats = ({ items }: { items: [any, string][] }) => (
  <div className="grid-2" style={{ gridTemplateColumns: `repeat(${items.length}, 1fr)`, marginBottom: 16 }}>{items.map(([v, l]) => <section key={l} className="panel stat"><b>{v}</b><span>{l}</span></section>)}</div>
);
const F = ({ label, children, grow = true }: { label: string; children: any; grow?: boolean }) => <label className={`field${grow ? ' grow' : ''}`}><span>{label}</span>{children}</label>;
const nice = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const when = (ts: string) => new Date(`${ts.replace(' ', 'T')}Z`).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const clock = (ts: string) => new Date(`${ts.replace(' ', 'T')}Z`).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const thisMonth = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
const monthName = (m: string) => new Date(`${m}-15T12:00:00Z`).toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });
const shiftMonth = (m: string, n: number) => { const [y, mo] = m.split('-').map(Number); const d = new Date(Date.UTC(y, mo - 1 + n, 15)); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`; };

/* ================= house accounts ================= */
export function HouseAccounts() {
  const toast = useToast();
  const { can } = useCC();
  const [d, reload] = useLive(['accounts'], () => api('/staff/house-accounts'));
  const [edit, setEdit] = useState<any>(null);
  const [open, setOpen] = useState<any>(null);
  const [charge, setCharge] = useState<any>(null);
  if (!d) return null;
  const mgr = can('manager');
  return (
    <>
      <PageHead title="House accounts" sub="Businesses and regulars who eat now and pay later. Put an open order on their account, then send a monthly statement and record their payments.">
        {mgr && <button className="btn primary" onClick={() => setEdit({})}>New account</button>}
      </PageHead>
      <Stats items={[[d.list.filter((a: any) => a.active).length, 'open accounts'], [money(d.owedCents), 'owed to you'], [d.list.filter((a: any) => a.overLimit).length, 'over their limit']]} />
      {!d.list.length ? <Empty title="No house accounts yet">Add one for a business that orders lunch often, a landlord, or a regular you trust to pay monthly.</Empty> : (
        <section className="panel"><table className="list"><thead><tr><th>Account</th><th>Contact</th><th className="num">Owes</th><th className="num">Limit</th><th>Last charge</th><th /></tr></thead>
          <tbody>{d.list.map((a: any) => (
            <tr key={a.id} className={a.active ? '' : 'dim'}><td><b>{a.name}</b>{!a.active && ' (closed)'}{a.note && <div className="dim" style={{ fontSize: 12 }}>{a.note}</div>}</td>
              <td>{a.contact || '-'}{a.phone && <div className="dim" style={{ fontSize: 12 }}>{a.phone}</div>}</td>
              <td className="num"><b>{money(a.balanceCents)}</b>{a.overLimit && <span className="chip rose" style={{ marginLeft: 6 }}>over</span>}</td>
              <td className="num">{a.limitCents ? `${money(a.limitCents)} (${money(a.availableCents)} left)` : 'none'}</td><td>{a.lastChargeAt ? when(a.lastChargeAt) : '-'}</td>
              <td className="num"><div className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>{a.active && <button className="btn sm primary" onClick={() => setCharge(a)}>Charge an order</button>}
                {mgr && <button className="btn sm" onClick={() => setOpen(a)}>Statement</button>}{mgr && <button className="btn sm" onClick={() => setEdit(a)}>Edit</button>}</div></td></tr>
          ))}</tbody></table></section>
      )}
      {edit && <AccountForm a={edit} toast={toast} onClose={() => { setEdit(null); reload(); }} />}
      {charge && <ChargeOrder a={charge} toast={toast} onClose={() => { setCharge(null); reload(); }} />}
      {open && <Statement a={open} toast={toast} onClose={() => { setOpen(null); reload(); }} />}
    </>
  );
}
function AccountForm({ a, toast, onClose }: { a: any; toast: any; onClose: () => void }) {
  const [f, setF] = useState<any>({ name: a.name || '', contact: a.contact || '', email: a.email || '', phone: a.phone || '', limit: a.limitCents ? (a.limitCents / 100).toFixed(2) : '', note: a.note || '', active: a.active ?? true });
  const save = () => {
    const body: any = { name: f.name, contact: f.contact, email: f.email, phone: f.phone, note: f.note, limitCents: Math.round(Number(String(f.limit).replace(/[^\d.]/g, '')) * 100) || 0 };
    if (a.id) body.active = f.active;
    run(toast, api(a.id ? `/staff/house-accounts/${a.id}` : '/staff/house-accounts', { method: a.id ? 'PUT' : 'POST', body }), 'Saved').then((r) => r && onClose());
  };
  return (
    <Modal title={a.id ? `Edit ${a.name}` : 'New house account'} onClose={onClose} width={520}>
      <div className="stack">
        <F label="Account name"><input className="input" maxLength={80} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Harbor Realty" /></F>
        <div className="row"><F label="Contact person"><input className="input" maxLength={80} value={f.contact} onChange={(e) => setF({ ...f, contact: e.target.value })} /></F>
          <F label="Phone"><input className="input" maxLength={20} value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} /></F></div>
        <F label="Email for statements"><input className="input" type="email" maxLength={120} value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></F>
        <div className="row"><F label="Credit limit (empty is no limit)" grow={false}><input className="input" style={{ width: 140 }} inputMode="decimal" value={f.limit} onChange={(e) => setF({ ...f, limit: e.target.value })} /></F>
          <F label="Note"><input className="input" maxLength={300} value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} placeholder="Net 30, PO number required" /></F></div>
        {a.id && <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} />Open for new charges</label>}
        <div className="row"><span className="grow" /><button className="btn primary" disabled={!f.name.trim()} onClick={save}>Save</button></div>
      </div>
    </Modal>
  );
}
function ChargeOrder({ a, toast, onClose }: { a: any; toast: any; onClose: () => void }) {
  const [orders] = useLive(['orders'], () => api('/staff/orders'));
  const [pick, setPick] = useState<any>(null);
  const [tip, setTip] = useState('');
  const [note, setNote] = useState('');
  const list = (orders || []).filter((o: any) => !o.prepaid && !o.paid_at);
  const go = () => run(toast, api(`/staff/house-accounts/${a.id}/charge`, { method: 'POST', body: { orderId: pick.id, tipCents: Math.round(Number(tip.replace(/[^\d.]/g, '')) * 100) || 0, note } }), `#${pick.number} charged to ${a.name}`).then((r) => r && onClose());
  return (
    <Modal title={`Charge to ${a.name}`} onClose={onClose} width={560}>
      <div className="stack">
        {a.limitCents > 0 && <span className="dim">{money(a.availableCents)} left of a {money(a.limitCents)} limit.</span>}
        {!list.length ? <span className="dim">No open orders to charge.</span> : (
          <div className="stack" style={{ gap: 6, maxHeight: 300, overflow: 'auto' }}>{list.map((o: any) => {
            const due = o.subtotal_cents - o.discount_cents + o.tax_cents + (o.fee_cents || 0) - (o.gift_cents || 0);
            return <button key={o.id} className={`btn ${pick?.id === o.id ? 'primary' : ''}`} style={{ justifyContent: 'space-between' }} onClick={() => setPick(o)}><span>#{o.number}{o.table_label ? ` · Table ${o.table_label}` : o.customer_name ? ` · ${o.customer_name}` : ''}</span><b>{money(due)}</b></button>;
          })}</div>
        )}
        <div className="row"><F label="Tip" grow={false}><input className="input" style={{ width: 110 }} inputMode="decimal" value={tip} onChange={(e) => setTip(e.target.value)} /></F>
          <F label="Note on the statement"><input className="input" maxLength={120} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Signed by J. Park, PO 4471" /></F></div>
        <div className="row"><span className="grow" /><button className="btn primary" disabled={!pick} onClick={go}>Charge {pick ? `#${pick.number}` : ''}</button></div>
      </div>
    </Modal>
  );
}
function Statement({ a, toast, onClose }: { a: any; toast: any; onClose: () => void }) {
  const [month, setMonth] = useState(thisMonth());
  const [s, reload] = useLive(['accounts'], () => api(`/staff/house-accounts/${a.id}?month=${month}`), [month]);
  const [p, setP] = useState({ amount: '', method: 'check', reference: '' });
  if (!s) return null;
  const pay = () => run(toast, api(`/staff/house-accounts/${a.id}/payments`, { method: 'POST', body: { amountCents: Math.round(Number(p.amount.replace(/[^\d.]/g, '')) * 100) || 0, method: p.method, reference: p.reference } }), 'Payment recorded').then((r) => { if (r) { setP({ ...p, amount: '', reference: '' }); reload(); } });
  const rows = [...s.charges.map((c: any) => ({ ...c, t: 'c' })), ...s.payments.map((x: any) => ({ ...x, t: 'p' }))].sort((x: any, y: any) => (x.at < y.at ? -1 : 1));
  return (
    <Modal title={`${s.account.name}: ${monthName(month)}`} onClose={onClose} width={680}>
      <div className="row" style={{ marginBottom: 10 }}><button className="btn sm" onClick={() => setMonth(shiftMonth(month, -1))}>Previous</button><button className="btn sm" disabled={month >= thisMonth()} onClick={() => setMonth(shiftMonth(month, 1))}>Next</button><span className="grow" />
        <button className="btn sm" onClick={() => window.print()}>Print</button>
        <button className="btn sm" disabled={!s.account.email} title={s.account.email ? '' : 'Add an email to the account first'} onClick={() => run(toast, api(`/staff/house-accounts/${a.id}/send`, { method: 'POST', body: { month } }), 'Statement emailed')}>Email</button></div>
      <Stats items={[[money(s.openingCents), 'from before'], [money(s.chargedCents), 'charged'], [money(s.paidCents), 'paid'], [money(s.closingCents), 'balance']]} />
      <table className="list"><tbody>{rows.length ? rows.map((x: any) => (
        <tr key={`${x.t}${x.id}`}><td>{nice(x.day)}</td><td>{x.t === 'c' ? `Order #${x.number ?? x.orderId}${x.note ? `, ${x.note}` : ''}` : `Payment by ${x.method}${x.reference ? ` ${x.reference}` : ''}`}</td><td className="dim">{x.by}</td>
          <td className="num">{x.t === 'c' ? money(x.amountCents) : `-${money(x.amountCents)}`}</td>
          <td className="num">{x.t === 'p' && <button className="btn sm" onClick={() => run(toast, api(`/staff/house-accounts/payments/${x.id}`, { method: 'DELETE' }), 'Payment removed').then(reload)}>Undo</button>}</td></tr>
      )) : <tr><td className="dim">Nothing this month.</td></tr>}</tbody></table>
      <div className="row" style={{ alignItems: 'flex-end', marginTop: 12 }}>
        <F label="Payment received" grow={false}><input className="input" style={{ width: 120 }} inputMode="decimal" value={p.amount} onChange={(e) => setP({ ...p, amount: e.target.value })} /></F>
        <F label="How" grow={false}><select className="input" value={p.method} onChange={(e) => setP({ ...p, method: e.target.value })}><option value="check">Check</option><option value="transfer">Bank transfer</option><option value="card">Card</option><option value="cash">Cash</option></select></F>
        <F label="Reference"><input className="input" maxLength={60} value={p.reference} onChange={(e) => setP({ ...p, reference: e.target.value })} placeholder="Check #1042" /></F>
        <button className="btn primary" disabled={!p.amount} onClick={pay}>Record</button>
      </div>
    </Modal>
  );
}

/* ================= watch list: today ================= */
const LEVELS: Record<string, [string, string]> = { ban: ['rose', 'Do not serve'], warn: ['amber', 'Heads up'], note: ['blue', 'Note'] };
/** Banner for the waitlist and bookings pages: anyone waiting or booked today who is on the guest watch list. */
export function WatchToday() {
  const [d] = useLive(['guests', 'bookings', 'office'], () => api('/staff/watch/today'));
  if (!d?.list?.length) return null;
  return (
    <section className="panel" style={{ marginBottom: 12, borderLeft: '4px solid var(--rose, #e5484d)' }}><div className="panel-b stack" style={{ gap: 6 }}>
      <b>On the watch list today</b>
      {d.list.map((x: any) => (
        <div key={`${x.kind}${x.id}${x.watchId}`} className="row" style={{ gap: 8, flexWrap: 'wrap' }}><span className={`chip ${LEVELS[x.level]?.[0] || ''}`}>{LEVELS[x.level]?.[1] || x.level}</span>
          <span><b>{x.name}</b>, party of {x.partySize}, {x.kind === 'booking' ? `booked for ${x.when.slice(11, 16)}` : `waiting since ${clock(x.when)}`}. {x.reason}</span></div>
      ))}
    </div></section>
  );
}

/* ================= check-backs ================= */
export function CheckBacks() {
  const toast = useToast();
  const { can } = useCC();
  const [all, setAll] = useState(false);
  const [d, reload] = useLive(['checkbacks', 'orders'], () => api(`/staff/checkbacks${all ? '' : '?mine=1'}`), [all]);
  const [rep] = useLive(['checkbacks'], () => (can('manager') ? api('/staff/checkbacks/report') : Promise.resolve(null)));
  if (!d) return null;
  return (
    <>
      <PageHead title="Check-backs" sub={d.minutes ? `A couple of minutes after food comes out, ask the table how everything is. Each server gets a phone nudge ${d.minutes} minutes after their table's food is ready.` : 'Check-back reminders are off. Turn them on in Settings.'}>
        {can('manager') && <select className="input" style={{ width: 'auto' }} value={all ? 'all' : 'mine'} onChange={(e) => setAll(e.target.value === 'all')}><option value="mine">My tables</option><option value="all">Everyone's tables</option></select>}
      </PageHead>
      {!d.list.length ? <Empty title="Nothing to check on">When food goes out to one of your tables, it shows up here.</Empty> : (
        <section className="panel"><table className="list"><thead><tr><th>Table</th><th>Order</th>{!d.mine && <th>Server</th>}<th>Food out</th><th>Check back by</th><th /></tr></thead>
          <tbody>{d.list.map((c: any) => (
            <tr key={c.orderId}><td><b>{c.table}</b></td><td>#{c.number}</td>{!d.mine && <td>{c.server || '-'}</td>}<td>{clock(c.readyAt)}</td>
              <td>{c.due ? <span className="chip amber">{c.overdueMinutes ? `${c.overdueMinutes} min ago` : 'now'}</span> : clock(c.dueAt)}</td>
              <td className="num"><button className="btn sm primary" onClick={() => run(toast, api(`/staff/checkbacks/${c.orderId}/done`, { method: 'POST' })).then(reload)}>Checked</button></td></tr>
          ))}</tbody></table></section>
      )}
      {rep && rep.total > 0 && (
        <section className="panel" style={{ marginTop: 16 }}><div className="panel-h"><h3>Last two weeks: {rep.ratePct}% checked back</h3></div>
          <table className="list"><thead><tr><th>Server</th><th className="num">Tables</th><th className="num">Checked back</th><th className="num">Within 5 min of the nudge</th><th className="num">Average after food out</th></tr></thead>
            <tbody>{rep.list.map((x: any) => <tr key={x.userId ?? 0}><td>{x.name}</td><td className="num">{x.total}</td><td className="num">{x.ratePct}%</td><td className="num">{x.onTime}</td><td className="num">{x.avgMinutes === null ? '-' : `${x.avgMinutes} min`}</td></tr>)}</tbody></table></section>
      )}
    </>
  );
}
export function CheckbackPanel({ f, setF }: { f?: any; setF?: any }) {
  return (
    <section className="panel"><div className="panel-h"><h3>Check-backs</h3></div><div className="panel-b stack">
      <F label="Minutes after food is ready to nudge the server (0 is off)" grow={false}><input className="input" type="number" min={0} max={30} style={{ width: 110 }} value={f.checkback_minutes} onChange={(e) => setF({ ...f, checkback_minutes: e.target.value })} /></F>
      <span className="dim" style={{ fontSize: 12.5 }}>Two minutes or two bites. The server of the table's section gets a phone alert, and the Check-backs page shows each server's rate.</span>
    </div></section>
  );
}

/* ================= booking waitlist ================= */
export function BookingWishes() {
  const [d] = useLive(['bookings'], () => api('/staff/booking-wishes'));
  if (!d) return null;
  return (
    <>
      <PageHead title="Waiting for a booking" sub="Guests who wanted a time that was full. When someone cancels and a time in their range opens, they get a phone alert and an email straight away, first come first served." />
      {!d.list.length ? <Empty title="Nobody is waiting">On a full day, guests booking online can ask to be told if a time opens.</Empty> : (
        <section className="panel"><table className="list"><thead><tr><th>Day</th><th>Times</th><th className="num">Party</th><th>Guest</th><th>Status</th></tr></thead>
          <tbody>{d.list.map((w: any) => (
            <tr key={w.id}><td>{nice(w.day)}</td><td>{w.from} to {w.to}</td><td className="num">{w.partySize}</td><td>{w.customer}<div className="dim" style={{ fontSize: 12 }}>{[w.phone, w.email].filter(Boolean).join(' · ')}</div></td>
              <td>{w.status === 'notified' ? <span className="chip teal">Told {w.slot} opened</span> : <span className="chip">Waiting</span>}</td></tr>
          ))}</tbody></table></section>
      )}
    </>
  );
}

/** Customer side (account page): ask to be told when a time opens on a full day. */
export function WishForm({ date, onDone }: { date: string; onDone?: () => void }) {
  const toast = useToast();
  const [f, setF] = useState({ from: '17:00', to: '20:00', partySize: 2 });
  const [sent, setSent] = useState(false);
  if (sent) return <span className="muted">You're on the list. We'll tell you the moment a time opens.</span>;
  const go = () => run(toast, api('/c/bookings/wishes', { method: 'POST', body: { date, ...f } })).then((r) => { if (r) { setSent(true); onDone?.(); } });
  return (
    <div className="stack" style={{ gap: 8 }}>
      <span>Tell me if a time opens between</span>
      <div className="row" style={{ gap: 8, alignItems: 'center' }}>
        <input className="input" type="time" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} style={{ width: 'auto' }} /><span>and</span>
        <input className="input" type="time" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} style={{ width: 'auto' }} />
        <select className="input" value={f.partySize} onChange={(e) => setF({ ...f, partySize: Number(e.target.value) })} style={{ width: 'auto' }}>{Array.from({ length: 12 }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n} {n === 1 ? 'person' : 'people'}</option>)}</select>
        <button className="btn" onClick={go}>Notify me</button>
      </div>
    </div>
  );
}
export function MyWishes({ tick = 0 }: { tick?: number }) {
  const toast = useToast();
  const [d, setD] = useState<any>(null);
  const reload = useCallback(() => { api('/c/bookings/wishes').then(setD).catch(() => setD({ list: [] })); }, []);
  useEffect(() => { reload(); }, [reload, tick]);
  if (!d?.list?.length) return null;
  return (
    <div className="stack" style={{ gap: 6 }}>
      <b>Waiting for a time</b>
      {d.list.map((w: any) => (
        <div key={w.id} className="row" style={{ gap: 8 }}><span className="grow">{nice(w.day)}, {w.from} to {w.to}{w.status === 'notified' ? `: ${w.slot} opened. Book it now.` : ''}</span>
          <button className="btn sm" onClick={() => run(toast, api(`/c/bookings/wishes/${w.id}`, { method: 'DELETE' })).then(reload)}>Remove</button></div>
      ))}
    </div>
  );
}
