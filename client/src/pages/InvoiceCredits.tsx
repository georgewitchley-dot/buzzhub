// Round 61: credit notes on invoices and reminders for unpaid invoices (Catering page, and read-only for an accountant).
// POST/GET /staff/invoices/:id/credits, PUT /staff/invoices/:id/remind, POST /staff/invoices/remind-check, setting
// invoice_reminders. A credit note prints as a clean page (Print or save as PDF), like the catering invoice.
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, money } from '../lib';
import { Modal, useToast } from '../ui';
import { useCC } from './CommandCenter';

const longDay = (d: string) => (d ? new Date(`${d.slice(0, 10)}T12:00:00`).toLocaleDateString([], { year: 'numeric', month: 'long', day: 'numeric' }) : '');
const dollars = (v: string) => Math.round(Number(String(v).replace(/[^\d.-]/g, '') || 0) * 100);

/** The printable credit note, shown over the page. */
function CreditNote({ d, credit, onClose }: { d: any; credit: any; onClose: () => void }) {
  useEffect(() => { document.body.classList.add('invoice-open'); return () => document.body.classList.remove('invoice-open'); }, []);
  const m = (c: number) => money(c, d.currency);
  const inv = d.invoice;
  return createPortal(
    <div className="invoice-page">
      <div className="invoice-bar no-print">
        <button className="btn primary" onClick={() => window.print()}>Print or save as PDF</button>
        <span className="grow" />
        <button className="btn ghost" onClick={onClose}>Close</button>
      </div>
      <div className="invoice-doc">
        <div className="invoice-head">
          <div>
            <h2 style={{ margin: 0 }}>{d.business.name}</h2>
            {d.business.address && <div style={{ whiteSpace: 'pre-line' }}>{d.business.address}</div>}
            {d.business.phone && <div>{d.business.phone}</div>}
          </div>
          <div style={{ textAlign: 'right' }}>
            <h1 style={{ margin: 0 }}>Credit note</h1>
            <div>No. {credit.number}</div>
            <div>Date: {longDay(credit.at)}</div>
          </div>
        </div>
        <div className="invoice-two">
          <div><div className="invoice-label">For</div><b>{inv.customerName}</b>{inv.email && <div>{inv.email}</div>}</div>
          <div><div className="invoice-label">Against invoice</div><b>{inv.title}</b>{inv.eventDate && <div>{longDay(inv.eventDate)}</div>}</div>
        </div>
        <table className="invoice-table">
          <thead><tr><th>Description</th><th className="num">Amount</th></tr></thead>
          <tbody>
            <tr><td>{credit.reason}</td><td className="num">{m(credit.amountCents)}</td></tr>
            <tr className="invoice-total"><td className="num">Credit</td><td className="num">{m(credit.amountCents)}</td></tr>
            <tr><td className="num">Invoice total</td><td className="num">{m(inv.totalCents)}</td></tr>
            {inv.paidCents > 0 && <tr><td className="num">Paid</td><td className="num">-{m(inv.paidCents)}</td></tr>}
            <tr><td className="num">All credits on this invoice</td><td className="num">-{m(inv.creditedCents)}</td></tr>
            <tr className="invoice-total"><td className="num">{inv.dueCents > 0 ? 'Still owed' : 'Balance'}</td><td className="num">{m(inv.dueCents)}</td></tr>
          </tbody>
        </table>
        <p>This credit lowers what you owe on the invoice above. No payment is needed for the credited amount.</p>
      </div>
    </div>,
    document.body,
  );
}

