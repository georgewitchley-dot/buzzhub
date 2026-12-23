// Recipe scaling for catering: pick dishes and portions, see the amounts to make, one combined shopping list,
// food cost and cost per portion, then print a clean prep sheet.
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { api, money } from '../lib';
import { Icon, useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';

type Row = { itemId: string; portions: string };
const num = (v: number) => (v ?? 0).toLocaleString(undefined, { maximumFractionDigits: 3 });
const amt = (x: any) => `${num(x.amount)} ${x.amountUnit}`;
const mins = (m: number) => (m >= 90 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}` : `${m} min`);
const plural = (n: number, w: string) => `${num(n)} ${w}${n === 1 ? '' : 's'}`;

function Sheet({ d, cur, forPrint }: { d: any; cur: string; forPrint?: boolean }) {
  const c = (x: number | null) => (x === null || x === undefined ? '' : money(Math.round(x), cur));
  const anyOnOrder = d.shopping.some((s: any) => s.onOrder > 0);
  return (
    <div className="scale-sheet">
      {forPrint && <h1 style={{ margin: '0 0 4px' }}>{d.name || 'Catering prep sheet'}</h1>}
      {forPrint && <p style={{ margin: '0 0 12px' }}>{plural(d.portions, 'portion')} in all. Food cost {c(d.costCents)}{d.costPerPortionCents !== null ? `, ${c(d.costPerPortionCents)} a portion` : ''}.</p>}
      {d.missing.length > 0 && (
        <div className="claim" style={{ marginBottom: 14 }}>No recipe yet for {d.missing.join(', ')}. Add its ingredients in Purchasing to see amounts and cost. The totals below leave {d.missing.length === 1 ? 'it' : 'them'} out.</div>
      )}
      <section className="panel" style={{ marginBottom: 14 }}>
        <div className="panel-h"><h3>Shopping list</h3></div>
        {d.shopping.length === 0 ? <div className="panel-b muted">Nothing to buy yet: none of these dishes has a recipe.</div> : (
          <table className="list"><thead><tr><th>Ingredient</th><th className="num">Amount</th>{anyOnOrder && <th className="num">Already on order</th>}<th>For</th><th className="num">Cost</th></tr></thead>
            <tbody>{d.shopping.map((s: any) => (
              <tr key={s.ingredientId}><td><b>{s.name}</b></td><td className="num"><b>{amt(s)}</b>{s.amountUnit !== s.unit && <div className="dim" style={{ fontSize: 12 }}>{num(s.qty)} {s.unit}</div>}</td>
                {anyOnOrder && <td className="num">{s.onOrder > 0 ? `${num(s.onOrder)} ${s.unit}` : <span className="dim">-</span>}</td>}
                <td className="muted">{s.usedIn.join(', ')}</td><td className="num">{c(s.costCents)}</td></tr>
            ))}<tr><td><b>Food cost</b></td><td />{anyOnOrder && <td />}<td /><td className="num"><b>{c(d.costCents)}</b></td></tr></tbody></table>
        )}
      </section>
      {d.items.map((it: any, i: number) => (
        <section key={i} className="panel scale-dish" style={{ marginBottom: 14 }}>
          <div className="panel-h"><h3 className="grow">{it.name} <span className="muted" style={{ fontWeight: 500 }}>for {plural(it.portions, 'portion')}</span></h3>
            {it.hasRecipe ? <span className="muted">{c(it.costCents)} ({c(it.costPerPortionCents)} a portion)</span> : <span className="chip amber">{it.flag}</span>}</div>
          <div className="panel-b">
            <p className="dim" style={{ marginTop: 0, fontSize: 13 }}>
              {it.batches === 1 ? 'Make the recipe once' : `Make ${num(it.batches)} times the recipe`} (one recipe makes {num(it.yieldQty)} {it.yieldUnit}{it.yieldQty === 1 ? '' : 's'}).
              {it.prepMinutes !== null && ` About ${mins(it.prepMinutes)} a batch, ${mins(it.totalPrepMinutes)} if made one batch at a time.`}
            </p>
            {it.hasRecipe ? (
              <table className="list"><tbody>{it.ingredients.map((g: any) => (
                <tr key={g.ingredientId}><td>{g.name}</td><td className="num"><b>{amt(g)}</b></td><td className="num dim">{c(g.costCents)}</td></tr>
              ))}</tbody></table>
            ) : <p className="muted" style={{ margin: 0 }}>No recipe yet. Add its ingredients in Purchasing and it will scale here.</p>}
            {it.steps.length > 0 && <><h4 style={{ margin: '14px 0 6px' }}>Steps</h4><ol style={{ margin: 0, paddingLeft: 20 }}>{it.steps.map((s: string, n: number) => <li key={n} style={{ marginBottom: 4 }}>{s}</li>)}</ol></>}
            {it.notes && <p style={{ whiteSpace: 'pre-wrap', marginBottom: 0 }}><b>Notes:</b> {it.notes}</p>}
          </div>
        </section>
      ))}
    </div>
  );
}

function Made({ r, cur }: { r: any; cur: string }) {
  const list = (xs: any[]) => xs.map((x) => `${num(x.qty)} ${x.unit} ${x.name}`).join(', ');
  return (
    <div style={{ display: 'grid', gap: 10 }}>
      {r.orders.length === 0 ? <div className="claim">No supplier orders were needed{r.covered.length ? `: what you have ${r.subtractOnHand && r.subtractOnOrder ? 'on hand and on order' : r.subtractOnOrder ? 'on order' : 'on hand'} covers it` : ''}.</div> : (
        <table className="list"><thead><tr><th>Order</th><th>Supplier</th><th>Items</th><th className="num">Cost</th><th /></tr></thead>
          <tbody>{r.orders.map((o: any) => (
            <tr key={o.poId}><td className="num">#{o.poId} <span className="chip blue">Draft</span></td><td><b>{o.supplier}</b></td>
              <td className="muted" style={{ fontSize: 13.5 }}>{list(o.lines)}</td><td className="num">{money(o.totalCents, cur)}</td>
              <td><Link className="btn sm" to="/purchasing?tab=orders">Open in Purchasing</Link></td></tr>
          ))}{r.orders.length > 1 && <tr><td><b>All orders</b></td><td /><td /><td className="num"><b>{money(r.totalCents, cur)}</b></td><td /></tr>}</tbody></table>
      )}
      {r.noSupplier.length > 0 && (
        <div className="claim">No supplier set for {list(r.noSupplier)} (about {money(r.noSupplierCents, cur)}). Buy {r.noSupplier.length === 1 ? 'it' : 'them'} yourself, or pick a supplier for {r.noSupplier.length === 1 ? 'that ingredient' : 'those ingredients'} in Purchasing.</div>
      )}
      {r.covered.length > 0 && <p className="dim" style={{ margin: 0, fontSize: 13 }}>Already {r.subtractOnHand && r.subtractOnOrder ? 'on hand or on order' : r.subtractOnOrder ? 'on order' : 'on hand'}, so not ordered: {r.covered.map((x: any) => x.name).join(', ')}.</p>}
      {r.subtractOnOrder && (r.countedOrders.length > 0
        ? <p className="dim" style={{ margin: 0, fontSize: 13 }}>Counted what is still to come in on {r.countedOrders.length === 1 ? 'this sent order' : 'these sent orders'}: {r.countedOrders.map((o: any) => `#${o.poId} from ${o.supplier}`).join(', ')}.</p>
        : <p className="dim" style={{ margin: 0, fontSize: 13 }}>None of these ingredients is on an order that was sent and not received yet.</p>)}
      {r.orders.length > 0 && <p className="dim" style={{ margin: 0, fontSize: 13 }}>Amounts are rounded up, so you never order less than you need.</p>}
    </div>
  );
}

