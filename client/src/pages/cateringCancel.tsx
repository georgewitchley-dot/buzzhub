// Round 64: the catering cancellation policy (setting catering_cancel_policy, catercancel.js) and cancelling an event.
import { useState } from 'react';
import { api } from '../lib';
import { Modal, useToast } from '../ui';
import { useCC } from './CommandCenter';

type Rule = { daysBefore: string; keepPct: string };
const keepWords = (p: number) => (p === 0 ? 'full refund of the deposit' : p === 100 ? 'deposit kept' : p === 50 ? 'half kept' : `${p}% of the deposit kept`);
const daysWord = (n: number) => (n === 1 ? '1 day' : `${n} days`);

/** The same wording the servers use ("Cancel 30+ days before: full refund of the deposit. ..."). */
export function policyPreview(rules: { daysBefore: number; keepPct: number }[]) {
  const rs = [...rules].sort((a, b) => b.daysBefore - a.daysBefore);
  if (!rs.length) return '';
  const out = rs.map((r, i) => {
    let when;
    if (i === 0) when = r.daysBefore === 0 ? 'Cancel any time' : `Cancel ${r.daysBefore}+ days before`;
    else {
      const top = rs[i - 1].daysBefore - 1;
      when = r.daysBefore === 0 ? `Under ${rs[i - 1].daysBefore} days` : r.daysBefore === top ? daysWord(r.daysBefore) : `${r.daysBefore}–${top} days`;
    }
    return `${when}: ${keepWords(r.keepPct)}.`;
  });
  const low = rs[rs.length - 1].daysBefore;
  if (low > 0) out.push(`Under ${daysWord(low)}: deposit kept.`);
  return out.join(' ');
}

const parse = (v: string): Rule[] => { try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a.map((r: any) => ({ daysBefore: String(r.daysBefore), keepPct: String(r.keepPct) })) : []; } catch { return []; } };

/** Settings link + editor for the cancellation policy (on the Scale for catering page). */
export function CancelPolicy() {
  const toast = useToast();
  const { settings, reloadSettings } = useCC() as any;
  const [rules, setRules] = useState<Rule[] | null>(null);
  const current = parse(settings.catering_cancel_policy || '');
  const nums = (rules || []).map((r) => ({ daysBefore: Number(r.daysBefore), keepPct: Number(r.keepPct) }));
  const ok = nums.every((r) => Number.isInteger(r.daysBefore) && r.daysBefore >= 0 && r.daysBefore <= 365 && Number.isInteger(r.keepPct) && r.keepPct >= 0 && r.keepPct <= 100)
    && new Set(nums.map((r) => r.daysBefore)).size === nums.length;
  const save = async () => {
    try {
      const v = nums.length ? JSON.stringify(nums.sort((a, b) => b.daysBefore - a.daysBefore)) : '';
      await api('/staff/settings', { method: 'PUT', body: { catering_cancel_policy: v } });
      toast(v ? 'Cancellation policy saved. It shows on quotes and invoices.' : 'No cancellation policy. Cancelling refunds everything paid.', 'ok');
      reloadSettings?.(); setRules(null);
    } catch (e: any) { toast(e.message, 'err'); }
  };
  const set = (i: number, k: keyof Rule, v: string) => setRules((rules || []).map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  return (
    <span>
      <button className="btn sm ghost" style={{ padding: '0 6px', height: 22 }} title="How much of the deposit you keep when a client cancels"
        onClick={() => setRules(current.length ? current : [{ daysBefore: '30', keepPct: '0' }, { daysBefore: '14', keepPct: '50' }, { daysBefore: '0', keepPct: '100' }])}>
        Cancellation policy{current.length ? '' : ': none'}</button>
      {rules && (
        <Modal title="Cancellation policy" onClose={() => setRules(null)} width={480}>
          <p className="muted" style={{ marginTop: 0 }}>How much of the deposit you keep when a client cancels, by how many days before the event they cancel. It shows on quotes and invoices. Up to 5 rules.</p>
          {rules.map((r, i) => (
            <div key={i} className="row" style={{ gap: 6, marginBottom: 6 }}>
              <span>Cancel</span><input className="input" type="number" min={0} max={365} style={{ width: 80 }} value={r.daysBefore} onChange={(e) => set(i, 'daysBefore', e.target.value)} aria-label="Days before the event" />
              <span>or more days before: keep</span><input className="input" type="number" min={0} max={100} style={{ width: 70 }} value={r.keepPct} onChange={(e) => set(i, 'keepPct', e.target.value)} aria-label="Percent of the deposit kept" />
              <span>%</span><button className="btn sm ghost" onClick={() => setRules(rules.filter((_, j) => j !== i))}>Remove</button>
            </div>
          ))}
          {rules.length < 5 && <button className="btn sm" onClick={() => setRules([...rules, { daysBefore: '', keepPct: '' }])}>Add a rule</button>}
          {ok && nums.length > 0 && <p style={{ fontSize: 13.5 }}><b>Clients see:</b> {policyPreview(nums)}</p>}
          {!ok && <p className="dim" style={{ fontSize: 13 }}>Use whole days from 0 to 365 (each only once) and a percent from 0 to 100.</p>}
          <div className="row" style={{ marginTop: 12 }}><span className="grow" />
            <button className="btn" onClick={() => setRules([])}>No policy</button>
            <button className="btn primary" disabled={!ok} onClick={save}>Save</button></div>
        </Modal>
      )}
    </span>
  );
}

/** Asks for a reason and cancels the event; tells what to refund. */
export async function cancelEvent(h: any, toast: any, reload: () => void) {
  const reason = window.prompt(`Cancel ${h.name}? What is set aside counts as available again, and the cancellation policy works out what to keep and what to refund. Reason (optional):`, '');
  if (reason === null) return;
  try {
    const r = await api(`/staff/catering-holds/${h.id}/cancel`, { method: 'POST', body: { reason } });
    toast(r.cancel.message, 'ok');
    reload();
  } catch (e: any) { toast(e.message, 'err'); }
}
