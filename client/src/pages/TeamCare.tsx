// Round 32: the monthly staff survey, restroom rounds, rest between shifts, and the tip credit check.
import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { api, money } from '../lib';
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
const nice = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
const monthName = (m: string) => new Date(`${m}-15T12:00:00`).toLocaleDateString([], { month: 'long', year: 'numeric' });

/* ================= Staff survey ================= */
const scoreTone = (v: number) => (v >= 4 ? 'teal' : v >= 3 ? 'amber' : 'rose');
export function StaffSurvey() {
  const toast = useToast();
  const [d, reload] = useLive(['settings'], () => api('/staff/staff-survey?months=6'), []);
  const [edit, setEdit] = useState<any>(null);
  if (!d) return null;
  const active = d.questions.filter((q: any) => q.active);
  const save = () => run(toast, api(edit.id ? `/staff/staff-survey/questions/${edit.id}` : '/staff/staff-survey/questions', { method: edit.id ? 'PUT' : 'POST', body: { text: edit.text } }), 'Saved')
    .then((r) => { if (r) { setEdit(null); reload(); } });
  const toggle = (q: any) => run(toast, api(`/staff/staff-survey/questions/${q.id}`, { method: 'PUT', body: { active: !q.active } })).then(reload);
  const cur = d.months[0];
  return (
    <>
      <PageHead title="Staff survey" sub="Once a month, the clock-in screen asks each person a few questions, scored 1 to 5, with room for a comment. Answers are not linked to names, and nothing shows until at least three people answer.">
        <button className="btn primary" disabled={active.length >= 5} onClick={() => setEdit({ text: '' })}><Icon name="plus" size={14} />Add question</button>
      </PageHead>
      {!d.enabled && <div className="panel" style={{ padding: 12, marginBottom: 16 }}>The survey is off. Turn it on in Settings, Team, Staff survey.</div>}
      <Stats items={[[`${cur.responses} of ${d.team}`, `answered in ${monthName(cur.month)}`], [cur.skipped, 'chose to skip'], [active.length, 'questions this month']]} />
      <section className="panel" style={{ marginBottom: 16 }}><div className="panel-h"><h3>How it's trending</h3></div>
        <table className="list"><thead><tr><th>Question</th>{d.months.map((m: any) => <th key={m.month} className="num">{new Date(`${m.month}-15T12:00:00`).toLocaleDateString([], { month: 'short' })}</th>)}</tr></thead>
          <tbody>{d.questions.filter((q: any) => q.active || d.months.some((m: any) => m.scores.some((s: any) => s.questionId === q.id))).map((q: any) => (
            <tr key={q.id}><td>{q.text}{!q.active && <span className="dim"> (retired)</span>}</td>{d.months.map((m: any) => {
              const s = m.scores.find((x: any) => x.questionId === q.id);
              return <td key={m.month} className="num">{m.hidden ? <span className="dim" title={`Only ${m.responses} answered; shown from ${d.minResponses}`}>–</span> : s ? <span className={`chip ${scoreTone(s.avg)}`}>{s.avg.toFixed(1)}</span> : ''}</td>;
            })}</tr>))}
            <tr><td className="dim">People who answered</td>{d.months.map((m: any) => <td key={m.month} className="num dim">{m.responses}</td>)}</tr>
          </tbody></table></section>
      <div className="grid-2">
        <section className="panel"><div className="panel-h"><h3>Comments</h3></div>
          {d.months.every((m: any) => !m.comments.length) ? <div className="panel-b muted">No comments yet, or too few answers to show them.</div> : (
            <div className="panel-b stack">{d.months.filter((m: any) => m.comments.length).map((m: any) => <div key={m.month}><b>{monthName(m.month)}</b>{m.comments.map((c: string, i: number) => <div key={i} className="muted" style={{ marginTop: 4 }}>“{c}”</div>)}</div>)}</div>)}
        </section>
        <section className="panel"><div className="panel-h"><h3>Questions</h3></div>
          <table className="list"><tbody>{d.questions.map((q: any) => (
            <tr key={q.id}><td className={q.active ? '' : 'dim'}>{q.text}</td><td className="num" style={{ whiteSpace: 'nowrap' }}>
              <button className="btn sm ghost" onClick={() => setEdit({ id: q.id, text: q.text })}>Edit</button>
              <button className="btn sm ghost" disabled={!q.active && active.length >= 5} onClick={() => toggle(q)}>{q.active ? 'Retire' : 'Use again'}</button></td></tr>))}</tbody></table>
        </section>
      </div>
      {edit && (
        <Modal title={edit.id ? 'Edit question' : 'Add a question'} onClose={() => setEdit(null)} width={460}>
          <input className="input" autoFocus maxLength={120} placeholder="Do you get your breaks on time?" value={edit.text} onChange={(e) => setEdit({ ...edit, text: e.target.value })} />
          <div className="dim" style={{ fontSize: 12.5 }}>Ask something people can score from 1 (not at all) to 5 (completely). Changing the words of a question changes what its trend means.</div>
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setEdit(null)}>Cancel</button><button className="btn primary" disabled={edit.text.trim().length < 3} onClick={save}>Save</button></div>
        </Modal>
      )}
    </>
  );
}

