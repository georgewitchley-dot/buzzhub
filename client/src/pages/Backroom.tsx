// Round 36 (backroom): pest control log, driver cash check-out, comp limits per manager, time-off blackout dates and
// holiday / premium pay days. The settings panels for the comp allowance and the driver float live here too.
import { useState } from 'react';
import { api, money } from '../lib';
import { Modal, useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';

const run = (toast: any, p: Promise<any>, ok?: string) => p.then((r) => { if (ok) toast(ok, 'ok'); return r ?? true; }).catch((e) => { toast(e.message, 'err'); return null; });
const Empty = ({ title, children }: { title: string; children?: any }) => <div className="panel empty"><b>{title}</b><span>{children}</span></div>;
const Stats = ({ items }: { items: [any, string][] }) => (
  <div className="grid-2" style={{ gridTemplateColumns: `repeat(${items.length}, 1fr)`, marginBottom: 16 }}>{items.map(([v, l]) => <section key={l} className="panel stat"><b>{v}</b><span>{l}</span></section>)}</div>
);
const F = ({ label, children, grow = true }: { label: string; children: any; grow?: boolean }) => <label className={`field${grow ? ' grow' : ''}`}><span>{label}</span>{children}</label>;
const nice = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const span = (a: string, b: string) => (a === b ? nice(a) : `${nice(a)} to ${nice(b)}`);
const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const dollars = (s: string) => Math.round(Number(String(s).replace(/[^\d.]/g, '')) * 100) || 0;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const sevChip: Record<string, string> = { low: 'teal', medium: 'amber', high: 'rose' };

/* ================= pest control log ================= */
const PESTS = ['mice', 'rats', 'cockroaches', 'flies', 'ants', 'stored product pests', 'birds', 'other'];
export function PestLog() {
  const toast = useToast();
  const { can } = useCC();
  const mgr = can('manager');
  const [d, reload] = useLive(['pest'], () => (mgr ? api('/staff/pest') : Promise.resolve({})), [mgr]);
  const [see, setSee] = useState<any>(null);
  const [visit, setVisit] = useState<any>(null);
  const [fix, setFix] = useState<any>(null);
  if (!d) return null;
  const st = d.status;
  const printReport = async () => {
    const r = await run(toast, api('/staff/pest/report')); if (!r) return;
    const w = window.open('', '_blank'); if (!w) return;
    const esc = (s: any) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));
    w.document.write(`<title>Pest control record</title><style>body{font:13px system-ui;margin:28px}table{border-collapse:collapse;width:100%;margin-bottom:20px}td,th{border:1px solid #ccc;padding:5px 7px;text-align:left;vertical-align:top}h1{font-size:20px}h2{font-size:15px;margin-top:22px}</style>
      <h1>${esc(r.business)}: pest control record</h1><p>${esc(r.from)} to ${esc(r.to)}. Last service ${esc(r.status.lastVisit || 'none')}, next due ${esc(r.status.nextDue || 'not set')}.</p>
      <h2>Service visits</h2><table><tr><th>Date</th><th>Company</th><th>Technician</th><th>Report</th><th>Findings</th><th>Treatments</th><th>Areas</th><th>Next due</th></tr>
      ${r.visits.map((v: any) => `<tr><td>${esc(v.day)}</td><td>${esc(v.company)}</td><td>${esc(v.technician)}</td><td>${esc(v.report_no)}</td><td>${esc(v.findings)}</td><td>${esc(v.treatments)}</td><td>${esc(v.areas)}</td><td>${esc(v.next_due)}</td></tr>`).join('') || '<tr><td colspan=8>None</td></tr>'}</table>
      <h2>Sightings</h2><table><tr><th>Date</th><th>Area</th><th>Pest</th><th>Severity</th><th>Note</th><th>Reported by</th><th>What was done</th></tr>
      ${r.sightings.map((s: any) => `<tr><td>${esc(s.day)}</td><td>${esc(s.area)}</td><td>${esc(s.pest)}</td><td>${esc(s.severity)}</td><td>${esc(s.note)}</td><td>${esc(s.reported_by)}</td><td>${esc(s.resolution || (s.resolved_at ? 'resolved' : 'open'))}</td></tr>`).join('') || '<tr><td colspan=7>None</td></tr>'}</table>`);
    w.document.close(); w.print();
  };
  return (
    <>
      <PageHead title="Pest control log" sub="Anyone can log a sighting. Managers record the pest company's visits, what they treated and when they're due back. Print the record for an inspector.">
        <div className="row" style={{ gap: 8 }}>
          {mgr && <button className="btn" onClick={printReport}>Print record</button>}
          {mgr && <button className="btn" onClick={() => setVisit({ day: todayStr(), company: d.visits?.[0]?.company || '', technician: '', reportNo: '', findings: '', treatments: '', areas: '', nextDue: '' })}>Log a service visit</button>}
          <button className="btn primary" onClick={() => setSee({ area: '', pest: 'mice', severity: 'low', note: '' })}>Report a sighting</button>
        </div>
      </PageHead>
      {!mgr ? <Empty title="Seen something?">Report it straight away with where you saw it. A manager follows up, and high-severity sightings alert them on their phone.</Empty> : (
        <>
          <Stats items={[[st.open, 'open sightings'], [st.lastVisit ? nice(st.lastVisit) : 'none', 'last service'], [st.nextDue ? (st.overdue ? <span style={{ color: 'var(--rose, #c0392b)' }}>{`${-st.daysToNext} days overdue`}</span> : st.daysToNext === 0 ? 'today' : `in ${st.daysToNext} days`) : 'not set', 'next service']]} />
          <p className="muted" style={{ fontSize: 13, margin: '0 0 12px' }}>
            {st.nextDue ? 'Managers and owners get a phone reminder 7 days before the next visit is due, and once a week if it becomes overdue.' : 'Set "Next visit due" when you log a visit, and managers and owners get a phone reminder 7 days before it.'}
          </p>
          <div className="grid-2">
            <section className="panel"><div className="panel-h"><h3>Sightings, last 90 days</h3></div>
              {!d.sightings.length ? <div className="panel-b muted">No sightings. Good.</div> : (
                <table className="list"><thead><tr><th>Date</th><th>Where</th><th>What</th><th>By</th><th /></tr></thead><tbody>{d.sightings.map((s: any) => (
                  <tr key={s.id} className={s.resolved_at ? 'dim' : ''}><td>{nice(s.day)}</td><td><b>{s.area}</b>{s.note && <div className="dim" style={{ fontSize: 12 }}>{s.note}</div>}</td>
                    <td>{cap(s.pest)} <span className={`chip ${sevChip[s.severity]}`}>{s.severity}</span></td><td>{s.user_name || '-'}</td>
                    <td className="num">{s.resolved_at ? <span className="dim" style={{ fontSize: 12 }}>{s.resolution}</span> : <button className="btn sm" onClick={() => setFix({ ...s, resolution: '' })}>Resolve</button>}</td></tr>
                ))}</tbody></table>
              )}
            </section>
            <section className="panel"><div className="panel-h"><h3>Hot spots</h3></div><div className="panel-b stack" style={{ gap: 6 }}>
              {!d.byArea.length && <span className="muted">Nothing in the last 90 days.</span>}
              {d.byArea.map((a: any) => <div key={a.area} className="row"><span className="grow"><b>{a.area}</b> <span className="dim">last {nice(a.last)}</span></span><span className="chip amber">{a.n}</span></div>)}
              {d.byPest.length > 0 && <div className="dim" style={{ fontSize: 12.5, marginTop: 6 }}>{d.byPest.map((p: any) => `${cap(p.pest)} ${p.n}`).join(' · ')}</div>}
            </div></section>
          </div>
          <section className="panel" style={{ marginTop: 16 }}><div className="panel-h"><h3>Service visits</h3></div>
            {!d.visits.length ? <div className="panel-b muted">No visits logged yet.</div> : (
              <table className="list"><thead><tr><th>Date</th><th>Company</th><th>Findings</th><th>Treatments</th><th>Next due</th><th /></tr></thead><tbody>{d.visits.map((v: any) => (
                <tr key={v.id}><td>{nice(v.day)}</td><td><b>{v.company}</b>{(v.technician || v.report_no) && <div className="dim" style={{ fontSize: 12 }}>{[v.technician, v.report_no && `report ${v.report_no}`].filter(Boolean).join(', ')}</div>}</td>
                  <td>{v.findings || '-'}{v.areas && <div className="dim" style={{ fontSize: 12 }}>{v.areas}</div>}</td><td>{v.treatments || '-'}</td><td>{v.next_due ? nice(v.next_due) : '-'}</td>
                  <td className="num"><button className="btn sm ghost" onClick={() => { if (confirm('Delete this visit?')) run(toast, api(`/staff/pest/visits/${v.id}`, { method: 'DELETE' }), 'Deleted').then(reload); }}>Delete</button></td></tr>
              ))}</tbody></table>
            )}
          </section>
        </>
      )}
      {see && (
        <Modal title="Report a pest sighting" onClose={() => setSee(null)} width={440}>
          <div className="stack">
            <F label="Where"><input className="input" value={see.area} maxLength={60} placeholder="Dry storage, by the back door" onChange={(e) => setSee({ ...see, area: e.target.value })} /></F>
            <div className="row" style={{ gap: 10 }}>
              <F label="What"><select className="input" value={see.pest} onChange={(e) => setSee({ ...see, pest: e.target.value })}>{PESTS.map((p) => <option key={p} value={p}>{cap(p)}</option>)}</select></F>
              <F label="How bad"><select className="input" value={see.severity} onChange={(e) => setSee({ ...see, severity: e.target.value })}><option value="low">Low: one sign</option><option value="medium">Medium: a few</option><option value="high">High: alert managers now</option></select></F>
            </div>
            <F label="Note (optional)"><input className="input" value={see.note} maxLength={300} placeholder="Droppings by the flour bins" onChange={(e) => setSee({ ...see, note: e.target.value })} /></F>
            <button className="btn primary lg block" disabled={!see.area.trim()} onClick={() => run(toast, api('/staff/pest/sightings', { method: 'POST', body: see }), 'Logged. Thank you.').then((r) => { if (r) { setSee(null); reload(); } })}>Log it</button>
          </div>
        </Modal>
      )}
      {fix && (
        <Modal title={`Resolve: ${fix.pest} in ${fix.area}`} onClose={() => setFix(null)} width={420}>
          <div className="stack"><F label="What was done"><input className="input" value={fix.resolution} maxLength={300} placeholder="Sealed the gap, set traps, called the pest company" onChange={(e) => setFix({ ...fix, resolution: e.target.value })} /></F>
            <button className="btn primary block" disabled={!fix.resolution.trim()} onClick={() => run(toast, api(`/staff/pest/sightings/${fix.id}/resolve`, { method: 'POST', body: { resolution: fix.resolution } }), 'Resolved').then((r) => { if (r) { setFix(null); reload(); } })}>Mark resolved</button></div>
        </Modal>
      )}
      {visit && (
        <Modal title="Log a service visit" onClose={() => setVisit(null)} width={520}>
          <div className="stack">
            <div className="row" style={{ gap: 10 }}><F label="Date"><input className="input" type="date" value={visit.day} onChange={(e) => setVisit({ ...visit, day: e.target.value })} /></F>
              <F label="Company"><input className="input" value={visit.company} maxLength={60} onChange={(e) => setVisit({ ...visit, company: e.target.value })} /></F></div>
            <div className="row" style={{ gap: 10 }}><F label="Technician"><input className="input" value={visit.technician} maxLength={60} onChange={(e) => setVisit({ ...visit, technician: e.target.value })} /></F>
              <F label="Service report number"><input className="input" value={visit.reportNo} maxLength={40} onChange={(e) => setVisit({ ...visit, reportNo: e.target.value })} /></F></div>
            <F label="What they found"><textarea className="input" rows={2} value={visit.findings} maxLength={1000} onChange={(e) => setVisit({ ...visit, findings: e.target.value })} /></F>
            <F label="Treatments and products used"><textarea className="input" rows={2} value={visit.treatments} maxLength={1000} onChange={(e) => setVisit({ ...visit, treatments: e.target.value })} /></F>
            <div className="row" style={{ gap: 10 }}><F label="Areas serviced"><input className="input" value={visit.areas} maxLength={200} onChange={(e) => setVisit({ ...visit, areas: e.target.value })} /></F>
              <F label="Next visit due" grow={false}><input className="input" type="date" value={visit.nextDue} onChange={(e) => setVisit({ ...visit, nextDue: e.target.value })} /></F></div>
            <button className="btn primary lg block" disabled={!visit.company.trim() || !visit.day} onClick={() => run(toast, api('/staff/pest/visits', { method: 'POST', body: { ...visit, nextDue: visit.nextDue || null } }), 'Visit saved').then((r) => { if (r) { setVisit(null); reload(); } })}>Save visit</button>
          </div>
        </Modal>
      )}
    </>
  );
}

