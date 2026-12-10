// Round 31: fire and safety gear checks, and delivery app payouts.
import { useState } from 'react';
import { api, money } from '../lib';
import { Icon, Modal, useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';

const when = (sql: string) => (sql ? new Date(`${String(sql).replace(' ', 'T')}Z`).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
const nice = (d: string) => (d ? new Date(`${d.slice(0, 10)}T12:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }) : '');
const short = (d: string) => (d ? new Date(`${d.slice(0, 10)}T12:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric' }) : '');
const run = (toast: any, p: Promise<any>, ok?: string) => p.then((r) => { if (ok) toast(ok, 'ok'); return r; }).catch((e) => { toast(e.message, 'err'); });
const Empty = ({ title, children }: { title: string; children?: any }) => <div className="panel empty"><b>{title}</b><span>{children}</span></div>;
const Stats = ({ items }: { items: [any, string][] }) => (
  <div className="grid-2" style={{ gridTemplateColumns: `repeat(${items.length}, 1fr)`, marginBottom: 16 }}>{items.map(([v, l]) => <section key={l} className="panel stat"><b>{v}</b><span>{l}</span></section>)}</div>
);
const F = ({ label, children, grow = true }: { label: string; children: any; grow?: boolean }) => <label className={`field${grow ? ' grow' : ''}`}><span>{label}</span>{children}</label>;
const today = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
const plusDays = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/* ================= Fire and safety gear ================= */
const KINDS: [string, string, number][] = [['extinguisher', 'Fire extinguisher', 30], ['first_aid', 'First-aid kit', 30], ['aed', 'AED (defibrillator)', 30], ['eyewash', 'Eyewash station', 7],
  ['alarm', 'Fire alarm / smoke detector', 30], ['sprinkler', 'Sprinklers', 90], ['emergency_light', 'Exit and emergency lights', 30], ['other', 'Other', 30]];
const kindName = (k: string) => KINDS.find((x) => x[0] === k)?.[1] || k;
const STATUS: Record<string, [string, string]> = { never: ['Never checked', 'amber'], overdue: ['Overdue', 'rose'], due: ['Due soon', 'amber'], problem: ['Problem', 'rose'], ok: ['OK', 'teal'] };
export function SafetyGear() {
  const { can } = useCC();
  const toast = useToast();
  const [g, reload] = useLive(['safety'], () => api('/staff/safety-gear'), []);
  const [check, setCheck] = useState<any>(null);
  const [edit, setEdit] = useState<any>(null);
  const [hist, setHist] = useState<any>(null);
  if (!g) return null;
  const doCheck = () => run(toast, api(`/staff/safety-gear/${check.id}/check`, { method: 'POST', body: { ok: check.ok, note: check.note } }), check.ok ? 'Checked' : 'Problem reported to managers')
    .then((r) => { if (r) { setCheck(null); reload(); } });
  const save = () => {
    const body = { name: edit.name, kind: edit.kind, location: edit.location, everyDays: Number(edit.everyDays) || undefined, expires: edit.expires || null, notes: edit.notes };
    run(toast, api(edit.id ? `/staff/safety-gear/${edit.id}` : '/staff/safety-gear', { method: edit.id ? 'PUT' : 'POST', body }), 'Saved').then((r) => { if (r) { setEdit(null); reload(); } });
  };
  const showHist = (x: any) => run(toast, api(`/staff/safety-gear/${x.id}/checks`)).then((r) => r && setHist({ name: x.name, rows: r }));
  const rank: Record<string, number> = { problem: 0, overdue: 1, never: 2, due: 3, ok: 4 };
  const list = [...g.list].sort((a: any, b: any) => rank[a.status] - rank[b.status]);
  return (
    <>
      <PageHead title="Fire and safety gear" sub="Extinguishers, first-aid kits, the AED, eyewash and alarms. Tap Checked as you walk round; managers hear about problems and anything overdue or expiring.">
        {can('manager') && <button className="btn primary" onClick={() => setEdit({ name: '', kind: 'extinguisher', location: '', everyDays: '30', expires: '', notes: '' })}><Icon name="plus" size={14} />Add gear</button>}
      </PageHead>
      {g.list.length > 0 && <Stats items={[[g.counts.overdue, 'overdue or never checked'], [g.counts.due, 'due in 3 days'], [g.counts.problems, 'problems'], [g.counts.expiring, 'expiring in 30 days']]} />}
      {g.list.length === 0 ? <Empty title="Nothing on the list yet">{can('manager') ? 'Add each extinguisher, first-aid kit, AED and eyewash station with where it is. Each kind gets a sensible check interval you can change.' : 'A manager adds the safety gear to check.'}</Empty> : (
        <section className="panel"><table className="list"><thead><tr><th>Gear</th><th>Where</th><th>Status</th><th>Next check</th><th>Expires</th><th /></tr></thead><tbody>{list.map((x: any) => (
          <tr key={x.id}><td><b>{x.name}</b><div className="dim" style={{ fontSize: 12 }}>{kindName(x.kind)} · every {x.everyDays} days</div></td><td className="dim">{x.location}</td>
            <td><span className={`chip ${STATUS[x.status][1]}`}>{STATUS[x.status][0]}</span>{x.status === 'problem' && x.lastCheck?.note && <div className="dim" style={{ fontSize: 12 }}>{x.lastCheck.note}</div>}
              {x.lastCheck && <div className="dim" style={{ fontSize: 12 }}>last {when(x.lastCheck.at)}{x.lastCheck.by ? `, ${x.lastCheck.by.split(' ')[0]}` : ''}</div>}</td>
            <td>{x.nextDue ? short(x.nextDue) : <span className="dim">now</span>}</td>
            <td>{x.expires ? (x.expiresIn < 0 ? <span className="chip rose">Expired {short(x.expires)}</span> : x.expiring ? <span className="chip amber">{short(x.expires)} ({x.expiresIn}d)</span> : <span className="dim">{nice(x.expires)}</span>) : ''}</td>
            <td className="num" style={{ whiteSpace: 'nowrap' }}>
              <button className="btn sm primary" onClick={() => run(toast, api(`/staff/safety-gear/${x.id}/check`, { method: 'POST', body: { ok: true } }), `${x.name} checked`).then(reload)}>Checked</button>
              <button className="btn sm" onClick={() => setCheck({ id: x.id, name: x.name, ok: false, note: '' })}>Problem</button>
              <button className="btn sm ghost" onClick={() => showHist(x)}>History</button>
              {can('manager') && <button className="btn sm ghost" onClick={() => setEdit({ id: x.id, name: x.name, kind: x.kind, location: x.location, everyDays: String(x.everyDays), expires: x.expires || '', notes: x.notes })}>Edit</button>}
            </td></tr>
        ))}</tbody></table></section>
      )}
      <div className="dim" style={{ fontSize: 12.5, marginTop: 10 }}>This is your own walk-round log. Yearly extinguisher servicing and sprinkler inspections still need a licensed company; put their next date in Expires.</div>
      {check && (
        <Modal title={`Problem with ${check.name}`} onClose={() => setCheck(null)} width={420}>
          <textarea className="input" rows={3} maxLength={300} placeholder="Gauge in the red, kit missing bandages, pads expired…" value={check.note} onChange={(e) => setCheck({ ...check, note: e.target.value })} />
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setCheck(null)}>Cancel</button><button className="btn primary" disabled={!check.note.trim()} onClick={doCheck}>Report it</button></div>
        </Modal>
      )}
      {hist && (
        <Modal title={`${hist.name}: checks`} onClose={() => setHist(null)} width={480}>
          {hist.rows.length === 0 ? <div className="muted">Never checked.</div> : (
            <table className="list"><tbody>{hist.rows.map((c: any) => <tr key={c.id}><td>{c.ok ? <span className="chip teal">OK</span> : <span className="chip rose">Problem</span>}</td><td>{c.note}</td><td className="dim">{c.by ? c.by.split(' ')[0] : ''}, {when(c.at)}</td></tr>)}</tbody></table>
          )}
        </Modal>
      )}
      {edit && (
        <Modal title={edit.id ? 'Edit gear' : 'Add gear'} onClose={() => setEdit(null)} width={500}>
          <div className="row"><F label="Name"><input className="input" maxLength={60} placeholder="Kitchen extinguisher" value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></F>
            <F label="Where it is"><input className="input" maxLength={60} placeholder="By the back door" value={edit.location} onChange={(e) => setEdit({ ...edit, location: e.target.value })} /></F></div>
          <F label="Kind"><select className="input" value={edit.kind} onChange={(e) => setEdit({ ...edit, kind: e.target.value, everyDays: edit.id ? edit.everyDays : String(KINDS.find((k) => k[0] === e.target.value)?.[2] || 30) })}>
            {KINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></F>
          <div className="row"><F label="Check every (days)"><input className="input" type="number" min={1} max={365} value={edit.everyDays} onChange={(e) => setEdit({ ...edit, everyDays: e.target.value })} /></F>
            <F label="Expires or next service"><input className="input" type="date" value={edit.expires} onChange={(e) => setEdit({ ...edit, expires: e.target.value })} /></F></div>
          <input className="input" maxLength={300} placeholder="Notes (optional)" value={edit.notes} onChange={(e) => setEdit({ ...edit, notes: e.target.value })} />
          <div className="row">{edit.id && <button className="btn ghost" onClick={() => run(toast, api(`/staff/safety-gear/${edit.id}`, { method: 'DELETE' }), 'Removed').then(() => { setEdit(null); reload(); })}>Remove</button>}<span className="grow" />
            <button className="btn" onClick={() => setEdit(null)}>Cancel</button><button className="btn primary" disabled={!edit.name.trim()} onClick={save}>Save</button></div>
        </Modal>
      )}
    </>
  );
}

/* ================= Delivery app payouts ================= */
// Reading an app's order report: match columns by name, turn money into cents, and refunds into negatives.
const COLS: [string, RegExp][] = [['ref', /order.?(id|number|#|no)|^id$|external|uuid|reference/], ['day', /date|created|placed|time/], ['subtotalCents', /subtotal|food|item.?sales|^sales|gross/],
  ['taxCents', /tax/], ['tipCents', /tip/], ['commissionCents', /commission|marketplace/], ['feesCents', /fee/], ['adjustCents', /adjust|refund|error|credit/]];
function splitCsv(line: string) {
  const out: string[] = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (q) { if (c === '"' && line[i + 1] === '"') { cur += '"'; i += 1; } else if (c === '"') q = false; else cur += c; } else if (c === '"') q = true; else if (c === ',' || c === '\t') { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur); return out.map((s) => s.trim());
}
const toCents = (v: string) => { const neg = /^\(.*\)$/.test(v) || v.includes('-'); const n = Number(v.replace(/[^\d.]/g, '')); return Number.isFinite(n) ? Math.round(n * 100) * (neg ? -1 : 1) : 0; };
const toDay = (v: string) => { const m = v.match(/(\d{4})-(\d{2})-(\d{2})/); if (m) return m[0]; const d = new Date(v); if (Number.isNaN(d.getTime())) return ''; d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
export function parseReport(text: string) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return { map: {}, rows: [] as any[], bad: 0 };
  const head = splitCsv(lines[0]).map((h) => h.toLowerCase());
  const map: Record<string, number> = {}; const used = new Set<number>();
  for (const [key, re] of COLS) { const i = head.findIndex((h, j) => !used.has(j) && re.test(h)); if (i >= 0) { map[key] = i; used.add(i); } }
  let bad = 0; const rows: any[] = [];
  for (const l of lines.slice(1)) {
    const c = splitCsv(l); const r: any = {};
    for (const [key, i] of Object.entries(map)) r[key] = key === 'ref' ? c[i] : key === 'day' ? toDay(c[i] || '') : toCents(c[i] || '');
    for (const k of ['subtotalCents', 'taxCents', 'tipCents', 'commissionCents', 'feesCents']) if (r[k] !== undefined) r[k] = Math.abs(r[k]);
    if (r.adjustCents !== undefined && /refund|error/.test(head[map.adjustCents]) && r.adjustCents > 0) r.adjustCents = -r.adjustCents;
    if (!r.ref || !r.day || r.subtotalCents === undefined) { bad += 1; continue; }
    rows.push(r);
  }
  return { map, rows, bad };
}
export function DeliveryPayouts() {
  const { settings } = useCC();
  const toast = useToast();
  const cur = settings.currency;
  const [days, setDays] = useState(30);
  const [apps, reload] = useLive(['apppay'], () => api(`/staff/delivery-apps?days=${days}`), [days]);
  const [pays, reloadPays] = useLive(['apppay'], () => api('/staff/delivery-payouts'), []);
  const [edit, setEdit] = useState<any>(null);
  const [imp, setImp] = useState<any>(null);
  const [pay, setPay] = useState<any>(null);
  const [orders, setOrders] = useState<any>(null);
  if (!apps || !pays) return null;
  const both = () => { reload(); reloadPays(); };
  const saveApp = () => run(toast, api(edit.id ? `/staff/delivery-apps/${edit.id}` : '/staff/delivery-apps', { method: edit.id ? 'PUT' : 'POST', body: { name: edit.name, commissionPct: Number(edit.pct) || 0 } }), 'Saved')
    .then((r) => { if (r) { setEdit(null); both(); } });
  const parsed = imp ? parseReport(imp.text) : null;
  const doImport = () => run(toast, api(`/staff/delivery-apps/${imp.app.id}/orders`, { method: 'POST', body: { rows: parsed!.rows } }))
    .then((r) => { if (r) { toast(`Added ${r.added} order${r.added === 1 ? '' : 's'}${r.skipped ? `, ${r.skipped} already in` : ''}`, 'ok'); setImp(null); both(); } });
  const savePay = () => run(toast, api(`/staff/delivery-apps/${pay.app.id}/payouts`, { method: 'POST', body: { from: pay.from, to: pay.to, amountCents: Math.round(Number(pay.amount.replace(/[^\d.-]/g, '')) * 100), receivedOn: pay.receivedOn, ref: pay.ref, note: pay.note } }))
    .then((r) => { if (r) { toast(r.status === 'match' ? 'Matches the orders' : `${r.status === 'short' ? 'Short' : 'Over'} by ${money(Math.abs(r.diffCents), cur)}`, r.status === 'match' ? 'ok' : 'err'); setPay(null); both(); } });
  const openOrders = (a: any) => run(toast, api(`/staff/delivery-apps/${a.id}/orders?from=${plusDays(today(), -(days - 1))}`)).then((r) => r && setOrders({ app: a, rows: r }));
  const tot = (k: string) => apps.reduce((t: number, a: any) => t + a[k], 0);
  const sales = tot('salesCents');
  return (
    <>
      <PageHead title="Delivery app payouts" sub="Paste each app's order report, enter the payouts as they land, and see what's short, what was overcharged and what hasn't been paid.">
        <div className="seg">{[7, 30, 90].map((d) => <button key={d} type="button" aria-pressed={days === d} onClick={() => setDays(d)}>{d} days</button>)}</div>
        <button className="btn primary" onClick={() => setEdit({ name: '', pct: '' })}><Icon name="plus" size={14} />Add an app</button>
      </PageHead>
      {apps.length === 0 ? <Empty title="No delivery apps yet">Add DoorDash, Uber Eats, Grubhub or any other app with the commission you agreed. Then paste in its order report from the app's merchant portal.</Empty> : (
        <>
          <Stats items={[[money(sales, cur), `app sales, ${days} days`], [money(tot('commissionCents') + tot('feesCents'), cur), sales ? `fees (${Math.round(((tot('commissionCents') + tot('feesCents')) * 1000) / sales) / 10}%)` : 'fees'],
            [money(tot('adjustCents'), cur), 'refunds and adjustments'], [money(tot('unpaidCents'), cur), 'not paid out yet']]} />
          <div className="grid-2">{apps.map((a: any) => (
            <section key={a.id} className="panel"><div className="panel-h"><h3>{a.name}</h3><span className="dim">{a.commissionPct}% commission</span></div>
              <div className="panel-b stack" style={{ gap: 6 }}>
                <div className="row"><span className="grow">{a.orders} orders</span><b>{money(a.salesCents, cur)}</b></div>
                <div className="row"><span className="grow">Commission and fees</span><span>{money(a.commissionCents + a.feesCents, cur)}{a.feePct !== null && <span className="dim"> ({a.feePct}%)</span>}</span></div>
                <div className="row"><span className="grow">Refunds and adjustments</span><span>{money(a.adjustCents, cur)}{a.refunds > 0 && <span className="dim"> ({a.refunds})</span>}</span></div>
                <div className="row"><span className="grow">You should get</span><b>{money(a.netCents, cur)}</b></div>
                {a.overcharged > 0 && <div className="chip amber">{a.overcharged} order{a.overcharged === 1 ? '' : 's'} charged more than {a.commissionPct}%</div>}
                {a.unpaidOrders > 0 && <div className={`chip ${a.lateOrders ? 'rose' : ''}`}>{a.unpaidOrders} order{a.unpaidOrders === 1 ? '' : 's'} not covered by a payout ({money(a.unpaidCents, cur)}){a.lateOrders ? `, ${a.lateOrders} over 2 weeks old` : ''}</div>}
                <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                  <button className="btn sm primary" onClick={() => setImp({ app: a, text: '' })}>Paste order report</button>
                  <button className="btn sm" onClick={() => setPay({ app: a, from: plusDays(today(), -7), to: plusDays(today(), -1), amount: '', receivedOn: today(), ref: '', note: '' })}>Add a payout</button>
                  <button className="btn sm ghost" onClick={() => openOrders(a)}>Orders</button><span className="grow" />
                  <button className="btn sm ghost" onClick={() => setEdit({ id: a.id, name: a.name, pct: String(a.commissionPct) })}>Edit</button>
                </div>
              </div>
            </section>
          ))}</div>
        </>
      )}
      {pays.length > 0 && (
        <section className="panel" style={{ marginTop: 16 }}><div className="panel-h"><h3>Payouts</h3></div>
          <table className="list"><thead><tr><th>App</th><th>Covers</th><th>Received</th><th>Paid</th><th>Orders say</th><th /></tr></thead><tbody>{pays.map((p: any) => (
            <tr key={p.id}><td><b>{p.app}</b>{p.ref && <div className="dim" style={{ fontSize: 12 }}>{p.ref}</div>}</td><td>{short(p.from)} – {short(p.to)}<div className="dim" style={{ fontSize: 12 }}>{p.orders} orders</div></td>
              <td className="dim">{short(p.receivedOn)}</td><td className="num">{money(p.amountCents, cur)}</td><td className="num">{money(p.expectedCents, cur)}</td>
              <td className="num">{p.status === 'match' ? <span className="chip teal">Matches</span> : <span className={`chip ${p.status === 'short' ? 'rose' : 'amber'}`}>{p.status === 'short' ? 'Short' : 'Over'} {money(Math.abs(p.diffCents), cur)}</span>}
                <button className="btn sm ghost" aria-label="Delete payout" onClick={() => { if (confirm('Delete this payout?')) run(toast, api(`/staff/delivery-payouts/${p.id}`, { method: 'DELETE' }), 'Deleted').then(both); }}><Icon name="x" size={13} /></button></td></tr>
          ))}</tbody></table>
          <div className="panel-b dim" style={{ fontSize: 12.5 }}>"Orders say" is sales + tax + tips − commission − fees + adjustments for the orders you pasted in for those days. A short payout usually means a missing order, a refund or a fee you didn't expect; check the app's statement and dispute it.</div>
        </section>
      )}
      {edit && (
        <Modal title={edit.id ? 'Edit app' : 'Add a delivery app'} onClose={() => setEdit(null)} width={420}>
          <F label="App"><input className="input" maxLength={40} placeholder="DoorDash" value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></F>
          <F label="Agreed commission (%)"><input className="input" inputMode="decimal" placeholder="15" value={edit.pct} onChange={(e) => setEdit({ ...edit, pct: e.target.value })} /></F>
          <div className="row">{edit.id && <button className="btn ghost" onClick={() => run(toast, api(`/staff/delivery-apps/${edit.id}`, { method: 'DELETE' }), 'Removed').then(() => { setEdit(null); both(); })}>Remove</button>}<span className="grow" />
            <button className="btn" onClick={() => setEdit(null)}>Cancel</button><button className="btn primary" disabled={!edit.name.trim()} onClick={saveApp}>Save</button></div>
        </Modal>
      )}
      {imp && (
        <Modal title={`${imp.app.name}: paste the order report`} onClose={() => setImp(null)} width={720}>
          <div className="dim" style={{ fontSize: 12.5 }}>Download the orders report (CSV) from the app's merchant portal, open it, copy everything and paste it here. Orders already added are skipped.</div>
          <textarea className="input" rows={8} style={{ fontFamily: 'monospace', fontSize: 12 }} placeholder={'Order ID,Date,Subtotal,Tax,Tip,Commission,Fees,Adjustments\nA1B2,2026-12-08,40.00,3.20,5.00,6.00,0.30,0'} value={imp.text} onChange={(e) => setImp({ ...imp, text: e.target.value })} />
          {parsed && imp.text.trim() && (
            <div className="stack" style={{ gap: 6 }}>
              <div className="dim" style={{ fontSize: 12.5 }}>Columns found: {COLS.map(([k]) => k).filter((k) => parsed.map[k] !== undefined).map((k) => ({ ref: 'order number', day: 'date', subtotalCents: 'subtotal', taxCents: 'tax', tipCents: 'tip', commissionCents: 'commission', feesCents: 'fees', adjustCents: 'adjustments' } as any)[k]).join(', ') || 'none'}.
                {parsed.map.ref === undefined || parsed.map.day === undefined || parsed.map.subtotalCents === undefined ? ' Needs at least an order number, a date and a subtotal column.' : ''}{parsed.bad ? ` ${parsed.bad} row${parsed.bad === 1 ? '' : 's'} can't be read and will be left out.` : ''}</div>
              {parsed.rows.length > 0 && <table className="list"><tbody>{parsed.rows.slice(0, 4).map((r: any, i: number) => <tr key={i}><td>{r.ref}</td><td>{r.day}</td><td className="num">{money(r.subtotalCents, cur)}</td><td className="num dim">−{money((r.commissionCents || 0) + (r.feesCents || 0), cur)}</td><td className="num dim">{r.adjustCents ? money(r.adjustCents, cur) : ''}</td></tr>)}</tbody></table>}
            </div>
          )}
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setImp(null)}>Cancel</button><button className="btn primary" disabled={!parsed?.rows.length} onClick={doImport}>Add {parsed?.rows.length || 0} orders</button></div>
        </Modal>
      )}
      {pay && (
        <Modal title={`${pay.app.name}: a payout`} onClose={() => setPay(null)} width={480}>
          <div className="row"><F label="Covers orders from"><input className="input" type="date" value={pay.from} onChange={(e) => setPay({ ...pay, from: e.target.value })} /></F>
            <F label="to"><input className="input" type="date" value={pay.to} onChange={(e) => setPay({ ...pay, to: e.target.value })} /></F></div>
          <div className="row"><F label="Amount paid ($)"><input className="input" inputMode="decimal" value={pay.amount} onChange={(e) => setPay({ ...pay, amount: e.target.value })} /></F>
            <F label="Received"><input className="input" type="date" value={pay.receivedOn} onChange={(e) => setPay({ ...pay, receivedOn: e.target.value })} /></F></div>
          <div className="row"><F label="Payout ID (optional)"><input className="input" maxLength={60} value={pay.ref} onChange={(e) => setPay({ ...pay, ref: e.target.value })} /></F>
            <F label="Note"><input className="input" maxLength={200} value={pay.note} onChange={(e) => setPay({ ...pay, note: e.target.value })} /></F></div>
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setPay(null)}>Cancel</button><button className="btn primary" disabled={!pay.amount.trim() || !pay.from || !pay.to} onClick={savePay}>Save and check</button></div>
        </Modal>
      )}
      {orders && (
        <Modal title={`${orders.app.name}: orders, last ${days} days`} onClose={() => setOrders(null)} width={760}>
          {orders.rows.length === 0 ? <div className="muted">No orders in this window.</div> : (
            <table className="list"><thead><tr><th>Order</th><th>Day</th><th>Subtotal</th><th>Commission</th><th>Fees</th><th>Adj.</th><th>Net</th><th /></tr></thead><tbody>{orders.rows.map((o: any) => (
              <tr key={o.id}><td>{o.ref}</td><td className="dim">{short(o.day)}</td><td className="num">{money(o.subtotalCents, cur)}</td>
                <td className="num">{o.overcharged ? <span className="chip amber" title={`Expected ${money(o.expectedCommissionCents, cur)}`}>{money(o.commissionCents, cur)}</span> : money(o.commissionCents, cur)}</td>
                <td className="num dim">{money(o.feesCents, cur)}</td><td className="num">{o.adjustCents ? money(o.adjustCents, cur) : ''}</td><td className="num"><b>{money(o.netCents, cur)}</b></td>
                <td>{o.paid ? <span className="chip teal">Paid</span> : <span className="chip">Waiting</span>}
                  <button className="btn sm ghost" aria-label="Delete order" onClick={() => run(toast, api(`/staff/delivery-apps/${orders.app.id}/orders/${o.id}`, { method: 'DELETE' }), 'Deleted').then(() => { both(); setOrders({ ...orders, rows: orders.rows.filter((x: any) => x.id !== o.id) }); })}><Icon name="x" size={13} /></button></td></tr>
            ))}</tbody></table>
          )}
        </Modal>
      )}
    </>
  );
}