// On the lock screen, once a month.
export function LockSurvey({ survey, onSend }: { survey: any; onSend: (body: any) => Promise<boolean> }) {
  const [scores, setScores] = useState<Record<number, number>>({});
  const [comment, setComment] = useState('');
  const all = survey.questions.every((q: any) => scores[q.id]);
  return (
    <div className="stack" style={{ gap: 10 }}>
      <b>Quick survey for {monthName(survey.month)}</b>
      <span className="dim" style={{ fontSize: 13 }}>Anonymous: your answers are not saved with your name. 1 is not at all, 5 is completely.</span>
      {survey.questions.map((q: any) => (
        <div key={q.id}><div style={{ marginBottom: 4 }}>{q.text}</div>
          <div className="row" style={{ gap: 6 }}>{[1, 2, 3, 4, 5].map((n) => <button key={n} type="button" className={`btn sm${scores[q.id] === n ? ' primary' : ''}`} style={{ minWidth: 40 }} onClick={() => setScores({ ...scores, [q.id]: n })}>{n}</button>)}</div></div>
      ))}
      <input className="input" maxLength={300} placeholder="Anything else? (optional)" value={comment} onChange={(e) => setComment(e.target.value)} />
      <div className="row"><button type="button" className="btn ghost" onClick={() => onSend({ skip: true })}>Skip this month</button><span className="grow" />
        <button type="button" className="btn primary" disabled={!all} onClick={() => onSend({ answers: survey.questions.map((q: any) => ({ questionId: q.id, score: scores[q.id] })), comment })}>Send</button></div>
    </div>
  );
}

