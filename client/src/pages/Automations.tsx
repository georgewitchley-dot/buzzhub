import { useEffect, useState } from 'react';
import { api } from '../lib';
import { useToast } from '../ui';

/* Settings > Business > Automations (owners only; server/src/autopilot.js). The reminders, alerts and clean-ups BuzzHub
   runs on its own for this location, each with an on/off switch that only affects this location. */
type Automation = { key: string; name: string; desc: string; group: string; enabled: boolean };

export function AutomationsPanel() {
  const toast = useToast();
  const [jobs, setJobs] = useState<Automation[] | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  useEffect(() => { api<{ jobs: Automation[] }>('/staff/automations').then((r) => setJobs(r.jobs)).catch((e) => setErr(e.message)); }, []);
  const flip = async (j: Automation, on: boolean) => {
    setBusy(j.key);
    try {
      const r = await api<Automation>(`/staff/automations/${j.key}`, { method: 'PUT', body: { enabled: on } });
      setJobs((list) => (list || []).map((x) => (x.key === r.key ? r : x)));
      toast(`${r.name} is ${r.enabled ? 'on' : 'off'}`, 'ok');
    } catch (e: any) { toast(e.message, 'err'); }
    setBusy('');
  };
  const groups = [...new Set((jobs || []).map((j) => j.group))];
  const off = (jobs || []).filter((j) => !j.enabled).length;
  return (
    <section className="panel"><div className="panel-h"><h3>Automations</h3>{jobs && <span className="dim" style={{ fontSize: 13 }}>{off ? `${off} turned off` : 'All on'}</span>}</div><div className="panel-b stack" style={{ fontSize: 14 }}>
      <p className="muted" style={{ margin: 0 }}>Reminders, alerts and clean-ups BuzzHub does for you on its own. Turn one off and it stops for this location only. Changes save straight away.</p>
      {err ? <p className="muted" style={{ margin: 0 }}>{err}</p> : !jobs ? <p className="muted" style={{ margin: 0 }}>Loading…</p> : groups.map((g) => (
        <div key={g} className="stack" style={{ gap: 8 }}>
          <b>{g}</b>
          {jobs.filter((j) => j.group === g).map((j) => (
            <label key={j.key} className="row" style={{ alignItems: 'flex-start', gap: 10 }}>
              <input type="checkbox" role="switch" checked={j.enabled} disabled={busy === j.key} onChange={(e) => flip(j, e.target.checked)} aria-label={`${j.name} ${j.enabled ? 'on' : 'off'}`} style={{ marginTop: 3 }} />
              <span className="grow"><span>{j.name}</span><br /><span className="muted" style={{ fontSize: 13 }}>{j.desc}</span></span>
            </label>
          ))}
        </div>
      ))}
    </div></section>
  );
}
