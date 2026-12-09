// Round 26: counter tools. Staff meals, chargebacks, health inspection practice, round-up donations,
// age checks and the settings change history. Also the register helpers (auto-gratuity, surcharge,
// tax-exempt, age check prompt, round-up) and the settings panels for all of it.
import { useEffect, useState } from 'react';
import { api, money } from '../lib';
import { Icon, Modal, useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';

const dollars = (v: any) => Math.round(Number(String(v).replace(/[^\d.-]/g, '') || 0) * 100);
const when = (sql: string) => (sql ? new Date(`${String(sql).replace(' ', 'T')}Z`).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
const nice = (d: string) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }) : '');
const today = () => new Date().toLocaleDateString('en-CA');
const run = (toast: any, p: Promise<any>, ok?: string) => p.then((r) => { if (ok) toast(ok, 'ok'); return r; }).catch((e) => { toast(e.message, 'err'); });
const Empty = ({ title, children }: { title: string; children?: any }) => <div className="panel empty"><b>{title}</b><span>{children}</span></div>;

const TABS = [
  { k: 'meals', l: 'Staff meals', min: 'staff' }, { k: 'chargebacks', l: 'Chargebacks', min: 'manager' }, { k: 'inspection', l: 'Inspection practice', min: 'manager' },
  { k: 'donations', l: 'Round-up', min: 'manager' }, { k: 'age', l: 'Age checks', min: 'manager' }, { k: 'history', l: 'Settings history', min: 'manager' },
];

export function Counter() {
  const { can } = useCC();
  const tabs = TABS.filter((t) => can(t.min));
  const [tab, setTab] = useState(() => { const h = window.location.hash.slice(1); return tabs.some((t) => t.k === h) ? h : 'meals'; });
  const go = (k: string) => { setTab(k); window.history.replaceState(null, '', `#${k}`); };
  return (
    <>
      <PageHead title="Counter tools" sub="Staff meals, disputes, inspection practice, round-up giving, ID checks and a record of every settings change." />
      <div className="seg office-tabs" role="tablist">{tabs.map((t) => <button key={t.k} role="tab" aria-pressed={tab === t.k} onClick={() => go(t.k)}>{t.l}</button>)}</div>
      <div style={{ marginTop: 16 }}>
        {tab === 'meals' && <Meals />}
        {tab === 'chargebacks' && can('manager') && <Chargebacks />}
        {tab === 'inspection' && can('manager') && <Inspection />}
        {tab === 'donations' && can('manager') && <Donations />}
        {tab === 'age' && can('manager') && <AgeChecks />}
        {tab === 'history' && can('manager') && <History />}
      </div>
    </>
  );
}

