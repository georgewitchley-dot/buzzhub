// Round 33: timesheet sign-off, open shifts anyone can pick up, the staff handbook with sign-off, and the checklist for someone leaving.
import { useState } from 'react';
import { api } from '../lib';
import { Icon, Modal, useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';

const run = (toast: any, p: Promise<any>, ok?: string) => p.then((r) => { if (ok) toast(ok, 'ok'); return r; }).catch((e) => { toast(e.message, 'err'); });
const Empty = ({ title, children }: { title: string; children?: any }) => <div className="panel empty"><b>{title}</b><span>{children}</span></div>;
const Stats = ({ items }: { items: [any, string][] }) => (
  <div className="grid-2" style={{ gridTemplateColumns: `repeat(${items.length}, 1fr)`, marginBottom: 16 }}>{items.map(([v, l]) => <section key={l} className="panel stat"><b>{v}</b><span>{l}</span></section>)}</div>
);
const F = ({ label, children, grow = true }: { label: string; children: any; grow?: boolean }) => <label className={`field${grow ? ' grow' : ''}`}><span>{label}</span>{children}</label>;
const today = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
const plusDays = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const nice = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const clock = (t: string) => { const [h, m] = t.split(':').map(Number); return new Date(2000, 0, 1, h, m).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); };
const hrs = (h: number) => `${Math.round(h * 100) / 100} h`;

/* ================= Timesheet sign-off ================= */
const SHEET_TONE: Record<string, [string, string]> = { signed: ['teal', 'Signed'], questioned: ['rose', 'Questioned'], resolved: ['blue', 'Sorted out'], waiting: ['amber', 'Not yet'] };
export function Timesheets() {
  const toast = useToast();
  const [week, setWeek] = useState('');
  const [d, reload] = useLive(['shifts', 'timesheets'], () => api(`/staff/timesheets${week ? `?week=${week}` : ''}`), [week]);
  const [fix, setFix] = useState<any>(null);
  const [open, setOpen] = useState<number | null>(null);
  if (!d) return null;
  const resolve = () => run(toast, api(`/staff/timesheets/${d.week}/${fix.userId}/resolve`, { method: 'POST', body: { note: fix.note } }), 'Marked as sorted out').then((r) => { if (r) { setFix(null); reload(); } });
  return (
    <>
      <PageHead title="Timesheet sign-off" sub="Each Monday the clock-in screen asks everyone to confirm last week's hours. Anything someone questions shows here, so you can fix it before payroll.">
        <div className="row" style={{ gap: 6 }}>
          <button className="btn ghost sm" onClick={() => setWeek(plusDays(d.week, -7))}>Previous week</button>
          <button className="btn ghost sm" disabled={!week} onClick={() => setWeek(week && plusDays(week, 7) <= plusDays(today(), -7) ? plusDays(week, 7) : '')}>Next week</button>
        </div>
      </PageHead>
      {!d.on && <div className="panel" style={{ padding: 12, marginBottom: 16 }}>Sign-off is off, so nobody is being asked. Turn it on in Settings, Team, Timesheet sign-off.</div>}
      <Stats items={[[d.counts.questioned, 'questioned'], [d.counts.signed, 'signed'], [d.counts.resolved, 'sorted out'], [d.counts.waiting, 'not yet']]} />
      {!d.list.length ? <Empty title="No hours that week">Nobody clocked in between {nice(d.week)} and {nice(d.to)}.</Empty> : (
        <section className="panel"><div className="panel-h"><h3>{nice(d.week)} to {nice(d.to)}</h3></div>
          <table className="list"><thead><tr><th>Name</th><th className="num">Hours</th><th>Status</th><th>Note</th><th /></tr></thead>
            <tbody>{d.list.map((p: any) => {
              const [tone, label] = SHEET_TONE[p.status] || ['amber', p.status];
              return [
                <tr key={p.userId}>
                  <td><button className="btn ghost sm" onClick={() => setOpen(open === p.userId ? null : p.userId)}>{p.name}</button></td>
                  <td className="num">{hrs(p.hours)}{p.stillOpen > 0 && <div className="dim" style={{ fontSize: 12 }}>{p.stillOpen} still open</div>}{p.changed && <div><span className="chip amber">Changed since signing ({hrs(p.signedHours)})</span></div>}</td>
                  <td><span className={`chip ${tone}`}>{label}</span></td>
                  <td>{p.overlapsOldWeek && <div className="dim" style={{ fontSize: 12.5 }}>{p.overlapsOldWeek.text}</div>}{p.note && <div>“{p.note}”</div>}{p.resolveNote && <div className="dim" style={{ fontSize: 12.5 }}>{p.resolvedBy}: {p.resolveNote}</div>}</td>
                  <td className="num">{p.status === 'questioned' && <button className="btn sm primary" onClick={() => setFix({ userId: p.userId, name: p.name, issue: p.note, note: '' })}>Sorted out</button>}</td>
                </tr>,
                open === p.userId && <tr key={`${p.userId}x`}><td colSpan={5}>
                  <table className="list tc-table"><tbody>{p.shifts.map((s: any, i: number) => <tr key={i}><td>{nice(s.day)}</td><td>{clock(s.in)} to {clock(s.out)}</td><td className="dim">{s.breakMinutes ? `${s.breakMinutes} min break` : ''}</td><td className="num">{hrs(s.hours)}</td></tr>)}</tbody></table>
                </td></tr>,
              ];
            })}</tbody></table></section>)}
      {fix && (
        <Modal title={`Sort out ${fix.name}'s hours`} onClose={() => setFix(null)} width={460}>
          <div className="panel" style={{ padding: 10 }}>“{fix.issue}”</div>
          <div className="dim" style={{ fontSize: 12.5 }}>Fix the clock times on the Shifts page first, then say what you changed.</div>
          <textarea className="input" rows={3} maxLength={300} placeholder="Added the missing Tuesday close, 4:00 to 11:15" value={fix.note} onChange={(e) => setFix({ ...fix, note: e.target.value })} />
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setFix(null)}>Cancel</button><button className="btn primary" onClick={resolve}>Mark sorted out</button></div>
        </Modal>
      )}
    </>
  );
}

