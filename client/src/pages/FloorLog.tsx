// Round 33: the two-stage food cooling log, online reviews, high chairs and accessibility needs, and the 86 history.
import { Fragment, useState } from 'react';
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
const nice = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const at = (ts: string) => new Date(`${ts.replace(' ', 'T')}Z`).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const clock = (t: string) => { const [h, m] = t.split(':').map(Number); return new Date(2000, 0, 1, h, m).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); };
const dur = (m: number) => (m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}` : `${m} min`);

/* ================= Cooling log ================= */
const COOL_TONE: Record<string, [string, string]> = { cooling: ['blue', 'Cooling'], failed: ['rose', 'Missed time'], done: ['teal', 'Cooled in time'], reheated: ['violet', 'Reheated'], discarded: ['amber', 'Thrown out'] };
export function Cooling() {
  const toast = useToast();
  const [d, reload] = useLive(['cooling'], () => api('/staff/cooling?days=7'), []);
  const [add, setAdd] = useState<any>(null);
  const [temp, setTemp] = useState<any>(null);
  const [act, setAct] = useState<any>(null);
  if (!d) return null;
  const r = d.rules;
  const start = () => run(toast, api('/staff/cooling', { method: 'POST', body: { item: add.item, amount: add.amount, temp: Number(add.temp) } }), 'Started. We will remind you to check it.').then((x) => { if (x) { setAdd(null); reload(); } });
  const log = () => run(toast, api(`/staff/cooling/${temp.id}/temp`, { method: 'POST', body: { temp: Number(temp.temp) } })).then((x) => { if (x) { toast(x.status === 'done' ? 'Cooled in time. Done.' : 'Logged', 'ok'); setTemp(null); reload(); } });
  const handle = () => run(toast, api(`/staff/cooling/${act.id}/action`, { method: 'POST', body: { action: act.action, note: act.note } }), 'Logged').then((x) => { if (x) { setAct(null); reload(); } });
  const card = (b: any) => {
    const [tone, label] = COOL_TONE[b.status] || ['blue', b.status];
    return (
      <section key={b.id} className="panel">
        <div className="panel-h"><h3>{b.item}{b.amount && <span className="dim" style={{ fontWeight: 400 }}> · {b.amount}</span>}</h3><span className={`chip ${tone}`}>{label}</span></div>
        <div className="panel-b stack" style={{ gap: 8 }}>
          {b.status === 'cooling' && <div><b>{b.lastTemp}°F</b> now. Get it under <b>{b.stage ? r.cold : r.mid}°F</b> by {at(b.deadline)} ({dur(Math.max(0, b.minutesLeft))} left).{b.checkDue ? <span className="chip amber" style={{ marginLeft: 6 }}>Check now</span> : <span className="dim"> Next check {at(b.nextCheck)}.</span>}</div>}
          {b.status === 'failed' && <div>{b.problem}. Reheat it to 165°F and start again, or throw it out.</div>}
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}><span className="chip blue">{b.startTemp}°F at {at(b.startAt)}</span>{b.temps.map((t: any, i: number) => <span key={i} className="chip blue" title={t.by || ''}>{t.temp}°F at {at(t.at)}</span>)}</div>
          {b.actionNote && <div className="dim" style={{ fontSize: 13 }}>{b.actionNote}</div>}
          {(b.status === 'cooling' || b.status === 'failed') && <div className="row" style={{ gap: 8 }}><span className="grow" />
            {b.status === 'cooling' && <button className="btn sm primary" onClick={() => setTemp({ id: b.id, item: b.item, temp: '' })}>Log a temperature</button>}
            <button className="btn sm" onClick={() => setAct({ id: b.id, item: b.item, action: 'reheated', note: '' })}>Reheated or thrown out</button></div>}
        </div>
      </section>
    );
  };
  return (
    <>
      <PageHead title="Cooling log" sub={`Cooked food must drop from ${r.hot}°F to ${r.mid}°F within 2 hours, then to ${r.cold}°F within 6 hours of the start. Log a temperature every ${r.everyMin} minutes; staff get a reminder when a check is due.`}>
        <button className="btn primary" onClick={() => setAdd({ item: '', amount: '', temp: '' })}><Icon name="plus" size={14} />Start cooling</button>
      </PageHead>
      <Stats items={[[d.counts.cooling, 'cooling now'], [d.counts.failed, 'missed time'], [d.counts.done, 'cooled in time (7 days)']]} />
      {!d.active.length && <Empty title="Nothing cooling">Start a log when a batch of soup, rice, stock or sauce comes off the heat.</Empty>}
      <div className="grid-2">{d.active.map(card)}</div>
      {d.recent.length > 0 && <><h3 style={{ margin: '20px 0 10px' }}>Last 7 days</h3>
        <section className="panel"><table className="list"><tbody>{d.recent.map((b: any) => {
          const [tone, label] = COOL_TONE[b.status] || ['blue', b.status];
          return <tr key={b.id}><td>{b.item}{b.amount && <span className="dim"> · {b.amount}</span>}</td><td>{nice(b.startAt.slice(0, 10))} {at(b.startAt)}</td><td>{b.startTemp}°F to {b.lastTemp}°F</td><td><span className={`chip ${tone}`}>{label}</span></td></tr>;
        })}</tbody></table></section></>}
      {add && (
        <Modal title="Start cooling" onClose={() => setAdd(null)} width={440}>
          <F label="What"><input className="input" autoFocus maxLength={60} placeholder="Chili" value={add.item} onChange={(e) => setAdd({ ...add, item: e.target.value })} /></F>
          <div className="row" style={{ gap: 8 }}><F label="How much"><input className="input" maxLength={40} placeholder="4 gallons" value={add.amount} onChange={(e) => setAdd({ ...add, amount: e.target.value })} /></F>
            <F label="Temperature now (°F)" grow={false}><input className="input" type="number" inputMode="decimal" style={{ width: 120 }} value={add.temp} onChange={(e) => setAdd({ ...add, temp: e.target.value })} /></F></div>
          <div className="dim" style={{ fontSize: 12.5 }}>Start while it's still {r.hot}°F or hotter. Shallow pans and ice baths cool fastest.</div>
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setAdd(null)}>Cancel</button><button className="btn primary" disabled={!add.item.trim() || add.temp === ''} onClick={start}>Start</button></div>
        </Modal>
      )}
      {temp && (
        <Modal title={`Temperature of ${temp.item}`} onClose={() => setTemp(null)} width={360}>
          <F label="°F"><input className="input" type="number" inputMode="decimal" autoFocus value={temp.temp} onChange={(e) => setTemp({ ...temp, temp: e.target.value })} onKeyDown={(e) => { if (e.key === 'Enter' && temp.temp !== '') log(); }} /></F>
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setTemp(null)}>Cancel</button><button className="btn primary" disabled={temp.temp === ''} onClick={log}>Log it</button></div>
        </Modal>
      )}
      {act && (
        <Modal title={`What happened to ${act.item}?`} onClose={() => setAct(null)} width={420}>
          <div className="row" style={{ gap: 8 }}>{(['reheated', 'discarded'] as const).map((a) => <button key={a} className={`btn ${act.action === a ? 'primary' : ''}`} onClick={() => setAct({ ...act, action: a })}>{a === 'reheated' ? 'Reheated to 165°F' : 'Thrown out'}</button>)}</div>
          <input className="input" maxLength={200} placeholder="Note (optional)" value={act.note} onChange={(e) => setAct({ ...act, note: e.target.value })} />
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setAct(null)}>Cancel</button><button className="btn primary" onClick={handle}>Save</button></div>
        </Modal>
      )}
    </>
  );
}

/* ================= Online reviews ================= */
const SOURCES: Record<string, string> = { google: 'Google', yelp: 'Yelp', tripadvisor: 'Tripadvisor', facebook: 'Facebook', opentable: 'OpenTable', other: 'Other' };
const stars = (n: number) => <>{'★'.repeat(n)}<span style={{ opacity: 0.3 }}>{'★'.repeat(5 - n)}</span></>;
const starTone = (n: number) => (n >= 4 ? 'teal' : n === 3 ? 'amber' : 'rose');
export function Reviews() {
  const toast = useToast();
  const [days, setDays] = useState(90);
  const [source, setSource] = useState('');
  const [d, reload] = useLive([], () => api(`/staff/reviews?days=${days}${source ? `&source=${source}` : ''}`), [days, source]);
  const [edit, setEdit] = useState<any>(null);
  const [reply, setReply] = useState<any>(null);
  if (!d) return null;
  const save = () => run(toast, api(edit.id ? `/staff/reviews/${edit.id}` : '/staff/reviews', { method: edit.id ? 'PUT' : 'POST', body: { ...edit, rating: Number(edit.rating) } }), 'Saved').then((r) => { if (r) { setEdit(null); reload(); } });
  const sendReply = () => run(toast, api(`/staff/reviews/${reply.id}/reply`, { method: 'POST', body: { replied: true, note: reply.note } }), 'Marked as replied').then((r) => { if (r) { setReply(null); reload(); } });
  const unreply = (x: any) => run(toast, api(`/staff/reviews/${x.id}/reply`, { method: 'POST', body: { replied: false } })).then(reload);
  const remove = (x: any) => { if (window.confirm('Delete this review from the tracker?')) run(toast, api(`/staff/reviews/${x.id}`, { method: 'DELETE' }), 'Deleted').then(reload); };
  const maxMonth = Math.max(1, ...d.months.map((m: any) => m.count));
  return (
    <>
      <PageHead title="Online reviews" sub="Copy in reviews from Google, Yelp and the rest, mark which ones you've answered, and watch the rating over time. Low reviews alert managers. Reviews are entered by hand; nothing is pulled in from those sites.">
        <div className="row" style={{ gap: 6 }}>
          <select className="input" value={source} onChange={(e) => setSource(e.target.value)}><option value="">All sites</option>{Object.entries(SOURCES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
          <select className="input" value={days} onChange={(e) => setDays(Number(e.target.value))}>{[30, 90, 365].map((n) => <option key={n} value={n}>Last {n} days</option>)}</select>
          <button className="btn primary" style={{ whiteSpace: 'nowrap' }} onClick={() => setEdit({ source: source || 'google', rating: 5, author: '', body: '', day: today() })}><Icon name="plus" size={14} />Add review</button>
        </div>
      </PageHead>
      <Stats items={[[d.avg ?? '-', 'average stars'], [d.count, 'reviews'], [d.unanswered, 'not answered'], [d.unansweredLow, '3 stars or less, not answered']]} />
      <div className="grid-2" style={{ marginBottom: 16 }}>
        <section className="panel"><div className="panel-h"><h3>By month</h3></div><div className="panel-b stack" style={{ gap: 6 }}>
          {d.months.map((m: any) => <div key={m.month} className="row" style={{ gap: 8 }}><span style={{ width: 44 }}>{new Date(`${m.month}-15T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', timeZone: 'UTC' })}</span>
            <div className="grow" style={{ background: 'var(--line)', borderRadius: 4, height: 10 }}><div style={{ width: `${(m.count / maxMonth) * 100}%`, height: 10, borderRadius: 4, background: 'var(--accent)' }} /></div>
            <span className="num" style={{ width: 90 }}>{m.count ? `${m.count} · ${m.avg}★` : <span className="dim">none</span>}</span></div>)}</div></section>
        <section className="panel"><div className="panel-h"><h3>By site</h3></div>
          {!d.bySource.length ? <div className="panel-b muted">No reviews in this period.</div> : <table className="list"><tbody>{d.bySource.map((s: any) => <tr key={s.source}><td>{SOURCES[s.source]}</td><td className="num">{s.count}</td><td className="num">{s.avg}★</td><td className="num">{s.unanswered ? <span className="chip amber">{s.unanswered} to answer</span> : ''}</td></tr>)}</tbody></table>}
          <div className="panel-b row" style={{ gap: 6, flexWrap: 'wrap' }}>{d.stars.map((s: any) => <span key={s.stars} className={`chip ${starTone(s.stars)}`}>{s.stars}★ {s.count}</span>)}</div></section>
      </div>
      {!d.list.length ? <Empty title="No reviews yet">Add the reviews you see online to start tracking them.</Empty> : (
        <section className="panel"><table className="list"><tbody>{d.list.map((x: any) => (
          <tr key={x.id}><td style={{ whiteSpace: 'nowrap' }}><span className={`chip ${starTone(x.rating)}`}>{stars(x.rating)}</span><div className="dim" style={{ fontSize: 12.5 }}>{SOURCES[x.source]} · {nice(x.day)}</div></td>
            <td>{x.author && <b>{x.author}: </b>}{x.body || <span className="dim">No text</span>}{x.replied && <div className="dim" style={{ fontSize: 12.5 }}>Replied{x.replyNote ? `: ${x.replyNote}` : ''}</div>}</td>
            <td className="num" style={{ whiteSpace: 'nowrap' }}>{x.replied ? <button className="btn sm ghost" onClick={() => unreply(x)}>Not replied</button> : <button className="btn sm primary" onClick={() => setReply({ id: x.id, note: '' })}>Replied</button>}
              <button className="btn sm ghost" onClick={() => setEdit({ id: x.id, source: x.source, rating: x.rating, author: x.author, body: x.body, day: x.day })}>Edit</button><button className="btn sm ghost" onClick={() => remove(x)}>Delete</button></td></tr>
        ))}</tbody></table></section>)}
      {edit && (
        <Modal title={edit.id ? 'Edit review' : 'Add a review'} onClose={() => setEdit(null)} width={520}>
          <div className="row" style={{ gap: 8 }}><F label="Site"><select className="input" value={edit.source} onChange={(e) => setEdit({ ...edit, source: e.target.value })}>{Object.entries(SOURCES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></F>
            <F label="Date"><input className="input" type="date" max={today()} value={edit.day} onChange={(e) => setEdit({ ...edit, day: e.target.value })} /></F></div>
          <div className="row" style={{ gap: 6 }}>{[1, 2, 3, 4, 5].map((n) => <button key={n} className={`btn sm ${Number(edit.rating) === n ? 'primary' : ''}`} onClick={() => setEdit({ ...edit, rating: n })}>{n}★</button>)}</div>
          <F label="Name"><input className="input" maxLength={60} value={edit.author} onChange={(e) => setEdit({ ...edit, author: e.target.value })} /></F>
          <F label="What they wrote"><textarea className="input" rows={4} maxLength={4000} value={edit.body} onChange={(e) => setEdit({ ...edit, body: e.target.value })} /></F>
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setEdit(null)}>Cancel</button><button className="btn primary" onClick={save}>Save</button></div>
        </Modal>
      )}
      {reply && (
        <Modal title="Mark as replied" onClose={() => setReply(null)} width={460}>
          <textarea className="input" rows={4} maxLength={2000} placeholder="Paste or sum up what you replied (optional)" value={reply.note} onChange={(e) => setReply({ ...reply, note: e.target.value })} />
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setReply(null)}>Cancel</button><button className="btn primary" onClick={sendReply}>Save</button></div>
        </Modal>
      )}
    </>
  );
}

