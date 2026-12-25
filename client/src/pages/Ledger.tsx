// Round 35 (ledger): theoretical vs actual food cost, the menu price simulator, the weekly purchase budget, paid-outs
// with categories and receipts, paid time off, and product recalls.
import { useState } from 'react';
import { api, money } from '../lib';
import { Modal, useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';

const run = (toast: any, p: Promise<any>, ok?: string) => p.then((r) => { if (ok) toast(ok, 'ok'); return r; }).catch((e) => { toast(e.message, 'err'); });
const Empty = ({ title, children }: { title: string; children?: any }) => <div className="panel empty"><b>{title}</b><span>{children}</span></div>;
const Stats = ({ items }: { items: [any, string][] }) => (
  <div className="grid-2" style={{ gridTemplateColumns: `repeat(${items.length}, 1fr)`, marginBottom: 16 }}>{items.map(([v, l]) => <section key={l} className="panel stat"><b>{v}</b><span>{l}</span></section>)}</div>
);
const F = ({ label, children, grow = true }: { label: string; children: any; grow?: boolean }) => <label className={`field${grow ? ' grow' : ''}`}><span>{label}</span>{children}</label>;
const today = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
const plusDays = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const nice = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const when = (ts: string) => new Date(`${ts.replace(' ', 'T')}Z`).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const pct = (v: number | null) => (v === null || v === undefined ? '-' : `${v}%`);
const qty = (v: number) => (Math.round(v * 100) / 100).toString();
const Days = ({ days, setDays, opts = [7, 14, 28] }: { days: number; setDays: (n: number) => void; opts?: number[] }) => (
  <select className="input" style={{ width: 'auto' }} value={days} onChange={(e) => setDays(Number(e.target.value))}>{opts.map((n) => <option key={n} value={n}>Last {n} days</option>)}</select>
);

/* ================= theoretical vs actual food cost ================= */
export function FoodCost() {
  const [days, setDays] = useState(7);
  const [d] = useLive(['menu', 'orders'], () => api(`/staff/food-cost?from=${plusDays(today(), -(days - 1))}`), [days]);
  if (!d) return null;
  return (
    <>
      <PageHead title="Food cost: recipes vs counts" sub="What your recipes say you used for what you sold, next to what the stock counts found. The gap is over-portioning, waste nobody logged, theft or a recipe that is wrong.">
        <Days days={days} setDays={setDays} opts={[7, 14, 28, 60]} />
      </PageHead>
      <Stats items={[[money(d.salesCents), 'food and drink sales'], [pct(d.theoreticalPct), 'food cost by recipes'], [pct(d.actualPct), 'actual food cost'], [money(d.unexplainedCents), 'not explained by sales or waste']]} />
      {d.notCounted > 0 && <div className="chip amber" style={{ marginBottom: 12, whiteSpace: 'normal' }}>{d.notCounted} ingredient{d.notCounted === 1 ? ' was' : 's were'} sold but not counted in this period, so any gap there is hidden. Count them on the Stock count page.</div>}
      {!d.list.length ? <Empty title="Nothing to compare yet">Add recipes to menu items on the Inventory page, then count stock. Sales take recipe amounts out of stock, and each count shows what is really left.</Empty> : (
        <section className="panel"><div className="panel-h"><h3>By ingredient</h3><span className="dim" style={{ fontSize: 12.5 }}>Biggest unexplained cost first</span></div>
          <table className="list"><thead><tr><th>Ingredient</th><th className="num">Sold (recipes)</th><th className="num">Logged waste</th><th className="num">Count gap</th><th className="num">Recipe cost</th><th className="num">Waste cost</th><th className="num">Unexplained</th><th className="num">Gap vs sold</th></tr></thead>
            <tbody>{d.list.map((x: any) => (
              <tr key={x.id}><td>{x.name}{!x.counted && <span className="chip amber" style={{ marginLeft: 6 }}>not counted</span>}</td><td className="num">{qty(x.sold)} {x.unit}</td><td className="num">{qty(x.wasted)}</td>
                <td className="num" style={{ color: x.countGap < 0 ? 'var(--rose, #e5484d)' : undefined }}>{x.counts ? `${x.countGap > 0 ? '+' : ''}${qty(x.countGap)}` : '-'}</td>
                <td className="num">{money(x.theoreticalCents)}</td><td className="num">{money(x.wasteCents)}</td><td className="num"><b>{money(x.unexplainedCents)}</b></td><td className="num">{pct(x.unexplainedPct)}</td></tr>
            ))}</tbody></table></section>
      )}
    </>
  );
}

/* ================= menu price simulator ================= */
export function PriceSim() {
  const toast = useToast();
  const [days, setDays] = useState(28);
  const [d, reload] = useLive(['menu'], () => api(`/staff/price-sim?days=${days}`), [days]);
  const [next, setNext] = useState<Record<number, string>>({});
  const [e, setE] = useState('');
  const [out, setOut] = useState<any>(null);
  const [q, setQ] = useState('');
  if (!d) return null;
  const changes = Object.entries(next).filter(([, v]) => v.trim() !== '').map(([id, v]) => ({ itemId: Number(id), priceCents: Math.round(Number(v.replace(/[^\d.]/g, '')) * 100) }));
  const simulate = () => run(toast, api('/staff/price-sim', { method: 'POST', body: { days, changes, ...(e.trim() !== '' ? { elasticity: Number(e) } : {}) } })).then((r) => r && setOut(r));
  const apply = async () => {
    for (const c of changes) await run(toast, api(`/staff/menu/${c.itemId}`, { method: 'PUT', body: { price_cents: c.priceCents } }));
    toast('New prices are on the menu', 'ok'); setNext({}); setOut(null); reload();
  };
  const items = d.items.filter((i: any) => !q || i.name.toLowerCase().includes(q.toLowerCase()) || i.category.toLowerCase().includes(q.toLowerCase()));
  const used = e.trim() !== '' ? Number(e) : d.elasticity.used;
  return (
    <>
      <PageHead title="Price simulator" sub="Try new menu prices before you print them. It estimates how many you would sell, your revenue and your food cost, from what sold recently and how guests reacted to your past price changes.">
        <Days days={days} setDays={setDays} opts={[14, 28, 60, 90]} />
      </PageHead>
      <section className="panel" style={{ marginBottom: 16 }}><div className="panel-b row" style={{ gap: 16, alignItems: 'flex-end', flexWrap: 'wrap' }}>
        <div className="stack" style={{ gap: 4 }}>
          <b>Price sensitivity: {used}</b>
          <span className="dim" style={{ fontSize: 12.5 }}>{d.elasticity.measured !== null ? `Measured from ${d.elasticity.changes} of your past price change${d.elasticity.changes === 1 ? '' : 's'}.` : 'Not enough price-change history yet, so a typical -0.5 is used.'} At -0.5, a 10% price rise loses about 5% of sales.</span>
        </div>
        <F label="Use instead (0 to -3)" grow={false}><input className="input" style={{ width: 110 }} inputMode="decimal" placeholder={String(d.elasticity.used)} value={e} onChange={(x) => setE(x.target.value)} /></F>
        <span className="grow" />
        <button className="btn primary" disabled={!changes.length} onClick={simulate}>Simulate {changes.length || ''}</button>
      </div></section>
      {out && (
        <section className="panel" style={{ marginBottom: 16 }}>
          <div className="panel-h"><h3>Estimate over {out.days} days</h3><button className="btn sm" onClick={apply}>Put these prices on the menu</button></div>
          <Stats items={[[money(out.totals.revenueCents), 'revenue now'], [money(out.totals.newRevenueCents), 'estimated revenue'], [money(out.totals.profitCents), 'profit after food now'], [money(out.totals.newProfitCents), 'estimated profit after food']]} />
          <table className="list"><thead><tr><th>Item</th><th className="num">Price</th><th className="num">Sold</th><th className="num">Food cost</th><th className="num">Revenue</th><th className="num">Profit after food</th></tr></thead>
            <tbody>{out.list.map((x: any) => (
              <tr key={x.id}><td>{x.name}{x.noRecipe && <span className="chip amber" style={{ marginLeft: 6 }}>no recipe</span>}</td><td className="num">{money(x.oldCents)} → <b>{money(x.newCents)}</b></td><td className="num">{x.qty} → {x.newQty}</td>
                <td className="num">{pct(x.foodPct)} → {pct(x.newFoodPct)}</td><td className="num">{money(x.revenueCents)} → {money(x.newRevenueCents)}</td>
                <td className="num" style={{ color: x.newProfitCents < x.profitCents ? 'var(--rose, #e5484d)' : 'var(--teal, #12a594)' }}>{money(x.profitCents)} → {money(x.newProfitCents)}</td></tr>
            ))}</tbody></table>
        </section>
      )}
      <section className="panel"><div className="panel-h"><h3>Menu</h3><input className="input" style={{ width: 200 }} placeholder="Find an item" value={q} onChange={(x) => setQ(x.target.value)} /></div>
        <table className="list"><thead><tr><th>Item</th><th>Category</th><th className="num">Sold</th><th className="num">Recipe cost</th><th className="num">Food cost</th><th className="num">Price</th><th className="num">Try</th></tr></thead>
          <tbody>{items.map((i: any) => (
            <tr key={i.id}><td>{i.name}</td><td className="dim">{i.category}</td><td className="num">{i.qty}</td><td className="num">{i.costCents === null ? '-' : money(i.costCents)}</td>
              <td className="num">{i.foodPct === null ? '-' : <span className={`chip ${i.foodPct > 35 ? 'rose' : i.foodPct > 28 ? 'amber' : 'teal'}`}>{i.foodPct}%</span>}</td><td className="num">{money(i.priceCents)}</td>
              <td className="num"><input className="input" style={{ width: 90, height: 34, padding: '4px 10px', textAlign: 'right' }} inputMode="decimal" placeholder={(i.priceCents / 100).toFixed(2)} value={next[i.id] || ''} onChange={(x) => setNext({ ...next, [i.id]: x.target.value })} /></td></tr>
          ))}</tbody></table></section>
    </>
  );
}

/* ================= weekly purchase budget ================= */
const CATS = [['food', 'Food'], ['drinks', 'Drinks'], ['supplies', 'Supplies']];
export function PurchaseBudget() {
  const [d] = useLive(['bills', 'orders', 'settings'], () => api('/staff/purchase-budget?weeks=8'));
  if (!d) return null;
  const cur = d.list[0];
  const any = CATS.some(([k]) => d.budgets[k] > 0);
  return (
    <>
      <PageHead title="Purchase budget" sub="Supplier bills each week as a share of that week's sales. Set a budget for each kind of spending in Settings and you get a phone alert the first time a week goes over." />
      {!any && <div className="chip amber" style={{ marginBottom: 12, whiteSpace: 'normal' }}>No budgets set yet. Add them under Settings, Money: purchase budget (for example food 30%, drinks 24%).</div>}
      <div className="grid-2" style={{ gridTemplateColumns: 'repeat(3, 1fr)', marginBottom: 16 }}>{CATS.map(([k, label]) => {
        const b = d.budgets[k]; const p = cur.pct[k]; const fill = b > 0 && p !== null ? Math.min(100, (p / b) * 100) : 0;
        return (
          <section key={k} className="panel stat"><b>{p === null ? '-' : `${p}%`}</b><span>{label} this week{b > 0 ? ` (budget ${b}%)` : ''}</span>
            {b > 0 && <div style={{ height: 6, borderRadius: 6, background: 'var(--line)', marginTop: 8 }}><div style={{ width: `${fill}%`, height: 6, borderRadius: 6, background: cur.over[k] ? 'var(--rose, #e5484d)' : 'var(--teal, #12a594)' }} /></div>}
            {b > 0 && cur.leftCents[k] !== null && <span className="dim" style={{ fontSize: 12 }}>{cur.leftCents[k] >= 0 ? `${money(cur.leftCents[k])} left` : `${money(-cur.leftCents[k])} over`}</span>}
          </section>
        );
      })}</div>
      <section className="panel"><div className="panel-h"><h3>By week</h3><span className="dim" style={{ fontSize: 12.5 }}>Bills count in the week of their bill date. The current week is compared with sales so far.</span></div>
        <table className="list"><thead><tr><th>Week of</th><th className="num">Sales</th>{CATS.map(([k, l]) => <th key={k} className="num">{l}</th>)}</tr></thead>
          <tbody>{d.list.map((w: any) => (
            <tr key={w.week}><td>{nice(w.week)}</td><td className="num">{money(w.salesCents)}</td>{CATS.map(([k]) => (
              <td key={k} className="num">{money(w.spend[k])} {w.pct[k] !== null && <span className={`chip ${w.over[k] ? 'rose' : ''}`}>{w.pct[k]}%</span>}</td>
            ))}</tr>
          ))}</tbody></table></section>
    </>
  );
}
export function BudgetPanel({ f, setF }: { f?: any; setF?: any }) {
  return (
    <section className="panel"><div className="panel-h"><h3>Purchase budget</h3></div><div className="panel-b stack">
      <div className="row">{CATS.map(([k, l]) => (
        <F key={k} label={`${l} (% of sales, 0 is off)`}><input className="input" type="number" min={0} max={100} step="0.5" value={f[`budget_${k}_pct`]} onChange={(e) => setF({ ...f, [`budget_${k}_pct`]: e.target.value })} /></F>
      ))}</div>
      <span className="dim" style={{ fontSize: 12.5 }}>Supplier bills in each category are compared with that week's sales. The owner gets one alert per week per category when it goes over.</span>
    </div></section>
  );
}

/* ================= paid-outs ================= */
const PO_CATS = [['food', 'Food'], ['drinks', 'Drinks'], ['supplies', 'Supplies'], ['repairs', 'Repairs'], ['delivery', 'Delivery'], ['tips', 'Tips'], ['other', 'Other']];
const catName = (k: string) => PO_CATS.find(([v]) => v === k)?.[1] || 'Not sorted';
const readFile = (file: File) => new Promise<string>((ok, bad) => { const r = new FileReader(); r.onload = () => ok(String(r.result)); r.onerror = bad; r.readAsDataURL(file); });
export function PaidOuts() {
  const toast = useToast();
  const ro = (useCC() as any).user?.role === 'accountant'; // read-only (round 61)
  const [days, setDays] = useState(30);
  const [d, reload] = useLive(['cash'], () => api(`/staff/paid-outs?from=${plusDays(today(), -(days - 1))}`), [days]);
  const [view, setView] = useState<number | null>(null);
  if (!d) return null;
  const save = (id: number, category: string, vendor: string) => run(toast, api(`/staff/paid-outs/${id}`, { method: 'PUT', body: { category, vendor } })).then(reload);
  const upload = async (id: number, file?: File) => { if (!file) return; const dataUrl = await readFile(file); run(toast, api(`/staff/paid-outs/${id}/receipt`, { method: 'PUT', body: { dataUrl } }), 'Receipt saved').then(reload); };
  return (
    <>
      <PageHead title="Paid-outs" sub="Cash taken out of the drawer for the business (ice, a plumber, a delivery tip). The cash drawer records each one with a reason; here you sort them, note who was paid and keep the receipt.">
        <Days days={days} setDays={setDays} opts={[7, 30, 90]} />
      </PageHead>
      <Stats items={[[money(d.totalCents), 'paid out'], [d.count, 'paid-outs'], [d.noReceipt, 'without a receipt'], [d.noCategory, 'not sorted yet']]} />
      {!d.count ? <Empty title="No paid-outs in this period">Take cash out on the Cash drawer page with "Paid out" and it shows up here.</Empty> : (
        <>
          <div className="grid-2" style={{ marginBottom: 16 }}>
            <section className="panel"><div className="panel-h"><h3>By category</h3></div><table className="list"><tbody>{d.byCategory.map((g: any) => <tr key={g.key}><td>{g.key === 'none' ? 'Not sorted' : catName(g.key)}</td><td className="num">{g.count}</td><td className="num">{money(g.cents)}</td></tr>)}</tbody></table></section>
            <section className="panel"><div className="panel-h"><h3>By person</h3></div><table className="list"><tbody>{d.byPerson.map((g: any) => <tr key={g.key}><td>{g.key === 'none' ? 'Unknown' : g.key}</td><td className="num">{g.count}</td><td className="num">{money(g.cents)}</td></tr>)}</tbody></table></section>
          </div>
          <section className="panel"><div className="panel-h"><h3>Every paid-out</h3></div>
            <table className="list"><thead><tr><th>When</th><th>Reason</th><th>By</th><th className="num">Amount</th><th>Category</th><th>Paid to</th><th>Receipt</th></tr></thead>
              <tbody>{d.list.map((m: any) => (
                <tr key={m.id}><td>{when(m.at)}</td><td>{m.reason}</td><td>{m.by || '-'}</td><td className="num">{money(m.amountCents)}</td>
                  {ro ? <><td>{m.category ? catName(m.category) : <span className="dim">Not sorted</span>}</td><td>{m.vendor || '-'}</td><td>{m.receipt ? <span className="chip teal">on file</span> : <span className="chip amber">missing</span>}</td></> : <>
                  <td><select className="input" style={{ width: 'auto' }} value={m.category || ''} onChange={(e) => save(m.id, e.target.value, m.vendor)}><option value="" disabled>Pick</option>{PO_CATS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></td>
                  <td><input className="input" style={{ width: 150 }} defaultValue={m.vendor} placeholder="Store or person" onBlur={(e) => { if (e.target.value !== m.vendor) { if (!m.category) toast('Pick a category first', 'err'); else save(m.id, m.category, e.target.value); } }} /></td>
                  <td><div className="row" style={{ gap: 6 }}>{m.receipt ? <button className="btn sm" onClick={() => setView(m.id)}>View</button> : <span className="chip amber">missing</span>}
                    <label className="btn sm">{m.receipt ? 'Replace' : 'Add'}<input type="file" accept="image/*,application/pdf" hidden onChange={(e) => upload(m.id, e.target.files?.[0])} /></label></div></td></>}</tr>
              ))}</tbody></table></section>
        </>
      )}
      {view && (
        <Modal title="Receipt" onClose={() => setView(null)} width={560}>
          <img src={`/api/staff/paid-outs/${view}/receipt`} alt="Receipt" style={{ maxWidth: '100%', borderRadius: 8 }} />
          <div className="row" style={{ marginTop: 12 }}><a className="btn sm" href={`/api/staff/paid-outs/${view}/receipt`} target="_blank" rel="noreferrer">Open full size</a><span className="grow" />
            <button className="btn sm" onClick={() => run(toast, api(`/staff/paid-outs/${view}/receipt`, { method: 'DELETE' }), 'Receipt removed').then(() => { setView(null); reload(); })}>Remove</button></div>
        </Modal>
      )}
    </>
  );
}

/* ================= paid time off ================= */
export function TimeOffBank() {
  const toast = useToast();
  const [d, reload] = useLive(['shifts', 'settings'], () => api('/staff/pto'));
  const [who, setWho] = useState<any>(null);
  if (!d) return null;
  return (
    <>
      <PageHead title="Paid time off" sub="Hours earned for hours worked, up to a cap. Staff see their balance on the clock-in screen. Record time taken here when you approve it." />
      {!d.on ? <Empty title="Paid time off is off">Turn it on under Settings, Team: paid time off. For example 1 hour for every 30 worked, capped at 40 hours.</Empty> : (
        <>
          <Stats items={[[`${d.rate} h`, 'earned per 30 worked'], [d.cap ? `${d.cap} h` : 'none', 'most anyone can hold'], [d.start ? nice(d.start) : 'all shifts', 'counting from'], [d.list.filter((x: any) => x.atCap).length, 'at the cap']]} />
          <section className="panel"><table className="list"><thead><tr><th>Name</th><th className="num">Earned</th><th className="num">Taken</th><th className="num">Adjusted</th><th className="num">Balance</th><th /></tr></thead>
            <tbody>{d.list.map((u: any) => (
              <tr key={u.userId}><td>{u.name} <span className="dim">{u.role}</span></td><td className="num">{u.earned}</td><td className="num">{u.used}</td><td className="num">{u.adjusted}</td>
                <td className="num"><b>{u.balance} h</b>{u.atCap && <span className="chip amber" style={{ marginLeft: 6 }}>at cap</span>}</td><td className="num"><button className="btn sm" onClick={() => setWho(u)}>Open</button></td></tr>
            ))}</tbody></table></section>
        </>
      )}
      {who && <PtoPerson user={who} onClose={() => { setWho(null); reload(); }} toast={toast} />}
    </>
  );
}
function PtoPerson({ user, onClose, toast }: { user: any; onClose: () => void; toast: any }) {
  const [d, reload] = useLive([], () => api(`/staff/pto/${user.userId}`));
  const [f, setF] = useState({ kind: 'use', hours: '', day: today(), note: '' });
  if (!d) return null;
  const add = () => run(toast, api(`/staff/pto/${user.userId}`, { method: 'POST', body: { ...f, hours: Number(f.hours) } }), f.kind === 'use' ? 'Time off recorded' : 'Balance adjusted').then((r) => { if (r) { setF({ ...f, hours: '', note: '' }); reload(); } });
  return (
    <Modal title={`${d.name}: ${d.balance} hours`} onClose={onClose} width={560}>
      <div className="row" style={{ alignItems: 'flex-end' }}>
        <F label="What" grow={false}><select className="input" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}><option value="use">Time taken</option><option value="adjust">Adjust balance</option></select></F>
        <F label={f.kind === 'use' ? 'Hours' : 'Hours (+ or -)'} grow={false}><input className="input" style={{ width: 90 }} inputMode="decimal" value={f.hours} onChange={(e) => setF({ ...f, hours: e.target.value })} /></F>
        <F label="Day" grow={false}><input className="input" type="date" value={f.day} onChange={(e) => setF({ ...f, day: e.target.value })} /></F>
        <F label="Note"><input className="input" maxLength={200} value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></F>
        <button className="btn primary" disabled={!f.hours} onClick={add}>Save</button>
      </div>
      <table className="list" style={{ marginTop: 12 }}><tbody>{d.entries.length ? d.entries.map((e: any) => (
        <tr key={e.id}><td>{nice(e.day)}</td><td>{e.kind === 'use' ? 'Taken' : 'Adjusted'}</td><td className="num">{e.kind === 'use' ? `-${e.hours}` : e.hours > 0 ? `+${e.hours}` : e.hours} h</td><td className="dim">{e.note}{e.by ? ` (${e.by})` : ''}</td>
          <td className="num"><button className="btn sm" onClick={() => run(toast, api(`/staff/pto/entries/${e.id}`, { method: 'DELETE' })).then(reload)}>Remove</button></td></tr>
      )) : <tr><td className="dim">Nothing taken or adjusted yet. Earned {d.earned} hours from shifts.</td></tr>}</tbody></table>
    </Modal>
  );
}
export function PtoPanel({ f, setF }: { f?: any; setF?: any }) {
  return (
    <section className="panel"><div className="panel-h"><h3>Paid time off</h3></div><div className="panel-b stack">
      <div className="row">
        <F label="Hours earned per 30 worked (0 is off)"><input className="input" type="number" min={0} max={10} step="0.25" value={f.pto_hours_per_30} onChange={(e) => setF({ ...f, pto_hours_per_30: e.target.value })} /></F>
        <F label="Most hours anyone can hold (0 is no cap)"><input className="input" type="number" min={0} max={1000} value={f.pto_cap_hours} onChange={(e) => setF({ ...f, pto_cap_hours: e.target.value })} /></F>
        <F label="Count shifts from (empty is all)"><input className="input" type="date" value={f.pto_start || ''} onChange={(e) => setF({ ...f, pto_start: e.target.value })} /></F>
      </div>
      <span className="dim" style={{ fontSize: 12.5 }}>Many places require sick time at 1 hour per 30 worked. Earning stops at the cap until some is used. Staff see their balance on the clock-in screen.</span>
    </div></section>
  );
}

/* ================= product recalls ================= */
const ACTIONS = [['pulled', 'Pulled from use'], ['discarded', 'Thrown out'], ['returned', 'Sent back'], ['none_found', 'None on hand']];
export function Recalls() {
  const toast = useToast();
  const [d, reload] = useLive(['recalls', 'menu'], () => api('/staff/recalls'));
  const [refs] = useLive([], () => api('/staff/ingredients'));
  const [add, setAdd] = useState(false);
  if (!d) return null;
  return (
    <>
      <PageHead title="Product recalls" sub="When a supplier or the health department recalls a product: check if you have it, record what you did with it, and keep the record for inspectors. Everyone on the team gets a phone alert when you add one.">
        <button className="btn primary" onClick={() => setAdd(true)}>Add a recall</button>
      </PageHead>
      {!d.open.length && !d.closed.length && <Empty title="No recalls">Nothing recalled in the last year.</Empty>}
      {d.open.map((r: any) => <RecallCard key={r.id} r={r} toast={toast} reload={reload} />)}
      {d.closed.length > 0 && (
        <section className="panel" style={{ marginTop: 16 }}><div className="panel-h"><h3>Closed in the last year</h3></div>
          <table className="list"><thead><tr><th>Notice</th><th>Product</th><th>Lots</th><th>What was done</th><th>Closed by</th></tr></thead>
            <tbody>{d.closed.map((r: any) => (
              <tr key={r.id}><td>{nice(r.noticeDate)}</td><td>{r.product}{r.supplier ? <span className="dim"> ({r.supplier})</span> : ''}</td><td>{r.lots || '-'}</td>
                <td>{r.actions.map((a: any) => `${ACTIONS.find(([k]) => k === a.action)?.[1]}${a.qty !== null ? ` ${a.qty}` : ''}`).join(', ')}</td><td>{r.closedBy || '-'}{r.closedAt ? `, ${when(r.closedAt)}` : ''}</td></tr>
            ))}</tbody></table></section>
      )}
      {add && <RecallForm refs={refs} toast={toast} onClose={() => { setAdd(false); reload(); }} />}
    </>
  );
}
function RecallCard({ r, toast, reload }: { r: any; toast: any; reload: () => void }) {
  const [f, setF] = useState({ action: 'pulled', qty: '', note: '', takeFromStock: true });
  const log = () => run(toast, api(`/staff/recalls/${r.id}/actions`, { method: 'POST', body: { action: f.action, qty: f.qty === '' ? null : Number(f.qty), note: f.note, takeFromStock: f.takeFromStock } }), 'Logged').then((x) => { if (x) { setF({ ...f, qty: '', note: '' }); reload(); } });
  const g = r.ingredient;
  return (
    <section className="panel" style={{ marginBottom: 12, borderLeft: '4px solid var(--rose, #e5484d)' }}>
      <div className="panel-h"><h3>{r.product}</h3><span className="chip rose">Open</span><span className="grow" />
        {!r.actions.length && <button className="btn sm" onClick={() => run(toast, api(`/staff/recalls/${r.id}`, { method: 'DELETE' }), 'Removed').then(reload)}>Delete</button>}
        <button className="btn sm primary" onClick={() => run(toast, api(`/staff/recalls/${r.id}/close`, { method: 'POST' }), 'Recall closed').then(reload)}>Close</button></div>
      <div className="panel-b stack" style={{ gap: 6 }}>
        <span>{[r.lots && `Lots ${r.lots}`, r.supplier && `From ${r.supplier}`, `Notice ${nice(r.noticeDate)}`, r.source && `Source: ${r.source}`].filter(Boolean).join(' · ')}</span>
        {r.reason && <span className="dim">{r.reason}</span>}
        {g && <span className={`chip ${g.stock ? 'amber' : 'teal'}`} style={{ alignSelf: 'flex-start', whiteSpace: 'normal' }}>{g.name}: {g.stock === null ? 'stock not tracked' : `${g.stock} ${g.unit} in stock`}{g.openLots ? `, ${g.openLots} open lot${g.openLots === 1 ? '' : 's'} (${g.lotQty} ${g.unit})` : ''}</span>}
        {r.actions.map((a: any) => <span key={a.id} className="dim" style={{ fontSize: 13 }}>{when(a.at)}: {ACTIONS.find(([k]) => k === a.action)?.[1]}{a.qty !== null ? ` ${a.qty}${g ? ` ${g.unit}` : ''}` : ''}{a.note ? `. ${a.note}` : ''} ({a.by})</span>)}
        <div className="row" style={{ alignItems: 'flex-end', marginTop: 6 }}>
          <F label="What you did" grow={false}><select className="input" value={f.action} onChange={(e) => setF({ ...f, action: e.target.value })}>{ACTIONS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></F>
          <F label="How much" grow={false}><input className="input" style={{ width: 90 }} inputMode="decimal" value={f.qty} onChange={(e) => setF({ ...f, qty: e.target.value })} /></F>
          <F label="Note"><input className="input" maxLength={300} value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></F>
          {g && g.stock !== null && ['discarded', 'returned'].includes(f.action) && <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={f.takeFromStock} onChange={(e) => setF({ ...f, takeFromStock: e.target.checked })} />Take it off stock</label>}
          <button className="btn" onClick={log}>Log</button>
        </div>
      </div>
    </section>
  );
}
function RecallForm({ refs, toast, onClose }: { refs: any; toast: any; onClose: () => void }) {
  const [f, setF] = useState<any>({ product: '', lots: '', reason: '', source: '', noticeDate: today(), supplierId: '', ingredientId: '' });
  const save = () => run(toast, api('/staff/recalls', { method: 'POST', body: { ...f, supplierId: f.supplierId ? Number(f.supplierId) : null, ingredientId: f.ingredientId ? Number(f.ingredientId) : null } }), 'Recall added. The team has been alerted.').then((r) => r && onClose());
  return (
    <Modal title="Add a recall" onClose={onClose} width={560}>
      <div className="stack">
        <F label="Product"><input className="input" maxLength={120} value={f.product} onChange={(e) => setF({ ...f, product: e.target.value })} placeholder="Ground beef 80/20, 5 lb chubs" /></F>
        <div className="row">
          <F label="Matches this ingredient"><select className="input" value={f.ingredientId} onChange={(e) => setF({ ...f, ingredientId: e.target.value })}><option value="">None</option>{(refs?.ingredients || []).map((g: any) => <option key={g.id} value={g.id}>{g.name}</option>)}</select></F>
          <F label="Supplier"><select className="input" value={f.supplierId} onChange={(e) => setF({ ...f, supplierId: e.target.value })}><option value="">None</option>{(refs?.suppliers || []).map((s: any) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></F>
        </div>
        <div className="row">
          <F label="Lot or batch numbers"><input className="input" maxLength={200} value={f.lots} onChange={(e) => setF({ ...f, lots: e.target.value })} /></F>
          <F label="Notice date" grow={false}><input className="input" type="date" value={f.noticeDate} onChange={(e) => setF({ ...f, noticeDate: e.target.value })} /></F>
        </div>
        <F label="Why"><input className="input" maxLength={300} value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} placeholder="Possible E. coli" /></F>
        <F label="Where you heard"><input className="input" maxLength={120} value={f.source} onChange={(e) => setF({ ...f, source: e.target.value })} placeholder="FDA, USDA FSIS, supplier email" /></F>
        <div className="row"><span className="grow" /><button className="btn primary" disabled={!f.product.trim()} onClick={save}>Add and alert the team</button></div>
      </div>
    </Modal>
  );
}

/** Balance shown to staff on the lock screen time card. */
export function LockPto({ pto }: { pto: any }) {
  return (
    <>
      <h3>Paid time off</h3>
      <div className="row" style={{ alignItems: 'baseline', gap: 8 }}><b style={{ fontSize: 26 }}>{pto.balance} h</b><span className="dim">available</span></div>
      <span className="dim" style={{ fontSize: 12.5 }}>{pto.atCap ? 'You are at the most you can hold. Use some to keep earning.' : `You earn ${pto.rate} hour${pto.rate === 1 ? '' : 's'} for every 30 you work${pto.cap ? `, up to ${pto.cap}` : ''}. Ask a manager to book time off.`}</span>
    </>
  );
}
