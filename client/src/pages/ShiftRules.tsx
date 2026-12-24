// Round 40 (shiftrules): fair workweek posting and late-change premiums, pay rate history and raise reviews,
// hours wanted per week, and the responsible alcohol service log.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, money } from '../lib';
import { Modal, useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';
import { applyCuts } from './ScheduleCheck';

const run = (toast: any, p: Promise<any>, ok?: string) => p.then((r) => { if (ok) toast(ok, 'ok'); return r ?? true; }).catch((e) => { toast(e.message, 'err'); return null; });
const Empty = ({ title, children }: { title: string; children?: any }) => <div className="panel empty"><b>{title}</b><span>{children}</span></div>;
const Stats = ({ items }: { items: [any, string][] }) => (
  <div className="grid-2" style={{ gridTemplateColumns: `repeat(${items.length}, 1fr)`, marginBottom: 16 }}>{items.map(([v, l]) => <section key={l} className="panel stat"><b>{v}</b><span>{l}</span></section>)}</div>
);
const F = ({ label, children, grow = true }: { label: string; children: any; grow?: boolean }) => <label className={`field${grow ? ' grow' : ''}`}><span>{label}</span>{children}</label>;
const dollars = (s: string) => Math.round(Number(String(s).replace(/[^\d.-]/g, '')) * 100) || 0;
const when = (ts: string) => (ts ? new Date(`${ts.replace(' ', 'T')}Z`).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
const nice = (d: string) => (d ? new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }) : '');
const niceY = (d: string) => (d ? new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '');
const shiftDay = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const hrs = (h: number) => `${h > 0 ? '+' : h < 0 ? '−' : ''}${Math.abs(h)}h`;