/* ================= High chairs and accessibility ================= */
export function GuestNeeds() {
  const toast = useToast();
  const { can } = useCC();
  const [date, setDate] = useState(today());
  const [d, reload] = useLive(['bookings', 'guests', 'settings'], () => api(`/staff/needs?date=${date}`), [date]);
  const [edit, setEdit] = useState<any>(null);
  if (!d) return null;
  const save = () => run(toast, api(`/staff/needs/${edit.kind}/${edit.id}`, { method: 'PUT', body: { highChairs: Number(edit.highChairs) || 0, boosters: Number(edit.boosters) || 0, wheelchair: edit.wheelchair, note: edit.note } }), 'Saved').then((r) => { if (r) { setEdit(null); reload(); } });
  const short = (k: 'highChairs' | 'boosters', label: string) => d.short[k] && <div className="panel" style={{ padding: 12, marginBottom: 12 }}><span className="chip rose">Short</span> <b>{label}:</b> {d.peak[k].count} needed around {clock(d.peak[k].at)}, you have {d.have[k]}.</div>;
  return (
    <>
      <PageHead title="High chairs and access" sub="Note high chairs, booster seats, wheelchair access and other needs on each booking or waitlist party, and see when you'd run short.">
        <div className="row" style={{ gap: 6 }}><button className="btn ghost sm" onClick={() => setDate(plusDays(date, -1))}>Previous day</button><input className="input" type="date" value={date} onChange={(e) => e.target.value && setDate(e.target.value)} /><button className="btn ghost sm" onClick={() => setDate(plusDays(date, 1))}>Next day</button></div>
      </PageHead>
      {short('highChairs', 'high chairs')}{short('boosters', 'booster seats')}
      {!d.have.highChairs && !d.have.boosters && can('manager') && <div className="panel" style={{ padding: 12, marginBottom: 12 }}>Enter how many high chairs and boosters you own in Settings, Guests, High chairs and boosters, to get a warning before you run short.</div>}
      <Stats items={[[`${d.peak.highChairs.count}${d.have.highChairs ? ` of ${d.have.highChairs}` : ''}`, `high chairs at the busiest${d.peak.highChairs.at ? ` (${clock(d.peak.highChairs.at)})` : ''}`], [`${d.peak.boosters.count}${d.have.boosters ? ` of ${d.have.boosters}` : ''}`, 'boosters at the busiest'], [d.wheelchairs, 'wheelchair access'], [d.withNeeds, 'parties with a need']]} />
      {!d.list.length ? <Empty title="No bookings or waiting parties">{date === today() ? 'Bookings for today and everyone on the waitlist show here.' : 'No bookings that day.'}</Empty> : (
        <section className="panel"><table className="list"><thead><tr><th>Time</th><th>Party</th><th>Needs</th><th /></tr></thead><tbody>{d.list.map((x: any) => (
          <tr key={`${x.kind}${x.id}`}><td>{clock(x.time)}<div className="dim" style={{ fontSize: 12 }}>{x.kind === 'booking' ? 'Booking' : 'Walk-in'}</div></td><td>{x.name}, {x.partySize}</td>
            <td><div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>{x.highChairs > 0 && <span className="chip amber">{x.highChairs} high chair{x.highChairs === 1 ? '' : 's'}</span>}{x.boosters > 0 && <span className="chip amber">{x.boosters} booster{x.boosters === 1 ? '' : 's'}</span>}
              {x.wheelchair && <span className="chip blue">Wheelchair access</span>}{x.note && <span className="chip violet">{x.note}</span>}</div></td>
            <td className="num"><button className="btn sm ghost" onClick={() => setEdit({ ...x })}>Edit</button></td></tr>
        ))}</tbody></table></section>)}
      {edit && (
        <Modal title={`${edit.name}, party of ${edit.partySize}`} onClose={() => setEdit(null)} width={440}>
          <div className="row" style={{ gap: 8 }}><F label="High chairs"><input className="input" type="number" min={0} max={10} value={edit.highChairs} onChange={(e) => setEdit({ ...edit, highChairs: e.target.value })} /></F>
            <F label="Booster seats"><input className="input" type="number" min={0} max={10} value={edit.boosters} onChange={(e) => setEdit({ ...edit, boosters: e.target.value })} /></F></div>
          <label className="row" style={{ gap: 8 }}><input type="checkbox" checked={edit.wheelchair} onChange={(e) => setEdit({ ...edit, wheelchair: e.target.checked })} />Needs wheelchair access</label>
          <F label="Other needs"><input className="input" maxLength={120} placeholder="Step-free table, service dog, quiet corner" value={edit.note} onChange={(e) => setEdit({ ...edit, note: e.target.value })} /></F>
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setEdit(null)}>Cancel</button><button className="btn primary" onClick={save}>Save</button></div>
        </Modal>
      )}
    </>
  );
}
export function NeedsPanel({ f, setF }: { f?: any; setF?: any }) {
  return (
    <section className="panel"><div className="panel-h"><h3>High chairs and boosters</h3></div><div className="panel-b stack">
      <div className="row" style={{ gap: 8 }}>
        <F label="High chairs you own" grow={false}><input className="input" type="number" min={0} max={50} style={{ width: 110 }} value={f.high_chairs} onChange={(e) => setF({ ...f, high_chairs: e.target.value })} /></F>
        <F label="Booster seats you own" grow={false}><input className="input" type="number" min={0} max={50} style={{ width: 110 }} value={f.boosters} onChange={(e) => setF({ ...f, boosters: e.target.value })} /></F>
      </div>
      <span className="dim" style={{ fontSize: 12.5 }}>The High chairs and access page warns when bookings and the waitlist would need more than this at once. 0 turns the warning off.</span>
    </div></section>
  );
}

