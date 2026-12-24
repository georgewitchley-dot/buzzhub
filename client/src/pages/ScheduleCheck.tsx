// Round 46: "Check the schedule". For a week of the schedule: people scheduled each hour against what the store
// usually sells then (last 8 weeks), with the hours that look short-handed or over-staffed.
import { useState } from 'react';
import { api, money } from '../lib';
import { useCC, useLive } from './CommandCenter';
import { useToast } from '../ui';

const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const nice = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC' });
const short = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
const hr = (h: number) => `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? 'AM' : 'PM'}`;
const hrShort = (h: number) => `${h % 12 === 0 ? 12 : h % 12}${h < 12 ? 'a' : 'p'}`;
const ppl = (n: number) => `${n} ${n === 1 ? 'person' : 'people'}`;

export function ScheduleCheck() {
  const { settings } = useCC();
  const cur = settings.currency;
  const [week, setWeek] = useState('');
  const [d, reload] = useLive(['shifts'], () => api(`/staff/schedule-check${week ? `?weekStart=${week}` : ''}`), [week]);
  const [showGrid, setShowGrid] = useState(false);
  if (!d) return null;
  const next = addDays(d.thisWeek, 7);
  const label = d.weekStart === d.thisWeek ? 'This week' : d.weekStart === next ? 'Next week' : `Week of ${nice(d.weekStart)}`;
  const flagged = d.days.filter((x: any) => x.flags.length);
  const cells = d.days.flatMap((x: any) => x.hours);
  const lo = cells.length ? Math.min(...cells.map((c: any) => c.h)) : 0;
  const hi = cells.length ? Math.max(...cells.map((c: any) => c.h)) : -1;
  const hours = Array.from({ length: Math.max(0, hi - lo + 1) }, (_, i) => lo + i);
  return (
    <section className="panel" style={{ marginTop: 18 }}>
      <div className="panel-h"><h3 className="grow">Check the schedule against sales</h3>
        <div className="row" style={{ gap: 6 }}>
          <button className="btn sm" onClick={() => setWeek(addDays(d.weekStart, -7))}>Earlier</button>
          <button className={`btn sm ${d.weekStart === d.thisWeek ? 'primary' : ''}`} onClick={() => setWeek(d.thisWeek)}>This week</button>
          <button className={`btn sm ${d.weekStart === next ? 'primary' : ''}`} onClick={() => setWeek(next)}>Next week</button>
          <button className="btn sm" onClick={() => setWeek(addDays(d.weekStart, 7))}>Later</button>
        </div>
      </div>
      <div className="panel-b stack" style={{ gap: 10 }}>
        <span className="muted" style={{ fontSize: 13.5 }}>
          <b>{label}</b> ({nice(d.weekStart)} to {nice(d.weekEnd)}). Compares the people scheduled each hour with what you usually sell at that time (average of the last {d.weeks} weeks).
        </span>
        {!d.shifts ? <div className="muted">Nothing is scheduled for this week yet. Add shifts above, then check again.</div>
          : d.typicalCents === null || d.typicalCents <= 0 ? <div className="muted">There are no sales in the last {d.weeks} weeks to compare with yet.</div> : (
            <>
              <div style={{ fontSize: 14.5 }}>
                Across this week you usually sell about <b>{money(d.typicalCents, cur)}</b> an hour for each person scheduled.{' '}
                {!d.few && !d.many ? <b>Every hour looks about right.</b> : <>
                  {d.few > 0 && <span className="chip rose" style={{ marginRight: 6 }}>{d.few} hour{d.few === 1 ? '' : 's'} with too few people</span>}
                  {d.many > 0 && <span className="chip amber">{d.many} hour{d.many === 1 ? '' : 's'} with more people than sales</span>}
                </>}
              </div>
              {flagged.map((x: any) => (
                <div key={x.date} className="stack" style={{ gap: 4 }}>
                  <b>{nice(x.date)}</b>
                  {x.flags.map((f: any) => (
                    <div key={f.h} className="row wrap" style={{ gap: 8, fontSize: 14 }}>
                      <span className={`chip ${f.flag === 'few' ? 'rose' : 'amber'}`}>{f.label}</span>
                      <span>{hr(f.h)}–{hr((f.h + 1) % 24)}: {f.people ? ppl(f.people) : 'nobody'} scheduled, you usually sell {money(f.cents, cur)}
                        {f.perPerson !== null && <> ({money(f.perPerson, cur)} a person)</>}.{' '}
                        <span className="muted">{f.flag === 'few' ? `Think about adding ${f.change === 1 ? 'one more person' : `about ${f.change} more people`}.` : `You could probably do with ${f.change === 1 ? 'one person' : `${f.change} people`} fewer.`}</span>
                      </span>
                    </div>
                  ))}
                </div>
              ))}
            </>
          )}
        {d.shifts > 0 && d.labor && <LaborForecast l={d.labor} cur={cur} reload={reload} />}
        {hours.length > 0 && <button className="btn sm ghost" style={{ alignSelf: 'flex-start' }} onClick={() => setShowGrid(!showGrid)}>{showGrid ? 'Hide the week grid' : 'Show the week grid'}</button>}
        {showGrid && hours.length > 0 && (
          <div style={{ overflowX: 'auto' }}>
            <table className="list" style={{ fontSize: 12.5 }}>
              <thead><tr><th />{hours.map((h) => <th key={h} className="num" style={{ textAlign: 'center', padding: '4px 3px' }}>{hrShort(h)}</th>)}</tr></thead>
              <tbody>{d.days.map((x: any) => (
                <tr key={x.date}><td><b>{short(x.date)}</b></td>
                  {hours.map((h) => {
                    const c = x.hours.find((y: any) => y.h === h);
                    const bg = c?.flag === 'few' ? 'rgba(242, 102, 122, .22)' : c?.flag === 'many' ? 'rgba(var(--accent-rgb), .22)' : undefined;
                    return <td key={h} title={c ? `${hr(h)}: ${ppl(c.people)} scheduled, usually ${money(c.cents, cur)}${c.flag ? ` (${c.flag === 'few' ? 'too few people' : 'more people than sales'})` : ''}` : undefined}
                      style={{ textAlign: 'center', padding: '4px 3px', background: bg }}>{c ? c.people : ''}</td>;
                  })}
                </tr>
              ))}</tbody>
            </table>
            <span className="dim" style={{ fontSize: 12 }}>Numbers are people scheduled. Red: too few people for the usual sales. Yellow: more people than the sales need. Hover for the usual sales.</span>
          </div>
        )}
      </div>
    </section>
  );
}