export function LockTimesheet({ sheet, onSend }: { sheet: any; onSend: (body: any) => Promise<boolean> }) {
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useState('');
  return (
    <div className="stack" style={{ gap: 8 }}>
      <h3>Check last week's hours</h3>
      <span className="dim" style={{ fontSize: 13 }}>{nice(sheet.week)} to {nice(sheet.to)}: <b>{hrs(sheet.hours)}</b>{sheet.stillOpen ? `, plus ${sheet.stillOpen} shift still open` : ''}</span>
      {sheet.overlapsOldWeek && <span className="muted" style={{ fontSize: 13 }}>{sheet.overlapsOldWeek.text}</span>}
      <table className="list tc-table"><tbody>{sheet.shifts.map((s: any, i: number) => <tr key={i}><td>{nice(s.day)}</td><td>{clock(s.in)} to {clock(s.out)}</td><td className="num">{hrs(s.hours)}</td></tr>)}</tbody></table>
      {asking ? (
        <>
          <textarea className="input" rows={2} maxLength={300} autoFocus placeholder="What's wrong? For example: I closed Tuesday until 11:15" value={note} onChange={(e) => setNote(e.target.value)} />
          <div className="row" style={{ gap: 8 }}><button type="button" className="btn ghost sm" onClick={() => setAsking(false)}>Back</button><span className="grow" />
            <button type="button" className="btn sm primary" disabled={!note.trim()} onClick={() => onSend({ ok: false, note })}>Send to a manager</button></div>
        </>
      ) : (
        <div className="row" style={{ gap: 8 }}><button type="button" className="btn sm" onClick={() => setAsking(true)}>Something's wrong</button><span className="grow" />
          <button type="button" className="btn sm primary" onClick={() => onSend({ ok: true })}>These are right</button></div>
      )}
    </div>
  );
}