/* ================= 86 history ================= */
export function EightySix() {
  const [days, setDays] = useState(30);
  const [d] = useLive(['menu'], () => api(`/staff/eighty-six?days=${days}`), [days]);
  if (!d) return null;
  return (
    <>
      <PageHead title="86 history" sub="Every time something sells out: when, for how long, and roughly what it cost. Lost sales are what the item usually sells in that same window on the same weekday, averaged over the four weeks before.">
        <select className="input" style={{ width: 'auto' }} value={days} onChange={(e) => setDays(Number(e.target.value))}>{[7, 30, 90].map((n) => <option key={n} value={n}>Last {n} days</option>)}</select>
      </PageHead>
      <Stats items={[[d.count, "times something was 86'd"], [d.stillOut, 'out right now'], [money(d.lostCents), 'estimated lost sales']]} />
      {!d.count ? <Empty title="Nothing ran out">Items show here when they're marked sold out or their stock reaches zero.</Empty> : (
        <div className="grid-2">
          <section className="panel"><div className="panel-h"><h3>Runs out most</h3></div>
            <table className="list"><thead><tr><th>Item</th><th className="num">Times</th><th className="num">Out for</th><th className="num">Lost</th><th>Usually at</th></tr></thead>
              <tbody>{d.items.map((x: any) => <tr key={x.itemId}><td>{x.name}</td><td className="num">{x.times}</td><td className="num">{dur(x.minutes)}</td><td className="num">{money(x.lostCents)}</td><td>{x.usualHour && clock(x.usualHour)}</td></tr>)}</tbody></table></section>
          <section className="panel"><div className="panel-h"><h3>Each time</h3></div>
            <table className="list"><tbody>{d.list.map((x: any) => (
              <tr key={x.id}><td>{x.name}</td><td>{nice(x.day)} {clock(x.time)}</td><td className="num">{x.stillOut ? <span className="chip rose">Still out</span> : dur(x.minutes)}</td><td className="num">{x.lostCents ? `${money(x.lostCents)} (${x.missedQty})` : '-'}</td></tr>
            ))}</tbody></table></section>
        </div>)}
      <SoldOutEarly />
    </>
  );
}