// Round 47: labor forecast for the week: scheduled hours x pay rates (overtime and premium days included, like payroll)
// against what the store usually sells each day, with labor % against the labor target.
const pctText = (p: number | null) => (p === null ? '–' : `${p}%`);
function LaborForecast({ l, cur, reload }: { l: any; cur: string; reload: () => void }) {
  const w = l.week;
  const hrsText = (h: number) => `${h} h`;
  return (
    <div className="stack" style={{ gap: 6, borderTop: '1px solid var(--line)', paddingTop: 10 }}>
      <b>Labor forecast</b>
      <div style={{ fontSize: 14.5 }}>
        {w.pct === null ? <>The scheduled shifts cost about <b>{money(w.laborCents, cur)}</b>. There are no usual sales to compare with yet.</>
          : <>The scheduled shifts cost about <b>{money(w.laborCents, cur)}</b> against usual sales of {money(w.salesCents, cur)}: labor <b>{w.pct}%</b> of sales.{' '}
            {w.over ? <span className="chip rose">Over your {l.targetPct}% target</span> : <span className="chip teal">Within your {l.targetPct}% target</span>}</>}
      </div>
      {(w.overtimeHours > 0 || w.premiumCents > 0) && (
        <span className="muted" style={{ fontSize: 13 }}>
          Includes {w.overtimeHours > 0 ? `${w.overtimeHours} overtime hours at time and a half (past ${l.overtimeAfter} hours a week)` : ''}{w.overtimeHours > 0 && w.premiumCents > 0 ? ' and ' : ''}{w.premiumCents > 0 ? `${money(w.premiumCents, cur)} of premium day pay` : ''}.
        </span>
      )}
      {l.noRate.length > 0 && (
        <span className="muted" style={{ fontSize: 13 }}>
          <span className="chip amber" style={{ marginRight: 6 }}>No pay rate</span>
          {l.noRate.map((p: any) => `${p.name} (${hrsText(p.hours)})`).join(', ')}: counted in the hours but not the cost. Add a pay rate in Team to include them.
        </span>
      )}
      <div style={{ overflowX: 'auto' }}>
        <table className="list" style={{ fontSize: 13.5 }}>
          <thead><tr><th>Day</th><th className="num">Hours</th><th className="num">Labor cost</th><th className="num">Usual sales</th><th className="num">Labor %</th></tr></thead>
          <tbody>
            {l.days.map((x: any) => (
              <tr key={x.date}><td>{short(x.date)}</td><td className="num">{x.hours}</td><td className="num">{money(x.laborCents, cur)}</td><td className="num">{money(x.salesCents, cur)}</td>
                <td className="num">{x.over ? <span className="chip rose">{pctText(x.pct)}</span> : pctText(x.pct)}</td></tr>
            ))}
            <tr><td><b>Week</b></td><td className="num"><b>{w.hours}</b></td><td className="num"><b>{money(w.laborCents, cur)}</b></td><td className="num"><b>{money(w.salesCents, cur)}</b></td>
              <td className="num"><b>{pctText(w.pct)}</b></td></tr>
          </tbody>
        </table>
      </div>
      <LaborCuts l={l} cur={cur} reload={reload} />
    </div>
  );
}