/* ===== staff meals ===== */
function Meals() {
  const { can, user } = useCC(); const toast = useToast();
  const [mine, reload] = useLive(['meals'], () => api('/staff/counter/meals/mine'));
  const [report, reloadReport] = useLive(['meals'], () => (can('manager') ? api('/staff/counter/meals') : Promise.resolve(null)));
  const [menu] = useLive(['menu'], () => api('/staff/menu'));
  const [staff] = useLive(['users'], () => (can('manager') ? api('/staff/users') : Promise.resolve([])));
  const [cart, setCart] = useState<any[]>([]);
  const [who, setWho] = useState<number>(user.id);
  const [q, setQ] = useState('');
  if (!mine) return null;
  const add = (m: any) => setCart((c) => { const i = c.findIndex((x) => x.name === m.name && x.cents === m.price_cents); if (i >= 0) { const n = [...c]; n[i] = { ...n[i], qty: Math.min(20, n[i].qty + 1) }; return n; } return [...c, { name: m.name, cents: m.price_cents, qty: 1 }]; });
  const value = cart.reduce((a, x) => a + x.cents * x.qty, 0);
  const left = who === user.id ? mine.leftCents : null;
  const covered = left === null ? null : Math.min(left, value);
  const charged = covered === null ? null : Math.round((value - covered) * (100 - mine.discountPct) / 100);
  const save = () => run(toast, api('/staff/counter/meals', { method: 'POST', body: { ...(who !== user.id ? { userId: who } : {}), items: cart } })).then((r) => {
    if (!r) return; setCart([]); reload(); reloadReport();
    toast(r.chargedCents ? `Logged. Pay ${money(r.chargedCents)} at the register.` : 'Logged. Covered by the meal allowance.', 'ok');
  });
  const items = (menu || []).filter((m: any) => m.active && (!q || m.name.toLowerCase().includes(q.toLowerCase()))).slice(0, 40);
  return (
    <div className="stack">
      <div className="kpis">
        <div className="kpi"><div className="v">{money(mine.allowanceCents)}</div><div className="l">free each day</div></div>
        <div className="kpi"><div className="v">{money(mine.leftCents)}</div><div className="l">left for you today</div></div>
        <div className="kpi"><div className="v">{mine.discountPct}%</div><div className="l">off anything over that</div></div>
      </div>
      <div className="grid-2">
        <section className="panel"><div className="panel-h"><h3 className="grow">Log a meal</h3>
          {can('manager') && staff?.length > 0 && <select className="input" style={{ maxWidth: 200 }} value={who} onChange={(e) => setWho(Number(e.target.value))} aria-label="Whose meal">{staff.filter((u: any) => u.active).map((u: any) => <option key={u.id} value={u.id}>{u.name}</option>)}</select>}
        </div><div className="panel-b stack">
          <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search the menu" aria-label="Search the menu" />
          <div className="row wrap" style={{ gap: 6 }}>{items.map((m: any) => <button key={m.id} type="button" className="btn sm" onClick={() => add(m)}>{m.name} <span className="dim">{money(m.price_cents)}</span></button>)}</div>
          {cart.length > 0 && <table className="list"><tbody>{cart.map((x, i) => (
            <tr key={i}><td>{x.qty} × {x.name}</td><td style={{ textAlign: 'right' }}>{money(x.cents * x.qty)}</td><td style={{ width: 30 }}><button className="btn sm ghost" aria-label={`Remove ${x.name}`} onClick={() => setCart(cart.filter((_, j) => j !== i))}>×</button></td></tr>
          ))}</tbody></table>}
          {cart.length > 0 && <div className="muted">Menu value {money(value)}{charged !== null && <>, allowance covers {money(covered)}, <b>pays {money(charged)}</b></>}</div>}
          <button className="btn primary block" disabled={!cart.length} onClick={save}>Log meal</button>
        </div></section>
        <section className="panel"><div className="panel-h"><h3>My meals today</h3></div><div className="panel-b">
          {mine.list.length === 0 ? <p className="muted">Nothing logged today.</p> : <table className="list"><tbody>{mine.list.map((m: any) => (
            <tr key={m.id}><td>{m.items.map((x: any) => `${x.qty > 1 ? `${x.qty} × ` : ''}${x.name}`).join(', ')}</td><td style={{ textAlign: 'right' }}>{money(m.value_cents)}</td><td style={{ textAlign: 'right' }}>{m.charged_cents ? `pays ${money(m.charged_cents)}` : 'free'}</td></tr>
          ))}</tbody></table>}
        </div></section>
      </div>
      {report && (
        <section className="panel"><div className="panel-h"><h3 className="grow">Team meals, last 7 days</h3><span className="chip">{report.totals.meals} meals</span><span className="chip amber">{money(report.totals.coveredCents)} covered</span><span className="chip">{money(report.totals.chargedCents)} paid</span></div>
          <div className="panel-b">{report.people.length === 0 ? <p className="muted">No meals logged this week.</p> : <table className="list"><thead><tr><th>Person</th><th>Meals</th><th>Menu value</th><th>Covered</th><th>Paid</th></tr></thead><tbody>
            {report.people.map((p: any) => <tr key={p.userId}><td>{p.name}</td><td>{p.meals}</td><td>{money(p.valueCents)}</td><td>{money(p.coveredCents)}</td><td>{money(p.chargedCents)}</td></tr>)}
          </tbody></table>}</div></section>
      )}
    </div>
  );
}

