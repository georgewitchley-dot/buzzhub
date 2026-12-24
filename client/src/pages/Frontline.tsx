// Round 37 (frontline): walkouts, server cash-out, overtime pre-approval, the employee discount with a monthly cap, and
// catering equipment lent to customers.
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
const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const nice = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const when = (ts: string) => (ts ? new Date(`${ts.replace(' ', 'T')}Z`).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
const dollars = (s: string) => Math.round(Number(String(s).replace(/[^\d.-]/g, '')) * 100) || 0;
const hr = (h: number) => new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: 'numeric' });
const signed = (c: number) => (c > 0 ? `+${money(c)}` : c < 0 ? `-${money(-c)}` : money(0));

/* ================= walkouts ================= */
export function WalkoutModal({ order, onClose }: { order?: any; onClose: () => void }) {
  const toast = useToast();
  const [v, setV] = useState<any>({ amount: '', tableLabel: '', description: '', cameraRef: '', policeRef: '' });
  const go = () => {
    const body: any = { description: v.description, cameraRef: v.cameraRef, policeRef: v.policeRef };
    if (order) body.orderId = order.id; else { body.amountCents = dollars(v.amount); body.tableLabel = v.tableLabel; }
    run(toast, api('/staff/walkouts', { method: 'POST', body })).then((r) => { if (r) { toast(`Walkout logged: ${money(r.amountCents)}`, 'ok'); onClose(); } });
  };
  return (
    <Modal title={order ? `Walkout on order #${order.number}` : 'Log a walkout'} onClose={onClose} width={440}>
      {order ? <div className="muted">The order is closed as a void with the reason "Walkout" and the amount goes on the walkout log.</div> : (
        <div className="row"><F label="Amount ($)"><input className="input" inputMode="decimal" value={v.amount} onChange={(e) => setV({ ...v, amount: e.target.value })} /></F>
          <F label="Table"><input className="input" maxLength={20} value={v.tableLabel} onChange={(e) => setV({ ...v, tableLabel: e.target.value })} /></F></div>
      )}
      <F label="What happened, what they looked like"><textarea className="input" rows={2} maxLength={300} value={v.description} onChange={(e) => setV({ ...v, description: e.target.value })} /></F>
      <div className="row"><F label="Camera clip or time"><input className="input" maxLength={80} value={v.cameraRef} onChange={(e) => setV({ ...v, cameraRef: e.target.value })} /></F>
        <F label="Police report number"><input className="input" maxLength={40} value={v.policeRef} onChange={(e) => setV({ ...v, policeRef: e.target.value })} /></F></div>
      <div className="row"><span className="grow" /><button className="btn" onClick={onClose}>Cancel</button><button className="btn danger" disabled={!order && !dollars(v.amount)} onClick={go}>Log walkout</button></div>
    </Modal>
  );
}
const Bars = ({ rows, label, value }: { rows: any[]; label: (r: any) => any; value: (r: any) => number }) => {
  const max = Math.max(1, ...rows.map(value));
  return <div className="stack" style={{ gap: 6 }}>{rows.map((r, i) => (
    <div key={i} className="row" style={{ gap: 10 }}><span style={{ width: 110, fontSize: 13 }}>{label(r)}</span>
      <div className="grow" style={{ height: 9, borderRadius: 5, background: 'var(--line, #eee)', overflow: 'hidden' }}><div style={{ width: `${(value(r) * 100) / max}%`, height: '100%', background: '#c0392b' }} /></div>
      <b style={{ width: 28, textAlign: 'right' }}>{value(r)}</b></div>))}</div>;
};
export function Walkouts() {
  const toast = useToast();
  const [days, setDays] = useState(90);
  const [d, reload] = useLive(['orders'], () => api(`/staff/walkouts?from=${addDays(todayStr(), -(days - 1))}&to=${todayStr()}`), [days]);
  const [add, setAdd] = useState(false);
  const [rec, setRec] = useState<any>(null);
  if (!d) return null;
  const t = d.totals;
  return (
    <>
      <PageHead title="Walkouts" sub="Guests who left without paying. Log one from an open order (Orders, then Walkout) or here, then look for the section, server or hour where it keeps happening.">
        <select className="input" style={{ width: 'auto' }} value={days} onChange={(e) => setDays(Number(e.target.value))}>{[30, 90, 365].map((n) => <option key={n} value={n}>Last {n} days</option>)}</select>
        <button className="btn primary" onClick={() => setAdd(true)}>Log a walkout</button>
      </PageHead>
      <Stats items={[[t.count, 'walkouts'], [money(t.amountCents), 'walked'], [money(t.recoveredCents), 'recovered'], [money(t.amountCents - t.recoveredCents), 'lost']]} />
      {!t.count ? <Empty title="No walkouts">Nobody has left without paying in this period.</Empty> : (
        <>
          <div className="grid-2" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
            <section className="panel"><div className="panel-h"><h3>By section</h3></div><div className="panel-b"><Bars rows={d.byZone} label={(r) => r.label} value={(r) => r.count} /></div></section>
            <section className="panel"><div className="panel-h"><h3>By server</h3></div><div className="panel-b"><Bars rows={d.byServer} label={(r) => r.label} value={(r) => r.count} /></div></section>
            <section className="panel"><div className="panel-h"><h3>By hour</h3></div><div className="panel-b"><Bars rows={d.byHour} label={(r) => hr(r.hour)} value={(r) => r.count} /></div></section>
          </div>
          <section className="panel" style={{ marginTop: 16 }}>
            <table className="list"><thead><tr><th>When</th><th>Table</th><th>Server</th><th>Details</th><th className="num">Amount</th><th className="num">Recovered</th><th /></tr></thead>
              <tbody>{d.walkouts.map((w: any) => (
                <tr key={w.id}><td>{when(w.happened_at)}</td><td>{w.table_label || '-'}{w.zone ? <span className="dim"> · {w.zone}</span> : null}</td><td>{w.server || '-'}</td>
                  <td style={{ fontSize: 13 }}>{w.description}{w.camera_ref && <div className="dim">Camera: {w.camera_ref}</div>}{w.police_ref && <div className="dim">Police report {w.police_ref}</div>}</td>
                  <td className="num"><b>{money(w.amount_cents)}</b></td><td className="num">{w.recovered_cents ? money(w.recovered_cents) : '-'}</td>
                  <td className="num" style={{ whiteSpace: 'nowrap' }}><button className="btn sm ghost" onClick={() => setRec({ w, amount: (w.recovered_cents / 100).toFixed(2) })}>Recovered</button>
                    {!w.order_id && <button className="btn sm ghost danger" onClick={() => confirm('Delete this walkout?') && run(toast, api(`/staff/walkouts/${w.id}`, { method: 'DELETE' }), 'Deleted').then(reload)}>Delete</button>}</td></tr>
              ))}</tbody></table>
          </section>
        </>
      )}
      {add && <WalkoutModal onClose={() => { setAdd(false); reload(); }} />}
      {rec && (
        <Modal title="Money recovered" onClose={() => setRec(null)} width={380}>
          <div className="muted">If the guest came back and paid, or the police got it back, enter how much.</div>
          <F label="Recovered ($)"><input className="input" inputMode="decimal" value={rec.amount} onChange={(e) => setRec({ ...rec, amount: e.target.value })} /></F>
          <button className="btn primary block" onClick={() => run(toast, api(`/staff/walkouts/${rec.w.id}/recovered`, { method: 'POST', body: { cents: dollars(rec.amount) } }), 'Saved').then((r) => { if (r) { setRec(null); reload(); } })}>Save</button>
        </Modal>
      )}
    </>
  );
}