/* ================= fair workweek ================= */
const KIND_NAME: Record<string, string> = { added: 'Added', removed: 'Removed', changed: 'Times changed' };
export function FairSchedule() {
  const toast = useToast();
  const [ws, setWs] = useState(() => shiftDay(today(), 7));
  const [d] = useLive(['shifts'], () => api(`/staff/fair-schedule${ws ? `?weekStart=${ws}` : ''}`), [ws]);
  const [waive, setWaive] = useState<any>(null);
  const [warn, setWarn] = useState<string[] | null>(null);
  const [cuts, setCuts] = useState<any[]>([]);
  const [busy, setBusy] = useState(false);
  if (!d) return null;
  const started = d.weekStart < today();
  // A week the schedule check flags (hours with too few people, labor over target) comes back with a list to look over first.
  const send = (yes: boolean) => api('/staff/schedule-posts', { method: 'POST', body: yes ? { weekStart: d.weekStart, confirm: true } : { weekStart: d.weekStart } })
    .then(() => { setWarn(null); toast(yes ? 'Schedule posted with warnings' : 'Schedule posted', 'ok'); })
    .catch((e: any) => { if (e.status === 409 && e.data?.needsConfirm) { setWarn(e.data.warnings || []); setCuts(e.data.cuts || []); } else toast(e.message, 'err'); });
  // Round 48: apply a suggested cut from the warning, then check the week again (the warning closes if it is now clean).
  const applyCut = async (list: any[]) => {
    setBusy(true);
    const n = await applyCuts(list, toast);
    setBusy(false);
    if (!n) return;
    api('/staff/schedule-posts', { method: 'POST', body: { weekStart: d.weekStart } })
      .then(() => { setWarn(null); setCuts([]); toast('No warnings left, so the schedule is posted', 'ok'); })
      .catch((e: any) => { if (e.status === 409 && e.data?.needsConfirm) { setWarn(e.data.warnings || []); setCuts(e.data.cuts || []); } else toast(e.message, 'err'); });
  };
  const post = () => confirm(`Post the week of ${nice(d.weekStart)}? Everyone is told, and changes after this are logged.`) && send(false);
  return (
    <>
      <PageHead title="Fair schedule" sub={d.noticeDays ? `Post each week at least ${d.noticeDays} days ahead. Changes to a posted week inside that window owe ${money(d.premiumCents)} predictability pay, unless the worker asked for it.` : 'Post the week so staff know it is final. Set the notice and the predictability pay in Settings (Team) if your city has a fair workweek law.'}>
        <div className="row">
          <button className="btn sm" onClick={() => setWs(shiftDay(d.weekStart, -7))}>Earlier</button>
          <button className="btn sm" onClick={() => setWs(shiftDay(today(), 7))}>Next week</button>
          <button className="btn sm" onClick={() => setWs(shiftDay(d.weekStart, 7))}>Later</button>
        </div>
      </PageHead>
      <section className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-b row" style={{ flexWrap: 'wrap', gap: 12 }}>
          <div className="grow"><b>Week of {nice(d.weekStart)}</b>
            <div className="muted" style={{ fontSize: 13 }}>
              {d.post ? <>Posted {nice(d.post.postedOn)} by {d.post.postedBy || 'someone'} with {d.post.shifts} shifts{d.post.late ? <span className="chip rose" style={{ marginLeft: 6 }}>Posted late</span> : null}</> : started ? `${d.shiftsNow} shifts. This week has started and was not posted.` : `${d.shiftsNow} shifts so far. Not posted yet.`}
              {d.deadline && !d.post && !started ? ` Post by ${nice(d.deadline)}.` : ''}
            </div>
          </div>
          {!d.post && !started && <button className="btn primary" disabled={!d.shiftsNow} onClick={post}>Post this week</button>}
        </div>
      </section>
      {warn && (
        <Modal title={`Before you post the week of ${nice(d.weekStart)}`} onClose={() => setWarn(null)} width={480}>
          <div className="stack">
            <p className="muted" style={{ margin: 0 }}>The schedule check found a few things in this week:</p>
            <ul style={{ margin: 0, paddingLeft: 18 }}>{warn.map((w) => <li key={w}>{w}</li>)}</ul>
            {cuts.length > 0 && (
              <div className="stack" style={{ gap: 4 }}>
                <b style={{ fontSize: 14 }}>Suggested cuts to bring labor down</b>
                <span className="dim" style={{ fontSize: 12.5 }}>Apply shortens that shift. The week is then checked again, and posted if nothing is left to warn about.</span>
                {cuts.map((c: any) => (
                  <div key={c.scheduleId} className="row" style={{ fontSize: 13.5, gap: 8 }}><span className="grow">{c.text}</span>
                    <button className="btn sm ghost" disabled={busy} onClick={() => applyCut([c])}>Apply</button></div>
                ))}
                {cuts.length > 1 && <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn sm" disabled={busy} onClick={() => applyCut(cuts)}>Apply all</button></div>}
              </div>
            )}
            <p className="muted" style={{ margin: 0 }}>You can go back and change the shifts, or post it as it is. Posting anyway is noted in the activity log.</p>
            <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn" onClick={() => setWarn(null)}>Go back</button><button className="btn primary" onClick={() => send(true)}>Post anyway</button></div>
          </div>
        </Modal>
      )}
      <Stats items={[[d.totals.changes, 'changes since posting'], [d.totals.late, 'inside the notice window'], [money(d.totals.owedCents), 'predictability pay owed']]} />
      <div className="grid-2" style={{ alignItems: 'start' }}>
        <section className="panel"><div className="panel-h"><h3>Changes</h3><span className="dim" style={{ fontSize: 13 }}>Found within 10 minutes of the edit</span></div>
          {!d.changes.length ? <div className="panel-b muted">{d.post ? 'Nothing changed since the week was posted.' : 'Post the week first. Changes after that show here.'}</div> : (
            <table className="list"><thead><tr><th>Who</th><th>Shift</th><th>Change</th><th className="num">Owed</th><th /></tr></thead>
              <tbody>{d.changes.map((c: any) => (
                <tr key={c.id}><td><b>{c.name}</b><div className="dim" style={{ fontSize: 12 }}>{when(c.at)}</div></td><td>{nice(c.day)}</td>
                  <td><span className={`chip ${c.kind === 'removed' ? 'rose' : c.kind === 'added' ? 'teal' : 'amber'}`}>{KIND_NAME[c.kind]}</span> <span className="dim" style={{ fontSize: 12.5 }}>{c.before && c.after ? `${c.before} → ${c.after}` : c.before || c.after}</span> <span className="dim" style={{ fontSize: 12 }}>{c.hoursDelta ? hrs(c.hoursDelta) : ''}</span>
                    {c.waived && <div className="dim" style={{ fontSize: 12 }}>Waived: {c.waivedNote}</div>}</td>
                  <td className="num">{c.premiumCents ? <b>{money(c.premiumCents)}</b> : '-'}</td>
                  <td style={{ textAlign: 'right' }}>{c.late && !c.waived && c.premiumCents > 0 && <button className="btn sm ghost" onClick={() => setWaive(c)}>Waive</button>}</td></tr>
              ))}</tbody></table>
          )}
        </section>
        <div className="stack">
          <section className="panel"><div className="panel-h"><h3>Owed by person</h3></div>
            {!d.people.length ? <div className="panel-b muted">Nobody yet.</div> : (
              <table className="list"><tbody>{d.people.map((p: any) => <tr key={p.userId}><td><b>{p.name}</b></td><td className="num">{p.changes} change{p.changes === 1 ? '' : 's'}</td><td className="num">{hrs(p.hoursDelta)}</td><td className="num"><b>{money(p.owedCents)}</b></td></tr>)}</tbody></table>
            )}
            <div className="panel-b dim" style={{ fontSize: 12.5 }}>Add predictability pay to payroll yourself. BuzzHub does not change payroll files.</div>
          </section>
          <section className="panel"><div className="panel-h"><h3>Recent weeks</h3></div>
            {!d.recent.length ? <div className="panel-b muted">No weeks posted yet.</div> : (
              <table className="list"><tbody>{d.recent.map((p: any) => (
                <tr key={p.id} onClick={() => setWs(p.weekStart)} style={{ cursor: 'pointer' }}><td><b>{nice(p.weekStart)}</b>{p.late && <span className="chip rose" style={{ marginLeft: 6 }}>Late</span>}</td><td className="num">{p.changes} changes</td><td className="num">{p.owedCents ? money(p.owedCents) : '-'}</td></tr>
              ))}</tbody></table>
            )}
          </section>
        </div>
      </div>
      {waive && <WaiveModal change={waive} onClose={() => setWaive(null)} />}
    </>
  );
}
function WaiveModal({ change, onClose }: { change: any; onClose: () => void }) {
  const toast = useToast(); const [note, setNote] = useState('');
  const save = () => run(toast, api(`/staff/schedule-changes/${change.id}/waive`, { method: 'POST', body: { note } }), 'Waived').then((r) => { if (r) onClose(); });
  return (
    <Modal title={`Waive ${money(change.premiumCents)} for ${change.name}`} onClose={onClose} width={440}>
      <div className="stack">
        <p className="muted" style={{ margin: 0 }}>Most fair workweek laws let you skip the premium when the worker asked for the change or swapped by choice. Keep the reason on record.</p>
        <F label="Why"><input className="input" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Asked for the day off in writing" /></F>
        <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={!note.trim()} onClick={save}>Waive</button></div>
      </div>
    </Modal>
  );
}

/* ================= pay rates ================= */
const noteMonth = (m: string) => new Date(`${m}-15T12:00:00Z`).toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });
export function PayRates() {
  const [d] = useLive(['payroll', 'staff'], () => api('/staff/pay-rates'));
  const [person, setPerson] = useState<any>(null);
  const [filter, setFilter] = useState<'all' | 'due'>('all');
  if (!d) return null;
  const list = filter === 'due' ? d.people.filter((p: any) => p.reviewDue) : d.people;
  return (
    <>
      <PageHead title="Pay rates" sub={`Every rate change with the reason, and when each person is due a pay review${d.reviewMonths ? ` (every ${d.reviewMonths} months)` : ''}.`}>
        <div className="seg"><button aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>Everyone</button><button aria-pressed={filter === 'due'} onClick={() => setFilter('due')}>Due for review ({d.due})</button></div>
      </PageHead>
      <div className="grid-2" style={{ alignItems: 'start' }}>
        <section className="panel"><div className="panel-h"><h3>People</h3></div>
          {!list.length ? <div className="panel-b muted">Nobody is due a review.</div> : (
            <table className="list"><thead><tr><th>Name</th><th className="num">Rate</th><th>Last raise</th><th>Next review</th></tr></thead>
              <tbody>{list.map((p: any) => (
                <tr key={p.userId} onClick={() => setPerson(p)} style={{ cursor: 'pointer' }}><td><b>{p.name}</b><div className="dim" style={{ fontSize: 12 }}>{p.role}</div></td><td className="num">{p.hourlyCents ? `${money(p.hourlyCents)}/h` : '-'}</td>
                  <td>{p.lastRaiseAt ? <>{niceY(p.lastRaiseAt.slice(0, 10))} <span className="dim" style={{ fontSize: 12 }}>+{money(p.lastRaiseCents)}</span></> : <span className="dim">None logged</span>}</td>
                  <td>{p.reviewDueOn ? <span className={p.reviewDue ? 'chip amber' : ''}>{p.reviewDue ? 'Due ' : ''}{niceY(p.reviewDueOn)}</span> : <span className="dim">Off</span>}</td></tr>
              ))}</tbody></table>
          )}
        </section>
        <section className="panel"><div className="panel-h"><h3>History</h3></div>
          {!d.history.length ? <div className="panel-b muted">Rate changes show here from now on, with who made them and why.</div> : (
            <table className="list"><tbody>{d.history.slice(0, 40).map((r: any) => (
              <tr key={r.id}><td><b>{r.name}</b><div className="dim" style={{ fontSize: 12 }}>{when(r.at)}{r.by ? ` by ${r.by}` : ''}</div></td>
                <td>{r.kind === 'review' ? <span className="chip">Review</span> : r.kind === 'hired' ? <span className="chip teal">Hired at {money(r.newCents)}</span> : <>{money(r.oldCents || 0)} → <b>{money(r.newCents)}</b></>}<div className="dim" style={{ fontSize: 12 }}>{r.reason}</div></td></tr>
            ))}</tbody></table>
          )}
        </section>
      </div>
      {person && <RateModal p={person} onClose={() => setPerson(null)} />}
    </>
  );
}
function RateModal({ p, onClose }: { p: any; onClose: () => void }) {
  const toast = useToast();
  const [rate, setRate] = useState(((p.hourlyCents || 0) / 100).toFixed(2));
  const [reason, setReason] = useState(''); const [note, setNote] = useState('');
  const [hist] = useLive(['payroll'], () => api(`/staff/pay-rates/${p.userId}`), [p.userId]);
  const [notes] = useLive(['watchreports'], () => api(`/staff/watch-reports/staff/${p.userId}/recent-notes`).catch(() => null), [p.userId]);
  const cents = dollars(rate);
  const saveRate = () => run(toast, api(`/staff/users/${p.userId}/wage`, { method: 'PUT', body: { hourlyCents: cents, reason } }), 'Rate saved').then((r) => { if (r) onClose(); });
  const review = () => run(toast, api(`/staff/pay-rates/${p.userId}/review`, { method: 'POST', body: { note } }), 'Review logged').then((r) => { if (r) onClose(); });
  return (
    <Modal title={p.name} onClose={onClose} width={480}>
      <div className="stack">
        <div className="row"><F label="Hourly rate ($)" grow={false}><input className="input" inputMode="decimal" style={{ width: 110 }} value={rate} onChange={(e) => setRate(e.target.value)} /></F>
          <F label="Reason"><input className="input" maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Annual raise" /></F></div>
        <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn primary" disabled={cents === p.hourlyCents} onClick={saveRate}>Change rate</button></div>
        <div style={{ borderTop: '1px solid var(--line)', paddingTop: 10 }} className="stack">
          <F label="Log a review without a change"><input className="input" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Strong year; revisit in 3 months" /></F>
          <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn" disabled={!note.trim()} onClick={review}>Log review</button></div>
        </div>
        {notes && !notes.self && (
          <div className="stack" style={{ gap: 6, borderTop: '1px solid var(--line)', paddingTop: 10 }}>
            <div className="row"><b className="grow" style={{ fontSize: 13.5 }}>Manager notes, last 12 months</b><Link className="dim" style={{ fontSize: 12.5 }} to="/watch-reports">Open Staff and guest watch</Link></div>
            {!notes.notes.length ? <span className="dim" style={{ fontSize: 13 }}>No manager notes about {p.name} in the last 12 months.</span> : notes.notes.map((n: any) => (
              <div key={n.id} className="panel" style={{ padding: 8 }}>
                <div className="row" style={{ gap: 8, fontSize: 12.5 }}>
                  <b className="grow">{noteMonth(n.month)}{n.talkedOn ? ` · talked on ${niceY(n.talkedOn)}` : ''}</b>
                  <span className="dim">{n.by || 'Someone'}</span>
                </div>
                <div style={{ fontSize: 13.5, whiteSpace: 'pre-wrap', marginTop: 4 }}>{n.text}</div>
              </div>
            ))}
            <span className="dim" style={{ fontSize: 12 }}>Only managers and owners see these. {p.name} never does.</span>
          </div>
        )}
        {hist?.history?.length > 0 && <table className="list"><tbody>{hist.history.map((r: any) => (
          <tr key={r.id}><td>{niceY(r.at.slice(0, 10))}</td><td>{r.kind === 'review' ? 'Review' : r.kind === 'hired' ? `Hired at ${money(r.newCents)}` : `${money(r.oldCents || 0)} → ${money(r.newCents)}`}</td><td className="dim">{r.reason}</td></tr>
        ))}</tbody></table>}
      </div>
    </Modal>
  );
}