/* ===== chargebacks ===== */
const CB_STATUS: Record<string, [string, string]> = { open: ['Needs a reply', 'amber'], submitted: ['Reply sent', 'violet'], won: ['Won', 'teal'], lost: ['Lost', 'rose'], accepted: ['Accepted', 'rose'] };
function Chargebacks() {
  const toast = useToast(); const { can } = useCC();
  const [d, reload] = useLive(['chargebacks'], () => api('/staff/counter/chargebacks'));
  const [edit, setEdit] = useState<any>(null);
  if (!d) return null;
  const save = () => run(toast, api(edit.id ? `/staff/counter/chargebacks/${edit.id}` : '/staff/counter/chargebacks', { method: edit.id ? 'PUT' : 'POST', body: {
    orderNumber: edit.order_number ? Number(edit.order_number) : null, amountCents: dollars(edit.amount), reason: edit.reason, deadline: edit.deadline, notes: edit.notes || undefined, ...(edit.id ? { status: edit.status } : {}) } }), 'Saved').then((r) => { if (r) { setEdit(null); reload(); } });
  const soon = new Date(Date.now() + 3 * 86400000).toLocaleDateString('en-CA');
  return (
    <div className="stack">
      <div className="row"><span className="muted grow" style={{ fontSize: 14 }}>When a guest disputes a card charge, log it here with the bank's reply deadline. Owners get an alert three days before it's due.</span>
        <button className="btn primary" onClick={() => setEdit({ amount: '', reason: '', deadline: '', notes: '', order_number: '' })}><Icon name="plus" size={16} />Log a chargeback</button></div>
      <div className="kpis">
        <div className="kpi"><div className="v">{d.openCount}</div><div className="l">open disputes</div></div>
        <div className="kpi"><div className="v">{money(d.openCents)}</div><div className="l">at stake</div></div>
        <div className="kpi"><div className="v">{d.dueSoon}</div><div className="l">reply due in 3 days</div></div>
        <div className="kpi"><div className="v">{money(d.lostCents)}</div><div className="l">lost so far</div></div>
      </div>
      {d.list.length === 0 ? <Empty title="No chargebacks">Good. If one comes in, log it here so the reply deadline isn't missed.</Empty> : (
        <section className="panel"><div className="panel-b"><table className="list"><thead><tr><th>Reason</th><th>Order</th><th>Amount</th><th>Reply by</th><th>Status</th><th /></tr></thead><tbody>
          {d.list.map((c: any) => { const [l, k] = CB_STATUS[c.status] || [c.status, '']; const late = c.status === 'open' && c.deadline <= soon; return (
            <tr key={c.id}><td><b>{c.reason}</b>{c.notes && <div className="dim" style={{ fontSize: 13 }}>{c.notes}</div>}</td><td>{c.order_number ? `#${c.order_number}` : ''}</td><td>{money(c.amount_cents)}</td>
              <td className={late ? 'warn' : ''}>{nice(c.deadline)}</td><td><span className={`chip ${k}`}>{l}</span></td>
              <td style={{ whiteSpace: 'nowrap' }}><button className="btn sm ghost" onClick={() => setEdit({ ...c, amount: (c.amount_cents / 100).toFixed(2), order_number: c.order_number || '', notes: c.notes || '' })}>Update</button>
                {can('owner') && <button className="btn sm ghost" onClick={() => confirm('Delete this chargeback record?') && run(toast, api(`/staff/counter/chargebacks/${c.id}`, { method: 'DELETE' })).then(reload)}>Delete</button>}</td></tr>); })}
        </tbody></table></div></section>
      )}
      {edit && <Modal title={edit.id ? 'Update chargeback' : 'Log a chargeback'} onClose={() => setEdit(null)} width={520}>
        <div className="row"><label className="field grow"><span>Reason the bank gave</span><input className="input" value={edit.reason} onChange={(e) => setEdit({ ...edit, reason: e.target.value })} maxLength={120} placeholder="Not received, duplicate, fraud" /></label>
          <label className="field" style={{ width: 120 }}><span>Amount</span><input className="input" inputMode="decimal" value={edit.amount} onChange={(e) => setEdit({ ...edit, amount: e.target.value })} placeholder="42.50" /></label></div>
        <div className="row"><label className="field grow"><span>Reply deadline</span><input className="input" type="date" value={edit.deadline} onChange={(e) => setEdit({ ...edit, deadline: e.target.value })} /></label>
          <label className="field" style={{ width: 140 }}><span>Order number</span><input className="input" inputMode="numeric" value={edit.order_number} onChange={(e) => setEdit({ ...edit, order_number: e.target.value.replace(/\D/g, '') })} /></label></div>
        {edit.id && <label className="field"><span>Status</span><select className="input" value={edit.status} onChange={(e) => setEdit({ ...edit, status: e.target.value })}>{Object.entries(CB_STATUS).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}</select></label>}
        <label className="field"><span>Notes (card ending, what you sent)</span><input className="input" value={edit.notes} onChange={(e) => setEdit({ ...edit, notes: e.target.value })} maxLength={600} /></label>
        <button className="btn primary lg block" disabled={!edit.reason.trim() || !dollars(edit.amount) || !edit.deadline} onClick={save}>Save</button>
      </Modal>}
    </div>
  );
}

