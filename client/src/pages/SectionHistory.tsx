// Round 34: server section history: who worked each floor section, what it sold, how fairly the best section is
// shared, and a suggested rotation for the people on the clock.
import { useState } from 'react';
import { api, money } from '../lib';
import { useToast } from '../ui';
import { PageHead, useLive } from './CommandCenter';

const Empty = ({ title, children }: { title: string; children?: any }) => <div className="panel empty"><b>{title}</b><span>{children}</span></div>;
const Stats = ({ items }: { items: [any, string][] }) => (
  <div className="grid-2" style={{ gridTemplateColumns: `repeat(${items.length}, 1fr)`, marginBottom: 16 }}>{items.map(([v, l]) => <section key={l} className="panel stat"><b>{v}</b><span>{l}</span></section>)}</div>
);
const today = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
const plusDays = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const nice = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const at = (ts: string) => new Date(`${ts.replace(' ', 'T')}Z`).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const hrs = (m: number) => `${Math.round(m / 6) / 10} h`;
const Dot = ({ color }: { color: string | null }) => <span style={{ display: 'inline-block', width: 9, height: 9, borderRadius: 9, marginRight: 6, background: color || 'var(--line)' }} />;

export function SectionHistory() {
  const toast = useToast();
  const [days, setDays] = useState(28);
  const from = plusDays(today(), -(days - 1));
  const [d, reload] = useLive(['tables', 'shifts'], () => api(`/staff/section-history?from=${from}`), [days]);
  const [busy, setBusy] = useState(false);
  if (!d) return null;
  const top = d.sections.find((s: any) => s.shifts > 0);
  const live = d.sections.filter((s: any) => !s.removed);
  const even = live.length ? Math.round(100 / live.length) : 0;
  const apply = async () => {
    setBusy(true);
    try {
      for (const s of d.suggest) await api(`/staff/huddle/sections/${s.sectionId}/assign`, { method: 'POST', body: { userId: s.userId } });
      toast('Sections handed out', 'ok'); reload();
    } catch (e: any) { toast(e.message, 'err'); } finally { setBusy(false); }
  };
  return (
    <>
      <PageHead title="Section history" sub={`Who worked which section and what it took in, so the best sections are shared fairly. Each paid order counts for the section of its table and whoever had that section when the order was opened. Stints under ${d.minMinutes} minutes are left out.`}>
        <select className="input" style={{ width: 'auto' }} value={days} onChange={(e) => setDays(Number(e.target.value))}>{[7, 28, 90].map((n) => <option key={n} value={n}>Last {n} days</option>)}</select>
      </PageHead>
      <Stats items={[[d.count, 'section stints'], [d.servers.length, 'servers'], [top ? top.name : '-', 'best section per hour'], [top ? money(top.salesPerHourCents) : '-', 'its sales per hour']]} />
      {d.suggest.length > 0 && (
        <section className="panel" style={{ marginBottom: 16 }}>
          <div className="panel-h"><h3>Suggested for now</h3><button className="btn sm primary" disabled={busy} onClick={apply}>Hand out sections</button></div>
          <div className="panel-b row" style={{ gap: 8, flexWrap: 'wrap' }}>{d.suggest.map((s: any) => (
            <span key={s.sectionId} className="chip teal">{s.section}: {s.name}{s.timesHere ? ` (${s.timesHere} time${s.timesHere === 1 ? '' : 's'} before)` : ' (first time in this period)'}</span>
          ))}</div>
          <div className="panel-b dim" style={{ fontSize: 12.5, paddingTop: 0 }}>For the people clocked in now: the best-earning section goes to whoever has worked it least.</div>
        </section>
      )}
      {!d.count ? <Empty title="No section history yet">History starts once you hand sections to servers on the Floor sections page.</Empty> : (
        <>
          <div className="grid-2" style={{ marginBottom: 16 }}>
            <section className="panel"><div className="panel-h"><h3>Sections</h3></div>
              <table className="list"><thead><tr><th>Section</th><th className="num">Stints</th><th className="num">Hours</th><th className="num">Sales</th><th className="num">Tips</th><th className="num">Per hour</th></tr></thead>
                <tbody>{d.sections.map((s: any) => (
                  <tr key={s.id} className={s.removed ? 'dim' : ''}><td><Dot color={s.color} />{s.name}{s.removed && ' (removed)'}</td><td className="num">{s.shifts}</td><td className="num">{hrs(s.minutes)}</td><td className="num">{money(s.salesCents)}</td><td className="num">{money(s.tipsCents)}</td><td className="num">{money(s.salesPerHourCents)}</td></tr>
                ))}</tbody></table></section>
            <section className="panel"><div className="panel-h"><h3>Servers</h3>{top && <span className="dim" style={{ fontSize: 12.5 }}>Share of stints in {top.name}; even would be about {even}%</span>}</div>
              <table className="list"><thead><tr><th>Server</th><th className="num">Stints</th><th>Sections</th><th className="num">Sales</th><th className="num">In {top?.name || 'best'}</th></tr></thead>
                <tbody>{d.servers.map((u: any) => (
                  <tr key={u.userId}><td>{u.name}</td><td className="num">{u.shifts}</td><td className="dim" style={{ fontSize: 13 }}>{u.counts.map((c: any) => `${c.section} ${c.shifts}`).join(', ')}</td><td className="num">{money(u.salesCents)}</td>
                    <td className="num"><span className={`chip ${u.topShare > even + 25 ? 'amber' : u.topShare === 0 ? 'blue' : 'teal'}`}>{u.topShare}%</span></td></tr>
                ))}</tbody></table></section>
          </div>
          <section className="panel"><div className="panel-h"><h3>Each stint</h3></div>
            <table className="list"><tbody>{d.shifts.map((x: any) => (
              <tr key={x.id}><td>{nice(x.day)}</td><td><Dot color={x.color} />{x.section}</td><td>{x.name}</td><td>{at(x.startAt)} to {x.open ? <span className="chip teal">now</span> : at(x.endAt)}</td>
                <td className="num">{hrs(x.minutes)}</td><td className="num">{x.orders} order{x.orders === 1 ? '' : 's'}</td><td className="num">{money(x.salesCents)}</td><td className="num dim">{money(x.tipsCents)} tips</td></tr>
            ))}</tbody></table></section>
        </>
      )}
    </>
  );
}
