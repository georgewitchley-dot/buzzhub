// Round 62: payment plans on invoices and the deposit reminder (Catering page).
// PUT/DELETE /staff/invoices/:id/plan, POST /staff/invoices/deposit-remind-check, setting invoice_deposit_reminder_days.
import { useState } from 'react';
import { api, money } from '../lib';
import { Modal, useToast } from '../ui';
import { useCC } from './CommandCenter';
import { PlanOutOfStep } from './InvoiceLateFees';

const dollars = (v: string) => Math.round(Number(String(v).replace(/[^\d.-]/g, '') || 0) * 100);
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const todayISO = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const STATUS: Record<string, [string, string]> = { paid: ['Paid', 'teal'], due: ['Next', 'blue'], late: ['Late', 'red'], upcoming: ['Coming up', ''] };

/** Split what is owed into equal payments, the last one taking the odd cents. */
function split(owed: number, count: number, first: string, gapDays: number) {
  const each = Math.floor(owed / count);
  return Array.from({ length: count }, (_, i) => ({ dueOn: addDays(first, i * gapDays), amount: ((i === count - 1 ? owed - each * (count - 1) : each) / 100).toFixed(2) }));
}

/** The plan in a small table (staff list and the window). */
export function PlanTable({ plan, currency }: { plan: any[]; currency?: string }) {
  return (
    <table className="list" style={{ fontSize: 13.5 }}>
      <thead><tr><th>#</th><th>Due</th><th className="num">Amount</th><th className="num">Paid</th><th /></tr></thead>
      <tbody>{plan.map((p) => (
        <tr key={p.n}><td>{p.n}</td><td>{p.dueOn}</td><td className="num">{money(p.amountCents, currency)}</td><td className="num">{money(p.paidCents, currency)}</td>
          <td><span className={`chip ${STATUS[p.status]?.[1] || ''}`}>{STATUS[p.status]?.[0] || p.status}</span></td></tr>
      ))}</tbody>
    </table>
  );
}