/* ===== inspection practice ===== */
function Inspection() {
  const toast = useToast();
  const [items, reloadItems] = useLive(['inspection'], () => api('/staff/counter/inspection/items'));
  const [runs, reloadRuns] = useLive(['inspection'], () => api('/staff/counter/inspections'));
  const [ans, setAns] = useState<Record<number, { result: string; note?: string }>>({});
  const [notes, setNotes] = useState('');
  const [view, setView] = useState<any>(null);
  const [adding, setAdding] = useState<any>(null);
  if (!items || !runs) return null;
  const areas = [...new Set(items.map((i: any) => i.area))] as string[];
  const answered = Object.keys(ans).length;
  const passes = Object.values(ans).filter((a) => a.result === 'pass').length; const fails = Object.values(ans).filter((a) => a.result === 'fail').length;
  const submit = () => run(toast, api('/staff/counter/inspections', { method: 'POST', body: { answers: Object.entries(ans).map(([id, a]) => ({ itemId: Number(id), result: a.result, ...(a.note ? { note: a.note } : {}) })), notes: notes || undefined } }))
    .then((r) => { if (!r) return; toast(`Scored ${r.scorePct}%${r.fails ? `, ${r.fails} to fix` : ''}`, r.fails ? 'info' : 'ok'); setAns({}); setNotes(''); reloadRuns(); });
  return (
    <div className="stack">
      <div className="row"><span className="muted grow" style={{ fontSize: 14 }}>Walk the place like the health inspector would. Mark each line, note what to fix, and keep a history of practice scores.</span>
        <button className="btn ghost" onClick={() => setAdding({ area: areas[0] || '', text: '' })}><Icon name="plus" size={16} />Add a line</button></div>
      <div className="grid-2">
        <section className="panel"><div className="panel-h"><h3 className="grow">Checklist</h3><span className="chip">{answered}/{items.length}</span>{answered > 0 && <span className={`chip ${fails ? 'rose' : 'teal'}`}>{passes + fails ? Math.round((passes / (passes + fails)) * 100) : 100}%</span>}</div>
          <div className="panel-b stack">
            {areas.map((a) => (
              <div key={a} className="stack" style={{ gap: 6 }}>
                <b style={{ fontSize: 13, textTransform: 'uppercase', letterSpacing: '.06em', color: 'var(--muted)' }}>{a}</b>
                {items.filter((i: any) => i.area === a).map((i: any) => (
                  <div key={i.id} className="row wrap" style={{ gap: 6 }}>
                    <span className="grow" style={{ fontSize: 14 }}>{i.text}</span>
                    <div className="seg">{['pass', 'fail', 'na'].map((r) => <button key={r} type="button" aria-pressed={ans[i.id]?.result === r} onClick={() => setAns({ ...ans, [i.id]: { ...ans[i.id], result: r } })}>{r === 'na' ? 'N/A' : r === 'pass' ? 'OK' : 'Fix'}</button>)}</div>
                    <button className="btn sm ghost" aria-label={`Remove ${i.text}`} onClick={() => confirm('Remove this line from the checklist?') && run(toast, api(`/staff/counter/inspection/items/${i.id}`, { method: 'DELETE' })).then(reloadItems)}>×</button>
                    {ans[i.id]?.result === 'fail' && <input className="input" style={{ flexBasis: '100%' }} value={ans[i.id].note || ''} onChange={(e) => setAns({ ...ans, [i.id]: { ...ans[i.id], note: e.target.value } })} placeholder="What needs fixing" maxLength={200} />}
                  </div>
                ))}
              </div>
            ))}
            <label className="field"><span>Notes</span><input className="input" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={600} /></label>
            <button className="btn primary block" disabled={!answered} onClick={submit}>Save this practice run</button>
          </div></section>
        <section className="panel"><div className="panel-h"><h3>Past runs</h3></div><div className="panel-b">
          {runs.length === 0 ? <p className="muted">No practice runs yet.</p> : <table className="list"><tbody>{runs.map((r: any) => (
            <tr key={r.id} style={{ cursor: 'pointer' }} onClick={() => api(`/staff/counter/inspections/${r.id}`).then(setView)}><td>{when(r.at)}</td><td>{r.user_name}</td><td><span className={`chip ${r.score_pct >= 90 ? 'teal' : r.score_pct >= 75 ? 'amber' : 'rose'}`}>{r.score_pct}%</span></td><td className="dim">{r.fails ? `${r.fails} to fix` : 'all good'}</td></tr>
          ))}</tbody></table>}
        </div></section>
      </div>
      {view && <Modal title={`Practice run, ${when(view.at)}`} onClose={() => setView(null)} width={620}>
        <p className="muted">{view.user_name} scored {view.score_pct}%: {view.passes} OK, {view.fails} to fix, {view.nas} not applicable.{view.notes ? ` ${view.notes}` : ''}</p>
        <table className="list"><tbody>{view.answers.map((a: any, i: number) => <tr key={i}><td className="dim">{a.area}</td><td>{a.text}{a.note && <div className="dim" style={{ fontSize: 13 }}>{a.note}</div>}</td><td><span className={`chip ${a.result === 'pass' ? 'teal' : a.result === 'fail' ? 'rose' : ''}`}>{a.result === 'na' ? 'N/A' : a.result === 'pass' ? 'OK' : 'Fix'}</span></td></tr>)}</tbody></table>
      </Modal>}
      {adding && <Modal title="Add a checklist line" onClose={() => setAdding(null)} width={480}>
        <label className="field"><span>Area</span><input className="input" list="insp-areas" value={adding.area} onChange={(e) => setAdding({ ...adding, area: e.target.value })} maxLength={40} /><datalist id="insp-areas">{areas.map((a) => <option key={a} value={a} />)}</datalist></label>
        <label className="field"><span>What to check</span><input className="input" value={adding.text} onChange={(e) => setAdding({ ...adding, text: e.target.value })} maxLength={200} /></label>
        <button className="btn primary block" disabled={!adding.area.trim() || !adding.text.trim()} onClick={() => run(toast, api('/staff/counter/inspection/items', { method: 'POST', body: adding }), 'Added').then((r) => { if (r) { setAdding(null); reloadItems(); } })}>Add</button>
      </Modal>}
    </div>
  );
}