/* ================= Restroom rounds ================= */
export function RestroomRounds() {
  const { can } = useCC();
  const toast = useToast();
  const [date, setDate] = useState(today());
  const [d, reload] = useLive(['rounds'], () => api(`/staff/rounds?date=${date}`), [date]);
  const [edit, setEdit] = useState<any>(null);
  const [qr, setQr] = useState<any>(null);
  const [problem, setProblem] = useState<any>(null);
  if (!d) return null;
  const save = () => run(toast, api(edit.id ? `/staff/rounds/${edit.id}` : '/staff/rounds', { method: edit.id ? 'PUT' : 'POST', body: { name: edit.name, everyMin: Number(edit.everyMin), from: edit.from, to: edit.to } }), 'Saved')
    .then((r) => { if (r) { setEdit(null); reload(); } });
  const tick = (s: any, body: any) => run(toast, api(`/staff/rounds/${s.id}/check`, { method: 'POST', body }), body.problem ? 'Managers told' : `${s.name} checked`).then((r) => { if (r) { setProblem(null); reload(); } });
  const isToday = date === d.today;
  return (
    <>
      <PageHead title="Restroom rounds" sub="Put a QR code on each restroom door. Whoever checks it scans the code and types their PIN. See when each was last checked, and the gaps longer than you want.">
        <input className="input" type="date" value={date} max={d.today} onChange={(e) => setDate(e.target.value || today())} style={{ width: 160 }} />
        {can('manager') && <button className="btn primary" onClick={() => setEdit({ name: '', everyMin: '60', from: '11:00', to: '22:00' })}><Icon name="plus" size={14} />Add a spot</button>}
      </PageHead>
      {d.spots.length === 0 ? <Empty title="No spots yet">{can('manager') ? 'Add each restroom (or anywhere else that needs regular checks), print its QR code and stick it inside the door.' : 'A manager adds the spots to check.'}</Empty> : (
        <div className="grid-2">{d.spots.map((s: any) => (
          <section key={s.id} className="panel"><div className="panel-h"><h3>{s.name}</h3>
            {isToday && (s.status === 'late' ? <span className="chip rose">{s.minutesSince} min since last check</span> : s.status === 'ok' ? <span className="chip teal">Checked {s.minutesSince} min ago</span> : <span className="chip">Closed now</span>)}</div>
            <div className="panel-b stack">
              <div className="dim" style={{ fontSize: 13 }}>Every {s.everyMin} minutes, {s.from} to {s.to}. {s.checks.length} check{s.checks.length === 1 ? '' : 's'} {isToday ? 'today' : `on ${nice(date)}`}{s.problems ? `, ${s.problems} problem${s.problems === 1 ? '' : 's'}` : ''}.</div>
              {s.gaps.length > 0 && <div><b style={{ fontSize: 13 }}>Gaps over {s.everyMin} min</b><div className="row wrap" style={{ gap: 6, marginTop: 4 }}>{s.gaps.map((g: any, i: number) => <span key={i} className="chip rose">{g.from}–{g.to} ({g.minutes} min)</span>)}</div></div>}
              {s.checks.length > 0 && <div className="row wrap" style={{ gap: 6 }}>{s.checks.map((c: any) => <span key={c.id} className={`chip ${c.problem ? 'rose' : ''}`} title={c.note || ''}>{c.time}{c.by ? ` ${c.by.split(' ')[0]}` : ''}{c.problem ? ' ⚠' : ''}</span>)}</div>}
              {isToday && <div className="row"><button className="btn sm primary" onClick={() => tick(s, {})}>Checked it</button><button className="btn sm" onClick={() => setProblem({ spot: s, note: '' })}>Problem</button><span className="grow" />
                {can('manager') && <><button className="btn sm ghost" onClick={() => run(toast, api(`/staff/rounds/${s.id}/qr`)).then((r) => r && setQr({ name: s.name, ...r }))}>QR code</button>
                  <button className="btn sm ghost" onClick={() => setEdit({ id: s.id, name: s.name, everyMin: String(s.everyMin), from: s.from, to: s.to })}>Edit</button></>}</div>}
            </div></section>))}</div>
      )}
      {problem && (
        <Modal title={`Problem in ${problem.spot.name}`} onClose={() => setProblem(null)} width={420}>
          <input className="input" autoFocus maxLength={200} placeholder="Out of paper towels, leak under the sink…" value={problem.note} onChange={(e) => setProblem({ ...problem, note: e.target.value })} />
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setProblem(null)}>Cancel</button><button className="btn primary" disabled={!problem.note.trim()} onClick={() => tick(problem.spot, { problem: true, note: problem.note })}>Tell managers</button></div>
        </Modal>
      )}
      {qr && (
        <Modal title={`QR code for ${qr.name}`} onClose={() => setQr(null)} width={380}>
          <div style={{ background: '#fff', padding: 16, borderRadius: 12 }} dangerouslySetInnerHTML={{ __html: qr.svg }} />
          <div className="dim" style={{ fontSize: 12.5, wordBreak: 'break-all' }}>{qr.link}</div>
          <div className="row"><span className="grow" /><button className="btn primary" onClick={() => window.print()}><Icon name="print" size={14} />Print</button></div>
        </Modal>
      )}
      {edit && (
        <Modal title={edit.id ? 'Edit spot' : 'Add a spot'} onClose={() => setEdit(null)} width={440}>
          <F label="Name"><input className="input" maxLength={60} placeholder="Women's restroom" value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></F>
          <div className="row"><F label="Check every (minutes)"><input className="input" type="number" min={10} max={240} value={edit.everyMin} onChange={(e) => setEdit({ ...edit, everyMin: e.target.value })} /></F>
            <F label="From"><input className="input" type="time" value={edit.from} onChange={(e) => setEdit({ ...edit, from: e.target.value })} /></F>
            <F label="To"><input className="input" type="time" value={edit.to} onChange={(e) => setEdit({ ...edit, to: e.target.value })} /></F></div>
          <div className="row">{edit.id && <button className="btn ghost" onClick={() => run(toast, api(`/staff/rounds/${edit.id}`, { method: 'DELETE' }), 'Removed').then(() => { setEdit(null); reload(); })}>Remove</button>}<span className="grow" />
            <button className="btn" onClick={() => setEdit(null)}>Cancel</button><button className="btn primary" disabled={!edit.name.trim()} onClick={save}>Save</button></div>
        </Modal>
      )}
    </>
  );
}