/** Set up, change or remove the payment plan of one invoice. */
export function InvoicePlanModal({ inv, onClose }: { inv: any; onClose: () => void }) {
  const toast = useToast();
  const { settings } = useCC() as any;
  const cur = settings.currency;
  const has = (inv.plan || []).length > 0;
  const locked = has && inv.plan.some((p: any) => p.n > 1 && p.paidCents > 0);
  const [count, setCount] = useState(3);
  const [gap, setGap] = useState(30);
  const [rows, setRows] = useState(() => split(inv.dueCents, 3, todayISO(), 30));
  const [busy, setBusy] = useState(false);
  const resplit = (c: number, g: number) => { setCount(c); setGap(g); setRows(split(inv.dueCents, c, rows[0]?.dueOn || todayISO(), g)); };
  const sum = rows.reduce((a, r) => a + dollars(r.amount), 0);
  const set = (i: number, k: 'dueOn' | 'amount', v: string) => setRows(rows.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  const save = async () => {
    setBusy(true);
    try {
      await api(`/staff/invoices/${inv.id}/plan`, { method: 'PUT', body: { instalments: rows.map((r) => ({ dueOn: r.dueOn, amountCents: dollars(r.amount) })) } });
      toast('Payment plan saved. The client sees it on their invoice page.', 'ok'); onClose();
    } catch (e: any) { toast(e.message, 'err'); } finally { setBusy(false); }
  };
  const remove = async () => {
    if (!confirm('Remove the payment plan? The client then owes the balance by the invoice due date.')) return;
    try { await api(`/staff/invoices/${inv.id}/plan`, { method: 'DELETE' }); toast('Payment plan removed.', 'ok'); onClose(); } catch (e: any) { toast(e.message, 'err'); }
  };
  return (
    <Modal title={`Payment plan for ${inv.title}`} onClose={onClose} width={560}>
      {has && <PlanTable plan={inv.plan} currency={cur} />}
      {has && inv.nextPaymentText && <p className="muted" style={{ margin: 0 }}>{inv.nextPaymentText}</p>}
      {has && <PlanOutOfStep inv={inv} onFixed={onClose} />}
      {locked ? <p className="muted">Money has come in past the first payment, so this plan can no longer be changed. You can remove it.</p> : (
        <>
          <p className="muted" style={{ margin: 0 }}>Split the {money(inv.dueCents, cur)} still owed into 2 to 12 payments. Payments that come in, online or recorded here, fill the payments in order.{settings.invoice_reminders === '1' ? ' Reminders go out 3, 7 and 14 days after each payment that is due.' : ''}</p>
          <div className="row" style={{ gap: 10 }}>
            <label className="field"><span>Payments</span><select className="input" value={count} onChange={(e) => resplit(Number(e.target.value), gap)}>{Array.from({ length: 11 }, (_, i) => i + 2).map((n) => <option key={n} value={n}>{n}</option>)}</select></label>
            <label className="field"><span>Every</span><select className="input" value={gap} onChange={(e) => resplit(count, Number(e.target.value))}><option value={7}>week</option><option value={14}>2 weeks</option><option value={30}>30 days</option></select></label>
          </div>
          {rows.map((r, i) => (
            <div key={i} className="row" style={{ gap: 8 }}>
              <span className="muted" style={{ width: 24 }}>{i + 1}</span>
              <input className="input" type="date" value={r.dueOn} onChange={(e) => set(i, 'dueOn', e.target.value)} aria-label={`Payment ${i + 1} due`} />
              <input className="input" style={{ width: 120 }} inputMode="decimal" value={r.amount} onChange={(e) => set(i, 'amount', e.target.value)} aria-label={`Payment ${i + 1} amount`} />
            </div>
          ))}
          <div className={sum === inv.dueCents ? 'muted' : ''} style={{ fontSize: 13.5, color: sum === inv.dueCents ? undefined : 'var(--red, #c0392b)' }}>Adds up to {money(sum, cur)} of {money(inv.dueCents, cur)}</div>
          <button className="btn primary lg block" disabled={busy || sum !== inv.dueCents} onClick={save}>{has ? 'Save the new plan' : 'Save the plan'}</button>
        </>
      )}
      {has && <button className="btn ghost danger" onClick={remove}>Remove the plan</button>}
    </Modal>
  );
}

/** Deposit reminder (setting invoice_deposit_reminder_days) with "Check now". */
export function DepositReminder({ onChecked }: { onChecked?: () => void }) {
  const toast = useToast();
  const { settings, reloadSettings, user } = useCC() as any;
  const days = Number(settings.invoice_deposit_reminder_days || 0);
  const [val, setVal] = useState(String(days || 7));
  const canSet = user?.role === 'owner' || user?.role === 'manager';
  if (!canSet) return null;
  const save = async (v: number) => {
    try { await api('/staff/settings', { method: 'PUT', body: { invoice_deposit_reminder_days: String(v) } }); toast(v ? `Deposit reminders go out ${v} day${v === 1 ? '' : 's'} before the event.` : 'Deposit reminders are off.', 'ok'); reloadSettings?.(); onChecked?.(); } catch (e: any) { toast(e.message, 'err'); }
  };
  const check = async () => {
    try {
      const r = await api('/staff/invoices/deposit-remind-check', { method: 'POST', body: {} });
      toast(r.count ? `${r.count} deposit reminder${r.count === 1 ? '' : 's'} sent.` : r.emailEnabled ? 'No deposit reminders due right now.' : 'Email is not set up yet, so no reminders can go out.', 'ok');
      onChecked?.();
    } catch (e: any) { toast(e.message, 'err'); }
  };
  return (
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-b row" style={{ gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
        <label className="row grow" style={{ gap: 8, fontSize: 14 }}><input type="checkbox" checked={days > 0} onChange={(e) => save(e.target.checked ? Math.min(60, Math.max(1, Number(val) || 7)) : 0)} />
          <span>Remind clients about an unpaid deposit<div className="dim" style={{ fontSize: 12.5 }}>One email when the event is close and the deposit has not come in, with the amount and the link to pay. Only for invoices with an event date, a deposit and the client's email.</div></span></label>
        {days > 0 && (
          <label className="row" style={{ gap: 6, fontSize: 14 }}>
            <input className="input" style={{ width: 64 }} inputMode="numeric" value={val} onChange={(e) => setVal(e.target.value)} onBlur={() => { const v = Math.min(60, Math.max(1, Math.round(Number(val) || 0))); setVal(String(v)); if (v !== days) save(v); }} aria-label="Days before the event" />
            days before the event
          </label>
        )}
        {days > 0 && <button className="btn sm" onClick={check}>Check now</button>}
      </div>
    </section>
  );
}