/* ===== round-up donations ===== */
function Donations() {
  const [month, setMonth] = useState(today().slice(0, 7));
  const [d] = useLive(['donations'], () => api(`/staff/counter/donations?month=${month}`), [month]);
  const { settings } = useCC();
  if (!d) return null;
  return (
    <div className="stack">
      <div className="row"><span className="muted grow" style={{ fontSize: 14 }}>{settings?.roundup_enabled === '1' ? `Guests can round up for ${settings.roundup_cause || 'charity'} after paying at the register.` : 'Round-up is off. Turn it on in Settings, Payments.'}</span>
        <input className="input" type="month" style={{ maxWidth: 170 }} value={month} onChange={(e) => setMonth(e.target.value)} aria-label="Month" /></div>
      <div className="kpis">
        <div className="kpi"><div className="v">{money(d.totalCents)}</div><div className="l">raised in {new Date(`${d.month}-15T12:00:00`).toLocaleDateString([], { month: 'long', year: 'numeric' })}</div></div>
        <div className="kpi"><div className="v">{d.count}</div><div className="l">guests rounded up</div></div>
        {d.byCause.map((c: any) => <div key={c.cause} className="kpi"><div className="v">{money(c.cents)}</div><div className="l">for {c.cause}</div></div>)}
      </div>
      {d.list.length > 0 && <section className="panel"><div className="panel-b"><table className="list"><tbody>{d.list.map((x: any) => <tr key={x.id}><td>{when(x.at)}</td><td>{money(x.amount_cents)}</td><td>{x.cause}</td><td className="dim">{x.user_name}</td></tr>)}</tbody></table></div></section>}
    </div>
  );
}

