// Round 30: the wine cellar, draft kegs, CO2 and propane tanks, rules for staff under 18, standing supplier
// orders, event order sheets for private rooms and catering, and the manager on duty.
import { useState } from 'react';
import { api, money } from '../lib';
import { Icon, Modal, useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';

const when = (sql: string) => (sql ? new Date(`${String(sql).replace(' ', 'T')}Z`).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
const nice = (d: string) => (d ? new Date(`${d.slice(0, 10)}T12:00:00`).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }) : '');
const dollars = (v: any) => Math.round(Number(String(v).replace(/[^\d.-]/g, '') || 0) * 100);
const cents = (c: any) => (c === null || c === undefined ? '' : (c / 100).toFixed(2));
const run = (toast: any, p: Promise<any>, ok?: string) => p.then((r) => { if (ok) toast(ok, 'ok'); return r; }).catch((e) => { toast(e.message, 'err'); });
const Empty = ({ title, children }: { title: string; children?: any }) => <div className="panel empty"><b>{title}</b><span>{children}</span></div>;
const Stats = ({ items }: { items: [any, string][] }) => (
  <div className="grid-2" style={{ gridTemplateColumns: `repeat(${items.length}, 1fr)`, marginBottom: 16 }}>{items.map(([v, l]) => <section key={l} className="panel stat"><b>{v}</b><span>{l}</span></section>)}</div>
);
const Alert = ({ children }: { children: any }) => <div className="panel" style={{ padding: '10px 16px', marginBottom: 12, borderLeft: '4px solid var(--amber, #f6ad55)' }}>{children}</div>;
const F = ({ label, children, grow = true }: { label: string; children: any; grow?: boolean }) => <label className={`field${grow ? ' grow' : ''}`}><span>{label}</span>{children}</label>;
const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/* ================= Wine cellar ================= */
const COLORS: [string, string][] = [['red', 'Red'], ['white', 'White'], ['rose', 'Rosé'], ['sparkling', 'Sparkling'], ['dessert', 'Dessert'], ['other', 'Other']];
export function WineCellar() {
  const { can, settings } = useCC();
  const toast = useToast();
  const cur = settings.currency;
  const [w, reload] = useLive(['wine'], () => api('/staff/wines'), []);
  const [open, reloadOpen] = useLive(['wine'], () => api('/staff/wines-open'), []);
  const [move, setMove] = useState<any>(null);
  const [edit, setEdit] = useState<any>(null);
  const [hist, setHist] = useState<any>(null);
  const [find, setFind] = useState('');
  if (!w || !open) return null;
  const both = () => { reload(); reloadOpen(); };
  const doMove = () => run(toast, api(`/staff/wines/${move.id}/move`, { method: 'POST', body: { kind: move.kind, qty: Number(move.qty), ...(move.note ? { note: move.note } : {}) } }))
    .then((r) => { if (r) { toast(`Saved. ${r.onHand} on hand.`, 'ok'); setMove(null); both(); } });
  const pour = (x: any) => run(toast, api(`/staff/wines/${x.id}/open`, { method: 'POST', body: {} }), `Opened a ${x.name} for the glass`).then(both);
  const save = () => {
    const body: any = { bin: edit.bin, name: edit.name, producer: edit.producer, vintage: edit.vintage ? Number(edit.vintage) : null, region: edit.region, color: edit.color, sizeMl: Number(edit.sizeMl) || 750,
      costCents: dollars(edit.cost), priceCents: dollars(edit.price), glassPriceCents: edit.glass ? dollars(edit.glass) : null, par: Number(edit.par) || 0 };
    if (!edit.id) body.onHand = Number(edit.onHand) || 0;
    run(toast, api(edit.id ? `/staff/wines/${edit.id}` : '/staff/wines', { method: edit.id ? 'PUT' : 'POST', body }), 'Saved').then((r) => { if (r) { setEdit(null); reload(); } });
  };
  const showHist = (x: any) => run(toast, api(`/staff/wines/${x.id}/moves`)).then((r) => r && setHist({ name: x.name, rows: r }));
  const list = w.list.filter((x: any) => !find || `${x.bin} ${x.name} ${x.producer} ${x.region} ${x.vintage || ''}`.toLowerCase().includes(find.toLowerCase()));
  const kinds: [string, string][] = [['sold', 'Sold a bottle'], ['broken', 'Broken'], ...(can('manager') ? [['received', 'Received'], ['comp', 'Comped'], ['count', 'Counted']] as [string, string][] : [])];
  return (
    <>
      <PageHead title="Wine cellar" sub="Every bottle by bin and vintage, what's open by the glass, and what to reorder.">
        {can('manager') && <button className="btn primary" onClick={() => setEdit({ bin: '', name: '', producer: '', vintage: '', region: '', color: 'red', sizeMl: '750', cost: '', price: '', glass: '', onHand: '', par: '' })}><Icon name="plus" size={14} />Add a wine</button>}
      </PageHead>
      {w.totals && <Stats items={[[w.totals.bottles, 'bottles on hand'], [money(w.totals.valueCents, cur), 'cellar value at cost'], [w.reorder.length, 'below par'], [open.length, 'open by the glass']]} />}
      {w.reorder.length > 0 && <Alert><b>Reorder:</b> {w.reorder.map((x: any) => `${x.need} × ${x.name}${x.vintage ? ` ${x.vintage}` : ''}`).join(', ')}</Alert>}
      {open.length > 0 && (
        <section className="panel" style={{ marginBottom: 12 }}><div className="panel-h"><h3>Open by the glass</h3></div>
          <table className="list"><tbody>{open.map((o: any) => (
            <tr key={o.id}><td>{o.name}{o.vintage ? ` ${o.vintage}` : ''}</td><td className="dim">opened {when(o.openedAt)}</td>
              <td>{o.days >= 3 ? <span className="chip amber">{o.days} days open</span> : <span className="dim">{o.days === 0 ? 'today' : `${o.days} day${o.days === 1 ? '' : 's'}`}</span>}</td>
              <td className="num"><button className="btn sm" onClick={() => run(toast, api(`/staff/wines-open/${o.id}/finish`, { method: 'POST', body: {} }), 'Marked empty').then(both)}>Finished</button></td></tr>
          ))}</tbody></table>
        </section>
      )}
      {w.list.length === 0 ? <Empty title="No wines yet">{can('manager') ? 'Add each wine with its bin number, vintage, bottle count and par.' : 'A manager adds the wine list.'}</Empty> : (
        <section className="panel"><div className="panel-h"><h3>The list</h3><input className="input" style={{ maxWidth: 240 }} placeholder="Find a bin, wine or vintage" value={find} onChange={(e) => setFind(e.target.value)} /></div>
          <table className="list"><thead><tr><th>Bin</th><th>Wine</th><th>Bottle</th><th>Glass</th><th>On hand</th><th /></tr></thead><tbody>{list.map((x: any) => (
            <tr key={x.id}><td className="dim">{x.bin}</td>
              <td><b>{x.name}</b>{x.vintage ? ` ${x.vintage}` : ' NV'}<div className="dim" style={{ fontSize: 12 }}>{[COLORS.find((c) => c[0] === x.color)?.[1], x.producer, x.region, x.sizeMl !== 750 ? `${x.sizeMl} ml` : ''].filter(Boolean).join(' · ')}</div></td>
              <td className="num">{x.priceCents ? money(x.priceCents, cur) : ''}{x.marginPct !== undefined && x.marginPct !== null && <div className="dim" style={{ fontSize: 12 }}>{x.marginPct}% margin</div>}</td>
              <td className="num">{x.glassPriceCents ? money(x.glassPriceCents, cur) : ''}</td>
              <td className="num">{x.low ? <span className="chip amber">{x.onHand}</span> : x.onHand}{x.par ? <span className="dim"> / {x.par}</span> : ''}</td>
              <td className="num" style={{ whiteSpace: 'nowrap' }}>
                {x.glassPriceCents !== null && <button className="btn sm" disabled={x.onHand < 1} onClick={() => pour(x)}>Open for glass</button>}
                <button className="btn sm" onClick={() => setMove({ id: x.id, name: x.name, kind: 'sold', qty: '1', note: '' })}>Log</button>
                {can('manager') && <button className="btn sm ghost" onClick={() => showHist(x)}>History</button>}
                {can('manager') && <button className="btn sm ghost" onClick={() => setEdit({ id: x.id, bin: x.bin, name: x.name, producer: x.producer, vintage: x.vintage ? String(x.vintage) : '', region: x.region, color: x.color, sizeMl: String(x.sizeMl), cost: cents(x.costCents), price: cents(x.priceCents), glass: cents(x.glassPriceCents), par: String(x.par) })}>Edit</button>}
              </td></tr>
          ))}</tbody></table>
        </section>
      )}
      {move && (
        <Modal title={move.name} onClose={() => setMove(null)} width={420}>
          <div className="seg" style={{ width: '100%', flexWrap: 'wrap' }}>{kinds.map(([k, l]) => <button key={k} type="button" aria-pressed={move.kind === k} onClick={() => setMove({ ...move, kind: k })}>{l}</button>)}</div>
          <F label={move.kind === 'count' ? 'Bottles you counted' : 'How many bottles'}><input className="input" type="number" min={0} value={move.qty} onChange={(e) => setMove({ ...move, qty: e.target.value })} /></F>
          <input className="input" placeholder="Note (optional)" maxLength={200} value={move.note} onChange={(e) => setMove({ ...move, note: e.target.value })} />
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setMove(null)}>Cancel</button><button className="btn primary" onClick={doMove}>Save</button></div>
        </Modal>
      )}
      {hist && (
        <Modal title={`${hist.name}: history`} onClose={() => setHist(null)} width={520}>
          {hist.rows.length === 0 ? <div className="muted">Nothing logged yet.</div> : (
            <table className="list"><tbody>{hist.rows.map((m: any) => <tr key={m.id}><td>{m.kind}</td><td className="num">{m.qty > 0 ? `+${m.qty}` : m.qty}</td><td className="dim">{m.note}</td><td className="dim">{m.by ? m.by.split(' ')[0] : ''}, {when(m.at)}</td></tr>)}</tbody></table>
          )}
        </Modal>
      )}
      {edit && (
        <Modal title={edit.id ? 'Edit wine' : 'Add a wine'} onClose={() => setEdit(null)} width={560}>
          <div className="row"><F label="Bin" grow={false}><input className="input" style={{ width: 90 }} maxLength={12} value={edit.bin} onChange={(e) => setEdit({ ...edit, bin: e.target.value })} /></F>
            <F label="Wine"><input className="input" maxLength={80} value={edit.name} placeholder="Rioja Reserva" onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></F>
            <F label="Vintage" grow={false}><input className="input" style={{ width: 90 }} inputMode="numeric" placeholder="NV" value={edit.vintage} onChange={(e) => setEdit({ ...edit, vintage: e.target.value })} /></F></div>
          <div className="row"><F label="Producer"><input className="input" maxLength={80} value={edit.producer} onChange={(e) => setEdit({ ...edit, producer: e.target.value })} /></F>
            <F label="Region"><input className="input" maxLength={80} value={edit.region} onChange={(e) => setEdit({ ...edit, region: e.target.value })} /></F></div>
          <div className="seg" style={{ width: '100%' }}>{COLORS.map(([k, l]) => <button key={k} type="button" aria-pressed={edit.color === k} onClick={() => setEdit({ ...edit, color: k })}>{l}</button>)}</div>
          <div className="row"><F label="Size (ml)"><input className="input" type="number" value={edit.sizeMl} onChange={(e) => setEdit({ ...edit, sizeMl: e.target.value })} /></F>
            <F label="Cost ($)"><input className="input" inputMode="decimal" value={edit.cost} onChange={(e) => setEdit({ ...edit, cost: e.target.value })} /></F>
            <F label="Bottle price ($)"><input className="input" inputMode="decimal" value={edit.price} onChange={(e) => setEdit({ ...edit, price: e.target.value })} /></F>
            <F label="Glass price ($)"><input className="input" inputMode="decimal" placeholder="Not by the glass" value={edit.glass} onChange={(e) => setEdit({ ...edit, glass: e.target.value })} /></F></div>
          <div className="row">{!edit.id && <F label="Bottles on hand"><input className="input" type="number" min={0} value={edit.onHand} onChange={(e) => setEdit({ ...edit, onHand: e.target.value })} /></F>}
            <F label="Par"><input className="input" type="number" min={0} value={edit.par} onChange={(e) => setEdit({ ...edit, par: e.target.value })} /></F></div>
          <div className="row">{edit.id && <button className="btn ghost" onClick={() => run(toast, api(`/staff/wines/${edit.id}`, { method: 'DELETE' }), 'Removed').then(() => { setEdit(null); reload(); })}>Remove</button>}<span className="grow" />
            <button className="btn" onClick={() => setEdit(null)}>Cancel</button><button className="btn primary" disabled={!edit.name.trim()} onClick={save}>Save</button></div>
        </Modal>
      )}
    </>
  );
}

