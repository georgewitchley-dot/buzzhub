// Round 63: monthly spending budgets per type (GET/PUT /staff/budgets/monthly), shown on the Supplier bills page.
import { useState } from 'react';
import { api, money } from '../lib';
import { Modal, useToast } from '../ui';
import { useLive } from './CommandCenter';

const COLOR: Record<string, string> = { over: 'var(--dirty)', near: '#d97706', ok: 'var(--teal, #0d9488)', none: '#9ca3af' };
const shift = (ym: string, n: number) => { const y = Number(ym.slice(0, 4)); const m = Number(ym.slice(5, 7)) - 1 + n; const ny = y + Math.floor(m / 12); return `${ny}-${String(((m % 12) + 12) % 12 + 1).padStart(2, '0')}`; };

export function MonthlyBudgets({ cur, canEdit }: { cur: string; canEdit: boolean }) {
  const toast = useToast();
  const [month, setMonth] = useState<string | null>(null); // null: this month (the server's today)
  const [d, reload] = useLive(['bills', 'cash'], () => api(`/staff/budgets/monthly${month ? `?month=${month}` : ''}`), [month]);
  const [edit, setEdit] = useState<Record<string, string> | null>(null);
  if (!d) return null;
  const open = () => setEdit(Object.fromEntries(d.allCategories.map((c: any) => [c.key, c.budgetCents === null ? '' : (c.budgetCents / 100).toFixed(2)])));
  const save = async () => {
    const body: Record<string, number | null> = {};
    for (const c of d.allCategories) {
      const v = (edit![c.key] || '').replace(/[^\d.]/g, '');
      const cents = v === '' ? null : Math.round(Number(v) * 100);
      if (cents !== c.budgetCents) body[c.key] = cents === 0 ? null : cents;
    }
    if (!Object.keys(body).length) { setEdit(null); return; }
    try { await api('/staff/budgets/monthly', { method: 'PUT', body }); setEdit(null); reload(); toast('Budgets saved', 'ok'); } catch (e: any) { toast(e.message, 'err'); }
  };
  const t = d.totals;
  return (
    <section className="panel" style={{ marginBottom: 18 }}>
      <div className="panel-h">
        <h3 className="grow">Monthly budgets</h3>
        <div className="seg">
          <button onClick={() => setMonth(shift(d.month, -1))} aria-label="Month before">‹</button>
          <button aria-pressed>{d.monthName}</button>
          <button onClick={() => setMonth(shift(d.month, 1))} aria-label="Next month">›</button>
        </div>
        {canEdit && <button className="btn sm" onClick={open}>Set budgets</button>}
      </div>
      <div className="panel-b stack">
        {d.categories.length === 0 ? (
          <span className="muted">{canEdit ? 'No budgets yet and nothing spent this month. Press Set budgets to give each type of spending a monthly limit.' : 'No budgets and nothing spent this month.'}</span>
        ) : d.categories.map((c: any) => (
          <div key={c.key}>
            <div className="row" style={{ fontSize: 14 }}>
              <b className="grow">{c.label}</b>
              <span>{money(c.spentCents, cur)}{c.budgetCents !== null && <span className="dim"> of {money(c.budgetCents, cur)}</span>}</span>
              {c.pct !== null && <span className="chip" style={{ background: COLOR[c.status], color: '#fff', marginLeft: 6 }}>{c.pct}%</span>}
            </div>
            {c.budgetCents !== null && <div style={{ height: 8, background: '#e5e7eb', borderRadius: 4, overflow: 'hidden', marginTop: 4 }} role="progressbar" aria-valuenow={c.pct} aria-valuemin={0} aria-valuemax={100} aria-label={`${c.label} budget used`}>
              <div style={{ width: `${Math.min(100, c.pct)}%`, height: '100%', background: COLOR[c.status] }} />
            </div>}
            <div className="dim" style={{ fontSize: 12.5, marginTop: 2 }}>
              {c.budgetCents === null ? 'No budget set.' : c.leftCents >= 0 ? `${money(c.leftCents, cur)} left.` : `${money(-c.leftCents, cur)} over.`}
              {c.pettyCents > 0 && <> {money(c.pettyCents, cur)} of it from petty cash.</>}
              {d.current && c.spentCents > 0 && <> At this pace about {money(c.projectedCents, cur)} by the end of the month{c.projectedOver ? ', over budget' : ''}.</>}
            </div>
          </div>
        ))}
        {d.categories.length > 0 && <div className="row" style={{ borderTop: '1px solid #e5e7eb', paddingTop: 8, fontSize: 14 }}>
          <b className="grow">All spending</b>
          <span>{money(t.spentCents, cur)}{t.budgetCents > 0 && <span className="dim"> (budgeted types: {money(t.budgetedSpentCents, cur)} of {money(t.budgetCents, cur)}, {t.pct}%)</span>}</span>
        </div>}
        <span className="dim" style={{ fontSize: 12.5 }}>Counts supplier bills by bill date, paid-outs from the cash drawer and recurring bills you marked paid. {canEdit ? 'You get a phone alert at 80% and at 100% of a budget.' : ''}</span>
      </div>
      {edit && (
        <Modal title="Monthly budgets" onClose={() => setEdit(null)} width={480}>
          <span className="muted">The most you want to spend each month on each type. Leave a box empty for no budget.</span>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            {d.allCategories.map((c: any) => (
              <label key={c.key} className="field"><span>{c.label}</span>
                <input className="input" inputMode="decimal" placeholder="No budget" value={edit[c.key]} onChange={(e) => setEdit({ ...edit, [c.key]: e.target.value })} /></label>
            ))}
          </div>
          <button className="btn primary lg block" onClick={save}>Save budgets</button>
        </Modal>
      )}
    </section>
  );
}