/* ================= driver cash check-out ================= */
export function DriverCash() {
  const toast = useToast();
  const [day, setDay] = useState(todayStr());
  const [d, reload] = useLive(['orders'], () => api(`/staff/driver-cash?day=${day}`), [day]);
  const [settle, setSettle] = useState<any>(null);
  const [fl, setFl] = useState<any>(null);
  if (!d) return null;
  return (
    <>
      <PageHead title="Driver cash check-out" sub="Each driver's cash from delivered orders, less the cash tips they keep, plus the float they went out with. Count what they hand in and settle them at the end of the shift.">
        <input className="input" type="date" value={day} max={todayStr()} onChange={(e) => setDay(e.target.value || todayStr())} />
      </PageHead>
      <Stats items={[[money(d.totals.cashCents), 'cash collected'], [money(d.totals.expectedCents), 'to hand in'], [d.totals.open, 'drivers not settled'], [money(d.totals.overShortCents), 'over / short']]} />
      {!d.drivers.length ? <Empty title="No deliveries">No driver delivered an order on {nice(d.day)}.</Empty> : (
        <section className="panel"><table className="list"><thead><tr><th>Driver</th><th className="num">Orders</th><th className="num">Cash collected</th><th className="num">Cash tips kept</th><th className="num">Float</th><th className="num">Hand in</th><th>Settled</th><th /></tr></thead>
          <tbody>{d.drivers.map((x: any) => (
            <tr key={x.userId}><td><b>{x.name}</b>{x.cardTipsCents > 0 && <div className="dim" style={{ fontSize: 12 }}>{money(x.cardTipsCents)} card tips go through payroll</div>}</td>
              <td className="num">{x.orders} <span className="dim">({x.cashOrders} cash)</span></td><td className="num">{money(x.cashCollectedCents)}</td><td className="num">{money(x.cashTipsCents)}</td>
              <td className="num">{money(x.floatCents)}</td><td className="num"><b>{money(x.expectedCents)}</b></td>
              <td>{x.settled ? <><span className={`chip ${x.settled.overShortCents === 0 ? 'teal' : x.settled.overShortCents > 0 ? 'blue' : 'rose'}`}>{x.settled.overShortCents === 0 ? 'exact' : `${x.settled.overShortCents > 0 ? 'over' : 'short'} ${money(Math.abs(x.settled.overShortCents))}`}</span><div className="dim" style={{ fontSize: 12 }}>by {x.settled.by}{x.settled.note ? `: ${x.settled.note}` : ''}</div></> : <span className="dim">not yet</span>}</td>
              <td className="num"><div className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                {x.settled ? <button className="btn sm ghost" onClick={() => { if (confirm('Undo this check-out?')) run(toast, api(`/staff/driver-cash/settle/${x.settled.id}`, { method: 'DELETE' }), 'Undone').then(reload); }}>Undo</button> : <>
                  <button className="btn sm" onClick={() => setFl({ userId: x.userId, name: x.name, amount: (x.floatCents / 100).toFixed(2) })}>Float</button>
                  <button className="btn sm primary" onClick={() => setSettle({ ...x, counted: (x.expectedCents / 100).toFixed(2), note: '' })}>Check out</button></>}
              </div></td></tr>
          ))}</tbody></table></section>
      )}
      {fl && (
        <Modal title={`Float for ${fl.name}`} onClose={() => setFl(null)} width={380}>
          <div className="stack"><F label="Change they went out with"><input className="input" inputMode="decimal" value={fl.amount} onChange={(e) => setFl({ ...fl, amount: e.target.value })} /></F>
            <button className="btn primary block" onClick={() => run(toast, api('/staff/driver-cash/float', { method: 'POST', body: { userId: fl.userId, day, cents: dollars(fl.amount) } }), 'Float saved').then((r) => { if (r) { setFl(null); reload(); } })}>Save</button></div>
        </Modal>
      )}
      {settle && (() => { const diff = dollars(settle.counted) - settle.expectedCents; return (
        <Modal title={`Check out ${settle.name}`} onClose={() => setSettle(null)} width={420}>
          <div className="stack">
            <div className="row"><span className="grow">They should hand in</span><b>{money(settle.expectedCents)}</b></div>
            <F label="Cash counted"><input className="input" inputMode="decimal" value={settle.counted} onChange={(e) => setSettle({ ...settle, counted: e.target.value })} /></F>
            {diff !== 0 && <div className={`chip ${diff > 0 ? 'blue' : 'rose'}`} style={{ alignSelf: 'flex-start' }}>{diff > 0 ? 'Over' : 'Short'} by {money(Math.abs(diff))}</div>}
            <F label={diff !== 0 ? 'What happened (needed)' : 'Note (optional)'}><input className="input" maxLength={200} value={settle.note} onChange={(e) => setSettle({ ...settle, note: e.target.value })} /></F>
            <button className="btn primary lg block" disabled={diff !== 0 && !settle.note.trim()} onClick={() => run(toast, api('/staff/driver-cash/settle', { method: 'POST', body: { userId: settle.userId, day, countedCents: dollars(settle.counted), note: settle.note } }), 'Checked out').then((r) => { if (r) { setSettle(null); reload(); } })}>Settle</button>
          </div>
        </Modal>
      ); })()}
    </>
  );
}
export function DriverFloatPanel({ f, setF }: { f?: any; setF?: any }) {
  return (
    <section className="panel"><div className="panel-h"><h3>Driver cash</h3></div><div className="panel-b stack">
      <F label="Float each driver takes out (change)" grow={false}><input className="input" inputMode="decimal" style={{ width: 130 }} value={(Number(f.driver_float_cents || 0) / 100).toFixed(2)} onChange={(e) => setF({ ...f, driver_float_cents: String(dollars(e.target.value)) })} /></F>
      <span className="dim" style={{ fontSize: 12.5 }}>Used on the driver cash check-out. You can change it for one driver on one day there.</span>
    </div></section>
  );
}