/* ================= server cash-out ================= */
export function ServerCashout() {
  const toast = useToast();
  const [pickDay, setDay] = useState('');
  const [d, reload] = useLive(['orders'], () => api(`/staff/server-cashout${pickDay ? `?day=${pickDay}` : ''}`), [pickDay]);
  const [settle, setSettle] = useState<any>(null);
  if (!d) return null;
  const t = d.totals; const day = d.day;
  return (
    <>
      <PageHead title="Server cash-out" sub="Count each server's cash at the end of the shift and sign it off. The amounts are the same as the server checkout (cash taken, less their cash tips and the card tips owed to them); this records what was actually handed in and any over or short. A negative amount means the house owes the server.">
        <input className="input" type="date" style={{ width: 'auto' }} value={day} onChange={(e) => e.target.value && setDay(e.target.value)} />
      </PageHead>
      <Stats items={[[money(t.cashCents), 'cash taken'], [money(t.cardTipsCents), 'card tips owed'], [money(t.expectedCents), 'to hand in'], [t.open, 'not cashed out'], [signed(t.overShortCents), 'over / short']]} />
      {!d.servers.length ? <Empty title="No checks closed">No server closed a check on {nice(day)}. Delivery orders are checked out on Driver cash check-out.</Empty> : (
        <section className="panel">
          <table className="list"><thead><tr><th>Server</th><th className="num">Checks</th><th className="num">Cash taken</th><th className="num">Cash tips</th><th className="num">Card tips</th><th className="num">Hands in</th><th>Cashed out</th><th /></tr></thead>
            <tbody>{d.servers.map((s: any) => (
              <tr key={s.userId}><td><b>{s.name}</b></td><td className="num">{s.checks}</td><td className="num">{money(s.cashCents)}</td><td className="num">{money(s.cashTipsCents)}</td><td className="num">{money(s.cardTipsCents)}</td>
                <td className="num"><b>{s.expectedCents < 0 ? <span title="The house owes this server">pay out {money(-s.expectedCents)}</span> : money(s.expectedCents)}</b></td>
                <td style={{ fontSize: 13 }}>{s.settled ? <>Counted {money(s.settled.countedCents)}{' '}
                  {s.settled.overShortCents !== 0 && <span className={`chip ${s.settled.overShortCents > 0 ? 'teal' : 'rose'}`}>{signed(s.settled.overShortCents)}</span>}
                  <div className="dim">{s.settled.by}{s.settled.note ? ` · ${s.settled.note}` : ''}</div></> : <span className="chip amber">Open</span>}</td>
                <td className="num">{s.settled ? <button className="btn sm ghost" onClick={() => confirm('Undo this cash-out?') && run(toast, api(`/staff/server-cashout/settle/${s.settled.id}`, { method: 'DELETE' }), 'Undone').then(reload)}>Undo</button>
                  : <button className="btn sm primary" onClick={() => setSettle({ s, counted: (s.expectedCents / 100).toFixed(2), note: '' })}>Cash out</button>}</td></tr>
            ))}</tbody></table>
        </section>
      )}
      {settle && (() => { const over = dollars(settle.counted) - settle.s.expectedCents; return (
        <Modal title={`Cash out ${settle.s.name}`} onClose={() => setSettle(null)} width={400}>
          <div className="muted">Expected {settle.s.expectedCents < 0 ? `a payout of ${money(-settle.s.expectedCents)} (enter it as a negative number)` : money(settle.s.expectedCents)}.</div>
          <F label="Counted ($)"><input className="input" inputMode="decimal" value={settle.counted} onChange={(e) => setSettle({ ...settle, counted: e.target.value })} /></F>
          {over !== 0 && <div className={`chip ${over > 0 ? 'teal' : 'rose'}`} style={{ alignSelf: 'flex-start' }}>{over > 0 ? 'Over' : 'Short'} by {money(Math.abs(over))}</div>}
          <F label={over !== 0 ? 'Note (needed when over or short)' : 'Note'}><input className="input" maxLength={200} value={settle.note} onChange={(e) => setSettle({ ...settle, note: e.target.value })} /></F>
          <button className="btn primary block" disabled={over !== 0 && !settle.note.trim()} onClick={() => run(toast, api('/staff/server-cashout/settle', { method: 'POST', body: { userId: settle.s.userId, day, countedCents: dollars(settle.counted), note: settle.note } }), 'Cashed out').then((r) => { if (r) { setSettle(null); reload(); } })}>Save</button>
        </Modal>
      ); })()}
    </>
  );
}

