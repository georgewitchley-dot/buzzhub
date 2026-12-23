// Watch alerts: a heads-up when today's sales run well behind a normal day, and a push to the owner when
// something unusually large happens (a big order, a big refund, a drawer that is well off).
import { useEffect, useState } from 'react';
import { api, money } from '../lib';
import { useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';

const run = (toast: any, p: Promise<any>, ok?: string) => p.then((r) => { if (ok) toast(ok, 'ok'); return r ?? true; }).catch((e) => { toast(e.message, 'err'); return null; });
const F = ({ label, children, grow = true }: { label: string; children: any; grow?: boolean }) => <label className={`field${grow ? ' grow' : ''}`}><span>{label}</span>{children}</label>;
const dollars = (s: string) => Math.round(Number(String(s).replace(/[^\d.-]/g, '')) * 100) || 0;
const when = (ts: string) => (ts ? new Date(`${ts.replace(' ', 'T')}Z`).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
const hourName = (h: number) => (h === 0 ? 'midnight' : h === 12 ? 'noon' : h < 12 ? `${h} am` : `${h - 12} pm`);
const KIND: Record<string, [string, string]> = { order: ['Big order', 'teal'], refund: ['Big refund', 'amber'], drawer: ['Drawer off', 'rose'] };

function PaceCard() {
  const toast = useToast();
  const [p, reload] = useLive(['watchalerts', 'orders'], () => api('/staff/watch-alerts/pace'));
  const [f, setF] = useState<any>(null);
  useEffect(() => { if (p && !f) setF({ pace_alert: p.enabled ? '1' : '0', pace_alert_pct: String(p.pct), pace_alert_hour: String(p.hour) }); }, [p, f]);
  if (!p || !f) return <section className="panel" />;
  const save = () => run(toast, api('/staff/settings', { method: 'PUT', body: f }), 'Saved').then(() => reload());
  const pct = p.ratio ?? 0;
  const bar = Math.min(100, pct);
  return (
    <section className="panel"><div className="panel-h"><h3>Sales pace today</h3>{p.behind && <span className="chip rose">Behind</span>}</div>
      <div className="panel-b stack">
        <div className="row" style={{ alignItems: 'baseline' }}>
          <div className="grow"><div style={{ fontSize: 26, fontWeight: 700 }}>{money(p.now.cents)}</div><div className="dim" style={{ fontSize: 12.5 }}>{p.now.checks} check{p.now.checks === 1 ? '' : 's'} so far today</div></div>
          <div style={{ textAlign: 'right' }}><div style={{ fontSize: 18, fontWeight: 600 }}>{p.normal.weeks ? money(p.normal.cents) : '—'}</div><div className="dim" style={{ fontSize: 12.5 }}>a normal {p.weekday} by now</div></div>
        </div>
        {p.ratio === null ? (
          <div className="muted" style={{ fontSize: 13.5 }}>Not enough history yet. We need sales on at least two of the last four {p.weekday}s to know what normal looks like{p.normal.weeks ? ` (we have ${p.normal.weeks})` : ''}.</div>
        ) : (
          <div>
            <div style={{ position: 'relative', height: 12, borderRadius: 6, background: 'var(--line, #e5e7eb)', overflow: 'hidden' }}>
              <div style={{ width: `${bar}%`, height: '100%', background: p.behind ? 'var(--rose, #e11d48)' : 'var(--teal, #0d9488)' }} />
              <div title="Alert line" style={{ position: 'absolute', left: `${Math.min(100, p.pct)}%`, top: 0, bottom: 0, width: 2, background: 'currentColor', opacity: 0.5 }} />
            </div>
            <div className="dim" style={{ fontSize: 12.5, marginTop: 6 }}>Running at <b>{p.ratio}%</b> of a normal {p.weekday} (average of the last {p.normal.weeks} {p.weekday}s up to this time).</div>
          </div>
        )}
        {p.alertedToday && <div className="dim" style={{ fontSize: 12.5 }}>Managers were already told today.</div>}
        <div className="row wrap" style={{ alignItems: 'flex-end', borderTop: '1px solid var(--line, #e5e7eb)', paddingTop: 12 }}>
          <F label="Tell managers when sales are behind" grow={false}><select className="input" value={f.pace_alert} onChange={(e) => setF({ ...f, pace_alert: e.target.value })}><option value="0">Off</option><option value="1">On</option></select></F>
          <F label="Behind means below (% of normal)" grow={false}><input className="input" type="number" min={1} max={100} style={{ width: 90 }} value={f.pace_alert_pct} onChange={(e) => setF({ ...f, pace_alert_pct: e.target.value })} /></F>
          <F label="Start checking at" grow={false}><select className="input" value={f.pace_alert_hour} onChange={(e) => setF({ ...f, pace_alert_hour: e.target.value })}>{Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{hourName(h)}</option>)}</select></F>
          <button className="btn primary" onClick={save}>Save</button>
        </div>
        <span className="dim" style={{ fontSize: 12.5 }}>We check every 10 minutes and send at most one alert a day.</span>
      </div>
    </section>
  );
}

function SendHomeCard() {
  const toast = useToast();
  const [p, reload] = useLive(['watchalerts', 'orders', 'shifts'], () => api('/staff/watch-alerts/send-home'));
  const [f, setF] = useState<any>(null);
  useEffect(() => { if (p && !f) setF({ target: p.targetCents ? (p.targetCents / 100).toString() : '', hours: String(p.hours) }); }, [p, f]);
  if (!p || !f) return <section className="panel" />;
  const save = () => run(toast, api('/staff/settings', { method: 'PUT', body: { sendhome_per_person_cents: dollars(f.target), sendhome_hours: f.hours } }), 'Saved').then(() => reload());
  const check = () => run(toast, api('/staff/watch-alerts/send-home/check', { method: 'POST', body: {} })).then((r: any) => { if (r) toast(r.sent ? 'Sent to managers' : r.sentToday ? 'Already sent today' : r.note || 'Nothing to send right now', r.sent ? 'ok' : undefined); reload(); });
  return (
    <section className="panel"><div className="panel-h"><h3>Send someone home</h3>{p.wouldSend && !p.sentToday && <span className="chip amber">Quiet</span>}{p.sentToday && <span className="chip">Sent today</span>}</div>
      <div className="panel-b stack">
        <span className="dim" style={{ fontSize: 13 }}>When at least 2 people are on the clock and each one brings in less than your amount an hour, hour after hour, managers get a nudge that someone could go home.</span>
        {p.enabled && p.checked.length > 0 && (
          <table className="list"><tbody>{p.checked.map((x: any) => (
            <tr key={x.h}><td>{hourName(x.h)}</td><td className="num">{money(x.cents)}</td><td className="num">{x.staff} on</td><td className="num"><b>{x.perPersonCents === null ? '-' : money(x.perPersonCents)}</b> each</td>
              <td>{x.under ? <span className="chip amber">Under</span> : <span className="chip teal">OK</span>}</td></tr>
          ))}</tbody></table>
        )}
        {p.enabled && p.suggest?.length > 0 && <div style={{ fontSize: 13.5 }}>Could go home: {p.suggest.map((x: any) => `${x.name} (${x.hours} h)`).join(' or ')}<span className="dim" style={{ fontSize: 12.5 }}> (on the clock longest, keeping your minimum crew)</span></div>}
        {p.enabled && <div className="dim" style={{ fontSize: 12.5 }}>{p.sentToday ? `Sent today: ${p.sentText}` : p.wouldSend ? 'Managers will get the nudge at the next check.' : p.note}</div>}
        <div className="row wrap" style={{ alignItems: 'flex-end', borderTop: '1px solid var(--line, #e5e7eb)', paddingTop: 12 }}>
          <F label="Sales per person each hour under ($)" grow={false}><input className="input" inputMode="decimal" placeholder="Off" style={{ width: 110 }} value={f.target} onChange={(e) => setF({ ...f, target: e.target.value })} /></F>
          <F label="For how many hours in a row" grow={false}><select className="input" value={f.hours} onChange={(e) => setF({ ...f, hours: e.target.value })}>{[1, 2, 3, 4, 5, 6].map((h) => <option key={h} value={h}>{h} {h === 1 ? 'hour' : 'hours'}</option>)}</select></F>
          <button className="btn primary" onClick={save}>Save</button>
          {p.enabled && <button className="btn ghost" onClick={check}>Check now</button>}
        </div>
        <span className="dim" style={{ fontSize: 12.5 }}>Leave the amount empty to turn it off. We check every 10 minutes and send at most one nudge a day.</span>
      </div>
    </section>
  );
}

function BigCard() {
  const toast = useToast();
  const { can } = useCC();
  const [d, reload] = useLive(['watchalerts'], () => api('/staff/watch-alerts/big'));
  const [v, setV] = useState<any>(null);
  useEffect(() => { if (d && !v) setV({ order: d.limits.order ? (d.limits.order / 100).toString() : '', refund: d.limits.refund ? (d.limits.refund / 100).toString() : '', drawer: d.limits.drawer ? (d.limits.drawer / 100).toString() : '' }); }, [d, v]);
  if (!d || !v) return <section className="panel" />;
  const owner = can('owner');
  const save = () => run(toast, api('/staff/watch-alerts/big', { method: 'PUT', body: { order: dollars(v.order), refund: dollars(v.refund), drawer: dollars(v.drawer) } }), 'Saved').then(() => reload());
  const lim = (c: number) => (c ? money(c) : 'Off');
  return (
    <section className="panel"><div className="panel-h"><h3>Big-ticket alerts</h3></div>
      <div className="panel-b stack">
        <span className="dim" style={{ fontSize: 13 }}>The owner gets a push when something is at or above its limit. Leave a limit empty to turn it off.</span>
        {owner ? (
          <div className="row wrap" style={{ alignItems: 'flex-end' }}>
            <F label="An order paid of ($)"><input className="input" inputMode="decimal" placeholder="Off" value={v.order} onChange={(e) => setV({ ...v, order: e.target.value })} /></F>
            <F label="A refund of ($)"><input className="input" inputMode="decimal" placeholder="Off" value={v.refund} onChange={(e) => setV({ ...v, refund: e.target.value })} /></F>
            <F label="A drawer over or short by ($)"><input className="input" inputMode="decimal" placeholder="Off" value={v.drawer} onChange={(e) => setV({ ...v, drawer: e.target.value })} /></F>
            <button className="btn primary" onClick={save}>Save</button>
          </div>
        ) : (
          <div className="row wrap" style={{ gap: 16, fontSize: 13.5 }}><span>Orders: <b>{lim(d.limits.order)}</b></span><span>Refunds: <b>{lim(d.limits.refund)}</b></span><span>Drawer: <b>{lim(d.limits.drawer)}</b></span><span className="dim">Only the owner can change these.</span></div>
        )}
      </div>
      {!d.recent.length ? <div className="panel-b muted">Nothing big yet.</div> : (
        <table className="list"><tbody>{d.recent.map((x: any, i: number) => (
          <tr key={i}><td><span className={`chip ${KIND[x.kind]?.[1] || ''}`}>{KIND[x.kind]?.[0] || x.kind}</span></td><td>{x.detail}</td><td className="num"><b>{money(x.cents)}</b></td><td className="dim">{when(x.at)}</td></tr>
        ))}</tbody></table>
      )}
    </section>
  );
}

export function WatchAlerts() {
  return (
    <>
      <PageHead title="Watch alerts" sub="A heads-up when sales are slow or more people are on than you need, and a push to the owner when something unusually large happens." />
      <div className="grid-2" style={{ alignItems: 'start' }}>
        <div className="stack"><PaceCard /><SendHomeCard /></div>
        <BigCard />
      </div>
    </>
  );
}