/** The credits on one invoice, each with Print; managers can issue a new one (not an accountant: ro). */
export function InvoiceCredits({ inv, ro = false, onClose }: { inv: any; ro?: boolean; onClose: () => void }) {
  const toast = useToast();
  const [d, setD] = useState<any>(null);
  const [f, setF] = useState({ amount: '', reason: '' });
  const [busy, setBusy] = useState(false);
  const [print, setPrint] = useState<any>(null);
  const load = () => api(`/staff/invoices/${inv.id}/credits`).then((x) => { setD(x); setF((o) => ({ ...o, amount: o.amount || (x.leftCents / 100).toFixed(2) })); }).catch((e: any) => toast(e.message, 'err'));
  useEffect(() => { load(); }, [inv.id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!d) return null;
  const cur = d.currency;
  const issue = async () => {
    if (!confirm(`Issue a credit of ${money(dollars(f.amount), cur)} on ${inv.title}?`)) return;
    setBusy(true);
    try {
      const r = await api(`/staff/invoices/${inv.id}/credits`, { method: 'POST', body: { amountCents: dollars(f.amount), reason: f.reason } });
      toast(`Credit note ${r.number} issued.${r.status === 'paid' ? ' Nothing is owed on this invoice now.' : ''}`, 'ok');
      setF({ amount: '', reason: '' }); await load();
    } catch (e: any) { toast(e.message, 'err'); }
    setBusy(false);
  };
  const canIssue = !ro && !['draft', 'cancelled'].includes(d.invoice.status) && d.leftCents > 0;
  return (
    <Modal title={`Credits on ${inv.title}`} onClose={onClose} width={560}>
      <div className="stack">
        <div className="totals"><div><span>Invoice total</span><span>{money(d.invoice.totalCents, cur)}</span></div><div><span>Paid</span><span>{money(d.invoice.paidCents, cur)}</span></div>
          <div><span>Credited</span><span>{money(d.invoice.creditedCents, cur)}</span></div><div className="grand"><span>Still owed</span><span>{money(d.invoice.dueCents, cur)}</span></div></div>
        {d.credits.length === 0 ? <span className="muted">No credits on this invoice yet.</span> : (
          <table className="list"><tbody>{d.credits.map((c: any) => (
            <tr key={c.id}><td><b>{c.number}</b><div className="dim" style={{ fontSize: 12.5 }}>{longDay(c.at)}{c.by ? `, ${c.by}` : ''}</div></td><td>{c.reason}</td><td className="num">{money(c.amountCents, cur)}</td>
              <td style={{ textAlign: 'right' }}><button className="btn sm" onClick={() => setPrint(c)}>Print</button></td></tr>
          ))}</tbody></table>
        )}
        {canIssue && <>
          <b>Issue a credit</b>
          <span className="muted" style={{ fontSize: 13.5 }}>Instead of cancelling, take part or all of what is left ({money(d.leftCents, cur)}) off the invoice. The client owes that much less, and the credit note can be printed for them.</span>
          <div className="row"><label className="field" style={{ width: 130 }}><span>Amount</span><input className="input" inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></label>
            <label className="field grow"><span>What it is for</span><input className="input" value={f.reason} maxLength={200} placeholder="Ten fewer guests than planned" onChange={(e) => setF({ ...f, reason: e.target.value })} /></label></div>
          <button className="btn primary block" disabled={busy || dollars(f.amount) <= 0 || !f.reason.trim()} onClick={issue}>{busy ? 'Saving…' : 'Issue the credit'}</button>
        </>}
      </div>
      {print && <CreditNote d={d} credit={print} onClose={() => setPrint(null)} />}
    </Modal>
  );
}

/** Reminders for unpaid invoices (setting invoice_reminders) with "Check now". */
export function InvoiceReminders({ onChecked }: { onChecked?: () => void }) {
  const toast = useToast();
  const { settings, reloadSettings, user } = useCC() as any;
  const on = settings.invoice_reminders === '1';
  const canSet = user?.role === 'owner' || user?.role === 'manager';
  const toggle = async (v: boolean) => {
    try { await api('/staff/settings', { method: 'PUT', body: { invoice_reminders: v ? '1' : '0' } }); toast(v ? 'Reminders are on.' : 'Reminders are off.', 'ok'); reloadSettings?.(); onChecked?.(); } catch (e: any) { toast(e.message, 'err'); }
  };
  const check = async () => {
    try {
      const r = await api('/staff/invoices/remind-check', { method: 'POST', body: {} });
      toast(r.count ? `${r.count} reminder${r.count === 1 ? '' : 's'} sent.` : r.emailEnabled ? 'No reminders due right now.' : 'Email is not set up yet, so no reminders can go out.', 'ok');
      onChecked?.();
    } catch (e: any) { toast(e.message, 'err'); }
  };
  if (!canSet) return null;
  return (
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-b row" style={{ gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
        <label className="row grow" style={{ gap: 8, fontSize: 14 }}><input type="checkbox" checked={on} onChange={(e) => toggle(e.target.checked)} />
          <span>Remind clients about unpaid invoices<div className="dim" style={{ fontSize: 12.5 }}>A polite email 3, 7 and 14 days after the due date while money is still owed, with the amount and the link to pay. Only for invoices with a due date and the client's email. You can turn it off for one invoice.</div></span></label>
        {on && <button className="btn sm" onClick={check}>Check now</button>}
      </div>
    </section>
  );
}
