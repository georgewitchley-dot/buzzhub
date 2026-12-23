// Round 46: "Check the schedule". For a week of the schedule: people scheduled each hour against what the store
// usually sells then (last 8 weeks), with the hours that look short-handed or over-staffed.
import { useState } from 'react';
import { api, money } from '../lib';
import { useCC, useLive } from './CommandCenter';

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
  const [d] = useLive(['shifts'], () => api(`/staff/schedule-check${week ? `?weekStart=${week}` : ''}`), [week]);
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
