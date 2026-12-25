// Suppliers raising prices (Purchasing > Price watch): per supplier, the items that cost more on the last delivery than
// on the first one in the period, the average rise weighted by spend and what it adds a month (GET /suppliers/price-creep).
import { Fragment, useState } from 'react';
import { api, money } from '../lib';
import { useToast } from '../ui';
import { useCC, useLive } from './CommandCenter';

export function PriceCreep() {
  const { settings, reloadSettings } = useCC() as any; const cur = settings.currency; const toast = useToast();
  const [days, setDays] = useState(90);
  const [d, reload] = useLive(['menu'], () => api(`/staff/suppliers/price-creep?days=${days}`), [days]);
  const [open, setOpen] = useState<number | null>(null);
  const [pct, setPct] = useState<string | null>(null);
  if (!d) return null;
  const savePct = async () => {
    try {
      await api('/staff/settings', { method: 'PUT', body: { price_creep_pct: pct } });
      toast(Number(pct) > 0 ? `Suppliers up more than ${pct}% on average are flagged.` : 'Supplier price flags turned off.', 'ok');
      setPct(null); reloadSettings?.(); reload();
    } catch (e: any) { toast(e.message, 'err'); }
  };
  const c2 = (c: number) => money(Math.round(c), cur);
  const checkNow = async () => {
    try {
      const r = await api('/staff/suppliers/price-creep/check', { method: 'POST', body: {} });
      toast(r.sent ? `Alert sent for ${r.sent} supplier${r.sent === 1 ? '' : 's'}.` : r.flagged.length ? 'Owners and managers were already told about these this month.' : 'No supplier is flagged right now.', 'ok'); reload();
    } catch (e: any) { toast(e.message, 'err'); }
  };
  const shown = d.suppliers.filter((s: any) => s.compared > 0);
  const day = (on: string) => new Date(`${on}T12:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric' });
  const pctT = (p: number | null) => (p === null ? 'no price' : `${p}%`);
  const plates = (rows: any[], withSuppliers = false) => (
    <table className="list"><thead><tr><th>Menu item</th><th>Cost per plate before</th><th>Now</th><th>Extra per plate</th><th>Menu price</th><th>Margin before → now</th></tr></thead>
      <tbody>{rows.map((m: any) => (
        <tr key={m.itemId}><td>{m.name}{withSuppliers && m.suppliers?.length > 0 && <div className="dim" style={{ fontSize: 12 }}>From {m.suppliers.join(', ')}</div>}</td>
          <td className="num muted">{c2(m.beforeCents)}</td><td className="num">{c2(m.nowCents)}</td>
          <td className="num"><span className="chip rose">+{c2(m.extraCentsPerPlate)}</span></td>
          <td className="num">{m.priceCents > 0 ? c2(m.priceCents) : <span className="dim">No price</span>}</td>
          <td className="num">{pctT(m.marginBeforePct)} → <b>{pctT(m.marginNowPct)}</b></td></tr>
      ))}</tbody></table>
  );
  return (
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-h"><h3 className="grow">Suppliers raising prices</h3>
        <div className="seg">{[30, 90, 180].map((n) => <button key={n} aria-pressed={days === n} onClick={() => setDays(n)}>{n} days</button>)}</div></div>
      {d.flagged.length > 0 && <div className="panel-b stack" style={{ gap: 6 }}>{d.flagged.map((t: string) => <div key={t} className="chip rose" style={{ whiteSpace: 'normal', height: 'auto', padding: '6px 10px' }}>{t}</div>)}</div>}
      {(d.menuHit || []).length > 0 && <div className="panel-b" style={{ paddingTop: 4 }}>
        <div style={{ fontSize: 13.5, fontWeight: 600, marginBottom: 4 }}>Menu items hit hardest</div>
        <div className="dim" style={{ fontSize: 12.5, marginBottom: 6 }}>What these price rises add to one plate, from the recipe. Check whether the menu price still works.</div>
        {plates(d.menuHit, true)}</div>}
      {shown.length === 0 ? <div className="panel-b muted" style={{ fontSize: 13.5 }}>Nothing to compare yet. When you receive supplier orders, the price you paid for each item is compared from one delivery to the next, per supplier.</div> : (
        <table className="list"><thead><tr><th>Supplier</th><th>Items that cost more</th><th>Average change</th><th>A month at what you buy</th><th /></tr></thead>
          <tbody>{shown.map((s: any) => (<Fragment key={s.supplierId}>
            <tr><td><b>{s.name}</b>{s.flagged && <span className="chip rose" style={{ marginLeft: 6 }}>Up more than {d.thresholdPct}%</span>}<div className="dim" style={{ fontSize: 12 }}>{s.text}</div>
              {s.menuCount > 0 && <div className="dim" style={{ fontSize: 12 }}>Makes {s.menuCount} menu item{s.menuCount === 1 ? '' : 's'} cost more to make.</div>}
              {s.cheaperCount > 0 && <div className="dim" style={{ fontSize: 12 }}>{s.cheaperCount} item{s.cheaperCount === 1 ? ' was' : 's were'} cheaper from another supplier.</div>}
              {s.alertedAt && <div className="dim" style={{ fontSize: 11.5 }}>Owners and managers were told on {new Date(`${String(s.alertedAt).replace(' ', 'T')}Z`).toLocaleDateString([], { month: 'short', day: 'numeric' })}.</div>}</td>
              <td className="num">{s.upCount} of {s.compared}</td>
              <td className="num"><span className={`chip ${s.avgPct > 0 ? 'rose' : 'teal'}`}>{s.avgPct > 0 ? '+' : ''}{s.avgPct}%</span></td>
              <td className="num">{s.extraCentsPerMonth > 0 ? `${c2(s.extraCentsPerMonth)} more` : s.extraCentsPerMonth < 0 ? `${c2(-s.extraCentsPerMonth)} less` : 'No change'}</td>
              <td style={{ textAlign: 'right' }}><button className="btn sm ghost" onClick={() => setOpen(open === s.supplierId ? null : s.supplierId)}>{open === s.supplierId ? 'Hide items' : 'See items'}</button></td></tr>
            {open === s.supplierId && <tr><td colSpan={5} style={{ padding: 0 }}>
              <table className="list"><thead><tr><th>Item</th><th>First delivery</th><th>Last delivery</th><th>Change</th><th>Times it went up</th><th>A month</th></tr></thead>
                <tbody>{s.lines.map((l: any) => (
                  <tr key={l.ingredientId}><td>{l.name}<div className="dim" style={{ fontSize: 12 }}>{l.deliveries} deliver{l.deliveries === 1 ? 'y' : 'ies'}, about {l.monthlyQty} {l.unit} a month</div>
                    {l.cheaper && <div style={{ fontSize: 12, color: 'var(--teal)' }}>{l.cheaper.name} charged {c2(l.cheaper.unitCents)} / {l.unit} on {day(l.cheaper.lastOn)}</div>}</td>
                    <td className="num muted">{c2(l.firstCents)} / {l.unit}</td><td className="num">{c2(l.lastCents)} / {l.unit}</td>
                    <td className="num">{l.pct === null ? <span className="dim">Only one delivery</span> : <span className={`chip ${l.pct > 0 ? 'rose' : l.pct < 0 ? 'teal' : ''}`}>{l.pct > 0 ? '+' : ''}{l.pct}%</span>}</td>
                    <td className="num">{l.rises}</td>
                    <td className="num">{l.extraCentsPerMonth > 0 ? `${c2(l.extraCentsPerMonth)} more` : l.extraCentsPerMonth < 0 ? `${c2(-l.extraCentsPerMonth)} less` : ''}</td></tr>
                ))}</tbody></table>
              {s.menuItems?.length > 0 && <div className="panel-b" style={{ paddingTop: 8 }}>
                <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 4 }}>Menu items that cost more to make{s.menuCount > s.menuItems.length ? ` (top ${s.menuItems.length} of ${s.menuCount})` : ''}</div>
                {plates(s.menuItems)}</div>}</td></tr>}
          </Fragment>))}</tbody></table>
      )}
      <div className="panel-b dim" style={{ fontSize: 12.5, paddingTop: 6 }}>Compares what you paid on the first and the last delivery of each item in the last {d.days} days. The average is weighted by what you spend on each item, and the monthly amount uses how much you bought.
        {' '}{d.thresholdPct > 0 ? `Suppliers up more than ${d.thresholdPct}% on average over 90 days are flagged, and owners and managers get a phone alert on Monday morning the first time (then at most once a month per supplier).` : 'Flags and alerts are off.'}
        {' '}{pct === null ? <button className="btn sm ghost" style={{ padding: '0 6px', height: 22 }} onClick={() => setPct(String(d.thresholdPct))}>Change</button>
          : <span className="row" style={{ display: 'inline-flex', gap: 6 }}>Flag above this % (0 = off):
            <input className="input" type="number" min={0} max={100} style={{ width: 70, height: 26 }} value={pct} onChange={(e) => setPct(e.target.value)} />
            <button className="btn sm primary" onClick={savePct}>Save</button><button className="btn sm ghost" onClick={() => setPct(null)}>Cancel</button></span>}
        {' '}{d.thresholdPct > 0 && <button className="btn sm ghost" style={{ padding: '0 6px', height: 22 }} onClick={checkNow}>Send alerts now</button>}</div>
    </section>
  );
}