/* ================= comp limits ================= */
export function CompLimits() {
  const toast = useToast();
  const [d, reload] = useLive(['orders'], () => api('/staff/comp-limits'));
  const [edit, setEdit] = useState<any>(null);
  if (!d) return null;
  return (
    <>
      <PageHead title="Comp allowance" sub={`Each manager can comp up to their monthly allowance. Past it, the owner has to approve with their PIN. ${d.defaultCents ? `The default is ${money(d.defaultCents)} a month.` : 'There is no limit yet: the owner sets it in Settings.'}`} />
      {!d.people.length ? <Empty title="No managers">Managers show up here once you add them on the Staff page.</Empty> : (
        <section className="panel"><table className="list"><thead><tr><th>Manager</th><th className="num">Comped this month</th><th className="num">Allowance</th><th style={{ width: '30%' }}>Used</th><th /></tr></thead>
          <tbody>{d.people.map((p: any) => (
            <tr key={p.userId}><td><b>{p.name}</b>{p.custom && <span className="chip violet" style={{ marginLeft: 6 }}>own limit</span>}</td><td className="num">{money(p.usedCents)}</td>
              <td className="num">{p.limitCents ? money(p.limitCents) : 'no limit'}</td>
              <td>{p.limitCents ? <div className="row" style={{ gap: 8 }}><div className="grow" style={{ height: 8, borderRadius: 4, background: 'var(--line, #e5e5e5)', overflow: 'hidden' }}><div style={{ width: `${Math.min(100, p.pct)}%`, height: '100%', background: p.pct >= 100 ? '#c0392b' : p.pct >= 80 ? '#d68910' : '#16a085' }} /></div><span className="dim" style={{ fontSize: 12 }}>{p.pct}%</span></div> : <span className="dim">-</span>}</td>
              <td className="num">{d.canEdit && <button className="btn sm" onClick={() => setEdit({ ...p, amount: p.custom ? (p.limitCents / 100).toFixed(2) : '' })}>Set limit</button>}</td></tr>
          ))}</tbody></table></section>
      )}
      <p className="dim" style={{ fontSize: 12.5, marginTop: 10 }}>A comp counts against the manager who approved it, or the manager who rang it in. Owners have no limit. The full list of comps is on the Voids and comps report.</p>
      {edit && (
        <Modal title={`Comp allowance for ${edit.name}`} onClose={() => setEdit(null)} width={380}>
          <div className="stack"><F label="Monthly allowance (blank uses the default)"><input className="input" inputMode="decimal" value={edit.amount} placeholder={d.defaultCents ? (d.defaultCents / 100).toFixed(2) : 'no limit'} onChange={(e) => setEdit({ ...edit, amount: e.target.value })} /></F>
            <button className="btn primary block" onClick={() => run(toast, api(`/staff/comp-limits/${edit.userId}`, { method: 'PUT', body: { cents: edit.amount.trim() ? dollars(edit.amount) : null } }), 'Saved').then((r) => { if (r) { setEdit(null); reload(); } })}>Save</button></div>
        </Modal>
      )}
    </>
  );
}
export function CompLimitPanel({ f, setF }: { f?: any; setF?: any }) {
  const { can } = useCC();
  return (
    <section className="panel"><div className="panel-h"><h3>Comp allowance</h3></div><div className="panel-b stack">
      <F label="Each manager can comp up to this much a month (0 is no limit)" grow={false}><input className="input" inputMode="decimal" style={{ width: 130 }} disabled={!can('owner')} value={(Number(f.comp_limit_cents || 0) / 100).toFixed(2)} onChange={(e) => setF({ ...f, comp_limit_cents: String(dollars(e.target.value)) })} /></F>
      <span className="dim" style={{ fontSize: 12.5 }}>{can('owner') ? 'Past it, the owner approves the comp with their PIN. Set a different amount for one manager on the Comp allowance page.' : 'Only the owner can change this.'}</span>
    </div></section>
  );
}