// Round 48: "Cut here" suggestions for the days over the labor target: which shifts to shorten (end earlier or start
// later, 30 minutes at a time) without leaving an hour short-handed.
const t12 = (stamp: string) => { const [h, m] = stamp.slice(11, 16).split(':').map(Number); return `${h % 12 === 0 ? 12 : h % 12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h < 12 ? 'am' : 'pm'}`; };
function cutText(c: any, day: string, cur: string) {
  const first = String(c.name || '').split(' ')[0];
  const what = c.newStart === c.start ? `Cut ${first}'s ${day} shift to end at ${t12(c.newEnd)} instead of ${t12(c.end)}`
    : c.newEnd === c.end ? `Start ${first}'s ${day} shift at ${t12(c.newStart)} instead of ${t12(c.start)}`
      : `Cut ${first}'s ${day} shift to ${t12(c.newStart)}–${t12(c.newEnd)} instead of ${t12(c.start)}–${t12(c.end)}`;
  return `${what}: saves ${money(c.savesCents, cur)}, labor ${pctText(c.pct)}`;
}
/** Round 48: apply suggested cuts one after the other (each changes that shift's times on the schedule). Returns how
 *  many were applied; the first problem stops it and is shown. */
export async function applyCuts(cuts: any[], toast: any) {
  let n = 0;
  for (const c of cuts) {
    try {
      const r = await api(`/staff/schedule/${c.scheduleId}`, { method: 'PUT', body: { start: c.newStart, end: c.newEnd } });
      n += 1;
      if (r.warnings?.length) toast(`Changed, but check: ${r.warnings.join(', ')}`, 'err');
      if (r.notice) toast(r.notice, 'ok');
    } catch (e: any) { toast(e.message, 'err'); break; }
  }
  if (n) toast(n === 1 ? 'Shift shortened' : `${n} shifts shortened`, 'ok');
  return n;
}

function LaborCuts({ l, cur, reload }: { l: any; cur: string; reload: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const over = l.days.filter((x: any) => x.over);
  if (!over.length) return null;
  const apply = async (cuts: any[]) => { setBusy(true); await applyCuts(cuts, toast); setBusy(false); reload(); };
  return (
    <div className="stack" style={{ gap: 6, marginTop: 6 }}>
      <b>Where to cut</b>
      <span className="muted" style={{ fontSize: 13 }}>
        For each day over your {l.targetPct}% target: shifts to shorten in half-hour steps, starting with the hours that have more people than sales.
        None of these leaves an hour with too few people, and no shift goes under 3 hours. Press Apply to change the shift, then the check runs again.
      </span>
      {over.map((x: any) => (
        <div key={x.date} className="stack" style={{ gap: 3 }}>
          <span className="row" style={{ fontSize: 14, gap: 6 }}><b>{nice(x.date)}</b> <span className="chip rose">{pctText(x.pct)}</span>{x.cuts.length > 0 && <> → {x.afterPct !== null && x.afterPct <= l.targetPct ? <span className="chip teal">{pctText(x.afterPct)}</span> : <span className="chip amber">{pctText(x.afterPct)}</span>}</>}
            {x.cuts.length > 1 && <button className="btn sm" disabled={busy} onClick={() => apply(x.cuts)}>Apply all for {x.name}</button>}</span>
          {x.cuts.map((c: any) => (
            <div key={c.scheduleId} className="row" style={{ fontSize: 14, gap: 8 }}><span className="grow">• {cutText(c, x.name, cur)}</span>
              <button className="btn sm ghost" disabled={busy} onClick={() => apply([c])}>Apply</button></div>
          ))}
          {x.cuts.length === 0 && <div className="muted" style={{ fontSize: 13.5 }}>No shift can be cut without leaving an hour short-handed.</div>}
          {x.stillOverCents > 0 && <div className="muted" style={{ fontSize: 13.5 }}>{x.cuts.length ? 'Even after these cuts, the' : 'The'} day is still over the target by {money(x.stillOverCents, cur)}.</div>}
        </div>
      ))}
    </div>
  );
}
