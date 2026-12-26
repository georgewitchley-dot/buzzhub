// Round 64: client account statements and unpaid invoices by age (Catering page).
// GET /staff/invoices/statement?customer=&month=, /staff/invoices/statement.csv, POST /staff/invoices/statement/send,
// GET /staff/invoices/aging, setting invoice_statements_monthly.
import { useEffect, useState } from 'react';
import { api, money, withLoc } from '../lib';
import { Modal, useToast } from '../ui';
import { useCC, useLive } from './CommandCenter';

/** The client key the server uses: the invoice's email, or "name:" + the name when there is no email. */
export function clientKey(inv: any): string {
  const e = String(inv.email || '').trim().toLowerCase();
  if (e) return e;
  return `name:${String(inv.customer_name || '').trim().toLowerCase().split(/\s+/).filter(Boolean).join(' ')}`;
}

const thisMonth = () => new Date().toISOString().slice(0, 7);
const shiftMonth = (ym: string, n: number) => { const d = new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)) - 1 + n, 1)); return d.toISOString().slice(0, 7); };
const MON3 = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const shortDay = (d: string) => `${MON3[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;

/** The statement window: month arrows, the lines with a running balance, CSV download and Send. */
export function StatementModal({ customer, name, onClose }: { customer: string; name?: string; onClose: () => void }) {
  const toast = useToast();
  const { settings, user } = useCC() as any;
  const cur = settings.currency;
  const [month, setMonth] = useState<string | null>(null);
  const [d, setD] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const load = () => api(`/staff/invoices/statement?customer=${encodeURIComponent(customer)}${month ? `&month=${month}` : ''}`).then(setD).catch((e) => toast(e.message, 'err'));
  useEffect(() => { load(); }, [customer, month]); // eslint-disable-line react-hooks/exhaustive-deps
  const ym = d?.month || month || thisMonth();
  const bal = (c: number) => (c < 0 ? `${money(-c, cur)} in credit` : money(c, cur));
  const canSend = user?.role === 'owner' || user?.role === 'manager';
  const send = async () => {
    if (!confirm(`Email the ${d.monthName} statement to ${d.email}?`)) return;
    setBusy(true);
    try { await api('/staff/invoices/statement/send', { method: 'POST', body: { customer, month: ym } }); toast(`Statement emailed to ${d.email}.`, 'ok'); load(); } catch (e: any) { toast(e.message, 'err'); }
    setBusy(false);
  };
  return (
    <Modal title={`Statement for ${d?.name || name || 'this client'}`} onClose={onClose} width={720}>
      <div className="row" style={{ gap: 8, alignItems: 'center', marginBottom: 12 }}>
        <button className="btn sm ghost" onClick={() => setMonth(shiftMonth(ym, -1))} aria-label="Month before">‹</button>
        <b style={{ minWidth: 140, textAlign: 'center' }}>{d?.monthName || ym}</b>
        <button className="btn sm ghost" disabled={ym >= thisMonth()} onClick={() => setMonth(shiftMonth(ym, 1))} aria-label="Next month">›</button>
        <span className="grow" />
        {d && <a className="btn sm" href={withLoc(`/api/staff/invoices/statement.csv?customer=${encodeURIComponent(customer)}&month=${ym}`)}>Download CSV</a>}
        {d && canSend && <button className="btn sm primary" disabled={busy || !d.email || !d.emailEnabled} title={!d.email ? 'This client has no email address' : !d.emailEnabled ? "Email isn't set up" : ''} onClick={send}>Send to client</button>}
      </div>
      {!d ? <div className="muted">Loading…</div> : (
        <>
          {d.lastSent && <div className="dim" style={{ fontSize: 12.5, marginBottom: 8 }}>This statement was emailed to {d.lastSent.email}{d.lastSent.auto ? ' (monthly)' : ''}.</div>}
          {!d.email && <div className="dim" style={{ fontSize: 12.5, marginBottom: 8 }}>No email address on this client's invoices, so it can't be emailed. Download it instead.</div>}
          <table className="list">
            <thead><tr><th>Date</th><th>What</th><th className="num">Charged</th><th className="num">Paid or taken off</th><th className="num">Balance</th></tr></thead>
            <tbody>
              <tr><td className="muted">{shortDay(d.from)}</td><td><b>Balance at the start of the month</b></td><td /><td /><td className="num"><b>{bal(d.openingCents)}</b></td></tr>
              {d.lines.length === 0 && <tr><td /><td className="muted" colSpan={4}>Nothing new on this account this month.</td></tr>}
              {d.lines.map((l: any, i: number) => (
                <tr key={i}><td className="muted">{shortDay(l.date)}</td><td>{l.text}</td>
                  <td className="num">{l.chargeCents ? money(l.chargeCents, cur) : ''}</td><td className="num">{l.creditCents ? money(l.creditCents, cur) : ''}</td><td className="num">{bal(l.balanceCents)}</td></tr>
              ))}
              <tr><td className="muted">{shortDay(d.to)}</td><td><b>Balance at the end of the month</b></td><td className="num">{money(d.chargesCents, cur)}</td><td className="num">{money(d.creditsCents, cur)}</td><td className="num"><b>{bal(d.closingCents)}</b></td></tr>
            </tbody>
          </table>
          <div style={{ marginTop: 12, fontSize: 14 }}>
            {d.openInvoices.length === 0 ? <span className="muted">No unpaid invoices right now.</span> : (
              <>
                <b>Unpaid now: {money(d.owedNowCents, cur)}</b>
                {d.openInvoices.map((o: any) => (
                  <div key={o.id} className="row" style={{ gap: 8 }}><span className="grow">{o.title}: {money(o.dueCents, cur)}{o.dueDate ? `, due ${o.dueDate}` : ''}</span><a className="btn sm ghost" href={o.link} target="_blank" rel="noreferrer">View</a></div>
                ))}
              </>
            )}
          </div>
        </>
      )}
    </Modal>
  );
}

/** "Unpaid invoices by age" with a Statement button per client and the monthly statement switch. */
export function InvoiceAging() {
  const toast = useToast();
  const { settings, reloadSettings, user } = useCC() as any;
  const cur = settings.currency;
  const [d] = useLive(['invoices'], () => api('/staff/invoices/aging'));
  const [open, setOpen] = useState<any>(null);
  if (!d) return null;
  const mgr = user?.role === 'owner' || user?.role === 'manager';
  const monthly = settings.invoice_statements_monthly === '1';
  const toggle = async (on: boolean) => {
    try { await api('/staff/settings', { method: 'PUT', body: { invoice_statements_monthly: on ? '1' : '0' } }); toast(on ? 'Each client will get last month\'s statement on the 1st.' : 'Monthly statements are off.', 'ok'); reloadSettings?.(); } catch (e: any) { toast(e.message, 'err'); }
  };
  return (
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-h"><h3>Unpaid invoices by age</h3><span className="muted" style={{ fontSize: 13 }}>{d.text}</span></div>
      <div className="panel-b">
        <div className="kpis" style={{ marginBottom: 14 }}>{d.buckets.map((b: any) => (
          <div key={b.key} className="kpi"><div className="v" style={{ fontSize: '1.4rem', color: b.key !== 'current' && b.cents ? 'var(--dirty)' : undefined }}>{money(b.cents, cur)}</div><div className="l">{b.label}</div></div>
        ))}</div>
        {d.clients.length > 0 && (
          <table className="list"><thead><tr><th>Client</th><th className="num">Owed</th>{d.buckets.map((b: any) => <th key={b.key} className="num">{b.label}</th>)}<th>Oldest due</th><th /></tr></thead>
            <tbody>{d.clients.map((c: any) => (
              <tr key={c.customer}><td><b>{c.name}</b>{c.email && <div className="dim" style={{ fontSize: 12.5 }}>{c.email}</div>}</td><td className="num"><b>{money(c.owedCents, cur)}</b></td>
                {d.buckets.map((b: any) => <td key={b.key} className="num" style={{ color: b.key !== 'current' && c.buckets[b.key] ? 'var(--dirty)' : undefined }}>{c.buckets[b.key] ? money(c.buckets[b.key], cur) : ''}</td>)}
                <td className="muted">{c.oldestDueOn || ''}{c.daysLate > 0 ? ` (${c.daysLate} day${c.daysLate === 1 ? '' : 's'} late)` : ''}</td>
                <td style={{ textAlign: 'right' }}><button className="btn sm ghost" onClick={() => setOpen(c)}>Statement</button></td></tr>
            ))}</tbody></table>
        )}
        {mgr && (
          <label className="row dim" style={{ gap: 8, fontSize: 13, marginTop: 12 }}><input type="checkbox" checked={monthly} onChange={(e) => toggle(e.target.checked)} />
            Email each client last month's statement on the 1st of the month (with a spreadsheet and a link to each unpaid invoice)</label>
        )}
      </div>
      {open && <StatementModal customer={open.customer} name={open.name} onClose={() => setOpen(null)} />}
    </section>
  );
}