/* ================= time-off blackout dates ================= */
export function Blackouts() {
  const toast = useToast();
  const [d, reload] = useLive(['shifts'], () => api('/staff/blackouts'));
  const [add, setAdd] = useState<any>(null);
  if (!d) return null;
  return (
    <>
      <PageHead title="Time-off blackout dates" sub="Holidays and big days when you need everyone. Block requests outright, or let staff ask but flag the request for you. Staff see the reason when they ask.">
        <button className="btn primary" onClick={() => setAdd({ start: '', end: '', reason: '', mode: 'block' })}>Add blackout</button>
      </PageHead>
      {!d.blackouts.length ? <Empty title="No blackout dates">Add the days you can't spare anyone, like Mother's Day or New Year's Eve.</Empty> : (
        <section className="panel"><table className="list"><thead><tr><th>Dates</th><th>Reason staff see</th><th>Requests</th><th /></tr></thead><tbody>{d.blackouts.map((b: any) => (
          <tr key={b.id}><td><b>{span(b.start_date, b.end_date)}</b></td><td>{b.reason}</td><td><span className={`chip ${b.mode === 'block' ? 'rose' : 'amber'}`}>{b.mode === 'block' ? 'blocked' : 'allowed, flagged'}</span></td>
            <td className="num"><button className="btn sm ghost" onClick={() => run(toast, api(`/staff/blackouts/${b.id}`, { method: 'DELETE' }), 'Removed').then(reload)}>Remove</button></td></tr>
        ))}</tbody></table></section>
      )}
      {d.flagged.length > 0 && (
        <section className="panel" style={{ marginTop: 16 }}><div className="panel-h"><h3>Requests waiting that fall on a blackout</h3></div>
          <table className="list"><tbody>{d.flagged.map((t: any, i: number) => (
            <tr key={`${t.id}-${i}`}><td><b>{t.name}</b></td><td>{span(t.start_date, t.end_date)}</td><td className="dim">{t.reason}</td></tr>
          ))}</tbody></table>
          <div className="panel-b dim" style={{ fontSize: 12.5 }}>Approve or decline them on the Shifts page.</div>
        </section>
      )}
      {add && (
        <Modal title="Add a blackout" onClose={() => setAdd(null)} width={440}>
          <div className="stack">
            <div className="row" style={{ gap: 10 }}><F label="First day"><input className="input" type="date" min={todayStr()} value={add.start} onChange={(e) => setAdd({ ...add, start: e.target.value, end: add.end && add.end >= e.target.value ? add.end : e.target.value })} /></F>
              <F label="Last day"><input className="input" type="date" min={add.start} value={add.end} onChange={(e) => setAdd({ ...add, end: e.target.value })} /></F></div>
            <F label="Reason staff will see"><input className="input" maxLength={120} value={add.reason} placeholder="Mother's Day weekend, all hands" onChange={(e) => setAdd({ ...add, reason: e.target.value })} /></F>
            <F label="Time-off requests on these days"><select className="input" value={add.mode} onChange={(e) => setAdd({ ...add, mode: e.target.value })}><option value="block">Block them</option><option value="flag">Allow, but flag them for me</option></select></F>
            <button className="btn primary lg block" disabled={!add.start || !add.reason.trim()} onClick={() => run(toast, api('/staff/blackouts', { method: 'POST', body: add }), 'Saved').then((r) => { if (r) { setAdd(null); reload(); } })}>Save</button>
          </div>
        </Modal>
      )}
    </>
  );
}
/** Upcoming blackouts, shown wherever staff ask for time off. */
export function BlackoutNote({ list }: { list?: any[] }) {
  if (!list?.length) return null;
  return (
    <div className="stack" style={{ gap: 4, fontSize: 13, padding: '8px 10px', borderRadius: 8, background: 'var(--amber-bg, #fff6e5)' }}>
      {list.slice(0, 4).map((b: any) => <div key={b.id}><b>{span(b.start_date, b.end_date)}</b>: {b.mode === 'block' ? 'no time off' : 'ask early'} ({b.reason})</div>)}
    </div>
  );
}
export function MyBlackouts() {
  const [d] = useLive(['shifts'], () => api('/staff/blackouts'));
  return <BlackoutNote list={d?.blackouts} />;
}