/* ================= hours wanted ================= */
const STATUS: Record<string, [string, string]> = { over: ['More than wanted', 'rose'], under: ['Fewer than wanted', 'amber'], ok: ['In range', 'teal'], unset: ['Not set', ''] };
/** On the Shifts page: who is scheduled outside the hours they asked for. */
export function HoursWarnings({ weekStart }: { weekStart: string }) {
  const [d] = useLive(['shifts'], () => api(`/staff/hours-wanted?weekStart=${weekStart}`).catch(() => null), [weekStart]);
  const off = (d?.people || []).filter((p: any) => p.status === 'over' || p.status === 'under');
  if (!off.length) return null;
  return (
    <section className="panel" style={{ marginBottom: 16 }}><div className="panel-h"><h3>Hours wanted</h3><Link className="dim" style={{ fontSize: 13 }} to="/hours-wanted">See all</Link></div>
      <div className="panel-b row" style={{ flexWrap: 'wrap', gap: 8 }}>{off.map((p: any) => (
        <span key={p.userId} className={`chip ${STATUS[p.status][1]}`} title={p.note || ''}>{p.name}: {p.scheduledHours}h scheduled, wants {p.minHours}-{p.maxHours}h</span>
      ))}</div>
    </section>
  );
}
export function HoursWanted() {
  const { can } = useCC();
  const toast = useToast();
  const [mine] = useLive(['shifts'], () => api('/staff/me/hours-wanted'));
  const [changes] = useLive(['shifts'], () => api('/staff/me/schedule-changes'));
  const [ws, setWs] = useState('');
  const [team] = useLive(['shifts'], () => (can('manager') ? api(`/staff/hours-wanted${ws ? `?weekStart=${ws}` : ''}`) : Promise.resolve(null)), [ws]);
  const [edit, setEdit] = useState<any>(null);
  return (
    <>
      <PageHead title="Hours wanted" sub="How many hours a week you want. Managers see it when they schedule, and get a warning when someone is scheduled outside it." />
      <div className="grid-2" style={{ alignItems: 'start' }}>
        <div className="stack">
          {mine !== undefined && <HoursForm key={mine?.at || 'new'} cur={mine} onSave={(b) => run(toast, api('/staff/me/hours-wanted', { method: 'PUT', body: b }), 'Saved')} />}
          <section className="panel"><div className="panel-h"><h3>Changes to my posted shifts</h3></div>
            {!changes?.length ? <div className="panel-b muted">None. Changes after a week is posted show here.</div> : (
              <table className="list"><tbody>{changes.map((c: any) => (
                <tr key={c.id}><td>{nice(c.day)}</td><td><span className="chip">{KIND_NAME[c.kind]}</span> <span className="dim" style={{ fontSize: 12.5 }}>{c.before && c.after ? `${c.before} → ${c.after}` : c.before || c.after}</span></td><td className="num">{c.premiumCents ? money(c.premiumCents) : ''}</td></tr>
              ))}</tbody></table>
            )}
          </section>
        </div>
        {team && (
          <section className="panel"><div className="panel-h"><h3>Week of {nice(team.weekStart)}</h3>
            <div className="row"><button className="btn sm" onClick={() => setWs(shiftDay(team.weekStart, -7))}>Earlier</button><button className="btn sm" onClick={() => setWs(shiftDay(team.weekStart, 7))}>Later</button></div></div>
            <table className="list"><thead><tr><th>Name</th><th className="num">Scheduled</th><th className="num">Wants</th><th /></tr></thead>
              <tbody>{team.people.map((p: any) => (
                <tr key={p.userId} onClick={() => setEdit(p)} style={{ cursor: 'pointer' }}><td><b>{p.name}</b>{p.note && <div className="dim" style={{ fontSize: 12 }}>{p.note}</div>}</td><td className="num">{p.scheduledHours}h</td>
                  <td className="num">{p.minHours === null ? '-' : `${p.minHours}-${p.maxHours}h`}</td><td><span className={`chip ${STATUS[p.status][1]}`}>{STATUS[p.status][0]}</span></td></tr>
              ))}</tbody></table>
          </section>
        )}
      </div>
      {edit && (
        <Modal title={`${edit.name}: hours wanted`} onClose={() => setEdit(null)} width={420}>
          <HoursForm cur={edit.minHours === null ? null : edit} bare onSave={(b) => run(toast, api(`/staff/hours-wanted/${edit.userId}`, { method: 'PUT', body: b }), 'Saved').then((r) => { if (r) setEdit(null); })} />
        </Modal>
      )}
    </>
  );
}
function HoursForm({ cur, onSave, bare }: { cur: any; onSave: (b: any) => void; bare?: boolean }) {
  const [v, setV] = useState({ minHours: String(cur?.minHours ?? ''), maxHours: String(cur?.maxHours ?? ''), note: cur?.note || '' });
  const body = (
    <div className="stack">
      <div className="row"><F label="At least (hours a week)"><input className="input" type="number" min={0} max={80} value={v.minHours} onChange={(e) => setV({ ...v, minHours: e.target.value })} /></F>
        <F label="At most"><input className="input" type="number" min={1} max={80} value={v.maxHours} onChange={(e) => setV({ ...v, maxHours: e.target.value })} /></F></div>
      <F label="Note (optional)"><input className="input" maxLength={120} value={v.note} onChange={(e) => setV({ ...v, note: e.target.value })} placeholder="Class on Tuesdays" /></F>
      <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn primary" disabled={v.maxHours === ''} onClick={() => onSave({ minHours: Number(v.minHours || 0), maxHours: Number(v.maxHours), note: v.note })}>Save</button></div>
    </div>
  );
  return bare ? body : <section className="panel"><div className="panel-h"><h3>My hours</h3>{cur?.at && <span className="dim" style={{ fontSize: 12.5 }}>Updated {when(cur.at)}</span>}</div><div className="panel-b">{body}</div></section>;
}