/* ===== age checks ===== */
function AgeChecks() {
  const toast = useToast();
  const [d] = useLive(['age'], () => api('/staff/counter/age-checks'));
  const [ai, reloadAi] = useLive(['age'], () => api('/staff/counter/age-items'));
  const [menu] = useLive(['menu'], () => api('/staff/menu'));
  const [pick, setPick] = useState<number[] | null>(null);
  if (!d || !ai) return null;
  return (
    <div className="stack">
      <div className="row"><span className="muted grow" style={{ fontSize: 14 }}>Items marked here make the register ask for an ID check (minimum age {ai.minAge}). Every check, and every refusal, is recorded below.</span>
        <button className="btn" onClick={() => setPick(ai.items.map((x: any) => x.itemId))}>Choose items ({ai.items.length})</button></div>
      {ai.items.length > 0 && <div className="row wrap" style={{ gap: 6 }}>{ai.items.map((x: any) => <span key={x.itemId} className="chip violet">{x.name}</span>)}</div>}
      <div className="kpis"><div className="kpi"><div className="v">{d.list.length}</div><div className="l">checks in 30 days</div></div><div className="kpi"><div className="v">{d.refused}</div><div className="l">refused</div></div></div>
      {d.list.length > 0 && <section className="panel"><div className="panel-b"><table className="list"><tbody>{d.list.map((x: any) => (
        <tr key={x.id}><td>{when(x.at)}</td><td>{x.items}</td><td><span className={`chip ${x.result === 'refused' ? 'rose' : 'teal'}`}>{x.result === 'refused' ? 'Refused' : 'ID checked'}</span></td><td className="dim">{x.method === 'over_age' ? 'clearly over age' : 'saw ID'}{x.note ? `, ${x.note}` : ''}</td><td>{x.user_name}</td></tr>
      ))}</tbody></table></div></section>}
      {pick && menu && <Modal title="Items that need an ID check" onClose={() => setPick(null)} width={560}>
        <div className="stack" style={{ maxHeight: 420, overflow: 'auto', gap: 4 }}>{menu.filter((m: any) => m.active).map((m: any) => (
          <label key={m.id} className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={pick.includes(m.id)} onChange={(e) => setPick(e.target.checked ? [...pick, m.id] : pick.filter((x) => x !== m.id))} />{m.name}<span className="dim">{m.category}</span></label>
        ))}</div>
        <button className="btn primary block" onClick={() => run(toast, api('/staff/counter/age-items', { method: 'PUT', body: { itemIds: pick } }), 'Saved').then((r) => { if (r) { setPick(null); reloadAi(); } })}>Save</button>
      </Modal>}
    </div>
  );
}

/* ===== settings history ===== */
const short = (v: any) => { const s = v === null || v === undefined ? '(none)' : String(v) === '' ? '(blank)' : String(v); return s.length > 60 ? `${s.slice(0, 57)}...` : s; };
function History() {
  const toast = useToast();
  const [list, reload] = useLive(['settings'], () => api('/staff/counter/settings-history'));
  const [q, setQ] = useState('');
  if (!list) return null;
  const shown = list.filter((r: any) => !q || r.key.includes(q.toLowerCase().replace(/\s+/g, '_')));
  return (
    <div className="stack">
      <div className="row"><span className="muted grow" style={{ fontSize: 14 }}>Every settings change: who made it, when, and what it was before. Undo puts the old value back.</span>
        <input className="input" style={{ maxWidth: 240 }} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter by setting" aria-label="Filter by setting" /></div>
      {shown.length === 0 ? <Empty title="No changes yet">Changes made on the Settings page show up here.</Empty> : (
        <section className="panel"><div className="panel-b"><table className="list"><thead><tr><th>When</th><th>Setting</th><th>Was</th><th>Now</th><th>By</th><th /></tr></thead><tbody>
          {shown.map((r: any) => <tr key={r.id}><td style={{ whiteSpace: 'nowrap' }}>{when(r.at)}</td><td><code>{r.key}</code>{r.undo_of && <span className="chip" style={{ marginLeft: 6 }}>undo</span>}</td><td className="dim">{short(r.old_value)}</td><td>{short(r.new_value)}</td><td>{r.user_name}</td>
            <td>{r.old_value !== null && <button className="btn sm ghost" onClick={() => confirm(`Set ${r.key} back to "${short(r.old_value)}"?`) && run(toast, api(`/staff/counter/settings-history/${r.id}/undo`, { method: 'POST' }), 'Undone').then(reload)}>Undo</button>}</td></tr>)}
        </tbody></table></div></section>
      )}
    </div>
  );
}

