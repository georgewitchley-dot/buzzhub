// Staff and guest watch: discounts, comps, voids and refunds by employee (with flags for anyone well above the team),
// and how many new guests come back within 30, 60 and 90 days.
import { useEffect, useState } from 'react';
import { api, money } from '../lib';
import { Modal, useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';
import { reasonName } from './Books';

const METRICS: [string, string][] = [['discount', 'Discounts'], ['comp', 'Comps'], ['void', 'Voids'], ['refund', 'Refunds']];
const WINDOWS = [30, 60, 90];
const pctText = (p: number | null) => (p === null || p === undefined ? '-' : `${p}%`);
const monthName = (m: string) => new Date(`${m}-15T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', year: 'numeric', timeZone: 'UTC' });
const scroll = { overflowX: 'auto' as const, WebkitOverflowScrolling: 'touch' as const };
const flagCell = { background: 'rgba(242, 102, 122, .16)', color: 'var(--dirty)' };

export default function WatchReports() {
  const { settings } = useCC(); const cur = settings?.currency;
  const [days, setDays] = useState(30);
  const [months, setMonths] = useState(6);
  const [s] = useLive(['orders'], () => api(`/staff/watch-reports/staff?days=${days}`), [days]);
  const [g] = useLive(['orders', 'bookings'], () => api(`/staff/watch-reports/returns?months=${months}`), [months]);
  const [who, setWho] = useState<any>(null);
  const flagged = s ? s.people.filter((p: any) => p.flags > 0) : [];
  return (
    <>
      <PageHead title="Staff and guest watch" sub="Who gives away the most, and how many new guests come back." />

      <MonthlySummary />

      <section className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-h" style={{ flexWrap: 'wrap', gap: 8 }}>
          <h3>Discounts, comps, voids and refunds by person</h3>
          <select className="input" style={{ width: 'auto' }} value={days} onChange={(e) => setDays(Number(e.target.value))}>
            {[7, 14, 30, 60, 90].map((n) => <option key={n} value={n}>Last {n} days</option>)}
          </select>
        </div>
        <div className="panel-b dim" style={{ fontSize: 13 }}>
          Each amount is shown as a share of the sales that person rang. A cell is highlighted when someone's share is at least twice the team's
          and it happened {s?.minEvents ?? 3} or more times. A highlight is a reason to ask, not proof of a problem: a manager who handles
          complaints will comp more, for example.
        </div>
        {!s ? null : !s.people.length ? <div className="panel-b muted">No sales, discounts, comps, voids or refunds in this period.</div> : (
          <>
            {flagged.length > 0 && (
              <div className="panel-b" style={{ fontSize: 13.5 }}>
                <b>Worth a look:</b> {flagged.map((p: any) => `${p.name} (${METRICS.filter(([k]) => p[k].flag).map(([, l]) => l.toLowerCase()).join(', ')})`).join('; ')}.
              </div>
            )}
            <div style={scroll}>
              <table className="list" style={{ minWidth: 720 }}>
                <thead><tr><th>Who</th><th className="num">Sales</th>{METRICS.map(([k, l]) => <th key={k} className="num">{l}</th>)}</tr></thead>
                <tbody>
                  {s.people.map((p: any) => (
                    <tr key={p.userId} onClick={() => setWho(p)} style={{ cursor: 'pointer' }} title="See each one">
                      <td><b>{p.name}</b><div className="dim" style={{ fontSize: 12 }}>{p.checks} {p.checks === 1 ? 'check' : 'checks'}</div></td>
                      <td className="num">{money(p.salesCents, cur)}</td>
                      {METRICS.map(([k]) => (
                        <td key={k} className="num" style={p[k].flag ? flagCell : undefined} title={p[k].flag ? 'At least twice the team share' : undefined}>
                          {p[k].count ? <><b>{pctText(p[k].pct)}</b><div style={{ fontSize: 12 }} className={p[k].flag ? '' : 'dim'}>{p[k].count} · {money(p[k].cents, cur)}</div></> : <span className="dim">-</span>}
                        </td>
                      ))}
                    </tr>
                  ))}
                  <tr>
                    <td><b>Team</b><div className="dim" style={{ fontSize: 12 }}>{s.team.checks} checks</div></td>
                    <td className="num"><b>{money(s.team.salesCents, cur)}</b></td>
                    {METRICS.map(([k]) => <td key={k} className="num"><b>{pctText(s.team[k].pct)}</b><div className="dim" style={{ fontSize: 12 }}>{s.team[k].count} · {money(s.team[k].cents, cur)}</div></td>)}
                  </tr>
                </tbody>
              </table>
            </div>
            <div className="panel-b dim" style={{ fontSize: 12.5 }}>
              Sales are before discounts, from checks that were not voided, credited to the person who rang them. Discounts are on their checks;
              comps, voids and refunds are credited to the person who did them. Tap a person to see each one.
            </div>
          </>
        )}
      </section>

      {who && <PersonDetail person={who} days={days} cur={cur} onClose={() => setWho(null)} />}

      <WeekByWeek cur={cur} onPick={setWho} />

      <section className="panel">
        <div className="panel-h" style={{ flexWrap: 'wrap', gap: 8 }}>
          <h3>Do new guests come back?</h3>
          <select className="input" style={{ width: 'auto' }} value={months} onChange={(e) => setMonths(Number(e.target.value))}>
            {[3, 6, 9, 12].map((n) => <option key={n} value={n}>Last {n} months</option>)}
          </select>
        </div>
        <div className="panel-b dim" style={{ fontSize: 13 }}>
          Guests are grouped by the month of their first visit, then we count how many came back within 30, 60 and 90 days.
          Only guests we know are counted: orders with a customer on them, and bookings they showed up for.
          A dash means that time has not fully passed yet.
        </div>
        {!g ? null : (
          <div style={scroll}>
            <table className="list" style={{ minWidth: 520 }}>
              <thead><tr><th>First visit</th><th className="num">New guests</th>{WINDOWS.map((n) => <th key={n} className="num">Back in {n} days</th>)}</tr></thead>
              <tbody>
                {g.cohorts.map((c: any) => (
                  <tr key={c.month}>
                    <td>{monthName(c.month)}</td>
                    <td className="num">{c.newGuests}</td>
                    {WINDOWS.map((n) => <td key={n} className="num">{c[`back${n}`] === null ? <span className="dim">-</span> : <><b>{pctText(c[`pct${n}`])}</b><div className="dim" style={{ fontSize: 12 }}>{c[`back${n}`]} of {c.newGuests}</div></>}</td>)}
                  </tr>
                ))}
                <tr>
                  <td><b>All</b></td>
                  <td className="num"><b>{g.overall.newGuests}</b></td>
                  {WINDOWS.map((n) => <td key={n} className="num">{g.overall[`back${n}`] === null ? <span className="dim">-</span> : <><b>{pctText(g.overall[`pct${n}`])}</b><div className="dim" style={{ fontSize: 12 }}>{g.overall[`back${n}`]} of {g.overall[`base${n}`]}</div></>}</td>)}
                </tr>
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

const KIND: Record<string, string> = { discount: 'Discount', comp: 'Comp', void: 'Void', refund: 'Refund' };
const when = (ts: string) => (ts ? new Date(`${ts.replace(' ', 'T').slice(0, 19)}Z`).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');

// Every discount, comp, void and refund behind one person's row, from the same records as the totals.
function PersonDetail({ person, days, cur, onClose }: { person: any; days: number; cur?: string; onClose: () => void }) {
  const [d] = useLive(['orders'], () => api(`/staff/watch-reports/staff/${person.userId}?days=${days}`), [person.userId, days]);
  return (
    <Modal title={`${person.name}: last ${days} days`} onClose={onClose} width={680}>
      {!d ? <div className="muted">Loading…</div> : (
        <div className="stack">
          <div className="row wrap" style={{ gap: 14, fontSize: 13.5 }}>
            {METRICS.map(([k, l]) => <span key={k}>{l}: <b>{d.totals[k].count}</b> · {money(d.totals[k].cents, cur)}</span>)}
          </div>
          {!d.events.length ? <div className="muted">No discounts, comps, voids or refunds in this period.</div> : (
            <div style={scroll}>
              <table className="list" style={{ minWidth: 560 }}>
                <thead><tr><th>When</th><th>What</th><th>Check</th><th className="num">Amount</th><th>Why</th></tr></thead>
                <tbody>{d.events.map((e: any, i: number) => (
                  <tr key={`${e.kind}-${e.orderId}-${i}`}>
                    <td style={{ whiteSpace: 'nowrap' }}>{when(e.at)}</td>
                    <td><b>{KIND[e.kind] || e.kind}</b></td>
                    <td>{e.orderNumber ? `#${e.orderNumber}` : <span className="dim">-</span>}
                      {e.items.length > 0 && <div className="dim" style={{ fontSize: 12 }}>{e.items.map((it: any) => (it.qty > 1 ? `${it.qty} × ${it.name}` : it.name)).join(', ')}</div>}</td>
                    <td className="num">{money(e.amountCents, cur)}</td>
                    <td>{e.reason || (e.note ? '' : <span className="dim">No reason given</span>)}
                      {e.note && <div className="dim" style={{ fontSize: 12 }}>{e.note}</div>}
                      {e.approvedBy && <div className="dim" style={{ fontSize: 12 }}>Approved by {e.approvedBy}</div>}</td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          )}
          <span className="dim" style={{ fontSize: 12.5 }}>Discounts are the money off on checks this person rang (comps on those checks are listed separately). Voids are whole checks.</span>
          <MonthByMonth userId={person.userId} cur={cur} />
        </div>
      )}
    </Modal>
  );
}