/* ================= alcohol service log ================= */
const SKINDS: [string, string][] = [['cutoff', 'Cut off'], ['refused', 'Refused a sale'], ['fake_id', 'Fake or bad ID'], ['ride', 'Called a ride'], ['other', 'Other']];
const skName = (k: string) => (SKINDS.find((x) => x[0] === k) || [k, k])[1];
export function ServiceLog() {
  const { can, user } = useCC();
  const toast = useToast();
  const [days, setDays] = useState(30);
  const [d] = useLive(['bar'], () => api(`/staff/service-log?days=${days}`), [days]);
  const [v, setV] = useState({ kind: 'cutoff', place: '', guest: '', note: '' });
  if (!d) return null;
  const add = () => run(toast, api('/staff/service-log', { method: 'POST', body: v }), 'Logged. A manager has been told.').then((r) => { if (r) setV({ kind: v.kind, place: '', guest: '', note: '' }); });
  return (
    <>
      <PageHead title="Alcohol service log" sub="Write down every cut-off, refused sale, fake ID and ride you call, while it is fresh. It is your record if anything happens later. A manager signs each entry.">
        <select className="input" style={{ width: 'auto' }} value={days} onChange={(e) => setDays(Number(e.target.value))}>{[7, 30, 90, 365].map((n) => <option key={n} value={n}>Last {n} days</option>)}</select>
      </PageHead>
      <div className="grid-2" style={{ alignItems: 'start' }}>
        <section className="panel"><div className="panel-h"><h3>Log it</h3></div>
          <div className="panel-b stack">
            <div className="seg" style={{ flexWrap: 'wrap' }}>{SKINDS.map(([k, l]) => <button key={k} aria-pressed={v.kind === k} onClick={() => setV({ ...v, kind: k })}>{l}</button>)}</div>
            <div className="row"><F label="Where"><input className="input" maxLength={40} value={v.place} onChange={(e) => setV({ ...v, place: e.target.value })} placeholder="Bar seat 4" /></F>
              <F label="Guest"><input className="input" maxLength={120} value={v.guest} onChange={(e) => setV({ ...v, guest: e.target.value })} placeholder="Man, grey hoodie" /></F></div>
            <F label={v.kind === 'other' ? 'What happened (needed)' : 'What happened'}><textarea className="input" rows={3} maxLength={500} value={v.note} onChange={(e) => setV({ ...v, note: e.target.value })} placeholder="Slurring; offered water and food; friend drove" /></F>
            <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn primary" onClick={add}>Log</button></div>
          </div>
        </section>
        <div className="stack">
          <Stats items={[[d.incidents.length, can('manager') ? 'entries' : 'my entries'], [d.unsigned, 'not signed yet']]} />
          <section className="panel"><div className="panel-h"><h3>Entries</h3><span className="dim" style={{ fontSize: 13 }}>{d.kinds.filter((k: any) => k.count).map((k: any) => `${skName(k.kind)} ${k.count}`).join(' · ')}</span></div>
            {!d.incidents.length ? <div className="panel-b muted">Nothing logged in this range.</div> : (
              <table className="list"><tbody>{d.incidents.map((i: any) => (
                <tr key={i.id}><td style={{ whiteSpace: 'nowrap' }}><span className={`chip ${i.kind === 'fake_id' ? 'rose' : i.kind === 'cutoff' ? 'amber' : ''}`}>{skName(i.kind)}</span><div className="dim" style={{ fontSize: 12 }}>{when(i.at)}</div></td>
                  <td><b>{[i.place, i.guest].filter(Boolean).join(' · ')}</b>{i.note && <div style={{ fontSize: 13 }}>{i.note}</div>}<div className="dim" style={{ fontSize: 12 }}>{i.by}{i.signedBy ? `, signed by ${i.signedBy}` : ''}</div></td>
                  <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                    {!i.signedAt && can('manager') && (i.userId !== user?.id || can('owner')) && <button className="btn sm" onClick={() => run(toast, api(`/staff/service-log/${i.id}/sign`, { method: 'POST', body: {} }), 'Signed')}>Sign</button>}
                    {!i.signedAt && (can('manager') || i.userId === user?.id) && <button className="btn sm ghost danger" onClick={() => confirm('Delete this entry?') && run(toast, api(`/staff/service-log/${i.id}`, { method: 'DELETE' }), 'Deleted')}>Delete</button>}
                  </td></tr>
              ))}</tbody></table>
            )}
          </section>
        </div>
      </div>
    </>
  );
}

/* ================= settings ================= */
export function ShiftRulesPanel({ f, setF }: { f: any; setF: any }) {
  return (
    <section className="panel"><div className="panel-h"><h3>Fair schedule and pay reviews</h3></div><div className="panel-b stack">
      <div className="row">
        <F label="Post schedules this many days ahead (0 is off)"><input className="input" type="number" min={0} max={30} value={f.fair_notice_days} onChange={(e) => setF({ ...f, fair_notice_days: e.target.value })} /></F>
        <F label="Predictability pay per late change ($)"><input className="input" inputMode="decimal" defaultValue={(Number(f.fair_premium_cents || 0) / 100).toString()} onChange={(e) => setF({ ...f, fair_premium_cents: String(dollars(e.target.value)) })} /></F>
      </div>
      <F label="Pay review every (months, 0 is off)"><input className="input" type="number" min={0} max={36} value={f.pay_review_months} onChange={(e) => setF({ ...f, pay_review_months: e.target.value })} /></F>
      <span className="dim" style={{ fontSize: 12.5 }}>Check your city's fair workweek rules for the right notice and amounts. Premiums are worked out on the Fair schedule page for you to add to payroll.</span>
    </div></section>
  );
}
