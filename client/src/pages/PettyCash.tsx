// Round 64: the petty cash box (pettycash.js). A small cash box kept apart from the register drawer and paid-outs:
// put money in, record what was spent (with a receipt photo), count it, and see the month by spending type.
import { useState } from 'react';
import { api, money } from '../lib';
import { Modal, useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';

const run = (toast: any, p: Promise<any>, ok?: string) => p.then((r) => { if (ok) toast(ok, 'ok'); return r ?? true; }).catch((e) => { toast(e.message, 'err'); return null; });
const F = ({ label, children, grow = true }: { label: string; children: any; grow?: boolean }) => <label className={`field${grow ? ' grow' : ''}`}><span>{label}</span>{children}</label>;
const cents = (s: string) => Math.round(Number(String(s).replace(/[^\d.-]/g, '')) * 100);
const nice = (d: string) => (d ? new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' }) : '');
const readFile = (file: File) => new Promise<string>((ok, bad) => { const r = new FileReader(); r.onload = () => ok(String(r.result)); r.onerror = bad; r.readAsDataURL(file); });
const addMonth = (ym: string, n: number) => { const d = new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)) - 1 + n, 1)); return d.toISOString().slice(0, 7); };

export function PettyCash() {
  const toast = useToast();
  const ro = (useCC() as any).user?.role === 'accountant';
  const [month, setMonth] = useState('');
  const [d, reload] = useLive(['cash'], () => api(`/staff/petty-cash${month ? `?month=${month}` : ''}`), [month]);
  const [form, setForm] = useState<null | 'topup' | 'spend' | 'count'>(null);
  const [edit, setEdit] = useState<any>(null);
  const [view, setView] = useState<number | null>(null);
  const [f, setF] = useState<any>({});
  if (!d) return null;
  const ym = month || d.month;
  const open = (k: 'topup' | 'spend' | 'count') => { setF({ amount: '', type: 'supplies', what: '', note: '', day: d.today, file: null }); setForm(k); };
  const save = async () => {
    const note = f.note.trim() || undefined;
    let r: any = null;
    if (form === 'topup') r = await run(toast, api('/staff/petty-cash/topup', { method: 'POST', body: { amountCents: cents(f.amount), note } }), 'Added to the box');
    if (form === 'spend') {
      const receipt = f.file ? await readFile(f.file) : undefined;
      r = await run(toast, api('/staff/petty-cash/spend', { method: 'POST', body: { amountCents: cents(f.amount), type: f.type, what: f.what, note, day: f.day, receipt } }), 'Spend recorded');
    }
    if (form === 'count') {
      r = await run(toast, api('/staff/petty-cash/count', { method: 'POST', body: { countedCents: cents(f.amount), note } }));
      if (r) toast(r.diffCents === 0 ? 'The box matches.' : `The box is ${r.diffCents > 0 ? 'over' : 'short'} by ${money(Math.abs(r.diffCents))}.${r.alerted ? ' The owner was told.' : ''}`, r.diffCents === 0 ? 'ok' : 'err');
    }
    if (r) { setForm(null); reload(); }
  };
  const saveEdit = async () => {
    const r = await run(toast, api(`/staff/petty-cash/spend/${edit.id}`, { method: 'PUT', body: { amountCents: cents(edit.amount), type: edit.type, what: edit.what, note: edit.note, day: edit.day } }), 'Saved');
    if (r) { setEdit(null); reload(); }
  };
  const remove = async () => {
    if (!window.confirm(`Remove ${edit.what} (${money(edit.amountCents)})?`)) return;
    const r = await run(toast, api(`/staff/petty-cash/spend/${edit.id}`, { method: 'DELETE' }), 'Removed');
    if (r) { setEdit(null); reload(); }
  };
  const upload = async (id: number, file?: File) => { if (!file) return; const dataUrl = await readFile(file); run(toast, api(`/staff/petty-cash/spend/${id}/receipt`, { method: 'PUT', body: { dataUrl } }), 'Receipt saved').then(reload); };
  const lc = d.lastCount;
  return (
    <>
      <PageHead title="Petty cash" sub="A small cash box for quick buys, kept apart from the register drawer and paid-outs. Put money in, record what you spend with the receipt, and count the box now and then.">
        <div className="row" style={{ gap: 6 }}>
          <button className="btn sm ghost" onClick={() => setMonth(addMonth(ym, -1))} aria-label="Previous month">‹</button>
          <b>{d.monthName}</b>
          <button className="btn sm ghost" onClick={() => setMonth(addMonth(ym, 1))} aria-label="Next month">›</button>
        </div>
      </PageHead>
      <div className="grid-2" style={{ gridTemplateColumns: 'repeat(4, 1fr)', marginBottom: 16 }}>
        <section className="panel stat"><b>{money(d.balanceCents)}</b><span>should be in the box now</span></section>
        <section className="panel stat"><b>{money(d.totals.spentCents)}</b><span>spent in {d.monthName}</span></section>
        <section className="panel stat"><b>{money(d.totals.toppedUpCents)}</b><span>put in</span></section>
        <section className="panel stat"><b>{d.missingReceipts}</b><span>{d.missingReceipts === 1 ? 'spend without a receipt' : 'spends without a receipt'}</span></section>
      </div>
      {!ro && <div className="row" style={{ gap: 8, marginBottom: 16 }}>
        <button className="btn primary" onClick={() => open('spend')}>Record a spend</button>
        <button className="btn" onClick={() => open('topup')}>Put money in</button>
        <button className="btn" onClick={() => open('count')}>Count the box</button>
        <span className="grow" />
        {lc && <span className="dim" style={{ fontSize: 13 }}>Last counted {nice(lc.day)}: {money(lc.amountCents)}{lc.diffCents ? ` (${lc.diffCents > 0 ? 'over' : 'short'} by ${money(Math.abs(lc.diffCents))})` : ', matched'}</span>}
      </div>}
      {d.byType.length > 0 && <section className="panel" style={{ marginBottom: 16 }}><div className="panel-h"><h3>Spent by type</h3></div>
        <table className="list"><tbody>{d.byType.map((t: any) => <tr key={t.key}><td>{t.label}</td><td className="num">{t.count}</td><td className="num">{money(t.cents)}</td></tr>)}</tbody></table>
        <div className="panel-b dim" style={{ fontSize: 12.5 }}>These count in your monthly budgets with supplier bills and paid-outs.</div></section>}
      <section className="panel"><div className="panel-h"><h3>Everything in {d.monthName}</h3></div>
        {!d.list.length ? <div className="panel-b muted">Nothing recorded this month.</div> : (
          <table className="list"><thead><tr><th>Day</th><th>What</th><th>By</th><th className="num">Amount</th><th>Receipt</th><th /></tr></thead>
            <tbody>{d.list.map((x: any) => (
              <tr key={x.id}><td>{nice(x.day)}</td>
                <td>{x.kind === 'spend' ? <><b>{x.what}</b> <span className="dim">{x.typeLabel}</span></> : x.kind === 'topup' ? <b>Put in</b>
                  : <><b>Counted</b> <span className="dim">{x.diffCents === 0 ? 'matched' : `${x.diffCents > 0 ? 'over' : 'short'} by ${money(Math.abs(x.diffCents))}, ${money(x.expectedCents)} expected`}</span></>}
                  {x.note && <div className="dim" style={{ fontSize: 12.5 }}>{x.note}</div>}</td>
                <td>{x.by || '-'}</td>
                <td className="num">{x.kind === 'spend' ? `-${money(x.amountCents)}` : x.kind === 'topup' ? `+${money(x.amountCents)}` : money(x.amountCents)}</td>
                <td>{x.kind === 'spend' && <div className="row" style={{ gap: 6 }}>{x.receipt ? <button className="btn sm" onClick={() => setView(x.id)}>View</button> : <span className="chip amber">missing</span>}
                  {!ro && <label className="btn sm">{x.receipt ? 'Replace' : 'Add'}<input type="file" accept="image/*,application/pdf" hidden onChange={(e) => upload(x.id, e.target.files?.[0])} /></label>}</div>}</td>
                <td className="num">{x.kind === 'spend' && !ro && <button className="btn sm ghost" onClick={() => setEdit({ ...x, amount: (x.amountCents / 100).toFixed(2) })}>Change</button>}</td></tr>
            ))}</tbody></table>
        )}</section>
      {form && (
        <Modal title={form === 'topup' ? 'Put money in the box' : form === 'spend' ? 'Record a spend' : 'Count the box'} onClose={() => setForm(null)} width={460}>
          {form === 'count' && <p className="muted" style={{ marginTop: 0 }}>Count the cash in the box. {money(d.balanceCents)} should be there. A difference of more than {money(d.alertCents)} is sent to the owner.</p>}
          <F label={form === 'count' ? 'Counted ($)' : 'Amount ($)'}><input className="input" inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} autoFocus /></F>
          {form === 'spend' && <>
            <F label="What it was for"><input className="input" maxLength={80} value={f.what} onChange={(e) => setF({ ...f, what: e.target.value })} placeholder="Ice, light bulbs, stamps" /></F>
            <div className="row" style={{ gap: 8 }}>
              <F label="Type of spending"><select className="input" value={f.type} onChange={(e) => setF({ ...f, type: e.target.value })}>{d.types.map((t: any) => <option key={t.key} value={t.key}>{t.label}</option>)}</select></F>
              <F label="Day"><input className="input" type="date" max={d.today} value={f.day} onChange={(e) => setF({ ...f, day: e.target.value })} /></F>
            </div>
            <F label="Receipt photo (optional)"><input type="file" accept="image/*,application/pdf" onChange={(e) => setF({ ...f, file: e.target.files?.[0] || null })} /></F>
          </>}
          <F label="Note (optional)"><input className="input" maxLength={200} value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></F>
          <div className="row" style={{ marginTop: 12 }}><span className="grow" /><button className="btn primary" disabled={!f.amount || (form === 'spend' && !f.what.trim())} onClick={save}>Save</button></div>
        </Modal>
      )}
      {edit && (
        <Modal title="Change a spend" onClose={() => setEdit(null)} width={460}>
          <F label="Amount ($)"><input className="input" inputMode="decimal" value={edit.amount} onChange={(e) => setEdit({ ...edit, amount: e.target.value })} /></F>
          <F label="What it was for"><input className="input" maxLength={80} value={edit.what} onChange={(e) => setEdit({ ...edit, what: e.target.value })} /></F>
          <div className="row" style={{ gap: 8 }}>
            <F label="Type of spending"><select className="input" value={edit.type} onChange={(e) => setEdit({ ...edit, type: e.target.value })}>{d.types.map((t: any) => <option key={t.key} value={t.key}>{t.label}</option>)}</select></F>
            <F label="Day"><input className="input" type="date" max={d.today} value={edit.day} onChange={(e) => setEdit({ ...edit, day: e.target.value })} /></F>
          </div>
          <F label="Note (optional)"><input className="input" maxLength={200} value={edit.note} onChange={(e) => setEdit({ ...edit, note: e.target.value })} /></F>
          <div className="row" style={{ marginTop: 12 }}><button className="btn ghost danger" onClick={remove}>Remove</button><span className="grow" /><button className="btn primary" onClick={saveEdit}>Save</button></div>
        </Modal>
      )}
      {view && (
        <Modal title="Receipt" onClose={() => setView(null)} width={560}>
          <img src={`/api/staff/petty-cash/spend/${view}/receipt`} alt="Receipt" style={{ maxWidth: '100%', borderRadius: 8 }} />
          <div className="row" style={{ marginTop: 12 }}><a className="btn sm" href={`/api/staff/petty-cash/spend/${view}/receipt`} target="_blank" rel="noreferrer">Open full size</a></div>
        </Modal>
      )}
    </>
  );
}