/** Dishes that keep running out before the rush, with how many more to make. */
function SoldOutEarly() {
  const toast = useToast();
  const [d] = useLive(['menu'], () => api('/staff/eighty-six/too-early'), []);
  const [open, setOpen] = useState<number | null>(null);
  const [raise, setRaise] = useState<any>(null);
  if (!d) return null;
  const doRaise = () => api(`/staff/eighty-six/too-early/${raise.itemId}/raise-par`, { method: 'POST', body: { par: Number(raise.to) } })
    .then((r) => { toast(`Par for ${r.name} is now ${r.par}`, 'ok'); setRaise(null); }).catch((e) => toast(e.message, 'err'));
  const send = () => api('/staff/eighty-six/too-early/send', { method: 'POST', body: {} })
    .then((r) => toast(r.sent ? `Sent to managers: ${r.names.join(', ')}` : 'Nothing to send', 'ok')).catch((e) => toast(e.message, 'err'));
  const hrs = (x: number) => `${x} ${x === 1 ? 'hour' : 'hours'}`;
  return (
    <section className="panel" style={{ marginTop: 16 }}>
      <div className="panel-h"><h3 className="grow">Sold out too early</h3>{d.items.length > 0 && <button className="btn sm" onClick={send}>Send to managers now</button>}</div>
      <div className="panel-b dim" style={{ fontSize: 13 }}>
        Dishes that ran out {d.minTimes} or more times in the last 4 weeks before that day's busiest hour. The busiest hour is the hour with the most sales on that weekday over the last 8 weeks
        {d.busyHours.some((b: any) => b.hour) ? ` (${d.busyHours.filter((b: any) => b.hour).map((b: any) => `${b.weekday.slice(0, 3)} ${clock(b.hour)}`).join(', ')})` : ''}. Managers get the top 3 every Monday morning.
      </div>
      {d.items.length === 0 ? <div className="panel-b muted">Nothing keeps running out before the rush. Nice.</div> : (
        <table className="list"><thead><tr><th>Dish</th><th className="num">Times</th><th className="num">How early</th><th className="num">Lost</th><th>What to do</th></tr></thead>
          <tbody>{d.items.map((x: any) => (<Fragment key={x.itemId}>
            <tr onClick={() => setOpen(open === x.itemId ? null : x.itemId)} style={{ cursor: 'pointer' }}>
              <td><b>{x.name}</b></td><td className="num">{x.times}</td>
              <td className="num">{hrs(x.avgHoursBeforeBusy)} before the rush{x.avgHoursBeforeClose !== null && <div className="dim" style={{ fontSize: 12 }}>{hrs(x.avgHoursBeforeClose)} before closing</div>}</td>
              <td className="num">{money(x.lostCents)}</td>
              <td><b>{x.suggestion}</b>{x.parSuggestion && <div>{x.parSuggestion}
                {' '}<button className="btn sm" onClick={(e) => { e.stopPropagation(); setRaise({ itemId: x.itemId, name: x.name, from: x.par, to: String(x.parTo) }); }}>Raise par to {x.parTo}</button></div>}<div className="dim" style={{ fontSize: 12 }}>{x.explain}</div></td></tr>
            {open === x.itemId && <tr><td colSpan={5} className="dim" style={{ fontSize: 13 }}>Ran out: {x.runs.map((r: any) => `${nice(r.day)} ${clock(r.time)} (busiest at ${clock(r.busyHour)})${r.stillOut ? ', still out' : ''}`).join(' · ')}</td></tr>}
          </Fragment>))}</tbody></table>)}
      {raise && <Modal title={`Raise par for ${raise.name}`} onClose={() => setRaise(null)}>
        <p className="dim" style={{ marginTop: 0 }}>The par is {raise.from} now. The kitchen will prep to the new number from the next prep list.</p>
        <F label="New par"><input type="number" min={raise.from + 1} max={999} value={raise.to} onChange={(e) => setRaise({ ...raise, to: e.target.value })} autoFocus /></F>
        <div className="row" style={{ marginTop: 12, gap: 8 }}><button className="btn primary" disabled={!(Number(raise.to) > raise.from)} onClick={doRaise}>Raise par to {raise.to || '…'}</button><button className="btn" onClick={() => setRaise(null)}>Cancel</button></div>
      </Modal>}
      {!d.hoursSet && d.items.length > 0 && <div className="panel-b dim" style={{ fontSize: 12.5 }}>Set your opening hours in Settings to see how long before closing each dish ran out.</div>}
    </section>
  );
}
