// Round 38 (teamcycle): the hiring pipeline (applicant to staff login in one step), mystery shopper scorecards, and staff
// shout-outs. Offboarding is the existing Leaving checklist; hiring shows its rehire answer for past staff.
import { useState } from 'react';
import { api } from '../lib';
import { Modal, useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';
import { Scorecards } from './CrewPath';

const run = (toast: any, p: Promise<any>, ok?: string) => p.then((r) => { if (ok) toast(ok, 'ok'); return r ?? true; }).catch((e) => { toast(e.message, 'err'); return null; });
const Empty = ({ title, children }: { title: string; children?: any }) => <div className="panel empty"><b>{title}</b><span>{children}</span></div>;
const Stats = ({ items }: { items: [any, string][] }) => (
  <div className="grid-2" style={{ gridTemplateColumns: `repeat(${items.length}, 1fr)`, marginBottom: 16 }}>{items.map(([v, l]) => <section key={l} className="panel stat"><b>{v}</b><span>{l}</span></section>)}</div>
);
const F = ({ label, children, grow = true }: { label: string; children: any; grow?: boolean }) => <label className={`field${grow ? ' grow' : ''}`}><span>{label}</span>{children}</label>;
const dollars = (s: string) => Math.round(Number(String(s).replace(/[^\d.-]/g, '')) * 100) || 0;
const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const when = (ts: string) => (ts ? new Date(`${ts.replace(' ', 'T')}Z`).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
const ago = (ts: string) => { const m = Math.round((Date.now() - Date.parse(`${ts.replace(' ', 'T')}Z`)) / 60000); return m < 60 ? `${Math.max(1, m)} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : when(ts); };
const nice = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const localTs = (s: string) => new Date(`${s.replace(' ', 'T')}:00`).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/* ================= hiring pipeline ================= */
const STAGES: [string, string][] = [['new', 'New'], ['interview', 'Interview'], ['trial', 'Trial shift'], ['offer', 'Offer out'], ['hired', 'Hired'], ['rejected', 'Not a fit'], ['withdrawn', 'Withdrew']];
const SOURCES: [string, string][] = [['walk_in', 'Walked in'], ['referral', 'Staff referral'], ['online', 'Our website'], ['job_board', 'Job board'], ['other', 'Other']];
const stageName = (k: string) => STAGES.find((s) => s[0] === k)?.[1] || k;
const sourceName = (k: string) => SOURCES.find((s) => s[0] === k)?.[1] || k;
const Stars = ({ n, set }: { n: number | null; set?: (n: number | null) => void }) => (
  <span style={{ whiteSpace: 'nowrap', color: 'var(--accent)', cursor: set ? 'pointer' : 'default' }}>{[1, 2, 3, 4, 5].map((i) => <span key={i} onClick={() => set?.(n === i ? null : i)} style={{ opacity: n && i <= n ? 1 : 0.25 }}>★</span>)}</span>
);

export function Hiring() {
  const toast = useToast();
  const { user } = useCC();
  const [data, reload] = useLive(['hiring'], () => api('/staff/applicants'));
  const [team] = useLive(['staff'], () => api('/staff/team'));
  const [add, setAdd] = useState<any>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [showClosed, setShowClosed] = useState(false);
  if (!data || !team) return null;
  const save = () => run(toast, api('/staff/applicants', { method: 'POST', body: { ...add, referredBy: add.source === 'referral' && add.referredBy ? add.referredBy : null } }), 'Added').then((r) => { if (r) { setAdd(null); reload(); } });
  const live = STAGES.slice(0, 4);
  const closed = data.applicants.filter((a: any) => !live.some(([k]) => k === a.stage));
  return (
    <>
      <PageHead title="Hiring" sub="Every applicant from first hello to first shift. Move them along, keep interview notes in one place, and when you hire them their staff login is made right here.">
        <button className="btn primary" onClick={() => setAdd({ name: '', phone: '', email: '', position: '', source: 'walk_in', referredBy: 0, note: '' })}>Add an applicant</button>
      </PageHead>
      <Stats items={[[live.reduce((a, [k]) => a + data.counts[k], 0), 'in the pipeline'], [data.counts.interview + data.counts.trial, 'interviews and trials'], [data.counts.hired, 'hired (last 90 days)'], [data.avgDaysToHire === null ? '-' : `${data.avgDaysToHire} days`, 'from applying to hired']]} />
      <div className="grid-2" style={{ gridTemplateColumns: 'repeat(4, 1fr)', alignItems: 'start' }}>
        {live.map(([k, label]) => (
          <section key={k} className="panel"><div className="panel-h"><h3>{label}</h3><span className="chip">{data.counts[k]}</span></div><div className="panel-b stack" style={{ gap: 8 }}>
            {data.applicants.filter((a: any) => a.stage === k).map((a: any) => (
              <button key={a.id} className="btn ghost" style={{ display: 'block', textAlign: 'left', height: 'auto', padding: '8px 10px', border: '1px solid var(--line)' }} onClick={() => setOpen(a.id)}>
                <div className="row"><b className="grow">{a.name}</b><Stars n={a.rating} /></div>
                <div className="dim" style={{ fontSize: 12 }}>{a.position || 'Any role'} · {sourceName(a.source)}{a.referred_by_name ? ` (${a.referred_by_name})` : ''}</div>
                {a.interview_at && k === 'interview' && <div style={{ fontSize: 12 }}>Interview {localTs(a.interview_at)}</div>}
                {a.trial_day && k === 'trial' && <div style={{ fontSize: 12 }}>Trial {nice(a.trial_day)}</div>}
                {a.pastStaff && <span className={`chip ${a.pastStaff.rehire === 'no' ? 'rose' : a.pastStaff.rehire === 'yes' ? 'teal' : 'amber'}`} style={{ marginTop: 4 }}>Worked here before · rehire {a.pastStaff.rehire}</span>}
              </button>
            ))}
            {!data.counts[k] && <span className="dim" style={{ fontSize: 13 }}>Nobody</span>}
          </div></section>
        ))}
      </div>
      <div className="grid-2" style={{ marginTop: 16, alignItems: 'start' }}>
        <section className="panel"><div className="panel-h"><h3>Where good people come from</h3><span className="dim" style={{ fontSize: 13 }}>last 12 months</span></div>
          <table className="list"><thead><tr><th>Source</th><th className="num">Applied</th><th className="num">Hired</th></tr></thead>
            <tbody>{data.sources.map((s: any) => <tr key={s.source}><td>{sourceName(s.source)}</td><td className="num">{s.applicants}</td><td className="num">{s.hired}{s.applicants ? <span className="dim"> ({Math.round((s.hired * 100) / s.applicants)}%)</span> : null}</td></tr>)}</tbody></table>
        </section>
        <section className="panel"><div className="panel-h"><h3>Hired and closed</h3><button className="btn sm ghost" onClick={() => setShowClosed(!showClosed)}>{showClosed ? 'Hide' : `Show ${closed.length}`}</button></div>
          {showClosed && (!closed.length ? <div className="panel-b muted">None in the last 90 days.</div> : (
            <table className="list"><tbody>{closed.map((a: any) => <tr key={a.id} style={{ cursor: 'pointer' }} onClick={() => setOpen(a.id)}><td><b>{a.name}</b><div className="dim" style={{ fontSize: 12 }}>{a.position}</div></td><td><span className={`chip ${a.stage === 'hired' ? 'teal' : ''}`}>{stageName(a.stage)}</span></td><td className="dim num">{when(a.updated_at)}</td></tr>)}</tbody></table>
          ))}
        </section>
      </div>
      {add && (
        <Modal title="Add an applicant" onClose={() => setAdd(null)} width={480}>
          <div className="row"><F label="Name"><input className="input" autoFocus maxLength={60} value={add.name} onChange={(e) => setAdd({ ...add, name: e.target.value })} /></F><F label="For the job"><input className="input" maxLength={40} value={add.position} onChange={(e) => setAdd({ ...add, position: e.target.value })} placeholder="Server, line cook" /></F></div>
          <div className="row"><F label="Phone"><input className="input" maxLength={20} value={add.phone} onChange={(e) => setAdd({ ...add, phone: e.target.value })} /></F><F label="Email"><input className="input" maxLength={80} value={add.email} onChange={(e) => setAdd({ ...add, email: e.target.value })} /></F></div>
          <div className="row"><F label="How they found us"><select className="input" value={add.source} onChange={(e) => setAdd({ ...add, source: e.target.value })}>{SOURCES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></F>
            {add.source === 'referral' && <F label="Referred by"><select className="input" value={add.referredBy} onChange={(e) => setAdd({ ...add, referredBy: Number(e.target.value) })}><option value={0}>Pick who</option>{team.map((u: any) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></F>}</div>
          <F label="First note (optional)"><textarea className="input" rows={2} maxLength={500} value={add.note} onChange={(e) => setAdd({ ...add, note: e.target.value })} placeholder="3 years at the diner on Main, can work weekends" /></F>
          <button className="btn primary block" disabled={!add.name.trim()} onClick={save}>Add</button>
        </Modal>
      )}
      {open && <ApplicantModal id={open} isOwner={user?.role === 'owner'} onClose={() => { setOpen(null); reload(); }} />}
    </>
  );
}

function ApplicantModal({ id, isOwner, onClose }: { id: number; isOwner: boolean; onClose: () => void }) {
  const toast = useToast();
  const [a, reload] = useLive(['hiring'], () => api(`/staff/applicants/${id}`), [id]);
  const [note, setNote] = useState('');
  const [hire, setHire] = useState<any>(null);
  if (!a) return null;
  const put = (body: any, ok?: string) => run(toast, api(`/staff/applicants/${id}`, { method: 'PUT', body }), ok).then(reload);
  const hired = a.stage === 'hired';
  return (
    <Modal title={a.name} onClose={onClose} width={560}>
      <div className="row wrap" style={{ gap: 6 }}>
        <span className={`chip ${hired ? 'teal' : ''}`}>{stageName(a.stage)}</span><span className="dim" style={{ fontSize: 13 }}>{a.position || 'Any role'} · {sourceName(a.source)}{a.referred_by_name ? ` (${a.referred_by_name})` : ''}{a.phone ? ` · ${a.phone}` : ''}{a.email ? ` · ${a.email}` : ''}</span>
        <span className="grow" /><Stars n={a.rating} set={hired ? undefined : (n) => put({ rating: n })} />
      </div>
      {a.pastStaff && <div className={`chip ${a.pastStaff.rehire === 'no' ? 'rose' : 'amber'}`} style={{ textTransform: 'none' }}>Worked here before, left {nice(a.pastStaff.last_day)}. Leaving checklist says rehire: {a.pastStaff.rehire}.</div>}
      {!hired && (
        <>
          <div className="row wrap" style={{ gap: 6 }}>{STAGES.filter(([k]) => k !== 'hired').map(([k, l]) => <button key={k} className={`btn sm ${a.stage === k ? 'primary' : 'ghost'}`} onClick={() => put({ stage: k })}>{l}</button>)}</div>
          <div className="row">
            <F label="Interview"><input className="input" type="datetime-local" value={a.interview_at ? a.interview_at.replace(' ', 'T') : ''} onChange={(e) => put({ interviewAt: e.target.value ? e.target.value.replace('T', ' ').slice(0, 16) : null, ...(e.target.value && a.stage === 'new' ? { stage: 'interview' } : {}) })} /></F>
            <F label="Trial shift"><input className="input" type="date" value={a.trial_day || ''} onChange={(e) => put({ trialDay: e.target.value || null, ...(e.target.value && ['new', 'interview'].includes(a.stage) ? { stage: 'trial' } : {}) })} /></F>
          </div>
        </>
      )}
      <Scorecards applicantId={id} />
      <div className="stack" style={{ gap: 6 }}>
        <b style={{ fontSize: 13 }}>Notes</b>
        {a.notes.map((n: any) => <div key={n.id} style={{ fontSize: 13.5 }}>{n.body} <span className="dim">· {n.name}, {when(n.at)}</span></div>)}
        <div className="row"><input className="input grow" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} placeholder="How the interview or trial went" /><button className="btn" disabled={!note.trim()} onClick={() => run(toast, api(`/staff/applicants/${id}/notes`, { method: 'POST', body: { body: note } })).then((r) => { if (r) { setNote(''); reload(); } })}>Add note</button></div>
      </div>
      {!hired && !['rejected', 'withdrawn'].includes(a.stage) && (
        hire ? (
          <section className="panel" style={{ padding: 12 }}><div className="stack">
            <b>Hire {a.name}</b>
            <div className="row">
              <F label="Role"><select className="input" value={hire.role} onChange={(e) => setHire({ ...hire, role: e.target.value })}><option value="staff">Staff</option>{isOwner && <option value="manager">Manager</option>}</select></F>
              <F label="Their PIN (4 to 8 digits)"><input className="input" inputMode="numeric" maxLength={8} value={hire.pin} onChange={(e) => setHire({ ...hire, pin: e.target.value.replace(/\D/g, '') })} /></F>
              <F label="Hourly pay ($)"><input className="input" inputMode="decimal" value={hire.pay} onChange={(e) => setHire({ ...hire, pay: e.target.value })} /></F>
            </div>
            <span className="dim" style={{ fontSize: 12.5 }}>This makes their staff login. Give them the PIN in person. Gear, training and their first shifts are on their own pages.</span>
            <div className="row"><button className="btn ghost" onClick={() => setHire(null)}>Cancel</button><span className="grow" /><button className="btn primary" disabled={hire.pin.length < 4} onClick={() => run(toast, api(`/staff/applicants/${id}/hire`, { method: 'POST', body: { role: hire.role, pin: hire.pin, hourlyCents: dollars(hire.pay) } }), `${a.name} is on the team and can sign in with their PIN`).then((r) => { if (r) { setHire(null); reload(); } })}>Hire and make their login</button></div>
          </div></section>
        ) : <div className="row"><button className="btn ghost danger" onClick={() => confirm(`Delete ${a.name} and their notes?`) && run(toast, api(`/staff/applicants/${id}`, { method: 'DELETE' }), 'Deleted').then((r) => r && onClose())}>Delete</button><span className="grow" /><button className="btn primary" onClick={() => setHire({ role: 'staff', pin: '', pay: '' })}>Hire</button></div>
      )}
    </Modal>
  );
}

/* ================= mystery shopper scorecards ================= */
const CATS: [string, string][] = [['greeting', 'Greeting'], ['wait', 'Wait times'], ['server', 'Server knowledge'], ['food', 'Food'], ['accuracy', 'Order right'], ['clean', 'Clean'], ['upsell', 'Suggested more'], ['goodbye', 'Thank you and goodbye']];
const DAYPARTS: [string, string][] = [['breakfast', 'Breakfast'], ['lunch', 'Lunch'], ['dinner', 'Dinner'], ['late', 'Late night'], ['other', 'Other']];
const catName = (k: string) => CATS.find((c) => c[0] === k)?.[1] || k;
const pctChip = (p: number) => <span className={`chip ${p >= 85 ? 'teal' : p >= 70 ? 'amber' : 'rose'}`}>{p}%</span>;
export function MysteryShops() {
  const toast = useToast();
  const [days, setDays] = useState(365);
  const [data, reload] = useLive(['mystery'], () => api(`/staff/mystery-shops?days=${days}`), [days]);
  const [team] = useLive(['staff'], () => api('/staff/team'));
  const [add, setAdd] = useState<any>(null);
  const [seen, setSeen] = useState<any>(null);
  if (!data || !team) return null;
  const n = add ? Object.values(add.scores).filter((x) => x !== null).length : 0;
  const save = () => run(toast, api('/staff/mystery-shops', { method: 'POST', body: { ...add, serverId: add.serverId || null } })).then((r) => { if (r) { toast(`Saved: ${r.pct}%`, 'ok'); setAdd(null); reload(); } });
  return (
    <>
      <PageHead title="Mystery shopper" sub="Enter each mystery shopper report as a scorecard (1 to 5 on what they checked). See the trend, the weakest area to coach on, and how each server did.">
        <select className="input" style={{ width: 'auto' }} value={days} onChange={(e) => setDays(Number(e.target.value))}>{[90, 180, 365, 730].map((d) => <option key={d} value={d}>Last {d === 730 ? '2 years' : `${d} days`}</option>)}</select>
        <button className="btn primary" onClick={() => setAdd({ day: todayStr(), shopper: '', daypart: 'dinner', serverId: 0, section: '', notes: '', scores: Object.fromEntries(CATS.map(([k]) => [k, null])) })}>Add a visit</button>
      </PageHead>
      <Stats items={[[data.visits.length, 'visits'], [data.avgPct === null ? '-' : `${data.avgPct}%`, 'average score'], [data.weakest ? catName(data.weakest) : '-', 'weakest area'], [data.byMonth.length ? `${data.byMonth[data.byMonth.length - 1].pct}%` : '-', 'latest month']]} />
      {!data.visits.length ? <Empty title="No visits yet">When a mystery shopper report comes in, add it here and the scores build up over time.</Empty> : (
        <>
          <div className="grid-2">
            <section className="panel"><div className="panel-h"><h3>By area</h3></div><div className="panel-b stack">
              {data.categories.map((c: any) => <div key={c.key}><div className="row" style={{ fontSize: 13 }}><span className="grow">{catName(c.key)}{c.key === data.weakest && <span className="chip rose" style={{ marginLeft: 6 }}>Coach this</span>}</span><b className="num">{c.avg === null ? '-' : `${c.avg} / 5`}</b></div>
                <div style={{ height: 6, borderRadius: 3, background: 'var(--line)' }}><div style={{ width: `${((c.avg || 0) * 100) / 5}%`, height: 6, borderRadius: 3, background: 'var(--accent)' }} /></div></div>)}
            </div></section>
            <section className="panel"><div className="panel-h"><h3>By server</h3></div>
              {!data.byServer.length ? <div className="panel-b muted">Pick the server on a visit to see this.</div> : (
                <table className="list"><tbody>{data.byServer.map((s: any) => <tr key={s.userId}><td><b>{s.name}</b></td><td className="dim">{s.visits} visit{s.visits === 1 ? '' : 's'}</td><td className="num">{pctChip(s.pct)}</td></tr>)}</tbody></table>
              )}
              {data.byMonth.length > 1 && <div className="panel-b row wrap" style={{ gap: 6 }}>{data.byMonth.map((m: any) => <span key={m.month} className="chip" style={{ textTransform: 'none' }}>{new Date(`${m.month}-15T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', year: 'numeric', timeZone: 'UTC' })}: {m.pct}%</span>)}</div>}
            </section>
          </div>
          <section className="panel" style={{ marginTop: 16 }}><div className="panel-h"><h3>Visits</h3></div>
            <table className="list"><thead><tr><th>Day</th><th>Server</th><th>Shopper</th><th className="num">Score</th><th /></tr></thead>
              <tbody>{data.visits.map((v: any) => (
                <tr key={v.id}><td>{nice(v.day)}<div className="dim" style={{ fontSize: 12 }}>{DAYPARTS.find((d) => d[0] === v.daypart)?.[1]}{v.section ? ` · ${v.section}` : ''}</div></td><td>{v.server_name || '-'}</td><td className="dim">{v.shopper || '-'}</td><td className="num">{pctChip(v.pct)}</td>
                  <td className="num" style={{ whiteSpace: 'nowrap' }}><button className="btn sm ghost" onClick={() => setSeen(v)}>Open</button><button className="btn sm ghost danger" onClick={() => confirm('Delete this visit?') && run(toast, api(`/staff/mystery-shops/${v.id}`, { method: 'DELETE' }), 'Deleted').then(reload)}>Delete</button></td></tr>
              ))}</tbody></table>
          </section>
        </>
      )}
      {seen && (
        <Modal title={`Visit on ${nice(seen.day)}`} onClose={() => setSeen(null)} width={460}>
          {CATS.map(([k, l]) => <div key={k} className="row" style={{ fontSize: 14 }}><span className="grow">{l}</span>{seen.scores[k] === null ? <span className="dim">Not scored</span> : <Stars n={seen.scores[k]} />}</div>)}
          {seen.notes && <p style={{ whiteSpace: 'pre-wrap' }}>{seen.notes}</p>}
        </Modal>
      )}
      {add && (
        <Modal title="Add a mystery shopper visit" onClose={() => setAdd(null)} width={540}>
          <div className="row">
            <F label="Visit date"><input className="input" type="date" max={todayStr()} value={add.day} onChange={(e) => setAdd({ ...add, day: e.target.value })} /></F>
            <F label="Meal"><select className="input" value={add.daypart} onChange={(e) => setAdd({ ...add, daypart: e.target.value })}>{DAYPARTS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></F>
          </div>
          <div className="row">
            <F label="Server (optional)"><select className="input" value={add.serverId} onChange={(e) => setAdd({ ...add, serverId: Number(e.target.value) })}><option value={0}>Not named</option>{team.map((u: any) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></F>
            <F label="Section"><input className="input" maxLength={30} value={add.section} onChange={(e) => setAdd({ ...add, section: e.target.value })} placeholder="Patio" /></F>
            <F label="Shopper or report #"><input className="input" maxLength={60} value={add.shopper} onChange={(e) => setAdd({ ...add, shopper: e.target.value })} /></F>
          </div>
          <div className="stack" style={{ gap: 4 }}>{CATS.map(([k, l]) => <div key={k} className="row" style={{ fontSize: 14 }}><span className="grow">{l}</span><span style={{ fontSize: 20 }}><Stars n={add.scores[k]} set={(v) => setAdd({ ...add, scores: { ...add.scores, [k]: v } })} /></span></div>)}</div>
          <F label="Notes from the report"><textarea className="input" rows={3} maxLength={1000} value={add.notes} onChange={(e) => setAdd({ ...add, notes: e.target.value })} /></F>
          <button className="btn primary block" disabled={n < 3} onClick={save}>{n < 3 ? 'Score at least 3 things' : 'Save'}</button>
        </Modal>
      )}
    </>
  );
}

/* ================= shout-outs ================= */
const TAGS: [string, string, string][] = [['teamwork', 'Teamwork', 'blue'], ['guests', 'Guests', 'teal'], ['hustle', 'Hustle', 'amber'], ['clean', 'Clean', ''], ['other', 'Thanks', '']];
export function Shoutouts() {
  const toast = useToast();
  const { user, can } = useCC();
  const [data, reload] = useLive(['shoutouts'], () => api('/staff/shoutouts'));
  const [team] = useLive(['staff'], () => api('/staff/team'));
  const [v, setV] = useState<any>({ toUserId: 0, tag: 'teamwork', body: '' });
  if (!data || !team) return null;
  const send = () => run(toast, api('/staff/shoutouts', { method: 'POST', body: v }), 'Sent. They get a notification.').then((r) => { if (r) { setV({ ...v, body: '' }); reload(); } });
  const fresh = (s: any) => Date.now() - Date.parse(`${s.at.replace(' ', 'T')}Z`) < 15 * 60000;
  return (
    <>
      <PageHead title="Shout-outs" sub="Thank a teammate for something they did. They get a notification, everyone sees it here, and the most thanked people this month are at the top." />
      <div className="grid-2" style={{ gridTemplateColumns: '2fr 1fr', alignItems: 'start' }}>
        <div className="stack">
          <section className="panel"><div className="panel-b stack">
            <div className="row">
              <F label="Who"><select className="input" value={v.toUserId} onChange={(e) => setV({ ...v, toUserId: Number(e.target.value) })}><option value={0}>Pick a teammate</option>{team.filter((u: any) => u.id !== user?.id).map((u: any) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></F>
              <F label="For"><select className="input" value={v.tag} onChange={(e) => setV({ ...v, tag: e.target.value })}>{TAGS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></F>
            </div>
            <div className="row"><input className="input grow" maxLength={280} value={v.body} onChange={(e) => setV({ ...v, body: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && v.toUserId && v.body.trim().length >= 3 && send()} placeholder="Covered my tables when I got slammed" /><button className="btn primary" disabled={!v.toUserId || v.body.trim().length < 3} onClick={send}>Send</button></div>
          </div></section>
          {!data.shoutouts.length ? <Empty title="No shout-outs yet">Be the first to thank someone.</Empty> : data.shoutouts.map((s: any) => {
            const t = TAGS.find((x) => x[0] === s.tag) || TAGS[4];
            return (
              <section key={s.id} className="panel" style={{ padding: '10px 14px' }}>
                <div className="row" style={{ gap: 8 }}><b>{s.to_name}</b><span className={`chip ${t[2]}`}>{t[1]}</span><span className="grow dim" style={{ fontSize: 12.5 }}>from {s.from_name}, {ago(s.at)}</span>
                  {((s.from_id === user?.id && fresh(s)) || can('manager')) && <button className="btn sm ghost" onClick={() => run(toast, api(`/staff/shoutouts/${s.id}`, { method: 'DELETE' }), s.from_id === user?.id && fresh(s) ? 'Taken back' : 'Hidden').then(reload)}>{s.from_id === user?.id && fresh(s) ? 'Take back' : 'Hide'}</button>}</div>
                <div style={{ marginTop: 4 }}>{s.body}</div>
              </section>
            );
          })}
        </div>
        <div className="stack">
          <Stats items={[[data.mine.received, 'you got this month'], [data.mine.given, 'you gave']]} />
          <section className="panel"><div className="panel-h"><h3>Most thanked this month</h3></div>
            {!data.leaderboard.length ? <div className="panel-b muted">Nobody yet this month.</div> : (
              <table className="list"><tbody>{data.leaderboard.map((b: any, i: number) => <tr key={b.userId}><td className="dim" style={{ width: 24 }}>{i + 1}</td><td><b>{b.name}</b></td><td className="num">{b.count}</td></tr>)}</tbody></table>
            )}
          </section>
        </div>
      </div>
    </>
  );
}

