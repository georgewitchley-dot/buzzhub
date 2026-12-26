// Round 64 (lane B): profit and loss by month, this month beside last month (GET /books/pnl, /books/pnl.csv).
import { useState } from 'react';
import { api, money, withLoc } from '../lib';
import { PageHead, useCC, useLive } from './CommandCenter';

const thisMonth = () => new Date().toLocaleDateString('en-CA').slice(0, 7);
const pctText = (x: number | null) => (x === null || x === undefined ? '' : `${x}%`);

export function ProfitLoss() {
  const { settings } = useCC() as any; const cur = settings?.currency;
  const [month, setMonth] = useState(thisMonth());
  const [d] = useLive(['bills', 'orders', 'shifts'], () => api(`/staff/books/pnl?month=${month}`).catch((e) => ({ error: e.message })), [month]);
  const line = (l: any) => {
    const total = l.kind === 'total';
    const up = l.changeCents > 0;
    // for a cost going up is bad; for sales and profit going up is good
    const good = l.group === 'cogs' || l.group === 'labor' || l.group === 'other' || l.key === 'primeCost' ? !up : up;
    return (
      <tr key={l.key} style={total ? { fontWeight: 600, borderTop: '1px solid var(--line, #333)' } : undefined}>
        <td style={{ paddingLeft: total ? 0 : 14 }}>{l.label}</td>
        <td className="num" style={{ color: l.cents < 0 ? 'var(--dirty)' : undefined }}>{money(l.cents, cur)}</td>
        <td className="num dim">{pctText(l.pctOfSales)}</td>
        <td className="num">{money(l.prevCents, cur)}</td>
        <td className="num" style={{ color: l.changeCents === 0 ? undefined : good ? 'var(--ok, #3cb4a0)' : 'var(--dirty)' }}>{l.changeCents > 0 ? '+' : ''}{money(l.changeCents, cur)}{l.changePct !== null ? ` (${l.changePct > 0 ? '+' : ''}${l.changePct}%)` : ''}</td>
      </tr>
    );
  };
  const net = d?.lines?.find((l: any) => l.key === 'net');
  return (
    <>
      <PageHead title="Profit and loss" sub="What came in, what it cost and what was left, month by month, next to the month before.">
        <input className="input" type="month" value={month} max={thisMonth()} onChange={(e) => e.target.value && setMonth(e.target.value)} aria-label="Month" />
        <a className="btn" href={withLoc(`/api/staff/books/pnl.csv?month=${month}`)} download>Download CSV</a>
      </PageHead>
      {d?.error && <div className="ticket-allergy">{d.error}</div>}
      {d && !d.error && (
        <>
          {d.partial && <p className="dim" style={{ fontSize: 13 }}>{d.label} is not over yet, so these numbers count up to today.</p>}
          <div className="kpis" style={{ marginBottom: 18 }}>
            <div className="kpi"><div className="v" style={{ fontSize: '1.7rem' }}>{money(d.salesCents, cur)}</div><div className="l">Net sales</div></div>
            <div className="kpi"><div className="v" style={{ fontSize: '1.7rem' }}>{d.primeCostPct === null ? '-' : `${d.primeCostPct}%`}</div><div className="l">Prime cost (goods + labor) of sales</div></div>
            <div className="kpi"><div className="v" style={{ fontSize: '1.7rem', color: net && net.cents < 0 ? 'var(--dirty)' : undefined }}>{net ? money(net.cents, cur) : '-'}</div><div className="l">Net profit</div></div>
          </div>
          <section className="panel">
            <table className="list">
              <thead><tr><th></th><th className="num">{d.label}</th><th className="num">% of sales</th><th className="num">{d.prevLabel}</th><th className="num">Change</th></tr></thead>
              <tbody>{d.lines.map(line)}</tbody>
            </table>
          </section>
          {d.noRate?.length > 0 && <p className="dim" style={{ fontSize: 13 }}>No pay rate set for {d.noRate.join(', ')}, so their hours count as $0 in labor.</p>}
          <p className="dim" style={{ fontSize: 12.5 }}>{d.note} Cash tips paid out are left out, like tips are left out of sales.</p>
        </>
      )}
    </>
  );
}