/* ================= Open shifts ================= */
export function OpenShifts() {
  const toast = useToast();
  const { can } = useCC();
  const [d, reload] = useLive(['shifts'], () => api('/staff/open-shifts'), []);
  const [add, setAdd] = useState<any>(null);
  if (!d) return null;
  const save = () => run(toast, api('/staff/open-shifts', { method: 'POST', body: { ...add, count: Number(add.count) || 1 } }), 'Posted. Staff see it when they clock in.').then((r) => { if (r) { setAdd(null); reload(); } });
  const cancel = (o: any) => run(toast, api(`/staff/open-shifts/${o.id}`, { method: 'DELETE' }), 'Taken down').then(reload);
  const claim = (o: any) => run(toast, api(`/staff/open-shifts/${o.id}/claim`, { method: 'POST' })).then((r) => { if (r) { toast(r.warnings?.length ? `It's yours. Note: ${r.warnings.join('; ')}` : "It's yours. It's on your schedule.", 'ok'); reload(); } });
  const mine = !can('manager');
  const upcoming = d.list.filter((o: any) => o.day >= d.today);
  const open = upcoming.filter((o: any) => o.status === 'open');
  return (
    <>
      <PageHead title="Open shifts" sub="Post a shift with nobody on it. Anyone can pick it up from the clock-in screen or here, first come first served, and it goes straight onto their schedule.">
        {!mine && <button className="btn primary" onClick={() => setAdd({ date: plusDays(today(), 1), start: '17:00', end: '22:00', position: '', note: '', count: 1 })}><Icon name="plus" size={14} />Post a shift</button>}
      </PageHead>
      {!mine && <Stats items={[[open.length, 'still open'], [upcoming.filter((o: any) => o.status === 'claimed').length, 'picked up'], [d.list.filter((o: any) => o.day < d.today && o.status === 'open').length, 'went unfilled (last 7 days)']]} />}
      {!d.list.length ? <Empty title="No open shifts">{mine ? 'When a manager posts one, it shows here and on the clock-in screen.' : 'Post one when you need cover.'}</Empty> : (
        <section className="panel">
          <table className="list"><thead><tr><th>Day</th><th>Time</th><th>Role</th><th>Status</th><th /></tr></thead>
            <tbody>{d.list.map((o: any) => (
              <tr key={o.id} className={o.day < d.today ? 'dim' : ''}><td>{nice(o.day)}</td><td>{clock(o.start)} to {clock(o.end)}</td><td>{o.position || '-'}{o.note && <div className="dim" style={{ fontSize: 12.5 }}>{o.note}</div>}</td>
                <td>{o.status === 'claimed' ? <span className="chip teal">{o.claimedBy}</span> : o.status === 'cancelled' ? <span className="chip blue">Taken down</span> : o.day < d.today ? <span className="chip rose">Unfilled</span> : <span className="chip amber">Open</span>}{o.clash && <span className="chip violet">You're working then</span>}</td>
                <td className="num">{o.status === 'open' && o.day >= d.today && (mine ? <button className="btn sm primary" disabled={o.clash} onClick={() => claim(o)}>Pick up</button> : <button className="btn sm ghost" onClick={() => cancel(o)}>Take down</button>)}</td></tr>
            ))}</tbody></table></section>)}
      {add && (
        <Modal title="Post an open shift" onClose={() => setAdd(null)} width={480}>
          <div className="row" style={{ gap: 8 }}><F label="Day"><input className="input" type="date" value={add.date} onChange={(e) => setAdd({ ...add, date: e.target.value })} /></F>
            <F label="From" grow={false}><input className="input" type="time" value={add.start} onChange={(e) => setAdd({ ...add, start: e.target.value })} /></F>
            <F label="To" grow={false}><input className="input" type="time" value={add.end} onChange={(e) => setAdd({ ...add, end: e.target.value })} /></F></div>
          <div className="row" style={{ gap: 8 }}><F label="Role"><input className="input" maxLength={40} placeholder="Server" value={add.position} onChange={(e) => setAdd({ ...add, position: e.target.value })} /></F>
            <F label="How many people" grow={false}><input className="input" type="number" min={1} max={10} style={{ width: 90 }} value={add.count} onChange={(e) => setAdd({ ...add, count: e.target.value })} /></F></div>
          <F label="Note"><input className="input" maxLength={120} placeholder="Big party in the back room" value={add.note} onChange={(e) => setAdd({ ...add, note: e.target.value })} /></F>
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setAdd(null)}>Cancel</button><button className="btn primary" onClick={save}>Post</button></div>
        </Modal>
      )}
    </>
  );
}

