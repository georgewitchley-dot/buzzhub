// Scheduled vs worked (Shifts page, managers and owners): for one pay week (last week first), how many hours each
// person was scheduled and how many they worked, what the difference cost, missed shifts, shifts worked with nothing
// on the schedule, and late or early punches. Largest cost over first.
import { useState } from 'react';
import { api, money } from '../lib';
import { useCC, useLive } from './CommandCenter';

const dayName = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const signed = (h: number) => `${h > 0 ? '+' : ''}${h}`;

export function ScheduledVsWorked() {
  const { settings } = useCC(); const cur = settings?.currency;
  const [week, setWeek] = useState<string | null>(null);
  const [d] = useLive(['shifts', 'settings'], () => api(`/staff/schedule-vs-worked${week ? `?week=${week}` : ''}`).catch(() => null), [week]);
  if (!d) return null;
  const t = d.totals;
  return (
    <section className="panel" style={{ marginTop: 16 }}>
      <div className="panel-h" style={{ flexWrap: 'wrap', gap: 8 }}>
        <h3 className="grow">Scheduled vs worked: {d.lastWeek ? 'last week' : 'week of'} {dayName(d.weekStart)}–{dayName(d.weekEnd)}</h3>
        <button className="btn sm ghost" onClick={() => setWeek(d.prevWeek)}>Week before</button>
        {d.nextWeek && <button className="btn sm ghost" onClick={() => setWeek(d.nextWeek)}>Week after</button>}
      </div>
      <div className="panel-b" style={{ fontSize: 14 }}><b>{t.line}</b>
        <div className="dim" style={{ fontSize: 12.5, marginTop: 4 }}>
          Worked hours and pay are the same as payroll (overtime after {d.overtimeAfter} hours at time and a half; tips and holiday pay not included).
          Late means clocked in more than {d.lateAfterMinutes} minutes after the shift started; early means clocked out more than {d.earlyByMinutes} minutes before it ended.
        </div>
      </div>
      {d.people.length > 0 && (
        <table className="list">
          <thead><tr><th>Person</th><th className="num">Scheduled</th><th className="num">Worked</th><th className="num">Difference</th><th className="num">Cost</th></tr></thead>
          <tbody>
            {d.people.map((p: any) => (
              <tr key={p.userId}>
                <td><b>{p.name}</b>{p.stillOn && <span className="chip amber" style={{ marginLeft: 6 }}>Still clocked in</span>}<div style={{ fontSize: 13 }}>{p.line}</div></td>
                <td className="num">{p.scheduledHours} h</td>
                <td className="num">{p.workedHours} h</td>
                <td className="num"><b>{signed(p.diffHours)} h</b></td>
                <td className="num">{p.rateCents ? <span style={p.diffCents > 0 ? { fontWeight: 600 } : undefined}>{p.diffCents > 0 ? '+' : p.diffCents < 0 ? '−' : ''}{money(Math.abs(p.diffCents), cur)}</span> : <span className="dim" style={{ fontSize: 12 }}>No pay rate</span>}</td>
              </tr>
            ))}
            <tr>
              <td><b>Team</b></td><td className="num">{t.scheduledHours} h</td><td className="num">{t.workedHours} h</td><td className="num"><b>{signed(t.diffHours)} h</b></td>
              <td className="num"><b>{t.diffCents > 0 ? '+' : t.diffCents < 0 ? '−' : ''}{money(Math.abs(t.diffCents), cur)}</b></td>
            </tr>
          </tbody>
        </table>
      )}
    </section>
  );
}
