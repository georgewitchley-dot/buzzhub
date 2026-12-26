// Round 63: late fees on unpaid invoices and fixing a payment plan that no longer adds up (Catering page).
// Settings invoice_late_fee_days / _type / _value (cents, or basis points for a percentage) / _max_count,
// POST /staff/invoices/late-fee-check, PUT /staff/invoices/:id/late-fees, DELETE /staff/invoices/:id/late-fees/:feeId,
// POST /staff/invoices/:id/plan/rebuild.
import { useState } from 'react';
import { api, money } from '../lib';
import { useToast } from '../ui';
import { useCC } from './CommandCenter';

/** The "out of step" warning with "Fix the plan" (catering invoice row and the plan window). */
export function PlanOutOfStep({ inv, onFixed }: { inv: any; onFixed?: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  if (!inv.planOutOfStep) return null;
  const fix = async () => {
    if (!confirm(`Spread the ${money(inv.planOutOfStep.owedCents)} now owed over the payments still to come? Paid payments and the dates stay as they are.`)) return;
    setBusy(true);
    try { await api(`/staff/invoices/${inv.id}/plan/rebuild`, { method: 'POST', body: {} }); toast('Payment plan fixed. The client sees the new amounts on their invoice page.', 'ok'); onFixed?.(); } catch (e: any) { toast(e.message, 'err'); }
    setBusy(false);
  };
  return (
    <div className="row" style={{ gap: 8, fontSize: 12.5, color: 'var(--red, #c0392b)', alignItems: 'center' }}>
      <span>{inv.planOutOfStep.text}</span>
      <button className="btn sm" disabled={busy} onClick={fix}>Fix the plan</button>
    </div>
  );
}

/** The late fees on one invoice, with Waive and the per-invoice switch (catering invoice row). */
export function InvoiceLateFeeLines({ inv, onChanged }: { inv: any; onChanged?: () => void }) {
  const toast = useToast();
  const { settings } = useCC() as any;
  const cur = settings.currency;
  const on = Number(settings.invoice_late_fee_days || 0) > 0;
  const open = ['sent', 'accepted', 'deposit_paid'].includes(inv.status);
  const waive = async (f: any) => {
    if (!confirm(`Waive the ${money(f.cents, cur)} late fee? The client will owe that much less.`)) return;
    try { const r = await api(`/staff/invoices/${inv.id}/late-fees/${f.id}`, { method: 'DELETE' }); toast(r.status === 'paid' ? 'Late fee waived. Nothing is owed on this invoice now.' : 'Late fee waived.', 'ok'); onChanged?.(); } catch (e: any) { toast(e.message, 'err'); }
  };
  const toggle = (v: boolean) => api(`/staff/invoices/${inv.id}/late-fees`, { method: 'PUT', body: { on: v } })
    .then(() => { toast(v ? 'Late fees on for this invoice.' : 'No late fees for this invoice.', 'ok'); onChanged?.(); }).catch((e) => toast(e.message, 'err'));
  return (
    <>
      {(inv.lateFees || []).map((f: any) => (
        <div key={f.id} className="row dim" style={{ gap: 6, fontSize: 12.5, alignItems: 'center' }}>
          <span>{f.text}: {money(f.cents, cur)}</span>
          {open && <button className="btn sm ghost" onClick={() => waive(f)}>Waive</button>}
        </div>
      ))}
      {on && open && (
        <label className="row dim" style={{ gap: 6, fontSize: 12.5 }}><input type="checkbox" checked={inv.late_fees !== 0} onChange={(e) => toggle(e.target.checked)} />Late fees</label>
      )}
    </>
  );
}

/** The late fee settings with "Check now" (owners and managers). */
export function LateFeeSettings({ onChecked }: { onChecked?: () => void }) {
  const toast = useToast();
  const { settings, reloadSettings, user } = useCC() as any;
  const cur = settings.currency;
  const days = Number(settings.invoice_late_fee_days || 0);
  const type = settings.invoice_late_fee_type === 'percent' ? 'percent' : 'flat';
  const value = Number(settings.invoice_late_fee_value || 0);
  const [f, setF] = useState(() => ({ days: String(days || 7), amount: type === 'percent' ? String(value / 100) : (value / 100).toFixed(2), max: settings.invoice_late_fee_max_count || '1', type }));
  if (!(user?.role === 'owner' || user?.role === 'manager')) return null;
  const save = async (body: Record<string, string>, msg: string) => {
    try { await api('/staff/settings', { method: 'PUT', body }); toast(msg, 'ok'); reloadSettings?.(); onChecked?.(); } catch (e: any) { toast(e.message, 'err'); }
  };
  const saveAll = () => {
    const d = Math.min(90, Math.max(1, Math.round(Number(f.days) || 0)));
    const v = Math.max(0, Math.round(Number(String(f.amount).replace(/[^\d.]/g, '') || 0) * 100));
    save({ invoice_late_fee_days: String(d), invoice_late_fee_type: f.type, invoice_late_fee_value: String(v), invoice_late_fee_max_count: String(f.max) }, 'Late fee settings saved.');
  };
  const check = async () => {
    try {
      const r = await api('/staff/invoices/late-fee-check', { method: 'POST', body: {} });
      toast(r.count ? `${r.count} late fee${r.count === 1 ? '' : 's'} added.` : 'No late fees due right now.', 'ok');
      onChecked?.();
    } catch (e: any) { toast(e.message, 'err'); }
  };
  const what = type === 'percent' ? `${value / 100}% of what is unpaid` : money(value, cur);
  return (
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-b stack" style={{ gap: 10 }}>
        <div className="row" style={{ gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
          <label className="row grow" style={{ gap: 8, fontSize: 14 }}><input type="checkbox" checked={days > 0} onChange={(e) => (e.target.checked ? saveAll() : save({ invoice_late_fee_days: '0' }, 'Late fees are off.'))} />
            <span>Add a late fee to unpaid invoices<div className="dim" style={{ fontSize: 12.5 }}>
              {days > 0 ? `${what}, ${days} day${days === 1 ? '' : 's'} after the due date${Number(settings.invoice_late_fee_max_count) > 1 ? `, up to ${settings.invoice_late_fee_max_count} times, ${days} days apart` : ''}. ` : ''}
              The fee shows as its own line on the invoice. With a payment plan, each late payment gets one fee, added to that payment. {settings.invoice_reminders === '1' ? 'The client gets an email about it.' : 'Turn on reminders above to email the client about it.'} You can turn it off for one invoice or waive a fee.</div></span></label>
          {days > 0 && <button className="btn sm" onClick={check}>Check now</button>}
        </div>
        <div className="row" style={{ gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <label className="field"><span>Days late</span><input className="input" style={{ width: 70 }} inputMode="numeric" value={f.days} onChange={(e) => setF({ ...f, days: e.target.value })} /></label>
          <label className="field"><span>Fee</span><select className="input" value={f.type} onChange={(e) => setF({ ...f, type: e.target.value as 'flat' | 'percent', amount: e.target.value === 'percent' ? '5' : '25.00' })}><option value="flat">An amount</option><option value="percent">A percentage</option></select></label>
          <label className="field"><span>{f.type === 'percent' ? 'Percent (up to 25)' : 'Amount'}</span><input className="input" style={{ width: 90 }} inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></label>
          <label className="field"><span>At most</span><select className="input" value={f.max} onChange={(e) => setF({ ...f, max: e.target.value })}><option value="1">1 fee</option><option value="2">2 fees</option><option value="3">3 fees</option></select></label>
          <button className="btn sm" onClick={saveAll}>Save</button>
        </div>
      </div>
    </section>
  );
}