export function CateringScale() {
  const { settings } = useCC();
  const cur = settings.currency;
  const toast = useToast();
  const [dishes] = useLive(['menu'], () => api('/staff/huddle/recipes'), []);
  const [quotes] = useLive(['invoices'], () => api('/staff/invoices'), []);
  const [name, setName] = useState('');
  const [rows, setRows] = useState<Row[]>([{ itemId: '', portions: '' }]);
  const [guests, setGuests] = useState('');
  const [sheet, setSheet] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [useStock, setUseStock] = useState(true);
  const [useOnOrder, setUseOnOrder] = useState(true);
  const [made, setMade] = useState<any>(null);
  const [ordering, setOrdering] = useState(false);
  useEffect(() => {
    if (!printing) return;
    document.body.classList.add('printing-prep');
    const done = () => { document.body.classList.remove('printing-prep'); setPrinting(false); };
    window.addEventListener('afterprint', done, { once: true });
    const t = setTimeout(() => window.print(), 50);
    return () => { clearTimeout(t); window.removeEventListener('afterprint', done); document.body.classList.remove('printing-prep'); };
  }, [printing]);
  if (!dishes) return null;
  const set = (i: number, k: keyof Row, v: string) => { setRows(rows.map((r, n) => (n === i ? { ...r, [k]: v } : r))); setSheet(null); setMade(null); };
  const cats = [...new Set(dishes.map((r: any) => r.category || 'Other'))] as string[];
  const fromQuote = (id: string) => {
    const q = quotes?.invoices?.find((x: any) => String(x.id) === id); if (!q) return;
    const lines = typeof q.lines === 'string' ? JSON.parse(q.lines) : q.lines || [];
    const found: Row[] = []; let skipped = 0;
    for (const l of lines) {
      const m = dishes.find((x: any) => x.name.trim().toLowerCase() === String(l.name).trim().toLowerCase());
      if (m) found.push({ itemId: String(m.itemId), portions: String(l.qty) }); else skipped += 1;
    }
    if (!found.length) { toast('None of the lines on that quote match a dish on your menu.', 'err'); return; }
    setName(q.title); setRows(found); setSheet(null);
    if (skipped) toast(`${skipped} line${skipped === 1 ? '' : 's'} on the quote did not match a dish and were left out.`, 'ok');
  };
  const work = async () => {
    const lines = rows.filter((r) => r.itemId).map((r) => ({ itemId: Number(r.itemId), portions: Number(r.portions) }));
    if (!lines.length) { toast('Pick at least one dish.', 'err'); return; }
    if (lines.some((l) => !(l.portions > 0))) { toast('Enter how many portions for each dish.', 'err'); return; }
    setBusy(true);
    try { setSheet(await api('/staff/recipes/scale', { method: 'POST', body: { lines, name: name.trim() || undefined } })); setMade(null); } catch (e: any) { toast(e.message, 'err'); }
    setBusy(false);
  };
  const order = async () => {
    const lines = rows.filter((r) => r.itemId && Number(r.portions) > 0).map((r) => ({ itemId: Number(r.itemId), portions: Number(r.portions) }));
    if (!lines.length) return;
    setOrdering(true);
    try {
      const r = await api('/staff/recipes/scale/order', { method: 'POST', body: { lines, name: name.trim() || undefined, subtractOnHand: useStock, subtractOnOrder: useOnOrder } });
      setMade(r);
      toast(r.orders.length ? `${r.orders.length} draft supplier order${r.orders.length === 1 ? '' : 's'} made. Check and send ${r.orders.length === 1 ? 'it' : 'them'} in Purchasing.` : 'No supplier orders needed.', 'ok');
    } catch (e: any) { toast(e.message, 'err'); }
    setOrdering(false);
  };
  const open = (quotes?.invoices || []).filter((q: any) => !['paid', 'cancelled'].includes(q.status));
  return (
    <>
      <PageHead title="Scale for catering" sub="Pick the dishes and how many portions or guests. See how much of each ingredient to make, one shopping list, and the food cost. Print it as a prep sheet.">
        {sheet && <button className="btn" onClick={() => setPrinting(true)}><Icon name="print" size={16} />Print prep sheet</button>}
      </PageHead>
      <section className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-h"><h3 className="grow">What are you making?</h3>
          {open.length > 0 && <select className="input" style={{ width: 240 }} value="" onChange={(e) => fromQuote(e.target.value)} aria-label="Start from a catering quote">
            <option value="">Start from a catering quote…</option>{open.map((q: any) => <option key={q.id} value={q.id}>{q.title}{q.event_date ? ` (${q.event_date})` : ''}</option>)}
          </select>}
        </div>
        <div className="panel-b" style={{ display: 'grid', gap: 10 }}>
          <div className="row wrap" style={{ gap: 10 }}>
            <label className="field grow"><span>Event or order name (optional)</span><input className="input" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder="Smith wedding, Saturday" /></label>
            <label className="field"><span>Guests</span><div className="row" style={{ gap: 6 }}><input className="input" inputMode="decimal" style={{ width: 90 }} value={guests} onChange={(e) => setGuests(e.target.value)} placeholder="50" />
              <button className="btn sm ghost" disabled={!(Number(guests) > 0)} onClick={() => { setRows(rows.map((r) => ({ ...r, portions: guests }))); setSheet(null); }}>Use for every dish</button></div></label>
          </div>
          {rows.map((r, i) => {
            const d = dishes.find((x: any) => String(x.itemId) === r.itemId);
            return (
              <div key={i} className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
                <select className="input grow" style={{ minWidth: 220 }} value={r.itemId} onChange={(e) => set(i, 'itemId', e.target.value)} aria-label="Dish">
                  <option value="">Pick a dish…</option>
                  {cats.map((c) => <optgroup key={c} label={c}>{dishes.filter((x: any) => (x.category || 'Other') === c).map((x: any) => <option key={x.itemId} value={x.itemId}>{x.name}{x.hasIngredients ? '' : ' (no recipe yet)'}</option>)}</optgroup>)}
                </select>
                <input className="input" inputMode="decimal" style={{ width: 100 }} value={r.portions} onChange={(e) => set(i, 'portions', e.target.value)} placeholder="Portions" aria-label="Portions" />
                <span className="dim" style={{ fontSize: 13, minWidth: 110 }}>{d && !d.hasIngredients ? 'No recipe yet' : 'portions'}</span>
                {rows.length > 1 && <button className="btn sm ghost danger" onClick={() => { setRows(rows.filter((_, n) => n !== i)); setSheet(null); }}>Remove</button>}
              </div>
            );
          })}
          <div className="row" style={{ gap: 8 }}>
            {rows.length < 40 && <button className="btn ghost" onClick={() => setRows([...rows, { itemId: '', portions: guests }])}>Add a dish</button>}
            <span className="grow" />
            <button className="btn primary" disabled={busy} onClick={work}>{busy ? 'Working it out…' : 'Work it out'}</button>
          </div>
        </div>
      </section>
      {sheet && (
        <>
          <div className="grid-2" style={{ gridTemplateColumns: 'repeat(3, 1fr)', marginBottom: 16 }}>
            <section className="panel stat"><b>{num(sheet.portions)}</b><span>portions in all</span></section>
            <section className="panel stat"><b>{money(sheet.costCents, cur)}</b><span>food cost</span></section>
            <section className="panel stat"><b>{sheet.costPerPortionCents === null ? 'n/a' : money(sheet.costPerPortionCents, cur)}</b><span>food cost a portion</span></section>
          </div>
          {sheet.shopping.length > 0 && (
            <section className="panel" style={{ marginBottom: 14 }}>
              <div className="panel-h"><h3 className="grow">Order from your suppliers</h3></div>
              <div className="panel-b" style={{ display: 'grid', gap: 10 }}>
                <p className="muted" style={{ margin: 0 }}>Make one draft order for each supplier from this shopping list. Nothing is sent until you check it and press Send in Purchasing.</p>
                <div className="row wrap" style={{ gap: 12, alignItems: 'center' }}>
                  <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={useStock} onChange={(e) => { setUseStock(e.target.checked); setMade(null); }} />Use what's on hand first</label>
                  <label className="row" style={{ gap: 6 }} title="Orders you sent to a supplier that have not come in yet"><input type="checkbox" checked={useOnOrder} onChange={(e) => { setUseOnOrder(e.target.checked); setMade(null); }} />Count what's already on order</label>
                  <span className="grow" />
                  <button className="btn primary" disabled={ordering} onClick={order}><Icon name="bag" size={16} />{ordering ? 'Making orders…' : 'Make supplier orders'}</button>
                </div>
                {made && <Made r={made} cur={cur} />}
              </div>
            </section>
          )}
          <Sheet d={sheet} cur={cur} />
        </>
      )}
      {sheet && printing && createPortal(<div className="prep-print"><Sheet d={sheet} cur={cur} forPrint /></div>, document.body)}
    </>
  );
}