/* ================= Draft kegs ================= */
export function Kegs() {
  const { can, settings } = useCC();
  const toast = useToast();
  const cur = settings.currency;
  const [k, reload] = useLive(['kegs'], () => api('/staff/kegs'), []);
  const [menu] = useLive(['menu'], () => (can('manager') ? api('/staff/menu') : Promise.resolve([])), []);
  const [tap, setTap] = useState<any>(null);
  const [edit, setEdit] = useState<any>(null);
  if (!k) return null;
  const doTap = () => run(toast, api(`/staff/kegs/${tap.beerId}/tap`, { method: 'POST', body: { line: tap.line } }))
    .then((r) => { if (r) { toast(r.replaced ? `Tapped. ${r.replaced} came off line ${tap.line}.` : 'Tapped', 'ok'); setTap(null); reload(); } });
  const save = () => {
    const body: any = { name: edit.name, style: edit.style, sizeL: Number(edit.sizeL), costCents: dollars(edit.cost), pourMl: Number(edit.pourMl) || 473, itemId: edit.itemId ? Number(edit.itemId) : null, par: Number(edit.par) || 0 };
    if (!edit.id) body.fullOnHand = Number(edit.full) || 0;
    run(toast, api(edit.id ? `/staff/kegs/${edit.id}` : '/staff/kegs', { method: edit.id ? 'PUT' : 'POST', body }), 'Saved').then((r) => { if (r) { setEdit(null); reload(); } });
  };
  const got = (b: any) => { const n = prompt(`How many full kegs of ${b.name} came in?`, '1'); if (n) run(toast, api(`/staff/kegs/${b.id}/received`, { method: 'POST', body: { qty: Number(n) } }), 'Added').then(reload); };
  return (
    <>
      <PageHead title="Draft beer" sub="What's on each tap line, how full it is, and how many pours each keg really gave.">
        <button className="btn" onClick={() => setTap({ beerId: k.beers[0]?.id || '', line: '' })} disabled={!k.beers.length}>Tap a keg</button>
        {can('manager') && <button className="btn primary" onClick={() => setEdit({ name: '', style: '', sizeL: '58.7', cost: '', pourMl: '473', itemId: '', full: '', par: '' })}><Icon name="plus" size={14} />Add a beer</button>}
      </PageHead>
      {k.reorder.length > 0 && <Alert><b>Order more:</b> {k.reorder.map((x: any) => `${x.need} × ${x.name}`).join(', ')}</Alert>}
      {k.beers.length === 0 ? <Empty title="No beers yet">{can('manager') ? 'Add each draft beer with its keg size, the pour size, and the menu item it sells as. Then the level comes from sales.' : 'A manager adds the draft list.'}</Empty> : (
        <div className="grid-2">
          <section className="panel"><div className="panel-h"><h3>On tap</h3></div>
            {k.taps.length === 0 ? <div className="panel-b muted">Nothing tapped yet.</div> : (
              <table className="list"><tbody>{k.taps.map((t: any) => (
                <tr key={t.id}><td className="dim">Line {t.line}</td><td><b>{t.name}</b><div className="dim" style={{ fontSize: 12 }}>tapped {when(t.tappedAt)}</div></td>
                  <td style={{ width: 160 }}>{t.pctLeft === null ? <span className="dim">Link a menu item to track</span> : (
                    <><div style={{ height: 8, borderRadius: 4, background: 'var(--line, #333)', overflow: 'hidden' }}><div style={{ width: `${t.pctLeft}%`, height: '100%', background: t.pctLeft <= 15 ? 'var(--red, #e53e3e)' : 'var(--green, #38a169)' }} /></div>
                      <span className="dim" style={{ fontSize: 12 }}>about {t.pctLeft}% left · {t.soldPours} of {t.poursPerKeg} pours</span></>)}</td>
                  <td className="num"><button className="btn sm" onClick={() => run(toast, api(`/staff/kegs/taps/${t.id}/empty`, { method: 'POST', body: {} }), 'Marked empty').then(reload)}>Kicked</button></td></tr>
              ))}</tbody></table>
            )}
          </section>
          <section className="panel"><div className="panel-h"><h3>In the cooler</h3></div>
            <table className="list"><thead><tr><th>Beer</th><th>Full kegs</th><th>Pours / keg</th><th /></tr></thead><tbody>{k.beers.map((b: any) => (
              <tr key={b.id}><td><b>{b.name}</b><div className="dim" style={{ fontSize: 12 }}>{[b.style, `${b.sizeL} L`, `${b.pourMl} ml pour`, b.pourCostCents !== undefined ? `${money(b.pourCostCents, cur)} a pour` : ''].filter(Boolean).join(' · ')}</div></td>
                <td className="num">{b.low ? <span className="chip amber">{b.fullOnHand}</span> : b.fullOnHand}{b.par ? <span className="dim"> / {b.par}</span> : ''}</td><td className="num dim">{b.poursPerKeg}</td>
                <td className="num" style={{ whiteSpace: 'nowrap' }}>{can('manager') && <button className="btn sm" onClick={() => got(b)}>Received</button>}
                  {can('manager') && <button className="btn sm ghost" onClick={() => setEdit({ id: b.id, name: b.name, style: b.style, sizeL: String(b.sizeL), cost: cents(b.costCents), pourMl: String(b.pourMl), itemId: b.itemId ? String(b.itemId) : '', par: String(b.par) })}>Edit</button>}</td></tr>
            ))}</tbody></table>
          </section>
        </div>
      )}
      {k.history.length > 0 && (
        <section className="panel" style={{ marginTop: 16 }}><div className="panel-h"><h3>Kicked kegs: actual yield</h3></div>
          <table className="list"><thead><tr><th>Beer</th><th>Line</th><th>Lasted</th><th>Pours sold</th><th>Yield</th></tr></thead><tbody>{k.history.map((t: any) => (
            <tr key={t.id}><td>{t.name}</td><td className="dim">{t.line}</td><td className="dim">{t.days} days</td><td className="num">{t.soldPours ?? '—'} / {t.poursPerKeg}</td>
              <td className="num">{t.yieldPct === null ? '—' : <span className={`chip ${t.yieldPct < 85 ? 'amber' : 'teal'}`}>{t.yieldPct}%</span>}</td></tr>
          ))}</tbody></table>
          <div className="panel-b dim" style={{ fontSize: 12.5 }}>Under about 85% usually means foam, free pours or line cleaning loss.</div>
        </section>
      )}
      {tap && (
        <Modal title="Tap a keg" onClose={() => setTap(null)} width={400}>
          <F label="Beer"><select className="input" value={tap.beerId} onChange={(e) => setTap({ ...tap, beerId: e.target.value })}>{k.beers.map((b: any) => <option key={b.id} value={b.id}>{b.name} ({b.fullOnHand} full)</option>)}</select></F>
          <F label="Tap line"><input className="input" maxLength={20} placeholder="1" value={tap.line} onChange={(e) => setTap({ ...tap, line: e.target.value })} /></F>
          <div className="dim" style={{ fontSize: 12.5 }}>Whatever was on that line is marked kicked.</div>
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setTap(null)}>Cancel</button><button className="btn primary" disabled={!tap.line.trim()} onClick={doTap}>Tap it</button></div>
        </Modal>
      )}
      {edit && (
        <Modal title={edit.id ? 'Edit beer' : 'Add a beer'} onClose={() => setEdit(null)} width={520}>
          <div className="row"><F label="Name"><input className="input" maxLength={80} value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></F>
            <F label="Style"><input className="input" maxLength={60} value={edit.style} onChange={(e) => setEdit({ ...edit, style: e.target.value })} /></F></div>
          <div className="row"><F label="Keg size (L)"><select className="input" value={edit.sizeL} onChange={(e) => setEdit({ ...edit, sizeL: e.target.value })}>
            {[['58.7', 'Half barrel (58.7 L)'], ['29.3', 'Quarter barrel (29.3 L)'], ['19.5', 'Sixth barrel (19.5 L)'], ['50', '50 L'], ['30', '30 L'], ['20', '20 L']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></F>
            <F label="Pour (ml)"><input className="input" type="number" value={edit.pourMl} onChange={(e) => setEdit({ ...edit, pourMl: e.target.value })} /></F>
            <F label="Keg cost ($)"><input className="input" inputMode="decimal" value={edit.cost} onChange={(e) => setEdit({ ...edit, cost: e.target.value })} /></F></div>
          <F label="Sells as (menu item)"><select className="input" value={edit.itemId} onChange={(e) => setEdit({ ...edit, itemId: e.target.value })}><option value="">Not linked</option>{(menu || []).map((m: any) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></F>
          <div className="row">{!edit.id && <F label="Full kegs now"><input className="input" type="number" min={0} value={edit.full} onChange={(e) => setEdit({ ...edit, full: e.target.value })} /></F>}
            <F label="Par"><input className="input" type="number" min={0} value={edit.par} onChange={(e) => setEdit({ ...edit, par: e.target.value })} /></F></div>
          <div className="row">{edit.id && <button className="btn ghost" onClick={() => run(toast, api(`/staff/kegs/${edit.id}`, { method: 'DELETE' }), 'Removed').then((r) => { if (r) { setEdit(null); reload(); } })}>Remove</button>}<span className="grow" />
            <button className="btn" onClick={() => setEdit(null)}>Cancel</button><button className="btn primary" disabled={!edit.name.trim()} onClick={save}>Save</button></div>
        </Modal>
      )}
    </>
  );
}

/* ================= CO2 and propane tanks ================= */
const TANKS: [string, string][] = [['co2', 'CO2'], ['propane', 'Propane'], ['nitrogen', 'Nitrogen'], ['beer_gas', 'Beer gas'], ['other', 'Other']];
export function Tanks() {
  const { can } = useCC();
  const toast = useToast();
  const [t, reload] = useLive(['tanks'], () => api('/staff/tanks'), []);
  const [edit, setEdit] = useState<any>(null);
  if (!t) return null;
  const swap = (x: any) => run(toast, api(`/staff/tanks/${x.id}/swap`, { method: 'POST', body: {} })).then((r) => { if (r) { toast(`Swapped. ${r.fullOnHand} full left.`, 'ok'); reload(); } });
  const level = (x: any, pct: number) => run(toast, api(`/staff/tanks/${x.id}/level`, { method: 'POST', body: { pct } }), 'Saved').then(reload);
  const got = (x: any) => { const n = prompt(`How many full ${x.name} tanks came in?`, '1'); if (n) run(toast, api(`/staff/tanks/${x.id}/received`, { method: 'POST', body: { qty: Number(n) } }), 'Added').then(reload); };
  const save = () => {
    const body: any = { name: edit.name, kind: edit.kind, location: edit.location, par: Number(edit.par) || 0 };
    if (!edit.id) body.fullOnHand = Number(edit.full) || 0;
    run(toast, api(edit.id ? `/staff/tanks/${edit.id}` : '/staff/tanks', { method: edit.id ? 'PUT' : 'POST', body }), 'Saved').then((r) => { if (r) { setEdit(null); reload(); } });
  };
  const low = t.filter((x: any) => x.low);
  return (
    <>
      <PageHead title="Gas tanks" sub="CO2 for the bar, propane for the patio. Log a swap, see how long a tank lasts, and know when to order.">
        {can('manager') && <button className="btn primary" onClick={() => setEdit({ name: '', kind: 'co2', location: '', full: '', par: '' })}><Icon name="plus" size={14} />Add a tank</button>}
      </PageHead>
      {low.length > 0 && <Alert><b>Order:</b> {low.map((x: any) => `${x.name} (${x.fullOnHand} full, par ${x.par})`).join(', ')}</Alert>}
      {t.length === 0 ? <Empty title="No tanks yet">{can('manager') ? 'Add each gas you use, how many full spares you keep, and the par.' : 'A manager adds the tanks.'}</Empty> : (
        <div className="grid-2">{t.map((x: any) => (
          <section key={x.id} className="panel"><div className="panel-h"><h3>{x.name}</h3><span className="dim">{TANKS.find((k) => k[0] === x.kind)?.[1]}{x.location ? ` · ${x.location}` : ''}</span></div>
            <div className="panel-b stack">
              <div className="row"><span className="grow">Full spares</span>{x.low ? <span className="chip amber">{x.fullOnHand}</span> : <b>{x.fullOnHand}</b>}{x.par ? <span className="dim">par {x.par}</span> : null}</div>
              <div className="row"><span className="grow">In use</span>{x.levelPct === null ? <span className="dim">no reading</span> : <b>{x.levelPct}%</b>}{x.levelAt && <span className="dim">{when(x.levelAt)}</span>}</div>
              <div className="row"><span className="grow">Last swap</span><span className="dim">{x.lastSwap ? when(x.lastSwap) : 'never'}</span></div>
              {x.avgDays !== null && <div className="row"><span className="grow">A tank lasts about</span><b>{x.avgDays} days</b>{x.nextSwapIn !== null && <span className="dim">next swap in ~{x.nextSwapIn} days</span>}</div>}
              <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                <button className="btn primary sm" disabled={x.fullOnHand < 1} onClick={() => swap(x)}>Swapped a tank</button>
                {[75, 50, 25, 10].map((p) => <button key={p} className="btn sm ghost" onClick={() => level(x, p)}>{p}%</button>)}
                <span className="grow" />
                {can('manager') && <button className="btn sm" onClick={() => got(x)}>Received</button>}
                {can('manager') && <button className="btn sm ghost" onClick={() => setEdit({ id: x.id, name: x.name, kind: x.kind, location: x.location, par: String(x.par) })}>Edit</button>}
              </div>
            </div>
          </section>
        ))}</div>
      )}
      {edit && (
        <Modal title={edit.id ? 'Edit tank' : 'Add a tank'} onClose={() => setEdit(null)} width={460}>
          <F label="Name"><input className="input" maxLength={60} placeholder="Bar CO2" value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></F>
          <div className="seg" style={{ width: '100%' }}>{TANKS.map(([k, l]) => <button key={k} type="button" aria-pressed={edit.kind === k} onClick={() => setEdit({ ...edit, kind: k })}>{l}</button>)}</div>
          <F label="Where it is"><input className="input" maxLength={60} placeholder="Keg room" value={edit.location} onChange={(e) => setEdit({ ...edit, location: e.target.value })} /></F>
          <div className="row">{!edit.id && <F label="Full spares now"><input className="input" type="number" min={0} value={edit.full} onChange={(e) => setEdit({ ...edit, full: e.target.value })} /></F>}
            <F label="Par"><input className="input" type="number" min={0} value={edit.par} onChange={(e) => setEdit({ ...edit, par: e.target.value })} /></F></div>
          <div className="row">{edit.id && <button className="btn ghost" onClick={() => run(toast, api(`/staff/tanks/${edit.id}`, { method: 'DELETE' }), 'Removed').then(() => { setEdit(null); reload(); })}>Remove</button>}<span className="grow" />
            <button className="btn" onClick={() => setEdit(null)}>Cancel</button><button className="btn primary" disabled={!edit.name.trim()} onClick={save}>Save</button></div>
        </Modal>
      )}
    </>
  );
}

/* ================= Staff under 18 ================= */
export function Minors() {
  const toast = useToast();
  const [m, reload] = useLive(['staff', 'shifts', 'settings'], () => api('/staff/minors'), []);
  const [users] = useLive(['staff'], () => api('/staff/users'), []);
  const [add, setAdd] = useState<any>(null);
  if (!m || !users) return null;
  const save = (userId: number, birthDate: string | null) => run(toast, api(`/staff/minors/${userId}`, { method: 'PUT', body: { birthDate } }), birthDate ? 'Saved' : 'Removed').then((r) => { if (r) { setAdd(null); reload(); } });
  const listed = new Set(m.people.map((p: any) => p.userId));
  return (
    <>
      <PageHead title="Staff under 18" sub={`Hour limits for minors: ${m.rules.dayHours} hours a day, ${m.rules.weekHours} a week, done by ${m.rules.latestEnd}. Change these in Settings. The schedule warns you when a shift breaks them.`}>
        <button className="btn primary" onClick={() => setAdd({ userId: '', birthDate: '' })}><Icon name="plus" size={14} />Add someone</button>
      </PageHead>
      {m.warnings.length > 0 && (
        <section className="panel" style={{ marginBottom: 16, borderLeft: '4px solid var(--red, #e53e3e)' }}><div className="panel-h"><h3>Next two weeks: shifts that break the rules</h3></div>
          <table className="list"><tbody>{m.warnings.map((w: any, i: number) => <tr key={i}><td><b>{w.name}</b></td><td>{nice(w.date)} {w.start}–{w.end}</td><td className="dim">{w.problems.map((p: string) => p.replace('under 18: ', '')).join('; ')}</td></tr>)}</tbody></table>
        </section>
      )}
      {m.people.length === 0 ? <Empty title="Nobody under 18 on the team">Add a birth date for anyone under 18 and their shifts get checked against the limits.</Empty> : (
        <section className="panel"><table className="list"><thead><tr><th>Name</th><th>Age</th><th>Turns 18</th><th /></tr></thead><tbody>{m.people.map((p: any) => (
          <tr key={p.userId}><td>{p.name}</td><td>{p.age}</td><td className="dim">{new Date(`${p.turns18}T12:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}</td><td className="num"><button className="btn sm ghost" onClick={() => save(p.userId, null)}>Remove</button></td></tr>
        ))}</tbody></table></section>
      )}
      {m.warnings.length === 0 && m.people.length > 0 && <div className="dim" style={{ marginTop: 10 }}>No problems on the schedule for the next two weeks.</div>}
      {add && (
        <Modal title="Add someone under 18" onClose={() => setAdd(null)} width={420}>
          <F label="Team member"><select className="input" value={add.userId} onChange={(e) => setAdd({ ...add, userId: e.target.value })}><option value="">Pick someone</option>
            {users.filter((u: any) => u.active && !listed.has(u.id)).map((u: any) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></F>
          <F label="Birth date"><input className="input" type="date" value={add.birthDate} onChange={(e) => setAdd({ ...add, birthDate: e.target.value })} /></F>
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setAdd(null)}>Cancel</button><button className="btn primary" disabled={!add.userId || !add.birthDate} onClick={() => save(Number(add.userId), add.birthDate)}>Save</button></div>
        </Modal>
      )}
    </>
  );
}
export function MinorsPanel({ f, setF }: { f?: any; setF?: any }) {
  return (
    <section className="panel"><div className="panel-h"><h3>Staff under 18</h3></div><div className="panel-b stack">
      <div className="row">
        <F label="Most hours a day"><input className="input" type="number" min={1} max={16} value={f.minor_day_hours} onChange={(e) => setF({ ...f, minor_day_hours: e.target.value })} /></F>
        <F label="Most hours a week"><input className="input" type="number" min={1} max={80} value={f.minor_week_hours} onChange={(e) => setF({ ...f, minor_week_hours: e.target.value })} /></F>
        <F label="Latest finish"><input className="input" type="time" value={f.minor_latest_end} onChange={(e) => setF({ ...f, minor_latest_end: e.target.value })} /></F>
      </div>
      <div className="row">
        <F label="Break needed after (hours, 0 = off)"><input className="input" type="number" min={0} max={12} step={0.5} value={f.minor_break_after_hours} onChange={(e) => setF({ ...f, minor_break_after_hours: e.target.value })} /></F>
        <F label="Break length (minutes)"><input className="input" type="number" min={10} max={120} value={f.minor_break_min} onChange={(e) => setF({ ...f, minor_break_min: e.target.value })} /></F>
      </div>
      <span className="dim" style={{ fontSize: 12.5 }}>Missed meal breaks checks staff under 18 against this break rule instead of the adult one.</span>
      <span className="dim" style={{ fontSize: 12.5 }}>Check your state's rules. School-week limits are often lower. These are warnings on the schedule, not blocks.</span>
    </div></section>
  );
}

/* ================= Standing supplier orders ================= */
export function StandingOrders() {
  const toast = useToast();
  const [list, reload] = useLive(['purchasing'], () => api('/staff/standing-orders'), []);
  const [ing] = useLive(['purchasing'], () => api('/staff/ingredients'), []);
  const [edit, setEdit] = useState<any>(null);
  if (!list || !ing) return null;
  const go = (x: any) => run(toast, api(`/staff/standing-orders/${x.id}/run`, { method: 'POST', body: {} })).then((r) => { if (r) { toast(`Draft order made with ${r.lines} item${r.lines === 1 ? '' : 's'}. Send it from Purchasing.`, 'ok'); reload(); } });
  const save = () => {
    const body = { supplierId: Number(edit.supplierId), name: edit.name, dow: Number(edit.dow), mode: edit.mode, notes: edit.notes, lines: edit.lines.filter((l: any) => l.ingredientId).map((l: any) => ({ ingredientId: Number(l.ingredientId), qty: Number(l.qty) || 0 })) };
    run(toast, api(edit.id ? `/staff/standing-orders/${edit.id}` : '/staff/standing-orders', { method: edit.id ? 'PUT' : 'POST', body }), 'Saved').then((r) => { if (r) { setEdit(null); reload(); } });
  };
  const setLine = (i: number, patch: any) => setEdit({ ...edit, lines: edit.lines.map((l: any, j: number) => (j === i ? { ...l, ...patch } : l)) });
  return (
    <>
      <PageHead title="Standing orders" sub="The order you place every week. On its day a draft is made for you in Purchasing, ready to check and send.">
        <button className="btn primary" disabled={!ing.suppliers.length} onClick={() => setEdit({ supplierId: String(ing.suppliers[0]?.id || ''), name: '', dow: '1', mode: 'fixed', notes: '', lines: [{ ingredientId: '', qty: '' }] })}><Icon name="plus" size={14} />New standing order</button>
      </PageHead>
      {!ing.suppliers.length && <Alert>Add a supplier in Purchasing first.</Alert>}
      {list.length === 0 ? <Empty title="No standing orders">Set up the produce, dairy or bread order you place on the same day each week.</Empty> : (
        <div className="grid-2">{list.map((x: any) => (
          <section key={x.id} className="panel"><div className="panel-h"><h3>{x.name}</h3><span className="dim">{x.supplier} · every {DOW[x.dow]}</span></div>
            <div className="panel-b stack" style={{ gap: 6 }}>
              <span className="dim" style={{ fontSize: 12.5 }}>{x.mode === 'par' ? 'Orders up to par from your current stock.' : 'Orders the same amounts each time.'} Next draft: {nice(x.nextRun)}.{x.arrivesOn ? ` Arrives ${nice(x.arrivesOn)}.` : ''}{x.lastRun ? ` Last: ${nice(x.lastRun)}.` : ''}</span>
              <table className="list"><tbody>{x.lines.map((l: any) => <tr key={l.ingredientId}><td>{l.name}</td><td className="num">{l.qty} {l.unit}</td></tr>)}</tbody></table>
              {x.notes && <span className="dim">{x.notes}</span>}
              <div className="row"><button className="btn sm primary" onClick={() => go(x)}>Make the draft now</button><span className="grow" />
                <button className="btn sm ghost" onClick={() => setEdit({ id: x.id, supplierId: String(x.supplierId), name: x.name, dow: String(x.dow), mode: x.mode, notes: x.notes, lines: x.lines.map((l: any) => ({ ingredientId: String(l.ingredientId), qty: String(l.setQty) })) })}>Edit</button></div>
            </div>
          </section>
        ))}</div>
      )}
      {edit && (
        <Modal title={edit.id ? 'Edit standing order' : 'New standing order'} onClose={() => setEdit(null)} width={560}>
          <div className="row"><F label="Name"><input className="input" maxLength={60} placeholder="Produce" value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></F>
            <F label="Supplier"><select className="input" value={edit.supplierId} onChange={(e) => setEdit({ ...edit, supplierId: e.target.value })}>{ing.suppliers.map((s: any) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></F>
            <F label="Day"><select className="input" value={edit.dow} onChange={(e) => setEdit({ ...edit, dow: e.target.value })}>{DOW.map((d, i) => <option key={d} value={i}>{d}</option>)}</select></F></div>
          <div className="seg" style={{ width: '100%' }}>{[['fixed', 'Same amounts'], ['par', 'Up to par']].map(([k, l]) => <button key={k} type="button" aria-pressed={edit.mode === k} onClick={() => setEdit({ ...edit, mode: k })}>{l}</button>)}</div>
          {edit.lines.map((l: any, i: number) => (
            <div key={i} className="row"><select className="input grow" value={l.ingredientId} onChange={(e) => setLine(i, { ingredientId: e.target.value })}><option value="">Pick an ingredient</option>
              {ing.ingredients.map((g: any) => <option key={g.id} value={g.id}>{g.name} ({g.unit}){edit.mode === 'par' ? ` · par ${g.par ?? 'not set'}` : ''}</option>)}</select>
              {edit.mode === 'fixed' && <input className="input" style={{ width: 90 }} type="number" min={0} placeholder="Qty" value={l.qty} onChange={(e) => setLine(i, { qty: e.target.value })} />}
              <button className="btn sm ghost" onClick={() => setEdit({ ...edit, lines: edit.lines.filter((_: any, j: number) => j !== i) })} aria-label="Remove"><Icon name="x" size={14} /></button></div>
          ))}
          <button className="btn sm" onClick={() => setEdit({ ...edit, lines: [...edit.lines, { ingredientId: '', qty: '' }] })}>Add an item</button>
          <input className="input" maxLength={300} placeholder="Notes for the order (optional)" value={edit.notes} onChange={(e) => setEdit({ ...edit, notes: e.target.value })} />
          <div className="row">{edit.id && <button className="btn ghost" onClick={() => run(toast, api(`/staff/standing-orders/${edit.id}`, { method: 'DELETE' }), 'Removed').then(() => { setEdit(null); reload(); })}>Remove</button>}<span className="grow" />
            <button className="btn" onClick={() => setEdit(null)}>Cancel</button><button className="btn primary" disabled={!edit.name.trim()} onClick={save}>Save</button></div>
        </Modal>
      )}
    </>
  );
}

/* ================= Event order sheets ================= */
const blankSheet = () => ({ title: '', date: '', startTime: '', endTime: '', guests: '', contact: '', phone: '', menu: [], timeline: [], setup: '', staffing: '', bar: '', allergies: '', notes: '' });
export function EventSheets() {
  const { can } = useCC();
  const toast = useToast();
  const [all, setAll] = useState(false);
  const [list, reload] = useLive(['events'], () => api(`/staff/event-sheets${all ? '?all=1' : ''}`), [all]);
  const [rooms] = useLive(['rooms'], () => (can('manager') ? api('/staff/rooms').catch(() => ({ bookings: [] })) : Promise.resolve([])), []);
  const [view, setView] = useState<any>(null);
  const [edit, setEdit] = useState<any>(null);
  if (!list) return null;
  const open = (id: number) => run(toast, api(`/staff/event-sheets/${id}`)).then((r) => r && setView(r));
  const fromBooking = (bid: number) => run(toast, api('/staff/event-sheets', { method: 'POST', body: { roomBookingId: bid } }), 'Sheet started from the booking').then((r) => { if (r) { reload(); open(r.id); } });
  const save = () => {
    const body = { ...edit, guests: Number(edit.guests) || 0, menu: edit.menu.filter((m: any) => m.item.trim()).map((m: any) => ({ ...m, qty: Number(m.qty) || 0 })), timeline: edit.timeline.filter((t: any) => t.what.trim()) };
    delete body.id; delete body.status; delete body.updatedBy; delete body.updatedAt; delete body.roomBookingId;
    run(toast, api(edit.id ? `/staff/event-sheets/${edit.id}` : '/staff/event-sheets', { method: edit.id ? 'PUT' : 'POST', body }), 'Saved').then((r) => { if (r) { const id = edit.id || r.id; setEdit(null); reload(); open(id); } });
  };
  const status = (s: string) => run(toast, api(`/staff/event-sheets/${view.id}/status`, { method: 'POST', body: { status: s } }), s === 'final' ? 'Final. The team was told.' : 'Back to draft').then(() => { reload(); open(view.id); });
  const bookings = (Array.isArray(rooms) ? rooms : rooms?.bookings || []).filter((b: any) => ['requested', 'confirmed'].includes(b.status));
  const Block = ({ t, v }: { t: string; v: string }) => (v ? <div><h4 style={{ margin: '12px 0 4px' }}>{t}</h4><div style={{ whiteSpace: 'pre-wrap' }}>{v}</div></div> : null);
  return (
    <>
      <PageHead title="Event sheets" sub="One page for each private party or catering job: menu, timeline, setup, bar, allergies. Print it for the kitchen and the floor.">
        <div className="seg">{[[false, 'Coming up'], [true, 'All']].map(([k, l]) => <button key={String(k)} type="button" aria-pressed={all === k} onClick={() => setAll(k as boolean)}>{l as string}</button>)}</div>
        {can('manager') && <button className="btn primary" onClick={() => setEdit(blankSheet())}><Icon name="plus" size={14} />New sheet</button>}
      </PageHead>
      {can('manager') && bookings.length > 0 && (
        <Alert><b>Private room bookings:</b> {bookings.slice(0, 6).map((b: any) => <button key={b.id} className="btn sm ghost" onClick={() => fromBooking(b.id)}>{b.name} · {nice(b.date)}</button>)}<span className="dim"> Start a sheet from a booking.</span></Alert>
      )}
      {list.length === 0 ? <Empty title="No event sheets">{can('manager') ? 'Start one from a private room booking, or make one for a catering job.' : 'Managers write these for private parties and catering.'}</Empty> : (
        <section className="panel"><table className="list"><thead><tr><th>When</th><th>Event</th><th>Guests</th><th /></tr></thead><tbody>{list.map((x: any) => (
          <tr key={x.id} style={{ cursor: 'pointer' }} onClick={() => open(x.id)}><td>{nice(x.date)}{x.startTime ? ` ${x.startTime}` : ''}</td><td><b>{x.title}</b></td><td className="num">{x.guests || ''}</td>
            <td className="num">{x.status === 'final' ? <span className="chip teal">Final</span> : <span className="chip">Draft</span>}</td></tr>
        ))}</tbody></table></section>
      )}
      {view && (
        <Modal title={view.title} onClose={() => setView(null)} width={720}>
          <div className="print-sheet">
            <div className="row" style={{ flexWrap: 'wrap', gap: 14 }}><b>{nice(view.date)}{view.startTime ? `, ${view.startTime}` : ''}{view.endTime ? `–${view.endTime}` : ''}</b>{view.guests > 0 && <span>{view.guests} guests</span>}
              {(view.contact || view.phone) && <span className="dim">Contact: {[view.contact, view.phone].filter(Boolean).join(', ')}</span>}{view.status === 'final' ? <span className="chip teal">Final</span> : <span className="chip">Draft</span>}</div>
            {view.allergies && <div style={{ marginTop: 10, padding: 10, border: '2px solid var(--red, #e53e3e)', borderRadius: 6 }}><b>Allergies:</b> {view.allergies}</div>}
            {view.timeline.length > 0 && <><h4 style={{ margin: '12px 0 4px' }}>Timeline</h4><table className="list"><tbody>{view.timeline.map((t: any, i: number) => <tr key={i}><td style={{ width: 70 }}><b>{t.time}</b></td><td>{t.what}</td></tr>)}</tbody></table></>}
            {view.menu.length > 0 && <><h4 style={{ margin: '12px 0 4px' }}>Menu</h4><table className="list"><tbody>{view.menu.map((m: any, i: number) => <tr key={i}><td className="dim">{m.course}</td><td>{m.item}{m.note ? <span className="dim"> · {m.note}</span> : ''}</td><td className="num">{m.qty || ''}</td></tr>)}</tbody></table></>}
            <Block t="Setup" v={view.setup} /><Block t="Staffing" v={view.staffing} /><Block t="Bar" v={view.bar} /><Block t="Notes" v={view.notes} />
            {view.updatedBy && <div className="dim" style={{ fontSize: 12, marginTop: 12 }}>Last changed by {view.updatedBy}, {when(view.updatedAt)}</div>}
          </div>
          <div className="row no-print"><button className="btn" onClick={() => window.print()}><Icon name="print" size={15} />Print</button><span className="grow" />
            {can('manager') && <button className="btn ghost" onClick={() => { if (confirm('Delete this sheet?')) run(toast, api(`/staff/event-sheets/${view.id}`, { method: 'DELETE' }), 'Deleted').then(() => { setView(null); reload(); }); }}>Delete</button>}
            {can('manager') && <button className="btn" onClick={() => { setEdit({ ...view, guests: String(view.guests || '') }); setView(null); }}>Edit</button>}
            {can('manager') && (view.status === 'final' ? <button className="btn" onClick={() => status('draft')}>Back to draft</button> : <button className="btn primary" onClick={() => status('final')}>Mark final</button>)}</div>
        </Modal>
      )}
      {edit && (
        <Modal title={edit.id ? 'Edit event sheet' : 'New event sheet'} onClose={() => setEdit(null)} width={720}>
          <F label="Event"><input className="input" maxLength={120} placeholder="Lee retirement dinner" value={edit.title} onChange={(e) => setEdit({ ...edit, title: e.target.value })} /></F>
          <div className="row"><F label="Date"><input className="input" type="date" value={edit.date} onChange={(e) => setEdit({ ...edit, date: e.target.value })} /></F>
            <F label="Start"><input className="input" type="time" value={edit.startTime} onChange={(e) => setEdit({ ...edit, startTime: e.target.value })} /></F>
            <F label="End"><input className="input" type="time" value={edit.endTime} onChange={(e) => setEdit({ ...edit, endTime: e.target.value })} /></F>
            <F label="Guests"><input className="input" type="number" min={0} value={edit.guests} onChange={(e) => setEdit({ ...edit, guests: e.target.value })} /></F></div>
          <div className="row"><F label="Contact"><input className="input" maxLength={80} value={edit.contact} onChange={(e) => setEdit({ ...edit, contact: e.target.value })} /></F>
            <F label="Phone"><input className="input" maxLength={30} value={edit.phone} onChange={(e) => setEdit({ ...edit, phone: e.target.value })} /></F></div>
          <h4 style={{ margin: '8px 0 0' }}>Timeline</h4>
          {edit.timeline.map((t: any, i: number) => (
            <div key={i} className="row"><input className="input" type="time" style={{ width: 120 }} value={t.time} onChange={(e) => setEdit({ ...edit, timeline: edit.timeline.map((x: any, j: number) => (j === i ? { ...x, time: e.target.value } : x)) })} />
              <input className="input grow" maxLength={200} placeholder="Guests arrive, passed apps" value={t.what} onChange={(e) => setEdit({ ...edit, timeline: edit.timeline.map((x: any, j: number) => (j === i ? { ...x, what: e.target.value } : x)) })} />
              <button className="btn sm ghost" aria-label="Remove" onClick={() => setEdit({ ...edit, timeline: edit.timeline.filter((_: any, j: number) => j !== i) })}><Icon name="x" size={14} /></button></div>
          ))}
          <button className="btn sm" onClick={() => setEdit({ ...edit, timeline: [...edit.timeline, { time: edit.startTime || '18:00', what: '' }] })}>Add a time</button>
          <h4 style={{ margin: '8px 0 0' }}>Menu</h4>
          {edit.menu.map((m: any, i: number) => {
            const set = (p: any) => setEdit({ ...edit, menu: edit.menu.map((x: any, j: number) => (j === i ? { ...x, ...p } : x)) });
            return (
              <div key={i} className="row"><input className="input" style={{ width: 120 }} maxLength={40} placeholder="Course" value={m.course} onChange={(e) => set({ course: e.target.value })} />
                <input className="input grow" maxLength={120} placeholder="Dish" value={m.item} onChange={(e) => set({ item: e.target.value })} />
                <input className="input" style={{ width: 70 }} type="number" min={0} placeholder="Qty" value={m.qty || ''} onChange={(e) => set({ qty: e.target.value })} />
                <input className="input" style={{ width: 150 }} maxLength={200} placeholder="Note" value={m.note} onChange={(e) => set({ note: e.target.value })} />
                <button className="btn sm ghost" aria-label="Remove" onClick={() => setEdit({ ...edit, menu: edit.menu.filter((_: any, j: number) => j !== i) })}><Icon name="x" size={14} /></button></div>
            );
          })}
          <button className="btn sm" onClick={() => setEdit({ ...edit, menu: [...edit.menu, { course: '', item: '', qty: '', note: '' }] })}>Add a dish</button>
          {[['allergies', 'Allergies and diets'], ['setup', 'Setup (tables, linens, AV)'], ['staffing', 'Staffing'], ['bar', 'Bar'], ['notes', 'Notes']].map(([k, l]) => (
            <F key={k} label={l}><textarea className="input" rows={2} value={edit[k]} onChange={(e) => setEdit({ ...edit, [k]: e.target.value })} /></F>
          ))}
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setEdit(null)}>Cancel</button><button className="btn primary" disabled={!edit.title.trim() || !edit.date} onClick={save}>Save</button></div>
        </Modal>
      )}
    </>
  );
}

/* ================= Manager on duty ================= */
export function ManagerOnDuty() {
  const { can } = useCC();
  const toast = useToast();
  const [m, reload] = useLive(['mod', 'shifts'], () => api('/staff/mod?days=14'), []);
  const [users] = useLive(['staff'], () => (can('manager') ? api('/staff/users') : Promise.resolve([])), []);
  if (!m) return null;
  const mgrs = (users || []).filter((u: any) => u.active && (u.role === 'manager' || u.role === 'owner'));
  const set = (day: string, slot: string, v: string) => run(toast, api(`/staff/mod/${day}`, { method: 'PUT', body: { [slot]: v ? Number(v) : null } }), 'Saved').then(reload);
  const who = (x: any) => (x ? <span>{x.name}{x.auto && <span className="dim"> (from the schedule)</span>}</span> : <span className="dim">nobody</span>);
  return (
    <>
      <PageHead title="Manager on duty" sub={`Who's in charge for the open (before ${m.split}) and the close. It fills in from the schedule; pick someone to override. Shows on the lineup and the clock-in screen.`} />
      {m.now && <Stats items={[[m.now.name, `in charge now (${m.now.slot})`]]} />}
      <section className="panel"><table className="list"><thead><tr><th>Day</th><th>Open</th><th>Close</th></tr></thead><tbody>{m.days.map((d: any) => (
        <tr key={d.day}><td>{nice(d.day)}</td>{['open', 'close'].map((slot) => (
          <td key={slot}>{can('manager') ? (
            <select className="input" value={d[slot] && !d[slot].auto ? String(d[slot].userId) : ''} onChange={(e) => set(d.day, slot, e.target.value)}>
              <option value="">{d[slot]?.auto ? `${d[slot].name} (from the schedule)` : 'From the schedule (nobody yet)'}</option>
              {mgrs.map((u: any) => <option key={u.id} value={u.id}>{u.name}</option>)}</select>
          ) : who(d[slot])}</td>
        ))}</tr>
      ))}</tbody></table></section>
    </>
  );
}
export function ModPanel({ f, setF }: { f?: any; setF?: any }) {
  return (
    <section className="panel"><div className="panel-h"><h3>Manager on duty</h3></div><div className="panel-b stack">
      <F label="The open ends and the close starts at"><input className="input" type="time" value={f.mod_split} onChange={(e) => setF({ ...f, mod_split: e.target.value })} /></F>
      <span className="dim" style={{ fontSize: 12.5 }}>A manager whose shift starts before this time covers the open; one whose shift ends after it covers the close.</span>
    </div></section>
  );
}