/* The note owners get on the 1st of each month about last month, with its on/off switch. */
function MonthlySummary() {
  const toast = useToast();
  const { can } = useCC();
  const [m, reload] = useLive(['watchreports', 'settings'], () => api('/staff/watch-reports/monthly'), []);
  if (!m) return null;
  const toggle = (on: boolean) => api('/staff/settings', { method: 'PUT', body: { staff_watch_monthly: on ? '1' : '0' } })
    .then(() => { toast(on ? 'Monthly note turned on' : 'Monthly note turned off', 'ok'); reload(); }).catch((e) => toast(e.message, 'err'));
  const send = () => api('/staff/watch-reports/monthly/send', { method: 'POST', body: {} })
    .then((r) => { toast(r.sentNow ? 'Sent to the owners' : `${r.label} was already sent`, 'ok'); reload(); }).catch((e) => toast(e.message, 'err'));
  return (
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-h" style={{ flexWrap: 'wrap', gap: 8 }}><h3>Monthly note: {m.label}</h3></div>
      <div className="panel-b stack">
        <div style={{ fontSize: 14.5 }}>{m.text}</div>
        <label className="row" style={{ fontSize: 13.5 }}>
          <input type="checkbox" checked={m.enabled} onChange={(e) => toggle(e.target.checked)} />
          <span className="grow">Send the owners this note on the 1st of each month (after 9am)</span>
        </label>
        <div className="row" style={{ fontSize: 12.5 }}>
          <span className="dim grow">{m.sent ? `Sent for ${m.label}${m.sentAt ? ` on ${new Date(`${m.sentAt.replace(' ', 'T')}Z`).toLocaleDateString()}` : ''}.` : `Not sent yet for ${m.label}.`} It uses the same rules as the table below, for the whole of last month.</span>
          {can('owner') && !m.sent && <button className="btn sm" onClick={send}>Send it now</button>}
        </div>
      </div>
    </section>
  );
}

