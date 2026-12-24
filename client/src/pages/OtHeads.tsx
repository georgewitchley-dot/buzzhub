// Overtime coming up (Shifts page, managers and owners): everyone on the clock who will go into overtime this week if
// they work to the end of their shift today, with what it costs and whether it was approved ahead.
import { Link } from 'react-router-dom';
import { api, money } from '../lib';
import { useToast } from '../ui';
import { useCC, useLive } from './CommandCenter';

export function OvertimeHeadsUp() {
  const { settings } = useCC(); const cur = settings?.currency;
  const toast = useToast();
  const [d, reload] = useLive(['shifts', 'settings'], () => api('/staff/overtime-heads-up').catch(() => null), []);
  if (!d || !d.people.length) return null;
  const check = () => api('/staff/overtime-heads-up/check', { method: 'POST', body: {} })
    .then((r) => { toast(r.sent ? `Alert sent for ${r.sent} ${r.sent === 1 ? 'person' : 'people'}` : 'Everyone here was already alerted or approved', 'ok'); reload(); })
    .catch((e) => toast(e.message, 'err'));
  return (
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-h" style={{ flexWrap: 'wrap', gap: 8 }}>
        <h3 className="grow">Overtime coming up</h3>
        <button className="btn sm" onClick={check}>Check now</button>
      </div>
      <div className="panel-b dim" style={{ fontSize: 13 }}>
        Overtime starts at {d.overtimeAt} hours a week. Costs are time and a half of each person's hourly rate.
        {d.alertsOn ? ' Managers get one phone alert per person per week, unless the overtime was approved ahead.' : ' Overtime phone alerts are off in Settings.'}
        {' '}<Link to="/overtime-requests">Overtime requests</Link>
      </div>
      <table className="list">
        <tbody>
          {d.people.map((p: any) => (
            <tr key={p.userId}>
              <td>
                <b>{p.name}</b>{' '}
                {p.already ? <span className="chip rose">In overtime</span> : <span className="chip amber">At {p.crossLabel}</span>}
                {p.covered && <span className="chip teal" style={{ marginLeft: 6 }}>Approved ahead</span>}
                <div style={{ fontSize: 13 }}>{p.text}</div>
              </td>
              <td className="num" style={{ whiteSpace: 'nowrap' }}>
                {p.overtimeHours !== null ? <><b>{p.overtimeHours} h</b>{p.rateCents ? <div className="dim" style={{ fontSize: 12 }}>{money(p.overtimePayCents, cur)}</div> : null}</>
                  : p.perHourCents ? <span className="dim" style={{ fontSize: 12 }}>{money(p.perHourCents, cur)} an hour</span> : null}
                {p.alerted && <div className="dim" style={{ fontSize: 12 }}>Alert sent</div>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
