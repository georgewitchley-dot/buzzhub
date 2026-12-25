// Supplier scorecard (Purchasing > Price watch): per supplier, how many deliveries came short and how much prices went up,
// one score out of 100 with the reasons, worst first (GET /suppliers/scorecard).
import { useState } from 'react';
import { api, money } from '../lib';
import { useCC, useLive } from './CommandCenter';

export function SupplierScorecard() {
  const { settings } = useCC() as any; const cur = settings.currency;
  const [days, setDays] = useState(90);
  const [d] = useLive(['menu', 'purchasing'], () => api(`/staff/suppliers/scorecard?days=${days}`), [days]);
  if (!d) return null;
  const tone = (s: number) => (s >= 85 ? 'teal' : s >= 60 ? 'amber' : 'rose');
  return (
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-h"><h3 className="grow">Supplier scorecard</h3>
        <div className="seg">{[30, 90, 180, 365].map((n) => <button key={n} aria-pressed={days === n} onClick={() => setDays(n)}>{n} days</button>)}</div></div>
      {d.suppliers.length === 0 ? <div className="panel-b muted" style={{ fontSize: 13.5 }}>No deliveries received in the last {d.days} days. Each supplier gets a score once you receive their orders.</div> : (
        <table className="list"><thead><tr><th>Supplier</th><th>Score</th><th>Deliveries</th><th>Came short</th>{d.lateCounted && <th>Came late</th>}<th>Prices</th><th>Why</th></tr></thead>
          <tbody>{d.suppliers.map((s: any) => (
            <tr key={s.supplierId}><td><b>{s.name}</b></td>
              <td className="num"><span className={`chip ${tone(s.score)}`}>{s.score}</span></td>
              <td className="num">{s.orders}</td>
              <td className="num">{s.shortOrders ? <>{s.shortOrders} of {s.orders}<div className="dim" style={{ fontSize: 12 }}>{s.shortLines} of {s.lines} lines, about {money(s.shortCents, cur)} missing</div></> : <span className="dim">None</span>}</td>
              {d.lateCounted && <td className="num">{s.lateOrders ? <span className="chip amber">{s.lateOrders} of {s.orders}</span> : <span className="dim">None</span>}</td>}
              <td className="num">{s.avgPct === null ? <span className="dim">Not enough to compare</span> : <span className={`chip ${s.avgPct > 0 ? 'rose' : 'teal'}`}>{s.avgPct > 0 ? '+' : ''}{s.avgPct}%</span>}</td>
              <td style={{ fontSize: 13 }}>{s.reasons.map((r: string, i: number) => <div key={i}>{i === 0 ? r[0].toUpperCase() + r.slice(1) : r}</div>)}</td></tr>
          ))}</tbody></table>
      )}
      <div className="panel-b dim" style={{ fontSize: 12.5, paddingTop: 6 }}>Starts at 100. A supplier loses half the share of deliveries that came short (up to 50 points), 3 points for each percent their prices went up on average (up to 50) and 2 points for each percent of orders that came after the expected date (up to 30). {d.note}</div>
    </section>
  );
}