/* ===== register helpers ===== */
/** Shown in the register's pay window: auto-gratuity for big parties, card surcharge notice, tax-exempt and ID check. */
export function PayExtras({ orderId, method, tip, setTip, onInfo }: { orderId: number; method: string; tip: number; setTip: (c: number) => void; onInfo?: (x: any) => void }) {
  const { can } = useCC(); const toast = useToast();
  const [x, setX] = useState<any>(null);
  const [cert, setCert] = useState<string | null>(null);
  const load = () => api(`/staff/counter/orders/${orderId}`).then((r) => { setX(r); onInfo?.(r); }).catch(() => {});
  useEffect(() => { load(); }, [orderId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (x?.autoGratCents && !tip) setTip(x.autoGratCents); }, [x?.autoGratCents]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!x) return null;
  const age = async (result: string) => {
    await run(toast, api('/staff/counter/age-checks', { method: 'POST', body: { orderId, items: x.ageItems.join(', ').slice(0, 200), result, method: 'id' } }), result === 'refused' ? 'Refusal recorded' : 'ID check recorded');
    load();
  };
  const exempt = (on: boolean, c?: string) => run(toast, api(`/staff/counter/orders/${orderId}/tax-exempt`, { method: 'POST', body: { exempt: on, ...(c ? { cert: c } : {}) } }), on ? 'Tax removed' : 'Tax added back').then((r) => { if (r) { setCert(null); load(); } });
  return (
    <div className="stack pay-extras" style={{ gap: 8 }}>
      {x.ageItems.length > 0 && !x.ageChecked && (
        <div className="tc-warn"><b>Check ID: {x.ageItems.join(', ')}</b> needs a guest {x.ageMin} or older.
          <div className="row" style={{ marginTop: 8 }}><button type="button" className="btn sm primary" onClick={() => age('passed')}>ID checked</button><button type="button" className="btn sm" onClick={() => age('refused')}>Refused</button></div></div>
      )}
      {x.ageChecked && x.ageItems.length > 0 && <span className={`chip ${x.ageChecked === 'refused' ? 'rose' : 'teal'}`}>{x.ageChecked === 'refused' ? 'Alcohol refused' : 'ID checked'}</span>}
      {x.autoGratPct > 0 && <div className="row" style={{ fontSize: 14 }}><span className="chip amber">Party of {x.partySize}</span><span className="grow">{x.autoGratPct}% gratuity ({money(x.autoGratCents)}) {tip === x.autoGratCents ? 'added' : 'suggested'}</span>
        {tip !== x.autoGratCents ? <button type="button" className="btn sm" onClick={() => setTip(x.autoGratCents)}>Add it</button> : <button type="button" className="btn sm ghost" onClick={() => setTip(0)}>Remove</button>}</div>}
      {method === 'card' && x.surchargePct > 0 && <div className="dim" style={{ fontSize: 13.5 }}>A {x.surchargePct}% card surcharge ({money(x.surchargeCents)}) is added. Paying cash avoids it.</div>}
      {can('manager') && (x.taxExempt
        ? <div className="row" style={{ fontSize: 14 }}><span className="chip violet">Tax exempt</span><span className="grow dim">Certificate {x.cert}</span><button type="button" className="btn sm ghost" onClick={() => exempt(false)}>Charge tax</button></div>
        : cert === null ? <button type="button" className="btn sm ghost" style={{ justifySelf: 'start' }} onClick={() => setCert(x.cert || '')}>Tax-exempt guest?</button>
          : <div className="row"><input className="input grow" value={cert} onChange={(e) => setCert(e.target.value)} placeholder="Exemption certificate number" maxLength={60} autoFocus /><button type="button" className="btn sm primary" disabled={!cert.trim()} onClick={() => exempt(true, cert)}>Remove tax</button><button type="button" className="btn sm ghost" onClick={() => setCert(null)}>Cancel</button></div>)}
    </div>
  );
}