// The page the QR code opens: no login, a PIN to say who checked.
export function SpotCheck() {
  const { token } = useParams();
  const q = new URLSearchParams(window.location.search).get('l');
  const path = `/spot/${token}${q ? `?l=${encodeURIComponent(q)}` : ''}`;
  const [info, setInfo] = useState<any>(null);
  const [err, setErr] = useState('');
  const [pin, setPin] = useState('');
  const [note, setNote] = useState('');
  const [bad, setBad] = useState(false);
  const [done, setDone] = useState<any>(null);
  const call = (body?: any) => fetch(`/api${path}`, body ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-BuzzHub': '1' }, body: JSON.stringify(body) } : undefined)
    .then(async (r) => { const j = await r.json(); if (!r.ok) throw new Error(j.error || 'Something went wrong'); return j; });
  useEffect(() => { call().then(setInfo).catch((e) => setErr(e.message)); }, [path]); // eslint-disable-line react-hooks/exhaustive-deps
  const send = () => call({ pin, problem: bad, note }).then((r) => { setDone(r); setPin(''); setErr(''); }).catch((e) => { setErr(e.message); setPin(''); });
  return (
    <div style={{ maxWidth: 380, margin: '40px auto', padding: 16 }} className="stack">
      {!info ? <div className="panel" style={{ padding: 20 }}>{err || 'Loading…'}</div> : done ? (
        <div className="panel stack" style={{ padding: 20, textAlign: 'center' }}><b style={{ fontSize: 20 }}>Thanks, {done.firstName}</b><span className="muted">{info.name} checked at {done.time}.</span>
          <button className="btn" onClick={() => { setDone(null); setBad(false); setNote(''); }}>Check again</button></div>
      ) : (
        <form className="panel stack" style={{ padding: 20 }} onSubmit={(e) => { e.preventDefault(); if (pin.length >= 4) send(); }}>
          <div className="dim">{info.business}</div><b style={{ fontSize: 22 }}>{info.name}</b>
          <span className="muted">{info.lastTime ? `Last checked at ${info.lastTime}.` : 'Not checked yet today.'} Checked every {info.everyMin} minutes.</span>
          <label className="row" style={{ gap: 8 }}><input type="checkbox" checked={bad} onChange={(e) => setBad(e.target.checked)} />Something needs fixing</label>
          {bad && <input className="input" maxLength={200} placeholder="What's wrong?" value={note} onChange={(e) => setNote(e.target.value)} />}
          <input className="input" type="password" inputMode="numeric" autoComplete="off" placeholder="Your PIN" value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 8))} />
          {err && <div style={{ color: 'var(--rose, #e11d48)' }}>{err}</div>}
          <button className="btn primary" disabled={pin.length < 4 || (bad && !note.trim())}>{bad ? 'Report and check' : 'Checked it'}</button>
        </form>
      )}
    </div>
  );
}

/* ================= Rest between shifts ================= */
export function RestGaps() {
  const [from, setFrom] = useState(today());
  const [d] = useLive(['shifts', 'settings'], () => api(`/staff/rest-gaps?from=${from}&to=${plusDays(from, 27)}`), [from]);
  if (!d) return null;
  return (
    <>
      <PageHead title="Rest between shifts" sub="Closes followed by opens with too little rest in between. The same warning shows when you put someone on the schedule. Change the minimum in Settings, Team.">
        <input className="input" type="date" value={from} onChange={(e) => setFrom(e.target.value || today())} style={{ width: 160 }} />
      </PageHead>
      {!d.minHours ? <Empty title="The check is off">Set a minimum number of hours between shifts in Settings, Team, Rest between shifts.</Empty>
        : d.list.length === 0 ? <Empty title={`Everyone gets at least ${d.minHours} hours`}>Nothing on the schedule for the next four weeks breaks the rule.</Empty> : (
          <section className="panel"><table className="list"><thead><tr><th>Who</th><th>Shift that ends</th><th>Next shift</th><th className="num">Rest</th></tr></thead><tbody>{d.list.map((x: any) => (
            <tr key={`${x.before.id}-${x.after.id}`}><td><b>{x.name}</b></td><td>{nice(x.before.day)} {x.before.start}–{x.before.end}</td><td>{nice(x.after.day)} {x.after.start}–{x.after.end}</td>
              <td className="num"><span className={`chip ${x.hours < d.minHours - 2 ? 'rose' : 'amber'}`}>{x.hours} h</span></td></tr>))}</tbody></table></section>
        )}
      <div className="dim" style={{ fontSize: 12.5, marginTop: 10 }}>Some cities and states require extra pay for a short rest (often 10 hours). This page warns; it does not change pay.</div>
    </>
  );
}

