import { useState } from 'react';
import { api, money, setLoc } from '../lib';
import { Icon, Modal, useToast } from '../ui';
import { PageHead, useLive } from './CommandCenter';

export async function switchLocation(slug) {
  await api('/staff/locations/switch', { method: 'POST', body: { slug } });
  setLoc(slug);
  window.location.href = '/';
}

function AddLocation({ onClose }: { onClose?: any; }) {
  const toast = useToast();
  const [f, setF] = useState<any>({ name: '', type: 'restaurant', copyMenu: true, copyTeam: false, copyBrand: true });
  const [busy, setBusy] = useState(false);
  const save = async (e) => {
    e.preventDefault(); setBusy(true);
    try { const r = await api('/staff/locations', { method: 'POST', body: f }); toast(`${f.name} is ready`, 'ok'); onClose(r.slug); } catch (e2) { toast(e2.message, 'err'); setBusy(false); }
  };
  const box = (k, label) => <label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.checked })} /> {label}</label>;
  return (
    <Modal title="Add a location" onClose={() => onClose(null)}>
      <form className="stack" onSubmit={save}>
        <label className="field"><span>Name guests see</span><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} maxLength={60} placeholder="Ember & Oak Downtown" required /></label>
        <label className="field"><span>Kind of business</span><select className="input" value={f.type} onChange={(e) => setF({ ...f, type: e.target.value })}><option value="restaurant">Restaurant or bar</option><option value="cafe">Café or counter</option><option value="service">Salon, clinic, shop</option></select></label>
        {box('copyMenu', 'Copy this menu')}
        {box('copyBrand', 'Copy the logo, color and review link')}
        {box('copyTeam', 'Copy the whole team with their PINs (otherwise only you)')}
        <p className="dim" style={{ margin: 0, fontSize: 13 }}>Each location has its own waitlist, floor, orders, bookings, customers, reports and door sign. You can switch between them any time.</p>
        <button className="btn primary lg block" disabled={busy}>{busy ? 'Setting up…' : 'Create location'}</button>
      </form>
    </Modal>
  );
}

const pctText = (p) => (p === null || p === undefined ? '–' : `${p}%`);
function LaborCell({ x, cur }: { x: any; cur: string; }) {
  if (!x) return <td className="dim">–</td>;
  const tone = x.pct === null ? '' : x.over ? 'rose' : 'teal';
  return (
    <td>
      <span className={`chip ${tone}`}>{pctText(x.pct)}</span>
      <div className="dim" style={{ fontSize: 12.5, marginTop: 4 }}>{money(x.laborCents, cur)} labor of {money(x.salesCents, cur)}</div>
    </td>
  );
}