/** In the pay window: let the guest round up for the chosen cause. The amount is recorded after the payment goes through. */
export function RoundUpPick({ totalCents, value, onChange }: { totalCents: number; value: number; onChange: (c: number) => void }) {
  const { settings } = useCC();
  if (settings?.roundup_enabled !== '1') return null;
  const up = (100 - (totalCents % 100)) % 100 || 100;
  const opts = [up, 100, 200, 500].filter((v, i, a) => a.indexOf(v) === i);
  return (
    <div className="field"><span>Round up for {settings.roundup_cause || 'charity'}?</span>
      <div className="row wrap" style={{ gap: 6 }}>
        <button type="button" className={`btn sm ${value === 0 ? 'primary' : ''}`} onClick={() => onChange(0)}>No</button>
        {opts.map((c) => <button key={c} type="button" className={`btn sm ${value === c ? 'primary' : ''}`} onClick={() => onChange(c)}>{money(c)}</button>)}
      </div>
    </div>
  );
}
export const recordRoundUp = (orderId: number | undefined, amountCents: number) => api('/staff/counter/donations', { method: 'POST', body: { ...(orderId ? { orderId } : {}), amountCents } });

/* ===== settings panels ===== */
export function CounterPayPanel({ f, setF }: { f?: any; setF?: any }) {
  const set = (k: string) => (e: any) => setF({ ...f, [k]: e.target.value });
  return (
    <section className="panel"><div className="panel-h"><h3>Gratuity, surcharge and round-up</h3></div><div className="panel-b stack">
      <div className="row">
        <label className="field grow"><span>Add gratuity for parties of (0 = off)</span><input className="input" type="number" min={0} max={50} value={f.auto_grat_party} onChange={set('auto_grat_party')} /></label>
        <label className="field grow"><span>Gratuity %</span><input className="input" type="number" min={0} max={30} step={0.5} value={f.auto_grat_pct} onChange={set('auto_grat_pct')} /></label>
      </div>
      <label className="field"><span>Card surcharge % (0 = off, 3 max; check your state's rules before turning on)</span><input className="input" type="number" min={0} max={3} step={0.1} value={f.card_surcharge_pct} onChange={set('card_surcharge_pct')} /></label>
      <label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={f.roundup_enabled === '1'} onChange={(e) => setF({ ...f, roundup_enabled: e.target.checked ? '1' : '0' })} />Offer guests a round-up for a good cause after they pay</label>
      {f.roundup_enabled === '1' && <label className="field"><span>Cause</span><input className="input" value={f.roundup_cause} onChange={set('roundup_cause')} maxLength={60} placeholder="Local food bank" /></label>}
    </div></section>
  );
}
export function ReceiptFooterPanel({ f, setF }: { f?: any; setF?: any }) {
  return (
    <section className="panel"><div className="panel-h"><h3>Receipt footer</h3></div><div className="panel-b stack">
      <label className="field"><span>Printed at the bottom of every receipt: return policy, Wi-Fi password, a thank-you</span>
        <textarea className="input" rows={3} value={f.receipt_footer} onChange={(e) => setF({ ...f, receipt_footer: e.target.value })} maxLength={300} placeholder="Returns and exchanges within 7 days with this receipt." /></label>
      <span className="dim" style={{ fontSize: 12.5 }}>{(f.receipt_footer || '').length}/300</span>
    </div></section>
  );
}
export function StaffMealPanel({ f, setF }: { f?: any; setF?: any }) {
  const set = (k: string) => (e: any) => setF({ ...f, [k]: e.target.value });
  return (
    <section className="panel"><div className="panel-h"><h3>Staff meals and ID checks</h3></div><div className="panel-b stack">
      <div className="row">
        <label className="field grow"><span>Free meal allowance per person per day ($)</span><input className="input" inputMode="decimal" value={(Number(f.staff_meal_allowance_cents || 0) / 100).toString()} onChange={(e) => setF({ ...f, staff_meal_allowance_cents: String(Math.min(10000, dollars(e.target.value))) })} /></label>
        <label className="field grow"><span>Discount on the rest (%)</span><input className="input" type="number" min={0} max={100} value={f.staff_meal_discount_pct} onChange={set('staff_meal_discount_pct')} /></label>
      </div>
      <label className="field"><span>Minimum age for ID-check items</span><input className="input" type="number" min={16} max={25} value={f.age_min} onChange={set('age_min')} /></label>
    </div></section>
  );
}