/* ================= Tip credit check ================= */
export function TipCredit() {
  const { settings } = useCC();
  const cur = settings?.currency;
  const [week, setWeek] = useState(today());
  const [d] = useLive(['shifts', 'settings'], () => api(`/staff/tip-credit?week=${week}`), [week]);
  if (!d) return null;
  return (
    <>
      <PageHead title="Tip credit check" sub="For people paid below minimum wage because they earn tips: their wage plus tips for the week must reach minimum wage for every hour (time and a half for overtime). Anyone short is owed a top-up.">
        <button className="btn ghost" onClick={() => setWeek(plusDays(d.from, -7))}>‹</button><span className="muted">{nice(d.from)} – {nice(d.to)}</span><button className="btn ghost" onClick={() => setWeek(plusDays(d.from, 7))}>›</button>
      </PageHead>
      {!d.minWageCents ? <Empty title="Set your minimum wage first">Put the minimum hourly wage in Settings, Team, Tip credit check. Then anyone whose rate is below it is checked here each week.</Empty> : (
        <>
          <Stats items={[[money(d.minWageCents, cur), 'minimum hourly wage'], [d.people.length, 'people below minimum'], [money(d.totalTopUpCents, cur), 'top-up owed this week']]} />
          {d.people.length === 0 ? <Empty title="Nobody to check this week">No one paid below minimum wage worked this week.</Empty> : (
            <section className="panel"><table className="list"><thead><tr><th>Who</th><th className="num">Rate</th><th className="num">Hours</th><th className="num">Wages</th><th className="num">Tips</th><th className="num">Per hour</th><th className="num">Needed</th><th className="num">Top-up</th></tr></thead>
              <tbody>{d.people.map((p: any) => (
                <tr key={p.userId}><td><b>{p.name}</b></td><td className="num">{money(p.rateCents, cur)}</td><td className="num">{p.hours}{p.overtime ? <span className="dim"> ({p.overtime} OT)</span> : ''}</td>
                  <td className="num">{money(p.wagesCents, cur)}</td><td className="num">{money(p.tipsCents, cur)}</td><td className="num">{money(p.effectiveCents, cur)}</td><td className="num dim">{money(p.requiredCents, cur)}</td>
                  <td className="num">{p.topUpCents ? <span className="chip rose">{money(p.topUpCents, cur)}</span> : <span className="chip teal">None</span>}</td></tr>))}</tbody></table></section>
          )}
          <div className="dim" style={{ fontSize: 12.5, marginTop: 10 }}>Tips are tip-pool payouts plus cash tips declared at clock-out. Rules differ by state (some do not allow a tip credit at all); check with your payroll provider.</div>
        </>
      )}
    </>
  );
}

/* ================= Settings panels ================= */
export function SurveyPanel({ f, setF }: { f?: any; setF?: any }) {
  return (
    <section className="panel"><div className="panel-h"><h3>Staff survey</h3></div><div className="panel-b stack">
      <label className="row" style={{ gap: 8 }}><input type="checkbox" checked={f.survey_enabled === '1'} onChange={(e) => setF({ ...f, survey_enabled: e.target.checked ? '1' : '0' })} />Ask the monthly anonymous survey on the clock-in screen</label>
      <span className="dim" style={{ fontSize: 12.5 }}>Edit the questions and see the results on the Staff survey page.</span>
    </div></section>
  );
}
export function RestPanel({ f, setF }: { f?: any; setF?: any }) {
  return (
    <section className="panel"><div className="panel-h"><h3>Rest between shifts</h3></div><div className="panel-b stack">
      <F label="Fewest hours between one shift and the next (0 turns the warning off)" grow={false}><input className="input" type="number" min={0} max={16} style={{ width: 110 }} value={f.rest_min_hours} onChange={(e) => setF({ ...f, rest_min_hours: e.target.value })} /></F>
      <span className="dim" style={{ fontSize: 12.5 }}>Warns on the schedule when a close is followed by an open too soon. Some cities require extra pay below 10 hours.</span>
    </div></section>
  );
}
export function TipCreditPanel({ f, setF }: { f?: any; setF?: any }) {
  const [v, setV] = useState(f.min_wage_cents && f.min_wage_cents !== '0' ? (Number(f.min_wage_cents) / 100).toFixed(2) : '');
  return (
    <section className="panel"><div className="panel-h"><h3>Tip credit check</h3></div><div className="panel-b stack">
      <F label="Minimum hourly wage (leave empty to turn off)" grow={false}><input className="input" inputMode="decimal" style={{ width: 130 }} placeholder="7.25" value={v}
        onChange={(e) => { setV(e.target.value); setF({ ...f, min_wage_cents: String(Math.round(Number(e.target.value.replace(/[^\d.]/g, '')) * 100) || 0) }); }} /></F>
      <span className="dim" style={{ fontSize: 12.5 }}>Anyone paid less than this is checked each week on the Tip credit check page.</span>
    </div></section>
  );
}
