// Round 39 (crewpath): pay advances paid back over the next pay periods, staff referral bonuses from the hiring
// pipeline, the pay adjustments list on the Payroll page, trainee shadow shifts with trainer sign-off, and interview
// scorecards for comparing applicants.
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
const dollars = (s: string) => Math.round(Number(String(s).replace(/[^\d.-]/g, '')) * 100) || 0;
const when = (ts: string) => (ts ? new Date(`${ts.replace(' ', 'T')}Z`).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
const nice = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const todayStr = (n = 0) => { const d = new Date(Date.now() + n * 86400000); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const Stars = ({ n, set }: { n: number | null; set?: (n: number) => void }) => (
  <span style={{ whiteSpace: 'nowrap', color: 'var(--accent)', cursor: set ? 'pointer' : 'default', fontSize: set ? 20 : undefined }}>{[1, 2, 3, 4, 5].map((i) => <span key={i} onClick={() => set?.(i)} style={{ opacity: n && i <= n ? 1 : 0.25 }}>★</span>)}</span>
);

/* ================= pay advances ================= */
export function PayAdvances() {
  const toast = useToast();
  const [d, reload] = useLive(['payroll', 'staff'], () => api('/staff/pay-advances'));
  const [team] = useLive(['staff'], () => api('/staff/team'));
  const [add, setAdd] = useState<any>(null);
  const [act, setAct] = useState<any>(null);
  if (!d || !team) return null;
  const owing = d.open.reduce((a: number, x: any) => a + x.balanceCents, 0);
  const free = team.filter((u: any) => !d.open.some((a: any) => a.userId === u.id));
  const save = () => run(toast, api('/staff/pay-advances', { method: 'POST', body: { userId: add.userId, amountCents: dollars(add.amount), periods: add.periods, reason: add.reason, fromDrawer: add.fromDrawer } }), 'Advance given').then((r) => { if (r) { setAdd(null); reload(); } });
  const doAct = () => run(toast, api(`/staff/pay-advances/${act.a.id}/${act.kind}`, { method: 'POST', body: act.kind === 'repay' ? { cents: dollars(act.amount), note: act.note } : { note: act.note } }), act.kind === 'repay' ? 'Repayment recorded' : 'Forgiven').then((r) => { if (r) { setAct(null); reload(); } });
  const Row = (a: any) => (
    <tr key={a.id}><td><b>{a.name}</b><div className="dim" style={{ fontSize: 12 }}>{nice(a.givenOn)}{a.reason ? ` · ${a.reason}` : ''}{a.fromDrawer ? ' · from the drawer' : ''}</div></td>
      <td className="num">{money(a.amountCents)}</td><td className="num">{money(a.paidCents)}</td><td className="num"><b>{money(a.balanceCents)}</b></td>
      <td className="num">{a.status === 'open' ? `${money(a.installmentCents)} × ${a.periods}` : <span className={`chip ${a.status === 'repaid' ? 'teal' : 'amber'}`}>{a.status === 'repaid' ? 'Paid back' : 'Forgiven'}</span>}{a.closedNote && <div className="dim" style={{ fontSize: 12 }}>{a.closedNote}</div>}</td>
      <td className="num" style={{ whiteSpace: 'nowrap' }}>{a.status === 'open' && <>
        <button className="btn sm ghost" onClick={() => setAct({ a, kind: 'repay', amount: (a.balanceCents / 100).toFixed(2), note: '' })}>Paid back</button>
        <button className="btn sm ghost" onClick={() => setAct({ a, kind: 'forgive', note: '' })}>Forgive</button>
        {!a.paidCents && !a.fromDrawer && <button className="btn sm ghost danger" onClick={() => run(toast, api(`/staff/pay-advances/${a.id}`, { method: 'DELETE' }), 'Deleted').then(reload)}>Delete</button>}</>}</td></tr>
  );
  return (
    <>
      <PageHead title="Pay advances" sub={d.maxCents ? `Lend someone part of their pay before payday, up to ${money(d.maxCents)}. It comes off their next paychecks in equal parts, listed on the Payroll page.` : 'Pay advances are off. Set the most you will advance in Settings under Staffing and tips.'}>
        <button className="btn primary" disabled={!d.maxCents} onClick={() => setAdd({ userId: free[0]?.id || 0, amount: '', periods: 2, reason: '', fromDrawer: false })}>Give an advance</button>
      </PageHead>
      <Stats items={[[d.open.length, 'people paying back'], [money(owing), 'still owed'], [d.closed.length, 'closed in 6 months']]} />
      {!d.open.length && !d.closed.length ? <Empty title="No advances yet">When someone needs money before payday, record it here so it is taken back the right way.</Empty> : (
        <section className="panel">
          <table className="list"><thead><tr><th>Who</th><th className="num">Advance</th><th className="num">Paid back</th><th className="num">Left</th><th className="num">Per paycheck</th><th /></tr></thead>
            <tbody>{d.open.map(Row)}{d.closed.map(Row)}</tbody></table>
        </section>
      )}
      {add && (
        <Modal title="Give a pay advance" onClose={() => setAdd(null)} width={440}>
          <div className="stack">
            <F label="Who"><select className="input" value={add.userId} onChange={(e) => setAdd({ ...add, userId: Number(e.target.value) })}><option value={0}>Pick someone</option>{free.map((u: any) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></F>
            <div className="row"><F label={`Amount ($, up to ${money(d.maxCents)})`}><input className="input" inputMode="decimal" value={add.amount} onChange={(e) => setAdd({ ...add, amount: e.target.value })} /></F>
              <F label="Paid back over"><select className="input" value={add.periods} onChange={(e) => setAdd({ ...add, periods: Number(e.target.value) })}>{[1, 2, 3, 4, 5, 6].map((n) => <option key={n} value={n}>{n} paycheck{n === 1 ? '' : 's'}</option>)}</select></F></div>
            <F label="Reason (optional, private)"><input className="input" maxLength={120} value={add.reason} onChange={(e) => setAdd({ ...add, reason: e.target.value })} placeholder="Car repair" /></F>
            <label className="row" style={{ gap: 8 }}><input type="checkbox" checked={add.fromDrawer} onChange={(e) => setAdd({ ...add, fromDrawer: e.target.checked })} /> Paid out of the cash drawer now</label>
            {dollars(add.amount) > 0 && <span className="dim" style={{ fontSize: 12.5 }}>About {money(Math.ceil(dollars(add.amount) / add.periods))} comes off each of the next {add.periods} paycheck{add.periods === 1 ? '' : 's'}. Check your local rules on pay deductions.</span>}
            <button className="btn primary block" disabled={!add.userId || dollars(add.amount) < 100} onClick={save}>Give {dollars(add.amount) ? money(dollars(add.amount)) : 'the advance'}</button>
          </div>
        </Modal>
      )}
      {act && (
        <Modal title={act.kind === 'repay' ? `${act.a.name} paid some back` : `Forgive what ${act.a.name} owes`} onClose={() => setAct(null)} width={400}>
          <div className="stack">
            {act.kind === 'repay' && <F label={`Amount ($, ${money(act.a.balanceCents)} left)`}><input className="input" inputMode="decimal" value={act.amount} onChange={(e) => setAct({ ...act, amount: e.target.value })} /></F>}
            <F label={act.kind === 'repay' ? 'Note (optional)' : 'Why'}><input className="input" maxLength={120} value={act.note} onChange={(e) => setAct({ ...act, note: e.target.value })} placeholder={act.kind === 'repay' ? 'Paid in cash' : 'Hardship'} /></F>
            <button className="btn primary block" disabled={act.kind === 'forgive' ? !act.note.trim() : dollars(act.amount) < 1} onClick={doAct}>{act.kind === 'repay' ? 'Record it' : `Forgive ${money(act.a.balanceCents)}`}</button>
          </div>
        </Modal>
      )}
    </>
  );
}

/* ================= pay adjustments (on the Payroll page) ================= */
export function PayAdjustments({ from, to }: { from: string; to: string }) {
  const toast = useToast();
  const [d, reload] = useLive(['payroll'], () => api(`/staff/pay-adjustments?from=${from}&to=${to}`), [from, to]);
  if (!d || !d.people.length) return null;
  return (
    <section className="panel" style={{ marginTop: 18 }}>
      <div className="panel-h"><h3>Pay adjustments for this run</h3><span className="dim" style={{ fontSize: 13 }}>Enter these in your payroll service, then mark them done</span><span className="grow" />
        <button className="btn sm primary" onClick={() => confirm('Mark these as entered for this pay period? Advances are taken back and bonuses marked paid.') && run(toast, api('/staff/pay-adjustments/record', { method: 'POST', body: { from: d.from, to: d.to } }), 'Recorded').then(reload)}>Mark as entered</button></div>
      <table className="list"><thead><tr><th>Person</th><th>What</th><th className="num">Take off</th><th className="num">Add</th></tr></thead>
        <tbody>{d.people.map((p: any) => (
          <tr key={p.userId}><td><b>{p.name}</b></td>
            <td style={{ fontSize: 13 }}>{p.advances.map((a: any) => <div key={`a${a.id}`}>Pay advance, {money(a.balanceCents)} left before this</div>)}{p.bonuses.map((b: any) => <div key={`b${b.id}`}>Referral bonus for {b.hire}</div>)}</td>
            <td className="num">{p.deductCents ? `−${money(p.deductCents)}` : '-'}</td><td className="num">{p.bonusCents ? `+${money(p.bonusCents)}` : '-'}</td></tr>
        ))}</tbody></table>
    </section>
  );
}

/* ================= staff referral bonuses ================= */
const BONUS: any = { waiting: ['Waiting', ''], due: ['Due', 'amber'], lost: ['Hire left', 'rose'], paid: ['Paid', 'teal'], void: ['Cancelled', ''] };
export function ReferralBonuses() {
  const toast = useToast();
  const { can } = useCC();
  const [d, reload] = useLive(['payroll', 'hiring', 'staff'], () => api('/staff/referral-bonuses'));
  const [voiding, setVoiding] = useState<any>(null);
  if (!d) return null;
  return (
    <>
      <PageHead title="Referral bonuses" sub={d.bonusCents ? `Staff who refer someone hired from the Hiring page earn ${money(d.bonusCents)} once that person has stayed ${d.afterDays} days. Due bonuses show on the Payroll page.` : 'Referral bonuses are off. Set an amount in Settings under Staffing and tips.'} />
      <Stats items={[[money(d.totals.due), 'due now'], [money(d.totals.waiting), 'waiting on the stay'], [money(d.totals.paid), 'paid this year']]} />
      {!d.bonuses.length ? <Empty title="No referral bonuses yet">When an applicant marked as a staff referral is hired, the bonus shows here.</Empty> : (
        <section className="panel">
          <table className="list"><thead><tr><th>Referred by</th><th>New hire</th><th>Hired</th><th>Due</th><th className="num">Bonus</th><th>Status</th><th /></tr></thead>
            <tbody>{d.bonuses.map((b: any) => (
              <tr key={b.id}><td><b>{b.referrer}</b></td><td>{b.hire}</td><td>{nice(b.hiredOn)}</td><td>{nice(b.dueOn)}{b.daysLeft !== null && <div className="dim" style={{ fontSize: 12 }}>{b.daysLeft} days to go</div>}</td>
                <td className="num">{money(b.cents)}</td><td><span className={`chip ${BONUS[b.status][1]}`}>{BONUS[b.status][0]}</span>{b.note && <div className="dim" style={{ fontSize: 12 }}>{b.note}</div>}</td>
                <td className="num" style={{ whiteSpace: 'nowrap' }}>{can('owner') && b.status === 'due' && <button className="btn sm ghost" onClick={() => run(toast, api(`/staff/referral-bonuses/${b.id}/paid`, { method: 'POST', body: {} }), 'Marked paid').then(reload)}>Paid it</button>}
                  {can('owner') && ['waiting', 'due', 'lost'].includes(b.status) && <button className="btn sm ghost danger" onClick={() => setVoiding({ b, note: '' })}>Cancel</button>}</td></tr>
            ))}</tbody></table>
        </section>
      )}
      {voiding && (
        <Modal title={`Cancel the bonus for ${voiding.b.referrer}`} onClose={() => setVoiding(null)} width={400}>
          <F label="Why"><input className="input" maxLength={120} value={voiding.note} onChange={(e) => setVoiding({ ...voiding, note: e.target.value })} placeholder="Left after a week" /></F>
          <button className="btn primary block" disabled={!voiding.note.trim()} onClick={() => run(toast, api(`/staff/referral-bonuses/${voiding.b.id}/void`, { method: 'POST', body: { note: voiding.note } }), 'Cancelled').then((r) => { if (r) { setVoiding(null); reload(); } })}>Cancel the bonus</button>
        </Modal>
      )}
    </>
  );
}

/* ================= trainee shadow shifts ================= */
function ReviewModal({ shift, who, modules, onClose }: { shift: any; who: string; modules: any[]; onClose: (saved?: boolean) => void }) {
  const toast = useToast();
  const [v, setV] = useState<any>({ rating: 0, notes: '', skills: [] });
  const tog = (id: number) => setV({ ...v, skills: v.skills.includes(id) ? v.skills.filter((x: number) => x !== id) : [...v.skills, id] });
  return (
    <Modal title={`Sign ${who}'s shadow shift on ${nice(shift.day)}`} onClose={() => onClose()} width={460}>
      <div className="stack">
        <div className="row"><span className="grow">How did it go?</span><Stars n={v.rating} set={(n) => setV({ ...v, rating: n })} /></div>
        <F label="Notes for the manager"><textarea className="input" rows={3} maxLength={500} value={v.notes} onChange={(e) => setV({ ...v, notes: e.target.value })} placeholder="Great with guests, still slow on the register" /></F>
        {modules.length > 0 && <><b style={{ fontSize: 13 }}>Skills they showed you today (signs them off in Training)</b>
          <div className="row wrap" style={{ gap: 6 }}>{modules.map((m: any) => <button key={m.id} className={`btn sm ${v.skills.includes(m.id) ? 'primary' : 'ghost'}`} onClick={() => tog(m.id)}>{m.title}</button>)}</div></>}
        <button className="btn primary block" disabled={!v.rating} onClick={() => run(toast, api(`/staff/shadow-shifts/${shift.id}/review`, { method: 'POST', body: v }), 'Signed').then((r) => r && onClose(true))}>Sign the shift</button>
      </div>
    </Modal>
  );
}
export function ShadowShifts() {
  const toast = useToast();
  const { can } = useCC();
  const mgr = can('manager');
  const [d, reload] = useLive(['training', 'shifts', 'staff'], () => (mgr ? api('/staff/shadow-plans') : Promise.resolve({ open: [], cleared: [], modules: [] })), [mgr]);
  const [me, reloadMe] = useLive(['training', 'shifts'], () => api('/staff/me/shadow'));
  const [team] = useLive(['staff'], () => (mgr ? api('/staff/team') : Promise.resolve([])), [mgr]);
  const [add, setAdd] = useState<any>(null);
  const [shift, setShift] = useState<any>(null);
  const [review, setReview] = useState<any>(null);
  if (!d || !me || !team) return null;
  const both = () => { reload(); reloadMe(); };
  const busy = new Set(d.open.map((p: any) => p.traineeId));
  const Plan = (p: any) => (
    <section key={p.id} className="panel">
      <div className="panel-h"><h3>{p.trainee}</h3><span className="dim" style={{ fontSize: 13 }}>with {p.trainer}{p.note ? ` · ${p.note}` : ''}</span><span className="grow" />
        {p.clearedAt ? <span className="chip teal">Cleared {when(p.clearedAt)}</span> : p.ready ? <span className="chip teal">Ready to clear</span> : <span className="chip">{p.shiftsDone} of {p.shiftsNeeded} shifts</span>}</div>
      <div className="panel-b stack" style={{ gap: 6 }}>
        {p.shifts.map((s: any) => (
          <div key={s.id} className="row" style={{ fontSize: 13.5 }}><b style={{ width: 110 }}>{nice(s.day)}</b><span>{s.start} to {s.end}</span><span className="dim grow">with {s.trainer}</span>
            {s.done ? <><Stars n={s.rating} />{s.notes && <span className="dim" title={s.notes}> “{s.notes.slice(0, 40)}{s.notes.length > 40 ? '…' : ''}”</span>}</> : <>
              {s.day <= todayStr() && !p.clearedAt && <button className="btn sm" onClick={() => setReview({ shift: s, who: p.trainee })}>Sign</button>}
              {mgr && !p.clearedAt && <button className="btn sm ghost danger" onClick={() => run(toast, api(`/staff/shadow-shifts/${s.id}`, { method: 'DELETE' }), 'Removed from the schedule').then(both)}>Remove</button>}</>}</div>
        ))}
        {!p.shifts.length && <span className="muted">No shadow shifts booked yet.</span>}
        <div className="dim" style={{ fontSize: 12.5 }}>Training for their role: {p.training.signed} of {p.training.required} signed{p.training.missing.length ? ` · still to sign: ${p.training.missing.map((m: any) => m.title).join(', ')}` : ''}{p.avgRating ? ` · average ${p.avgRating} stars` : ''}</div>
        {mgr && !p.clearedAt && <div className="row"><button className="btn sm ghost danger" onClick={() => confirm(`Stop ${p.trainee}'s shadow shifts? Booked shifts come off the schedule.`) && run(toast, api(`/staff/shadow-plans/${p.id}`, { method: 'DELETE' }), 'Stopped').then(both)}>Stop</button><span className="grow" />
          <button className="btn sm" onClick={() => setShift({ plan: p, day: todayStr(1), start: '16:00', end: '22:00', trainerId: p.trainerId })}>Book a shadow shift</button>
          <button className="btn sm primary" disabled={!p.ready} onClick={() => run(toast, api(`/staff/shadow-plans/${p.id}/clear`, { method: 'POST', body: {} }), `${p.trainee} can now work on their own`).then(both)}>Clear to work alone</button></div>}
      </div>
    </section>
  );
  return (
    <>
      <PageHead title="Shadow shifts" sub="A new person works their first shifts next to a trainer. The trainer rates each one and signs the skills they saw, which signs them off in Training. Clear them once the shifts and required training are done.">
        {mgr && <button className="btn primary" onClick={() => setAdd({ traineeId: 0, trainerId: 0, shiftsNeeded: 3, note: '' })}>Start shadow shifts</button>}
      </PageHead>
      {me.training.length > 0 && (
        <section className="panel" style={{ marginBottom: 16 }}><div className="panel-h"><h3>People you are training</h3></div><div className="panel-b stack" style={{ gap: 6 }}>
          {me.training.map((s: any) => <div key={s.id} className="row" style={{ fontSize: 13.5 }}><b className="grow">{s.trainee}</b><span>{nice(s.day)}, {s.start} to {s.end}</span>
            {s.done ? <span className="chip teal">Signed</span> : s.canSign ? <button className="btn sm primary" onClick={() => setReview({ shift: s, who: s.trainee })}>Sign</button> : <span className="dim">Sign it after the shift</span>}</div>)}
        </div></section>
      )}
      {me.plan && !mgr && Plan(me.plan)}
      {mgr && (!d.open.length && !d.cleared.length ? <Empty title="Nobody is shadowing right now">Start shadow shifts for a new hire, pick their trainer, and book the shifts. They go on the schedule.</Empty> : (
        <div className="grid-2" style={{ alignItems: 'start' }}>{d.open.map(Plan)}{d.cleared.map(Plan)}</div>
      ))}
      {!mgr && !me.plan && !me.training.length && <Empty title="No shadow shifts">When you are training someone or being trained, your shifts show here.</Empty>}
      {add && (
        <Modal title="Start shadow shifts" onClose={() => setAdd(null)} width={440}>
          <div className="stack">
            <F label="New person"><select className="input" value={add.traineeId} onChange={(e) => setAdd({ ...add, traineeId: Number(e.target.value) })}><option value={0}>Pick who</option>{team.filter((u: any) => u.role !== 'owner' && !busy.has(u.id)).map((u: any) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></F>
            <F label="Trainer"><select className="input" value={add.trainerId} onChange={(e) => setAdd({ ...add, trainerId: Number(e.target.value) })}><option value={0}>Pick a trainer</option>{team.filter((u: any) => u.id !== add.traineeId).map((u: any) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></F>
            <F label="Shadow shifts before they work alone"><input className="input" type="number" min={1} max={10} value={add.shiftsNeeded} onChange={(e) => setAdd({ ...add, shiftsNeeded: Number(e.target.value) || 1 })} /></F>
            <F label="Note (optional)"><input className="input" maxLength={300} value={add.note} onChange={(e) => setAdd({ ...add, note: e.target.value })} placeholder="Bar side first, then floor" /></F>
            <button className="btn primary block" disabled={!add.traineeId || !add.trainerId} onClick={() => run(toast, api('/staff/shadow-plans', { method: 'POST', body: add }), 'Started').then((r) => { if (r) { setAdd(null); reload(); } })}>Start</button>
          </div>
        </Modal>
      )}
      {shift && (
        <Modal title={`Book a shadow shift for ${shift.plan.trainee}`} onClose={() => setShift(null)} width={440}>
          <div className="stack">
            <div className="row"><F label="Day"><input className="input" type="date" min={todayStr()} value={shift.day} onChange={(e) => setShift({ ...shift, day: e.target.value })} /></F>
              <F label="Start" grow={false}><input className="input" type="time" value={shift.start} onChange={(e) => setShift({ ...shift, start: e.target.value })} /></F>
              <F label="End" grow={false}><input className="input" type="time" value={shift.end} onChange={(e) => setShift({ ...shift, end: e.target.value })} /></F></div>
            <F label="Trainer that day"><select className="input" value={shift.trainerId} onChange={(e) => setShift({ ...shift, trainerId: Number(e.target.value) })}>{team.filter((u: any) => u.id !== shift.plan.traineeId).map((u: any) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></F>
            <span className="dim" style={{ fontSize: 12.5 }}>This puts the shift on the schedule, marked Shadow, and tells the trainer.</span>
            <button className="btn primary block" onClick={() => run(toast, api(`/staff/shadow-plans/${shift.plan.id}/shifts`, { method: 'POST', body: { day: shift.day, start: shift.start, end: shift.end, trainerId: shift.trainerId } }), 'Booked').then((r) => { if (r) { setShift(null); both(); } })}>Book it</button>
          </div>
        </Modal>
      )}
      {review && <ReviewModal shift={review.shift} who={review.who} modules={(mgr ? d.modules : me.modules)} onClose={(saved) => { setReview(null); if (saved) both(); }} />}
    </>
  );
}

/* ================= interview scorecards ================= */
export function InterviewKits() {
  const toast = useToast();
  const [kits, reload] = useLive(['hiring'], () => api('/staff/interview-kits'));
  const [pos, setPos] = useState('');
  const [cmp] = useLive(['hiring'], () => api(`/staff/interview-compare?position=${encodeURIComponent(pos)}`), [pos]);
  const [edit, setEdit] = useState<any>(null);
  if (!kits || !cmp) return null;
  const save = () => {
    const body = { position: edit.position, questions: edit.questions.map((q: string) => q.trim()).filter(Boolean), ...(edit.id ? { active: edit.active } : {}) };
    return run(toast, api(edit.id ? `/staff/interview-kits/${edit.id}` : '/staff/interview-kits', { method: edit.id ? 'PUT' : 'POST', body }), 'Saved').then((r) => { if (r) { setEdit(null); reload(); } });
  };
  const positions = [...new Set(kits.map((k: any) => k.position))] as string[];
  return (
    <>
      <PageHead title="Interview scorecards" sub="The same questions for everyone who applies for a job, each scored 1 to 5. Score an applicant from their card on the Hiring page, then compare them here.">
        <button className="btn primary" onClick={() => setEdit({ position: '', questions: ['', '', ''], active: true })}>New scorecard</button>
      </PageHead>
      <div className="grid-2" style={{ alignItems: 'start' }}>
        <section className="panel"><div className="panel-h"><h3>Scorecards</h3></div>
          {!kits.length ? <div className="panel-b muted">No scorecards yet. Make one for each job you hire for, like Server or Line cook.</div> : (
            <table className="list"><tbody>{kits.map((k: any) => (
              <tr key={k.id} style={{ opacity: k.active ? 1 : 0.55 }}><td><b>{k.position}</b>{!k.active && <span className="chip" style={{ marginLeft: 6 }}>Off</span>}<div className="dim" style={{ fontSize: 12 }}>{k.questions.length} questions · used {k.uses} times</div></td>
                <td className="num" style={{ whiteSpace: 'nowrap' }}><button className="btn sm ghost" onClick={() => setEdit({ ...k, questions: [...k.questions] })}>Edit</button>
                  {!k.uses && <button className="btn sm ghost danger" onClick={() => run(toast, api(`/staff/interview-kits/${k.id}`, { method: 'DELETE' }), 'Deleted').then(reload)}>Delete</button>}</td></tr>
            ))}</tbody></table>
          )}
        </section>
        <section className="panel"><div className="panel-h"><h3>Compare applicants</h3><span className="grow" />
          <select className="input" style={{ width: 'auto' }} value={pos} onChange={(e) => setPos(e.target.value)}><option value="">Every job</option>{positions.map((p) => <option key={p} value={p}>{p}</option>)}</select></div>
          {!cmp.applicants.length ? <div className="panel-b muted">Nobody scored yet{pos ? ` for ${pos}` : ''}.</div> : (
            <table className="list"><thead><tr><th>Applicant</th><th>Stage</th><th className="num">Scorecards</th><th className="num">Score</th></tr></thead>
              <tbody>{cmp.applicants.map((a: any, i: number) => (
                <tr key={a.id}><td><b>{i === 0 && cmp.applicants.length > 1 ? '★ ' : ''}{a.name}</b><div className="dim" style={{ fontSize: 12 }}>{a.position || 'Any role'}</div></td><td style={{ textTransform: 'capitalize' }}>{a.stage}</td><td className="num">{a.cards}</td>
                  <td className="num"><b style={{ color: a.avgPct >= 80 ? 'var(--seated)' : a.avgPct < 60 ? 'var(--dirty)' : undefined }}>{a.avgPct}%</b></td></tr>
              ))}</tbody></table>
          )}
        </section>
      </div>
      {edit && (
        <Modal title={edit.id ? `Scorecard for ${edit.position}` : 'New scorecard'} onClose={() => setEdit(null)} width={520}>
          <div className="stack">
            <F label="Job"><input className="input" maxLength={40} value={edit.position} onChange={(e) => setEdit({ ...edit, position: e.target.value })} placeholder="Server" /></F>
            {edit.questions.map((q: string, i: number) => (
              <div key={i} className="row"><input className="input grow" maxLength={200} value={q} placeholder={['Tell me about your busiest shift', 'A guest says their steak is wrong. What do you do?', 'Why do you want to work here?'][i] || 'Question'} onChange={(e) => setEdit({ ...edit, questions: edit.questions.map((x: string, j: number) => (j === i ? e.target.value : x)) })} />
                {edit.questions.length > 1 && !edit.uses && <button className="btn sm ghost" onClick={() => setEdit({ ...edit, questions: edit.questions.filter((_: any, j: number) => j !== i) })}>×</button>}</div>
            ))}
            {edit.questions.length < 12 && !edit.uses && <button className="btn sm ghost" onClick={() => setEdit({ ...edit, questions: [...edit.questions, ''] })}>Add a question</button>}
            {edit.uses > 0 && <span className="dim" style={{ fontSize: 12.5 }}>It has scores, so you can reword questions but not add or remove them.</span>}
            {edit.id && <label className="row" style={{ gap: 8 }}><input type="checkbox" checked={edit.active} onChange={(e) => setEdit({ ...edit, active: e.target.checked })} /> In use</label>}
            <button className="btn primary block" disabled={!edit.position.trim() || !edit.questions.some((q: string) => q.trim())} onClick={save}>Save</button>
          </div>
        </Modal>
      )}
    </>
  );
}
/** On the applicant card in Hiring: score them on the job's scorecard and see everyone else's scores. */
export function Scorecards({ applicantId }: { applicantId: number }) {
  const toast = useToast();
  const { user } = useCC();
  const [d, reload] = useLive(['hiring'], () => api(`/staff/applicants/${applicantId}/scorecards`), [applicantId]);
  const [score, setScore] = useState<any>(null);
  if (!d) return null;
  if (!d.kits.length && !d.cards.length) return <div className="dim" style={{ fontSize: 12.5 }}>Make an interview scorecard to score applicants the same way (Team, Interview scorecards).</div>;
  const start = () => {
    const k = d.kits.find((x: any) => x.id === d.suggestedKitId) || d.kits[0];
    const mine = d.cards.find((c: any) => c.kitId === k.id && c.userId === user?.id);
    setScore({ kitId: k.id, answers: k.questions.map((_: any, i: number) => ({ score: mine?.answers[i]?.score || 0, note: mine?.answers[i]?.note || '' })) });
  };
  const kit = score ? d.kits.find((k: any) => k.id === score.kitId) : null;
  const setA = (i: number, k: string, v: any) => setScore({ ...score, answers: score.answers.map((a: any, j: number) => (j === i ? { ...a, [k]: v } : a)) });
  return (
    <div className="stack" style={{ gap: 6 }}>
      <div className="row"><b style={{ fontSize: 13 }} className="grow">Interview scores{d.avgPct !== null ? `: ${d.avgPct}% average` : ''}</b>{d.kits.length > 0 && !score && <button className="btn sm" onClick={start}>Score them</button>}</div>
      {d.cards.map((c: any) => <details key={c.id} style={{ fontSize: 13 }}><summary>{c.by}: <b>{c.pct}%</b> on {c.position} <span className="dim">· {when(c.at)}</span></summary>
        {c.answers.map((a: any, i: number) => <div key={i} className="row" style={{ paddingLeft: 12 }}><span className="grow">{a.question}{a.note && <span className="dim"> · {a.note}</span>}</span><Stars n={a.score} /></div>)}</details>)}
      {score && kit && (
        <section className="panel" style={{ padding: 12 }}><div className="stack" style={{ gap: 8 }}>
          {d.kits.length > 1 && <select className="input" value={score.kitId} onChange={(e) => { const k = d.kits.find((x: any) => x.id === Number(e.target.value)); setScore({ kitId: k.id, answers: k.questions.map(() => ({ score: 0, note: '' })) }); }}>{d.kits.map((k: any) => <option key={k.id} value={k.id}>{k.position}</option>)}</select>}
          {kit.questions.map((q: string, i: number) => (
            <div key={i} className="stack" style={{ gap: 2 }}><div className="row"><span className="grow" style={{ fontSize: 13.5 }}>{q}</span><Stars n={score.answers[i].score} set={(n) => setA(i, 'score', n)} /></div>
              <input className="input" style={{ fontSize: 13 }} maxLength={200} value={score.answers[i].note} onChange={(e) => setA(i, 'note', e.target.value)} placeholder="Note (optional)" /></div>
          ))}
          <div className="row"><button className="btn ghost" onClick={() => setScore(null)}>Cancel</button><span className="grow" />
            <button className="btn primary" disabled={score.answers.some((a: any) => !a.score)} onClick={() => run(toast, api(`/staff/applicants/${applicantId}/scorecards`, { method: 'POST', body: score })).then((r) => { if (r) { toast(`Saved: ${r.pct}%`, 'ok'); setScore(null); reload(); } })}>Save scores</button></div>
        </div></section>
      )}
    </div>
  );
}

/* ================= settings ================= */
export function CrewPathPanel({ f, setF }: { f: any; setF: any }) {
  // uncontrolled so a decimal point can be typed; the stored value stays in cents
  const m = (k: string) => <input className="input" inputMode="decimal" defaultValue={(Number(f[k] || 0) / 100).toString()} onChange={(e) => setF({ ...f, [k]: String(dollars(e.target.value)) })} />;
  return (
    <section className="panel"><div className="panel-h"><h3>Pay advances and referral bonuses</h3></div><div className="panel-b stack">
      <F label="Most you will advance someone ($, 0 is off)">{m('pay_advance_max_cents')}</F>
      <div className="row">
        <F label="Staff referral bonus ($, 0 is off)">{m('staff_referral_bonus_cents')}</F>
        <F label="Paid once the new hire stays (days)"><input className="input" type="number" min={1} max={365} value={f.staff_referral_days} onChange={(e) => setF({ ...f, staff_referral_days: e.target.value })} /></F>
      </div>
      <span className="dim" style={{ fontSize: 12.5 }}>Advances come back off the next paychecks. Both show on the Payroll page as adjustments to enter in your payroll service.</span>
    </div></section>
  );
}