/* ================= holiday and premium pay ================= */
export function PremiumPay() {
  const toast = useToast();
  const [d, reload] = useLive(['shifts'], () => api('/staff/premium-days'));
  const [add, setAdd] = useState<any>(null);
  if (!d) return null;
  const today = todayStr();
  return (
    <>
      <PageHead title="Holiday pay" sub="Days that pay time-and-a-half (or any rate you choose), or a flat bonus to everyone who works. Payroll and its Gusto and ADP files add it on their own.">
        <button className="btn primary" onClick={() => setAdd({ day: '', name: '', kind: 'multiplier', multiplier: '1.5', bonus: '' })}>Add a day</button>
      </PageHead>
      {!d.length ? <Empty title="No premium days">Add Thanksgiving, New Year's Day or the night of a big event.</Empty> : (
        <section className="panel"><table className="list"><thead><tr><th>Day</th><th>Name</th><th>Pays</th><th /></tr></thead><tbody>{d.map((p: any) => (
          <tr key={p.id} className={p.day < today ? 'dim' : ''}><td><b>{nice(p.day)}</b></td><td>{p.name}</td><td>{p.kind === 'bonus' ? `${money(p.bonus_cents)} bonus per person who works` : `${p.multiplier}× their hourly rate`}</td>
            <td className="num"><button className="btn sm ghost" onClick={() => run(toast, api(`/staff/premium-days/${p.id}`, { method: 'DELETE' }), 'Removed').then(reload)}>Remove</button></td></tr>
        ))}</tbody></table></section>
      )}
      {add && (
        <Modal title="Add a premium pay day" onClose={() => setAdd(null)} width={420}>
          <div className="stack">
            <div className="row" style={{ gap: 10 }}><F label="Day" grow={false}><input className="input" type="date" value={add.day} onChange={(e) => setAdd({ ...add, day: e.target.value })} /></F>
              <F label="Name"><input className="input" maxLength={60} value={add.name} placeholder="Thanksgiving" onChange={(e) => setAdd({ ...add, name: e.target.value })} /></F></div>
            <F label="Pay"><select className="input" value={add.kind} onChange={(e) => setAdd({ ...add, kind: e.target.value })}><option value="multiplier">A higher hourly rate</option><option value="bonus">A flat bonus</option></select></F>
            {add.kind === 'multiplier'
              ? <F label="Times their rate"><select className="input" value={add.multiplier} onChange={(e) => setAdd({ ...add, multiplier: e.target.value })}>{['1.25', '1.5', '2', '2.5', '3'].map((m) => <option key={m} value={m}>{m}×</option>)}</select></F>
              : <F label="Bonus per person who works that day"><input className="input" inputMode="decimal" value={add.bonus} onChange={(e) => setAdd({ ...add, bonus: e.target.value })} /></F>}
            <button className="btn primary lg block" disabled={!add.day || !add.name.trim()} onClick={() => run(toast, api('/staff/premium-days', { method: 'POST', body: { day: add.day, name: add.name, kind: add.kind, multiplier: Number(add.multiplier), bonusCents: dollars(add.bonus) } }), 'Saved').then((r) => { if (r) { setAdd(null); reload(); } })}>Save</button>
          </div>
        </Modal>
      )}
    </>
  );
}