/* One person month by month: a small chart per kind (their share of sales against the team's) and a table. */
function ShareChart({ rows, k }: { rows: any[]; k: string }) {
  const W = 280; const H = 84; const P = 6;
  const vals = rows.flatMap((r) => [r[k].pct, r[k].teamPct]).filter((v) => v !== null && v !== undefined) as number[];
  const top = Math.max(1, ...vals);
  const x = (i: number) => P + (rows.length === 1 ? (W - 2 * P) / 2 : (i * (W - 2 * P)) / (rows.length - 1));
  const y = (v: number) => H - P - (v / top) * (H - 2 * P);
  // Lines break at months with nothing to show (no sales), so an empty month never looks like a zero.
  const runs = (get: (r: any) => number | null) => {
    const out: string[][] = []; let cur: string[] = [];
    rows.forEach((r, i) => { const v = get(r); if (v === null || v === undefined) { if (cur.length) out.push(cur); cur = []; } else cur.push(`${x(i)},${y(v)}`); });
    if (cur.length) out.push(cur);
    return out;
  };
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} role="img" aria-label="Share of sales by month, this person against the team">
      <line x1={P} x2={W - P} y1={H - P} y2={H - P} stroke="var(--line)" />
      {runs((r) => r[k].teamPct).map((pts, i) => (pts.length > 1
        ? <polyline key={`t${i}`} fill="none" stroke="currentColor" strokeOpacity={0.35} strokeWidth={2} strokeDasharray="4 3" points={pts.join(' ')} />
        : <circle key={`t${i}`} cx={pts[0].split(',')[0]} cy={pts[0].split(',')[1]} r={2.5} fill="currentColor" fillOpacity={0.35} />))}
      {runs((r) => r[k].pct).map((pts, i) => (pts.length > 1
        ? <polyline key={`p${i}`} fill="none" stroke="var(--accent)" strokeWidth={2} points={pts.join(' ')} />
        : null))}
      {rows.map((r, i) => (r[k].pct === null ? null : (
        <circle key={i} cx={x(i)} cy={y(r[k].pct)} r={r[k].flag ? 4.5 : 3} fill={r[k].flag ? 'var(--dirty)' : 'var(--accent)'}>
          <title>{`${monthName(r.month)}: ${pctText(r[k].pct)} (team ${pctText(r[k].teamPct)})${r[k].flag ? ', stood out' : ''}`}</title>
        </circle>
      )))}
    </svg>
  );
}