/** Labor % side by side for owners with 2 or more locations, worst first. */
function LaborByLocation() {
  const [d] = useLive(['shifts', 'orders', 'settings'], () => api('/staff/locations/labor'));
  if (!d || d.locations.length < 2) return null;
  return (
    <section className="panel" style={{ marginTop: 18, padding: 18 }}>
      <header className="row" style={{ marginBottom: 6 }}><h3 className="grow" style={{ margin: 0 }}>Labor by location</h3></header>
      <p style={{ margin: '0 0 10px' }}>{d.summary}</p>
      <ul className="stack" style={{ margin: '0 0 12px', paddingLeft: 18, gap: 4 }}>
        {d.locations.map((l) => <li key={l.slug}>{l.line}{l.forecast ? ` ${l.forecast}` : ''}</li>)}
      </ul>
      <div style={{ overflowX: 'auto' }}>
        <table className="list">
          <thead><tr><th>Location</th><th>Target</th><th>Today</th><th>This week so far</th><th>Last week</th><th>Rest of this week (schedule)</th><th>Suggested target</th></tr></thead>
          <tbody>
            {d.locations.map((l) => (
              <tr key={l.slug}>
                <td><b>{l.name}</b>{l.current && <span className="chip amber" style={{ marginLeft: 6 }}>You're here</span>}</td>
                <td>{l.targetPct}%</td>
                <LaborCell x={l.today} cur={l.currency} />
                <LaborCell x={l.week} cur={l.currency} />
                <LaborCell x={l.lastWeek} cur={l.currency} />
                {l.rest ? <LaborCell x={{ ...l.rest, over: l.rest.pct !== null && l.rest.pct > l.targetPct }} cur={l.currency} /> : <td className="dim">Week ends today</td>}
                <td title={l.suggest?.text || ''}>{l.suggest?.suggestedPct != null ? <>{l.suggest.suggestedPct}%<div className="dim" style={{ fontSize: 12.5 }}>{l.suggest.lowPct === l.suggest.highPct ? `ran at ${l.suggest.lowPct}%` : `ran ${l.suggest.lowPct}–${l.suggest.highPct}%`}, met target {l.suggest.metWeeks} of {l.suggest.weeksWithSales} weeks</div></> : <span className="dim">Not enough sales yet</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {d.locations.some((l) => l.week.noRate.length > 0) && (
        <p className="dim" style={{ margin: '10px 0 0', fontSize: 13 }}>
          Some people have no pay rate, so their hours are not in the labor cost: {d.locations.filter((l) => l.week.noRate.length).map((l) => `${l.name}: ${l.week.noRate.join(', ')}`).join('; ')}. Add their pay rate on the Shifts page at that location.
        </p>
      )}
      <p className="dim" style={{ margin: '8px 0 0', fontSize: 13 }}>Labor is hours worked times each person's pay rate, with overtime at time and a half. Sales are after discounts. The rest of the week uses the posted schedule and what those days usually sell.</p>
    </section>
  );
}

export default function Locations() {
  const toast = useToast();
  const [d, reload] = useLive(['guests', 'orders'], () => api('/staff/locations'));
  const [adding, setAdding] = useState(false);
  if (!d) return null;
  const totals = d.locations.reduce((a, l) => ({ sales: a.sales + l.salesCents, waiting: a.waiting + l.waiting, orders: a.orders + l.orders, clock: a.clock + l.onClock }), { sales: 0, waiting: 0, orders: 0, clock: 0 });
  const cur = d.locations[0]?.currency || 'USD';
  const go = (slug) => switchLocation(slug).catch((e) => toast(e.message, 'err'));

  return (
    <>
      <PageHead title="All locations" sub={`${d.locations.length} location${d.locations.length === 1 ? '' : 's'}, live.`}>
        {d.canAdd && <button className="btn primary" onClick={() => setAdding(true)}><Icon name="plus" size={17} />Add a location</button>}
      </PageHead>
      <div className="kpis">
        <div className="kpi"><div className="v">{money(totals.sales, cur)}</div><div className="l">Sales today, all locations</div></div>
        <div className="kpi"><div className="v">{totals.orders}</div><div className="l">Orders paid today</div></div>
        <div className="kpi"><div className="v">{totals.waiting}</div><div className="l">Parties waiting now</div></div>
        <div className="kpi"><div className="v">{totals.clock}</div><div className="l">Team on the clock</div></div>
      </div>
      <div className="loc-grid" style={{ marginTop: 18 }}>
        {d.locations.map((l) => (
          <article key={l.slug} className={`panel loc-card ${l.slug === d.current ? 'here' : ''}`} style={{ '--c': l.accent }}>
            <header className="row"><h3 className="grow">{l.name}</h3>{l.slug === d.current ? <span className="chip amber">You're here</span> : <button className="btn sm" onClick={() => go(l.slug)}>Open</button>}</header>
            <div className="loc-stats">
              <div><b className="num">{money(l.salesCents, l.currency)}</b><span>sales today</span></div>
              <div><b className="num">{l.waiting}</b><span>waiting</span></div>
              {l.type !== 'service' ? <div><b className="num">{l.seated}/{l.tables}</b><span>tables in use</span></div> : <div><b className="num">{l.bookingsToday}</b><span>bookings today</span></div>}
              <div><b className="num">{l.openOrders}</b><span>open orders</span></div>
              <div><b className="num">{l.onClock}</b><span>on the clock</span></div>
              <div><b className="num">{l.rating7 ?? '–'}</b><span>rating this week</span></div>
            </div>
          </article>
        ))}
      </div>
      {d.canAdd && d.locations.length >= 2 && <LaborByLocation />}
      {adding && <AddLocation onClose={(slug) => { setAdding(false); reload(); if (slug && confirm('Open the new location now?')) go(slug); }} />}
    </>
  );
}