/* ================= overtime pre-approval ================= */
const OT_CHIP: Record<string, string> = { pending: 'amber', approved: 'teal', declined: 'rose', cancelled: '' };
export function MyOvertime() {
  const toast = useToast();
  const [list, reload] = useLive(['shifts'], () => api('/staff/me/ot-requests'));
  const [v, setV] = useState<any>({ day: todayStr(), hours: '2', reason: '' });
  if (!list) return null;
  return (
    <section className="panel" style={{ marginTop: 16 }}><div className="panel-h"><h3>Ask for overtime ahead</h3></div><div className="panel-b stack">
      <span className="dim" style={{ fontSize: 12.5 }}>If you'll go over your weekly hours, ask a manager ahead. Once approved you can clock in that day without a manager's PIN.</span>
      <div className="row wrap">
        <F label="Day" grow={false}><input className="input" type="date" min={todayStr()} max={addDays(todayStr(), 30)} value={v.day} onChange={(e) => setV({ ...v, day: e.target.value })} /></F>
        <F label="Extra hours" grow={false}><input className="input" type="number" min={0.25} max={16} step={0.25} style={{ width: 100 }} value={v.hours} onChange={(e) => setV({ ...v, hours: e.target.value })} /></F>
        <F label="Why"><input className="input" maxLength={200} placeholder="Covering for Sam, private party" value={v.reason} onChange={(e) => setV({ ...v, reason: e.target.value })} /></F>
      </div>
      <button className="btn primary" style={{ alignSelf: 'flex-start' }} disabled={!v.reason.trim() || !(Number(v.hours) > 0)} onClick={() => run(toast, api('/staff/me/ot-requests', { method: 'POST', body: { day: v.day, hours: Number(v.hours), reason: v.reason } }), 'Sent to the managers').then((r) => { if (r) { setV({ ...v, reason: '' }); reload(); } })}>Ask</button>
      {list.length > 0 && <table className="list"><tbody>{list.map((r: any) => (
        <tr key={r.id}><td>{nice(r.day)}</td><td>+{r.hours} h</td><td style={{ fontSize: 13 }}>{r.reason}</td><td><span className={`chip ${OT_CHIP[r.status]}`}>{r.status}</span>{r.decided_by_name && <span className="dim" style={{ fontSize: 12 }}> {r.decided_by_name}</span>}{r.used_at && <span className="dim" style={{ fontSize: 12 }}> · used</span>}</td>
          <td className="num">{['pending', 'approved'].includes(r.status) && !r.used_at && <button className="btn sm ghost" onClick={() => run(toast, api(`/staff/me/ot-requests/${r.id}`, { method: 'DELETE' }), 'Cancelled').then(reload)}>Cancel</button>}</td></tr>
      ))}</tbody></table>}
    </div></section>
  );
}
export function OvertimeRequests() {
  const toast = useToast();
  const { user } = useCC() as any;
  const [d, reload] = useLive(['shifts'], () => api('/staff/ot-requests'));
  if (!d) return null;
  const pending = d.requests.filter((r: any) => r.status === 'pending');
  const decide = (r: any, approve: boolean) => run(toast, api(`/staff/ot-requests/${r.id}/decide`, { method: 'POST', body: { approve } }), approve ? 'Approved' : 'Declined').then(reload);
  return (
    <>
      <PageHead title="Overtime requests" sub="Staff ask ahead when a shift will take them past their weekly hours. Approve it and they clock in that day without a manager's PIN; the clock-in is still written to the audit log." />
      {!d.otGuard && <div className="panel" style={{ padding: 12, marginBottom: 16, fontSize: 13.5 }}>The overtime guard at clock-in is off, so nobody is stopped. Turn it on in Settings, Team, to make staff ask first.</div>}
      <Stats items={[[pending.length, 'waiting'], [d.requests.filter((r: any) => r.status === 'approved').length, 'approved'], [d.requests.filter((r: any) => r.used_at).length, 'used at clock-in']]} />
      {!d.requests.length ? <Empty title="No requests">Staff ask from My shifts.</Empty> : (
        <section className="panel">
          <table className="list"><thead><tr><th>Who</th><th>Day</th><th className="num">Extra</th><th>Why</th><th>Status</th><th /></tr></thead>
            <tbody>{d.requests.map((r: any) => (
              <tr key={r.id}><td><b>{r.name}</b></td><td>{nice(r.day)}</td><td className="num">{r.hours} h</td><td style={{ fontSize: 13 }}>{r.reason}</td>
                <td><span className={`chip ${OT_CHIP[r.status]}`}>{r.status}</span>{r.decided_by_name && <span className="dim" style={{ fontSize: 12 }}> {r.decided_by_name}</span>}{r.used_at && <span className="dim" style={{ fontSize: 12 }}> · used {when(r.used_at)}</span>}</td>
                <td className="num" style={{ whiteSpace: 'nowrap' }}>{r.status === 'pending' && (r.user_id !== user?.id || user?.role === 'owner') && <>
                  <button className="btn sm primary" onClick={() => decide(r, true)}>Approve</button> <button className="btn sm ghost" onClick={() => decide(r, false)}>Decline</button></>}</td></tr>
            ))}</tbody></table>
        </section>
      )}
      <OvertimeWeeks />
    </>
  );
}