export function LockOpenShifts({ list, busy, onClaim }: { list: any[]; busy: boolean; onClaim: (id: number) => void }) {
  return (
    <>
      <h3>Open shifts</h3>
      <table className="list tc-table"><tbody>{list.map((o: any) => (
        <tr key={o.id}><td>{nice(o.day)}</td><td>{clock(o.start)} to {clock(o.end)}<div className="muted" style={{ fontSize: 12 }}>{[o.position, o.note].filter(Boolean).join(': ')}</div></td>
          <td className="num">{o.clash ? <span className="chip violet">You're on</span> : <button type="button" className="btn sm primary" disabled={busy} onClick={() => onClaim(o.id)}>Take it</button>}</td></tr>
      ))}</tbody></table>
    </>
  );
}

/* ================= Staff handbook ================= */
export function Handbook() {
  const toast = useToast();
  const { can } = useCC();
  const [d, reload] = useLive(['policies'], () => api('/staff/policies'), []);
  const [edit, setEdit] = useState<any>(null);
  const [read, setRead] = useState<any>(null);
  if (!d) return null;
  const mgr = can('manager');
  const openRead = (p: any) => api(`/staff/policies/${p.id}`).then(setRead).catch((e) => toast(e.message, 'err'));
  const openEdit = (p: any) => api(`/staff/policies/${p.id}`).then((x) => setEdit({ id: x.id, title: x.title, body: x.body, version: x.version })).catch((e) => toast(e.message, 'err'));
  const save = () => run(toast, api(edit.id ? `/staff/policies/${edit.id}` : '/staff/policies', { method: edit.id ? 'PUT' : 'POST', body: { title: edit.title, body: edit.body } }))
    .then((r) => { if (r) { toast(r.version && r.version > edit.version ? `Saved as version ${r.version}. Everyone signs again.` : 'Saved', 'ok'); setEdit(null); reload(); } });
  const sign = () => run(toast, api(`/staff/policies/${read.id}/sign`, { method: 'POST' }), 'Signed').then((r) => { if (r) { setRead(null); reload(); } });
  const remove = (p: any) => { if (window.confirm(`Take "${p.title}" out of the handbook?`)) run(toast, api(`/staff/policies/${p.id}`, { method: 'DELETE' }), 'Removed').then(reload); };
  const behind = mgr ? d.list.reduce((a: number, p: any) => a + (p.team - p.signed), 0) : 0;
  return (
    <>
      <PageHead title="Staff handbook" sub="Your policies in one place. Everyone signs each one on the clock-in screen, and changing the words of a policy asks everyone to sign it again.">
        {mgr && <button className="btn primary" onClick={() => setEdit({ title: '', body: '', version: 0 })}><Icon name="plus" size={14} />Add a policy</button>}
      </PageHead>
      {mgr && d.list.length > 0 && <Stats items={[[d.list.length, 'policies'], [d.list.filter((p: any) => p.signed === p.team).length, 'signed by everyone'], [behind, 'signatures missing']]} />}
      {!d.list.length ? <Empty title="No policies yet">{mgr ? 'Add things like phone use, shift meals, dress code and call-outs.' : 'Nothing to read yet.'}</Empty> : (
        <section className="panel">
          <table className="list"><thead><tr><th>Policy</th><th className="num">Version</th>{mgr && <th>Signed</th>}<th /></tr></thead>
            <tbody>{d.list.map((p: any) => (
              <tr key={p.id}><td><b>{p.title}</b>{p.needsSign && <span className="chip amber" style={{ marginLeft: 6 }}>Needs your signature</span>}
                {mgr && p.missing?.length > 0 && <div className="dim" style={{ fontSize: 12.5 }}>Not yet: {p.missing.join(', ')}</div>}</td>
                <td className="num">{p.version}</td>
                {mgr && <td><span className={`chip ${p.signed === p.team ? 'teal' : 'amber'}`}>{p.signed} of {p.team}</span></td>}
                <td className="num" style={{ whiteSpace: 'nowrap' }}><button className="btn sm ghost" onClick={() => openRead(p)}>Read</button>
                  {mgr && <><button className="btn sm ghost" onClick={() => openEdit(p)}>Edit</button><button className="btn sm ghost" onClick={() => remove(p)}>Remove</button></>}</td></tr>
            ))}</tbody></table></section>)}
      {read && (
        <Modal title={read.title} onClose={() => setRead(null)} width={560}>
          <div className="dim" style={{ fontSize: 12.5 }}>Version {read.version}{read.mySign ? (read.mySign.current ? ', you signed this version' : `, you signed version ${read.mySign.version}`) : ''}</div>
          <div style={{ whiteSpace: 'pre-wrap', maxHeight: '50vh', overflow: 'auto' }}>{read.body}</div>
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setRead(null)}>Close</button>{!read.mySign?.current && <button className="btn primary" onClick={sign}>I've read this</button>}</div>
        </Modal>
      )}
      {edit && (
        <Modal title={edit.id ? 'Edit policy' : 'Add a policy'} onClose={() => setEdit(null)} width={600}>
          <F label="Title"><input className="input" autoFocus maxLength={80} placeholder="Phones on the floor" value={edit.title} onChange={(e) => setEdit({ ...edit, title: e.target.value })} /></F>
          <F label="Policy"><textarea className="input" rows={10} maxLength={20000} value={edit.body} onChange={(e) => setEdit({ ...edit, body: e.target.value })} /></F>
          {edit.id && <div className="dim" style={{ fontSize: 12.5 }}>Changing the policy text makes a new version, and everyone is asked to sign again. Changing only the title doesn't.</div>}
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setEdit(null)}>Cancel</button><button className="btn primary" onClick={save}>Save</button></div>
        </Modal>
      )}
    </>
  );
}

export function LockPolicies({ list, busy, onSign }: { list: any[]; busy: boolean; onSign: (id: number) => void }) {
  const [open, setOpen] = useState<number | null>(list[0]?.id ?? null);
  return (
    <>
      <h3>Please read and sign</h3>
      {list.map((p: any) => (
        <div key={p.id} style={{ marginBottom: 8 }}>
          <button type="button" className="btn ghost sm" onClick={() => setOpen(open === p.id ? null : p.id)}>{p.title}{p.version > 1 ? ` (updated, v${p.version})` : ''}</button>
          {open === p.id && <div className="stack" style={{ gap: 6, marginTop: 6 }}>
            <div style={{ whiteSpace: 'pre-wrap', maxHeight: 180, overflow: 'auto', fontSize: 13.5 }}>{p.body}</div>
            <div className="row"><span className="grow" /><button type="button" className="btn sm primary" disabled={busy} onClick={() => onSign(p.id)}>I've read this</button></div>
          </div>}
        </div>
      ))}
    </>
  );
}

/* ================= Leaving checklist ================= */
const REASON_LABEL: Record<string, string> = { quit: 'Quit', let_go: 'Let go', seasonal: 'End of season', moved: 'Moved away', school: 'Back to school', other: 'Other' };
export function Leavers() {
  const toast = useToast();
  const [d, reload] = useLive(['shifts', 'users'], () => api('/staff/leavers'), []);
  const [users] = useLive(['users'], () => api('/staff/users'), []);
  const [add, setAdd] = useState<any>(null);
  if (!d) return null;
  const listed = new Set(d.list.filter((l: any) => !l.closedAt).map((l: any) => l.userId));
  const people = (users || []).filter((u: any) => u.active && u.role !== 'owner' && !listed.has(u.id));
  const save = () => run(toast, api(add.id ? `/staff/leavers/${add.id}` : '/staff/leavers', { method: add.id ? 'PUT' : 'POST', body: { ...add, userId: Number(add.userId) } }), 'Saved').then((r) => { if (r) { setAdd(null); reload(); } });
  const step = (l: any, s: string, done: boolean) => run(toast, api(`/staff/leavers/${l.id}/step`, { method: 'POST', body: { step: s, done } })).then(reload);
  const clear = (l: any) => run(toast, api(`/staff/leavers/${l.id}/clear-shifts`, { method: 'POST' })).then((r) => { if (r) { toast(`${r.removed} shift${r.removed === 1 ? '' : 's'} taken off the schedule`, 'ok'); reload(); } });
  const pinOff = (l: any) => { if (window.confirm(`Turn off ${l.name}'s PIN? They won't be able to clock in or sign in.`)) run(toast, api(`/staff/users/${l.userId}`, { method: 'PUT', body: { active: false } }), 'PIN turned off').then((r) => { if (r?.stillHeld?.length) toast(`${l.name} still has: ${r.stillHeld.map((g) => g.name + (g.kind === 'alarm_code' ? ' (alarm code)' : '')).join(', ')}`, 'err'); reload(); }); };
  const close = (l: any) => run(toast, api(`/staff/leavers/${l.id}/close`, { method: 'POST' }), 'All done').then(reload);
  const remove = (l: any) => run(toast, api(`/staff/leavers/${l.id}`, { method: 'DELETE' }), 'Removed').then(reload);
  const open = d.list.filter((l: any) => !l.closedAt); const closed = d.list.filter((l: any) => l.closedAt);
  return (
    <>
      <PageHead title="Leaving checklist" sub="When someone leaves: take them off future shifts, get keys and uniforms back, do final pay and an exit conversation, then turn off their PIN.">
        <button className="btn primary" disabled={!people.length} onClick={() => setAdd({ userId: people[0]?.id || '', lastDay: today(), reason: 'quit', rehire: 'maybe', exitNotes: '' })}><Icon name="plus" size={14} />Someone is leaving</button>
      </PageHead>
      {!open.length && <Empty title="Nobody is leaving">Start a checklist when someone hands in notice.</Empty>}
      <div className="grid-2">{open.map((l: any) => (
        <section key={l.id} className="panel">
          <div className="panel-h"><h3>{l.name}</h3><span className="chip amber">{l.left} to do</span></div>
          <div className="panel-b stack" style={{ gap: 8 }}>
            <div className="dim" style={{ fontSize: 13 }}>Last day {nice(l.lastDay)}. {REASON_LABEL[l.reason]}. Would rehire: {l.rehire}.</div>
            {l.steps.map((s: any) => (
              <div key={s.key} className="row" style={{ gap: 8 }}>
                <span className={`chip ${s.done ? 'teal' : 'amber'}`}>{s.done ? 'Done' : 'To do'}</span>
                <span className="grow">{s.label}{s.detail && <div className="dim" style={{ fontSize: 12.5 }}>{s.detail}</div>}</span>
                {s.key === 'shifts' && !s.done && <button className="btn sm" onClick={() => clear(l)}>Take off</button>}
                {(s.key === 'final_pay' || s.key === 'interview') && <button className="btn sm ghost" onClick={() => step(l, s.key, !s.done)}>{s.done ? 'Undo' : 'Mark done'}</button>}
                {s.key === 'access' && !s.done && <button className="btn sm" onClick={() => pinOff(l)}>Turn off</button>}
              </div>
            ))}
            {l.exitNotes && <div className="muted" style={{ fontSize: 13 }}>“{l.exitNotes}”</div>}
            <div className="row" style={{ gap: 8 }}><button className="btn sm ghost" onClick={() => remove(l)}>Not leaving after all</button><button className="btn sm ghost" onClick={() => setAdd({ ...l })}>Edit</button><span className="grow" />
              <button className="btn sm primary" disabled={l.left > 0} onClick={() => close(l)}>Close checklist</button></div>
          </div>
        </section>
      ))}</div>
      {closed.length > 0 && (
        <section className="panel" style={{ marginTop: 16 }}><div className="panel-h"><h3>Left in the last 90 days</h3></div>
          <table className="list"><tbody>{closed.map((l: any) => <tr key={l.id}><td>{l.name}</td><td>{nice(l.lastDay)}</td><td>{REASON_LABEL[l.reason]}</td><td>Rehire: {l.rehire}</td><td className="dim">{l.exitNotes}</td></tr>)}</tbody></table></section>)}
      {add && (
        <Modal title={add.id ? `Edit ${add.name}` : 'Someone is leaving'} onClose={() => setAdd(null)} width={480}>
          {!add.id && <F label="Who"><select className="input" value={add.userId} onChange={(e) => setAdd({ ...add, userId: e.target.value })}>{people.map((u: any) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></F>}
          <div className="row" style={{ gap: 8 }}><F label="Last day"><input className="input" type="date" value={add.lastDay} onChange={(e) => setAdd({ ...add, lastDay: e.target.value })} /></F>
            <F label="Why"><select className="input" value={add.reason} onChange={(e) => setAdd({ ...add, reason: e.target.value })}>{Object.entries(REASON_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></F>
            <F label="Would rehire"><select className="input" value={add.rehire} onChange={(e) => setAdd({ ...add, rehire: e.target.value })}>{['yes', 'maybe', 'no'].map((k) => <option key={k} value={k}>{k}</option>)}</select></F></div>
          <F label="Exit notes"><textarea className="input" rows={3} maxLength={2000} placeholder="What they said in the exit conversation" value={add.exitNotes} onChange={(e) => setAdd({ ...add, exitNotes: e.target.value })} /></F>
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setAdd(null)}>Cancel</button><button className="btn primary" onClick={save}>Save</button></div>
        </Modal>
      )}
    </>
  );
}

export function TimesheetPanel({ f, setF }: { f?: any; setF?: any }) {
  return (
    <section className="panel"><div className="panel-h"><h3>Timesheet sign-off</h3></div><div className="panel-b stack">
      <label className="row" style={{ gap: 8 }}><input type="checkbox" checked={f.timesheet_signoff === '1'} onChange={(e) => setF({ ...f, timesheet_signoff: e.target.checked ? '1' : '0' })} />Ask everyone to confirm last week's hours on the clock-in screen</label>
      <span className="dim" style={{ fontSize: 12.5 }}>Weeks start on the day set for payroll. Anything questioned shows on the Timesheet sign-off page.</span>
    </div></section>
  );
}