function MonthByMonth({ userId, cur }: { userId: number; cur?: string }) {
  const [n, setN] = useState(12);
  const [t] = useLive(['orders', 'watchreports'], () => api(`/staff/watch-reports/staff/${userId}/trend?months=${n}`), [userId, n]);
  return (
    <div className="stack" style={{ marginTop: 8 }}>
      <div className="row" style={{ gap: 8, alignItems: 'center' }}>
        <h4 className="grow" style={{ margin: 0 }}>Month by month</h4>
        <select className="input" style={{ width: 'auto' }} value={n} onChange={(e) => setN(Number(e.target.value))}>
          {[6, 12, 24].map((m) => <option key={m} value={m}>Last {m} months</option>)}
        </select>
      </div>
      {!t ? <div className="muted">Loading…</div> : (
        <>
          <div className="dim" style={{ fontSize: 13 }}>
            {t.flaggedMonths ? `Stood out in ${t.flaggedMonths} of the last ${t.months} months.` : `Did not stand out in any of the last ${t.months} months.`}{' '}
            The solid line is this person's share of their sales, the dashed line is the team's. A red dot is a month they stood out
            (at least twice the team share, {t.minEvents} or more times). Months with no sales are left blank.
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 }}>
            {METRICS.map(([k, l]) => (
              <div key={k} className="panel" style={{ padding: 8 }}>
                <div style={{ fontSize: 13, fontWeight: 600 }}>{l}</div>
                <ShareChart rows={t.trend} k={k} />
              </div>
            ))}
          </div>
          <div style={scroll}>
            <table className="list" style={{ minWidth: 620 }}>
              <thead><tr><th>Month</th><th className="num">Sales</th>{METRICS.map(([k, l]) => <th key={k} className="num">{l}</th>)}<th className="num">Notes</th></tr></thead>
              <tbody>{[...t.trend].reverse().map((r: any) => (
                <tr key={r.month}>
                  <td style={{ whiteSpace: 'nowrap' }}>{monthName(r.month)}{r.partial && <div className="dim" style={{ fontSize: 12 }}>so far</div>}</td>
                  <td className="num">{r.hasSales ? money(r.salesCents, cur) : <span className="dim">No sales</span>}</td>
                  {METRICS.map(([k]) => (
                    <td key={k} className="num" style={r[k].flag ? flagCell : undefined}>
                      {r[k].count || r.hasSales ? <><b>{pctText(r[k].pct)}</b><div style={{ fontSize: 12 }} className={r[k].flag ? '' : 'dim'}>{r[k].count} · {money(r[k].cents, cur)} · team {pctText(r[k].teamPct)}</div></> : <span className="dim">-</span>}
                    </td>
                  ))}
                  <td className="num">{r.notes ? <b title="Private manager notes for this month">{r.notes}</b> : <span className="dim">-</span>}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
          <ManagerNotes userId={userId} months={[...t.trend].reverse().map((r: any) => r.month)} />
        </>
      )}
    </div>
  );
}

const dayText = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

/* Private notes on this person's months, for managers and owners only: the person never sees them. */
function ManagerNotes({ userId, months }: { userId: number; months: string[] }) {
  const toast = useToast();
  const [d, reload] = useLive(['watchreports'], () => api(`/staff/watch-reports/staff/${userId}/notes`), [userId]);
  const [month, setMonth] = useState(months[0] || '');
  const [talkedOn, setTalkedOn] = useState('');
  const [followUpOn, setFollowUpOn] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  if (!d) return null;
  const add = () => {
    if (!text.trim()) { toast('Write a note first', 'err'); return; }
    setBusy(true);
    api(`/staff/watch-reports/staff/${userId}/notes`, { method: 'POST', body: { month, text, talkedOn: talkedOn || null, followUpOn: followUpOn || null } })
      .then(() => { toast(followUpOn ? `Note saved. We'll remind you on ${dayText(followUpOn)}.` : 'Note saved', 'ok'); setText(''); setTalkedOn(''); setFollowUpOn(''); reload(); })
      .catch((e) => toast(e.message, 'err')).finally(() => setBusy(false));
  };
  const remove = (n: any) => {
    if (!confirm('Delete this note?')) return;
    api(`/staff/watch-reports/notes/${n.id}`, { method: 'DELETE' }).then(() => { toast('Note deleted', 'ok'); reload(); }).catch((e) => toast(e.message, 'err'));
  };
  const closeFollowUp = (n: any, action: 'done' | 'dismiss') => {
    api(`/staff/watch-reports/notes/${n.id}/follow-up`, { method: 'POST', body: { action } })
      .then(() => { toast(action === 'done' ? 'Follow-up marked done' : 'Follow-up dismissed', 'ok'); reload(); }).catch((e) => toast(e.message, 'err'));
  };
  const tomorrow = (() => { const t = new Date(); t.setDate(t.getDate() + 1); return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`; })();
  return (
    <div className="stack" style={{ marginTop: 8 }}>
      <h4 style={{ margin: 0 }}>Manager notes</h4>
      <div className="dim" style={{ fontSize: 13 }}>
        Private notes for managers and owners, for example a talk you had about comps. {d.name} never sees these.
        Pick a "check again on" date and you get a phone reminder that day (the reminder never shows the note).
      </div>
      {d.canAdd && (
        <div className="stack" style={{ gap: 6 }}>
          <div className="row wrap" style={{ gap: 8 }}>
            <label className="stack" style={{ gap: 2, fontSize: 12.5 }}>Month
              <select className="input" style={{ width: 'auto' }} value={month} onChange={(e) => setMonth(e.target.value)}>
                {months.map((m) => <option key={m} value={m}>{monthName(m)}</option>)}
              </select>
            </label>
            <label className="stack" style={{ gap: 2, fontSize: 12.5 }}>Talked on (optional)
              <input className="input" type="date" style={{ width: 'auto' }} value={talkedOn} onChange={(e) => setTalkedOn(e.target.value)} />
            </label>
            <label className="stack" style={{ gap: 2, fontSize: 12.5 }}>Check again on (optional)
              <input className="input" type="date" style={{ width: 'auto' }} min={tomorrow} value={followUpOn} onChange={(e) => setFollowUpOn(e.target.value)} />
            </label>
          </div>
          <textarea className="input" rows={2} maxLength={1000} placeholder="What you talked about and what you agreed" value={text} onChange={(e) => setText(e.target.value)} />
          <div className="row"><span className="dim grow" style={{ fontSize: 12 }}>{text.length}/1000</span><button className="btn sm" disabled={busy} onClick={add}>Save note</button></div>
        </div>
      )}
      {!d.notes.length ? <div className="muted" style={{ fontSize: 13 }}>No notes yet.</div> : (
        <div className="stack" style={{ gap: 6 }}>
          {d.notes.map((n: any) => (
            <div key={n.id} className="panel" style={{ padding: 8 }}>
              <div className="row" style={{ gap: 8, fontSize: 12.5 }}>
                <b className="grow">{monthName(n.month)}{n.talkedOn ? ` · talked on ${dayText(n.talkedOn)}` : ''}</b>
                <span className="dim">{n.by || 'Someone'}</span>
                {n.canDelete && <button className="btn sm ghost" onClick={() => remove(n)}>Delete</button>}
              </div>
              <div style={{ fontSize: 14, whiteSpace: 'pre-wrap', marginTop: 4 }}>{n.text}</div>
              {n.followUpOn && (
                <div className="row wrap" style={{ gap: 8, fontSize: 12.5, marginTop: 6 }}>
                  <span className={`chip ${n.followUpStatus === 'due' ? 'amber' : n.followUpStatus === 'done' ? 'teal' : ''}`}>
                    {n.followUpStatus === 'done' ? `Followed up${n.followUpClosedBy ? ` (${n.followUpClosedBy})` : ''}` : n.followUpStatus === 'dismissed' ? 'Follow-up dismissed' : n.followUpStatus === 'due' ? 'Follow up now' : 'Check again'} · {dayText(n.followUpOn)}
                  </span>
                  {n.canDelete && (n.followUpStatus === 'due' || n.followUpStatus === 'waiting') && <>
                    <button className="btn sm" onClick={() => closeFollowUp(n, 'done')}>Done</button>
                    <button className="btn sm ghost" onClick={() => closeFollowUp(n, 'dismiss')}>Dismiss</button>
                  </>}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ---------- voids, refunds and comps by person, week by week ---------- */
const WEEK_KINDS: [string, string][] = [['void', 'Voids'], ['refund', 'Refunds'], ['comp', 'Comps']];
const KIND_WORD: Record<string, string> = { void: 'void', refund: 'refund', comp: 'comp' };
const weekLabel = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
const whyText = (r: any) => (r.kind === 'refund' ? (r.reason || 'No reason given') : reasonName(r.reason));
function WeekByWeek({ cur, onPick }: { cur?: string; onPick: (p: any) => void }) {
  const [weeks, setWeeks] = useState(4);
  const [d] = useLive(['orders'], () => api(`/staff/watch-reports/weeks?weeks=${weeks}`), [weeks]);
  const [open, setOpen] = useState<string | null>(null);
  const shown = d ? d.byWeek.find((w: any) => w.start === open) : null;
  const loaded = Boolean(d);
  useEffect(() => { if (loaded && window.location.hash === '#weeks') document.getElementById('weeks')?.scrollIntoView({ block: 'start' }); }, [loaded]);
  return (
    <section className="panel" style={{ marginBottom: 16 }} id="weeks">
      <div className="panel-h" style={{ flexWrap: 'wrap', gap: 8 }}>
        <h3>Voids, refunds and comps week by week</h3>
        <select className="input" style={{ width: 'auto' }} value={weeks} onChange={(e) => setWeeks(Number(e.target.value))}>
          {[1, 2, 4, 6, 8, 12].map((n) => <option key={n} value={n}>Last {n} {n === 1 ? 'week' : 'weeks'}</option>)}
        </select>
      </div>
      <div className="panel-b dim" style={{ fontSize: 13 }}>
        Each person's voids, refunds and comps for every week (weeks start on your payroll day), with their most common reasons.
        A week is highlighted when someone's share of their own sales was at least twice the team's and it happened {d?.minEvents ?? 3} or more times.
        Tap a week to see it in full.
      </div>
      {!d ? null : !d.period.people.length ? <div className="panel-b muted">No voids, refunds or comps in these weeks.</div> : (
        <>
          <div style={scroll}>
            <table className="list" style={{ minWidth: 640 }}>
              <thead><tr><th>Who</th>{WEEK_KINDS.map(([k, l]) => <th key={k} className="num">{l}</th>)}
                {d.byWeek.slice().reverse().map((w: any) => <th key={w.start} className="num"><button className="btn ghost sm" onClick={() => setOpen(open === w.start ? null : w.start)}>{weekLabel(w.start)}{w.partial ? ' (so far)' : ''}</button></th>)}
                <th>Top reasons</th></tr></thead>
              <tbody>
                {d.period.people.map((p: any) => (
                  <tr key={p.userId}>
                    <td><button className="btn ghost sm" style={{ padding: 0 }} onClick={() => onPick(p)}><b>{p.name}</b></button>
                      {p.flaggedWeeks > 0 && <div style={{ fontSize: 12, color: 'var(--dirty)' }}>Stood out {p.flaggedWeeks} {p.flaggedWeeks === 1 ? 'week' : 'weeks'}</div>}</td>
                    {WEEK_KINDS.map(([k]) => (
                      <td key={k} className="num" style={p[k].flag ? flagCell : undefined}>
                        {p[k].count ? <><b>{p[k].count}</b><div style={{ fontSize: 12 }} className={p[k].flag ? '' : 'dim'}>{money(p[k].cents, cur)} · {pctText(p[k].pct)}</div></> : <span className="dim">-</span>}
                      </td>
                    ))}
                    {p.byWeek.slice().reverse().map((w: any) => (
                      <td key={w.start} className="num" style={w.flags ? flagCell : undefined}>
                        {w.void + w.refund + w.comp ? <><b>{w.void + w.refund + w.comp}</b><div style={{ fontSize: 12 }} className={w.flags ? '' : 'dim'}>{money(w.cents, cur)}</div></> : <span className="dim">-</span>}
                      </td>
                    ))}
                    <td style={{ fontSize: 12.5 }}>{p.reasons.map((r: any) => `${whyText(r)} (${r.count} ${KIND_WORD[r.kind]}${r.count === 1 ? '' : 's'})`).join(', ')}</td>
                  </tr>
                ))}
                <tr>
                  <td><b>Team</b></td>
                  {WEEK_KINDS.map(([k]) => <td key={k} className="num"><b>{d.period.team[k].count}</b><div className="dim" style={{ fontSize: 12 }}>{money(d.period.team[k].cents, cur)} · {pctText(d.period.team[k].pct)}</div></td>)}
                  {d.byWeek.slice().reverse().map((w: any) => <td key={w.start} className="num">{WEEK_KINDS.reduce((a, [k]) => a + w.team[k].count, 0) || <span className="dim">-</span>}</td>)}
                  <td style={{ fontSize: 12.5 }}>{d.period.team.reasons.map((r: any) => `${whyText(r)} (${r.count})`).join(', ')}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <div className="panel-b dim" style={{ fontSize: 12.5 }}>
            The share is the amount as a part of the sales that person rang. Every void and comp also shows on the Voids and comps page, with who approved it.
          </div>
        </>
      )}
      {shown && (
        <Modal title={`Week of ${weekLabel(shown.start)}${shown.partial ? ' (so far)' : ''}`} onClose={() => setOpen(null)} width={640}>
          {!shown.people.length ? <div className="muted">No voids, refunds or comps that week.</div> : (
            <div style={scroll}>
              <table className="list" style={{ minWidth: 520 }}>
                <thead><tr><th>Who</th><th className="num">Sales</th>{WEEK_KINDS.map(([k, l]) => <th key={k} className="num">{l}</th>)}</tr></thead>
                <tbody>
                  {shown.people.map((p: any) => (
                    <tr key={p.userId}>
                      <td><b>{p.name}</b><div className="dim" style={{ fontSize: 12 }}>{p.reasons.map((r: any) => `${whyText(r)} (${r.count})`).join(', ')}</div></td>
                      <td className="num">{money(p.salesCents, cur)}</td>
                      {WEEK_KINDS.map(([k]) => (
                        <td key={k} className="num" style={p[k].flag ? flagCell : undefined}>
                          {p[k].count ? <><b>{pctText(p[k].pct)}</b><div style={{ fontSize: 12 }} className={p[k].flag ? '' : 'dim'}>{p[k].count} · {money(p[k].cents, cur)}</div></> : <span className="dim">-</span>}
                        </td>
                      ))}
                    </tr>
                  ))}
                  <tr><td><b>Team</b></td><td className="num"><b>{money(shown.team.salesCents, cur)}</b></td>
                    {WEEK_KINDS.map(([k]) => <td key={k} className="num"><b>{pctText(shown.team[k].pct)}</b><div className="dim" style={{ fontSize: 12 }}>{shown.team[k].count} · {money(shown.team[k].cents, cur)}</div></td>)}</tr>
                </tbody>
              </table>
            </div>
          )}
        </Modal>
      )}
    </section>
  );
}