/* ================= overtime by person, week by week ================= */
const COVER: Record<string, [string, string]> = { fully: ['teal', 'Approved ahead'], partly: ['amber', 'Partly approved'], not: ['rose', 'Not approved'] };
const weekLabel = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
function OvertimeWeeks() {
  const [weeks, setWeeks] = useState(4);
  const [d] = useLive(['shifts'], () => api(`/staff/overtime/weeks?weeks=${weeks}`), [weeks]);
  const t = d?.period.team;
  return (
    <section className="panel" style={{ marginTop: 16 }}>
      <div className="panel-h" style={{ flexWrap: 'wrap', gap: 8 }}>
        <h3>Overtime worked, week by week</h3>
        <select className="input" style={{ width: 'auto' }} value={weeks} onChange={(e) => setWeeks(Number(e.target.value))}>
          {[1, 2, 4, 6, 8, 12].map((n) => <option key={n} value={n}>Last {n} {n === 1 ? 'week' : 'weeks'}</option>)}
        </select>
      </div>
      <div className="panel-b dim" style={{ fontSize: 13 }}>
        Hours past {d?.overtimeAfter ?? 40} a week, worked out the way payroll does it (weeks start on your payroll day). The cost is the full time-and-a-half pay for those hours;
        the extra half on top of normal pay is shown under it. "Approved ahead" means an approved overtime request that week covered the hours.
      </div>
      {!d ? null : !d.period.people.length ? <div className="panel-b muted">No overtime in these weeks.</div> : (
        <>
          <Stats items={[[`${t.overtime} h`, 'overtime'], [money(t.overtimeCostCents), 'overtime pay'], [t.overtimePct === null ? '-' : `${t.overtimePct}%`, 'of labor cost'], [`${t.fully} of ${t.people}`, 'fully approved ahead']]} />
          <div style={{ overflowX: 'auto' }}>
            <table className="list" style={{ minWidth: 560 }}>
              <thead><tr><th>Who</th><th className="num">Overtime</th><th className="num">Cost</th><th>Approved ahead</th>
                {d.byWeek.slice().reverse().map((w: any) => <th key={w.start} className="num">{weekLabel(w.start)}{w.partial ? ' (so far)' : ''}</th>)}</tr></thead>
              <tbody>
                {d.period.people.map((p: any) => (
                  <tr key={p.userId}>
                    <td><b>{p.name}</b><div className="dim" style={{ fontSize: 12 }}>{p.hours} h worked</div></td>
                    <td className="num"><b>{p.overtime} h</b></td>
                    <td className="num">{money(p.overtimeCostCents)}<div className="dim" style={{ fontSize: 12 }}>extra {money(p.extraCents)}</div></td>
                    <td><span className={`chip ${COVER[p.covered][0]}`}>{COVER[p.covered][1]}</span>{p.approvedHours > 0 && <span className="dim" style={{ fontSize: 12 }}> {p.approvedHours} h asked</span>}</td>
                    {p.byWeek.slice().reverse().map((w: any) => (
                      <td key={w.start} className="num">{w.overtime ? <><b>{w.overtime} h</b><div style={{ fontSize: 12 }}><span className={`chip ${COVER[w.covered][0]}`}>{COVER[w.covered][1]}</span></div></> : <span className="dim">-</span>}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
              <tfoot><tr><td><b>Team</b></td><td className="num"><b>{t.overtime} h</b></td><td className="num"><b>{money(t.overtimeCostCents)}</b><div className="dim" style={{ fontSize: 12 }}>extra {money(t.extraCents)}</div></td><td className="dim" style={{ fontSize: 12 }}>{t.overtimePct === null ? '' : `${t.overtimePct}% of ${money(t.laborCents)} labor`}</td>
                {d.byWeek.slice().reverse().map((w: any) => <td key={w.start} className="num">{w.team.overtime ? <b>{w.team.overtime} h</b> : <span className="dim">-</span>}<div className="dim" style={{ fontSize: 12 }}>{w.team.overtimeCostCents ? money(w.team.overtimeCostCents) : ''}</div></td>)}</tr></tfoot>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

/* ================= employee discount ================= */
export function EmployeeDiscountModal({ order, onClose }: { order: any; onClose: () => void }) {
  const toast = useToast();
  const [pin, setPin] = useState('');
  const go = () => run(toast, api(`/staff/orders/${order.id}/employee-discount`, { method: 'POST', body: { pin } })).then((r) => {
    if (r) { toast(`${r.name}: ${money(r.discountCents)} off. New total ${money(r.totalCents)}${r.leftCents !== null ? `. ${money(r.leftCents)} left this month` : ''}`, 'ok'); onClose(); }
  });
  return (
    <Modal title={`Employee discount on order #${order.number}`} onClose={onClose} width={360}>
      <div className="muted">The employee it is for enters their own PIN, so it counts against their monthly limit.</div>
      <input className="input" type="password" inputMode="numeric" autoFocus maxLength={8} placeholder="PIN" value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} onKeyDown={(e) => e.key === 'Enter' && pin.length >= 4 && go()} />
      <button className="btn primary block" disabled={pin.length < 4} onClick={go}>Apply</button>
    </Modal>
  );
}
export function EmployeeDiscounts() {
  const [d] = useLive(['orders'], () => api('/staff/employee-discounts'));
  if (!d) return null;
  return (
    <>
      <PageHead title="Employee discount" sub="Staff eating here off the clock get a percentage off, up to a dollar limit each month. Ring it from Orders with the employee's own PIN. On-shift staff meals are set separately under Settings, Team." />
      {!d.pct ? <Empty title="The employee discount is off">Set the percentage and monthly limit in Settings, Payments, Employee discount.</Empty> : (
        <>
          <Stats items={[[`${d.pct}%`, 'off'], [d.capCents ? money(d.capCents) : 'No limit', 'limit per person a month'], [money(d.totalCents), `used in ${d.month}`], [d.people.length, 'people']]} />
          <div className="grid-2">
            <section className="panel"><div className="panel-h"><h3>This month</h3></div>
              {!d.people.length ? <div className="panel-b dim">Nobody yet this month.</div> : <table className="list"><thead><tr><th>Who</th><th className="num">Orders</th><th className="num">Used</th><th className="num">Left</th></tr></thead>
                <tbody>{d.people.map((p: any) => <tr key={p.userId}><td><b>{p.name}</b></td><td className="num">{p.orders}</td><td className="num">{money(p.usedCents)}</td><td className="num">{p.leftCents === null ? '-' : p.leftCents === 0 ? <span className="chip rose">Used up</span> : money(p.leftCents)}</td></tr>)}</tbody></table>}</section>
            <section className="panel"><div className="panel-h"><h3>Recent</h3></div>
              {!d.recent.length ? <div className="panel-b dim">None yet.</div> : <table className="list"><tbody>{d.recent.map((r: any) => <tr key={`${r.order_id}`}><td>{when(r.at)}</td><td>#{r.number}</td><td>{r.name}</td><td className="num">{money(r.cents)}</td><td className="dim" style={{ fontSize: 12 }}>rung by {r.rung_by_name}</td></tr>)}</tbody></table>}</section>
          </div>
        </>
      )}
    </>
  );
}
export function EmployeeDiscountPanel({ f, setF }: { f?: any; setF?: any }) {
  return (
    <section className="panel"><div className="panel-h"><h3>Employee discount</h3></div><div className="panel-b stack">
      <div className="row">
        <F label="Off-duty discount (%, 0 is off)"><input className="input" type="number" min={0} max={100} value={f.employee_discount_pct} onChange={(e) => setF({ ...f, employee_discount_pct: e.target.value })} /></F>
        <F label="Limit per person a month ($, 0 is none)"><input className="input" inputMode="decimal" value={(Number(f.employee_discount_cap_cents || 0) / 100).toString()} onChange={(e) => setF({ ...f, employee_discount_cap_cents: String(dollars(e.target.value)) })} /></F>
      </div>
      <span className="dim" style={{ fontSize: 12.5 }}>For staff eating here off the clock, rung with their own PIN. The limit resets on the 1st.</span>
    </div></section>
  );
}

/* ================= catering equipment loans ================= */
export function CaterGear() {
  const toast = useToast();
  const [d, reload] = useLive(['catering'], () => api('/staff/cater-gear'));
  const [gear, setGear] = useState<any>(null);
  const [lend, setLend] = useState<any>(null);
  const [ret, setRet] = useState<any>(null);
  if (!d) return null;
  const out = d.loans.filter((l: any) => !l.returned_at);
  const back = d.loans.filter((l: any) => l.returned_at);
  const saveGear = () => run(toast, api(gear.id ? `/staff/cater-gear/${gear.id}` : '/staff/cater-gear', { method: gear.id ? 'PUT' : 'POST', body: { name: gear.name, qty: Number(gear.qty), depositCents: dollars(gear.deposit), active: gear.active } }), 'Saved').then((r) => { if (r) { setGear(null); reload(); } });
  return (
    <>
      <PageHead title="Catering equipment" sub="Chafing dishes, warmers and beverage dispensers lent out with catering orders. Take a deposit, set a return date, and see what's still out.">
        <button className="btn" onClick={() => setGear({ name: '', qty: '1', deposit: '0', active: true })}>Add equipment</button>
        <button className="btn primary" disabled={!d.gear.some((g: any) => g.active && g.available > 0)} onClick={() => setLend({ gearId: d.gear.find((g: any) => g.active && g.available > 0)?.id, qty: '1', client: '', phone: '', dueDate: addDays(todayStr(), 2), note: '', deposit: '' })}>Lend out</button>
      </PageHead>
      <Stats items={[[out.length, 'loans out'], [d.overdue, 'overdue'], [money(d.depositsHeldCents), 'deposits held'], [d.gear.filter((g: any) => g.active).length, 'kinds of equipment']]} />
      <div className="grid-2">
        <section className="panel"><div className="panel-h"><h3>Out now</h3></div>
          {!out.length ? <div className="panel-b dim">Nothing is out.</div> : <table className="list"><tbody>{out.map((l: any) => (
            <tr key={l.id}><td><b>{l.qty} × {l.gear}</b><div className="dim" style={{ fontSize: 12 }}>{l.client}{l.phone ? ` · ${l.phone}` : ''}</div></td>
              <td>{l.overdue ? <span className="chip rose">Due {nice(l.due_date)}</span> : <span className="dim">Due {nice(l.due_date)}</span>}</td><td className="num">{money(l.deposit_cents)}</td>
              <td className="num"><button className="btn sm primary" onClick={() => setRet({ l, condition: 'ok', refund: (l.deposit_cents / 100).toFixed(2), note: '' })}>Returned</button></td></tr>
          ))}</tbody></table>}</section>
        <section className="panel"><div className="panel-h"><h3>Equipment</h3></div>
          {!d.gear.length ? <div className="panel-b dim">Add what you lend out, with how many you have and the deposit for each.</div> : <table className="list"><thead><tr><th>Item</th><th className="num">Have</th><th className="num">Out</th><th className="num">Deposit each</th><th /></tr></thead>
            <tbody>{d.gear.map((g: any) => <tr key={g.id} style={{ opacity: g.active ? 1 : 0.5 }}><td><b>{g.name}</b></td><td className="num">{g.qty}</td><td className="num">{g.out || '-'}</td><td className="num">{money(g.depositCents)}</td>
              <td className="num"><button className="btn sm ghost" onClick={() => setGear({ id: g.id, name: g.name, qty: String(g.qty), deposit: (g.depositCents / 100).toFixed(2), active: g.active })}>Edit</button></td></tr>)}</tbody></table>}</section>
      </div>
      {back.length > 0 && <section className="panel" style={{ marginTop: 16 }}><div className="panel-h"><h3>Returned in the last 30 days</h3></div>
        <table className="list"><tbody>{back.map((l: any) => <tr key={l.id}><td>{l.qty} × {l.gear}</td><td>{l.client}</td><td>{when(l.returned_at)}</td>
          <td><span className={`chip ${l.condition === 'ok' ? 'teal' : 'rose'}`}>{l.condition}</span>{l.note && <span className="dim" style={{ fontSize: 12 }}> {l.note}</span>}</td>
          <td className="num">refunded {money(l.refund_cents)}{l.deposit_cents - l.refund_cents > 0 && <span className="dim"> · kept {money(l.deposit_cents - l.refund_cents)}</span>}</td></tr>)}</tbody></table></section>}
      {gear && (
        <Modal title={gear.id ? 'Edit equipment' : 'Add equipment'} onClose={() => setGear(null)} width={400}>
          <F label="Name"><input className="input" maxLength={60} placeholder="Chafing dish" value={gear.name} onChange={(e) => setGear({ ...gear, name: e.target.value })} /></F>
          <div className="row"><F label="How many you have"><input className="input" type="number" min={1} value={gear.qty} onChange={(e) => setGear({ ...gear, qty: e.target.value })} /></F>
            <F label="Deposit each ($)"><input className="input" inputMode="decimal" value={gear.deposit} onChange={(e) => setGear({ ...gear, deposit: e.target.value })} /></F></div>
          {gear.id && <label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={gear.active} onChange={(e) => setGear({ ...gear, active: e.target.checked })} /> Available to lend</label>}
          <button className="btn primary block" disabled={!gear.name.trim() || !(Number(gear.qty) >= 1)} onClick={saveGear}>Save</button>
        </Modal>
      )}
      {lend && (() => { const g = d.gear.find((x: any) => x.id === Number(lend.gearId)); return (
        <Modal title="Lend out" onClose={() => setLend(null)} width={420}>
          <div className="row"><F label="Equipment"><select className="input" value={lend.gearId} onChange={(e) => setLend({ ...lend, gearId: Number(e.target.value) })}>{d.gear.filter((x: any) => x.active).map((x: any) => <option key={x.id} value={x.id} disabled={!x.available}>{x.name} ({x.available} free)</option>)}</select></F>
            <F label="How many" grow={false}><input className="input" type="number" min={1} max={g?.available} style={{ width: 80 }} value={lend.qty} onChange={(e) => setLend({ ...lend, qty: e.target.value })} /></F></div>
          <div className="row"><F label="Customer"><input className="input" maxLength={80} value={lend.client} onChange={(e) => setLend({ ...lend, client: e.target.value })} /></F>
            <F label="Phone"><input className="input" maxLength={20} value={lend.phone} onChange={(e) => setLend({ ...lend, phone: e.target.value })} /></F></div>
          <div className="row"><F label="Back by"><input className="input" type="date" min={todayStr()} value={lend.dueDate} onChange={(e) => setLend({ ...lend, dueDate: e.target.value })} /></F>
            <F label="Deposit ($)"><input className="input" inputMode="decimal" placeholder={g ? ((g.depositCents * (Number(lend.qty) || 1)) / 100).toFixed(2) : ''} value={lend.deposit} onChange={(e) => setLend({ ...lend, deposit: e.target.value })} /></F></div>
          <F label="Note"><input className="input" maxLength={200} value={lend.note} onChange={(e) => setLend({ ...lend, note: e.target.value })} /></F>
          <button className="btn primary block" disabled={!lend.client.trim()} onClick={() => run(toast, api('/staff/cater-loans', { method: 'POST', body: { gearId: Number(lend.gearId), qty: Number(lend.qty), client: lend.client, phone: lend.phone, dueDate: lend.dueDate, note: lend.note, ...(lend.deposit.trim() ? { depositCents: dollars(lend.deposit) } : {}) } })).then((r) => { if (r) { toast(`Lent out. Deposit ${money(r.depositCents)}`, 'ok'); setLend(null); reload(); } })}>Lend out</button>
        </Modal>
      ); })()}
      {ret && (
        <Modal title={`${ret.l.qty} × ${ret.l.gear} back from ${ret.l.client}`} onClose={() => setRet(null)} width={400}>
          <div className="row" style={{ gap: 14 }}>{[['ok', 'All fine'], ['damaged', 'Damaged'], ['missing', 'Some missing']].map(([k, l]) => <label key={k} className="row" style={{ gap: 6 }}><input type="radio" checked={ret.condition === k} onChange={() => setRet({ ...ret, condition: k, refund: k === 'ok' ? (ret.l.deposit_cents / 100).toFixed(2) : '0.00' })} />{l}</label>)}</div>
          <F label={`Refund of the ${money(ret.l.deposit_cents)} deposit ($)`}><input className="input" inputMode="decimal" value={ret.refund} onChange={(e) => setRet({ ...ret, refund: e.target.value })} /></F>
          <F label={ret.condition === 'ok' ? 'Note' : 'What was wrong'}><input className="input" maxLength={200} value={ret.note} onChange={(e) => setRet({ ...ret, note: e.target.value })} /></F>
          <button className="btn primary block" disabled={ret.condition !== 'ok' && !ret.note.trim()} onClick={() => run(toast, api(`/staff/cater-loans/${ret.l.id}/return`, { method: 'POST', body: { condition: ret.condition, refundCents: dollars(ret.refund), note: ret.note } })).then((r) => { if (r) { toast(`Returned. Refund ${money(r.refundCents)}${r.keptCents ? `, kept ${money(r.keptCents)}` : ''}`, 'ok'); setRet(null); reload(); } })}>Check in</button>
        </Modal>
      )}
    </>
  );
}
