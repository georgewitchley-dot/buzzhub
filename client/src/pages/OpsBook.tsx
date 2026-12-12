// Round 39 (opsbook): blind drawer counts and the count history, card tip adjustments with an audit, merchandise with
// sizes, recipe change history and the draft line cleaning log.
import { useEffect, useState } from 'react';
import { api, money } from '../lib';
import { Modal, useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';

const run = (toast: any, p: Promise<any>, ok?: string) => p.then((r) => { if (ok) toast(ok, 'ok'); return r ?? true; }).catch((e) => { toast(e.message, 'err'); return null; });
const Empty = ({ title, children }: { title: string; children?: any }) => <div className="panel empty"><b>{title}</b><span>{children}</span></div>;
const Stats = ({ items }: { items: [any, string][] }) => (
  <div className="grid-2" style={{ gridTemplateColumns: `repeat(${items.length}, 1fr)`, marginBottom: 16 }}>{items.map(([v, l]) => <section key={l} className="panel stat"><b>{v}</b><span>{l}</span></section>)}</div>
);
const F = ({ label, children, grow = true }: { label: string; children: any; grow?: boolean }) => <label className={`field${grow ? ' grow' : ''}`}><span>{label}</span>{children}</label>;
const dollars = (s: string) => Math.round(Number(String(s).replace(/[^\d.-]/g, '')) * 100) || 0;
const when = (ts: string) => (ts ? new Date(`${ts.replace(' ', 'T')}Z`).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
const nice = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const signed = (c: number) => `${c > 0 ? '+' : c < 0 ? '−' : ''}${money(Math.abs(c))}`;
const localDay = (n = 0) => { const d = new Date(Date.now() - n * 86400000); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const DaysPick = ({ days, setDays, opts = [7, 30, 90, 365] }: { days: number; setDays: (n: number) => void; opts?: number[] }) => (
  <select className="input" style={{ width: 'auto' }} value={days} onChange={(e) => setDays(Number(e.target.value))}>{opts.map((d) => <option key={d} value={d}>Last {d} days</option>)}</select>
);
const varColor = (v: number) => (Math.abs(v) < 100 ? 'var(--seated)' : 'var(--dirty)');

/* ================= blind drawer counts: the count history ================= */
export function DrawerCounts() {
  const [days, setDays] = useState(30);
  const [d] = useLive(['cash'], () => api(`/staff/drawer-counts?days=${days}`), [days]);
  if (!d) return null;
  const t = d.totals;
  return (
    <>
      <PageHead title="Drawer counts" sub={`Every close: what was counted against what the drawer should have held. ${d.blind ? 'Blind counts are on, so staff count before they see the expected total.' : 'Turn on blind counts in Settings (Payments) so staff count before they see the expected total.'}`}>
        <DaysPick days={days} setDays={setDays} />
      </PageHead>
      <Stats items={[[t.closes, 'closes'], [t.closes ? `${Math.round((t.balanced * 100) / t.closes)}%` : '-', 'within $1'], [signed(t.netCents), 'net over or short']]} />
      {!t.closes ? <Empty title="No closed drawers in this range">Counts show here once a drawer is closed.</Empty> : (
        <div className="grid-2" style={{ alignItems: 'start' }}>
          <section className="panel"><div className="panel-h"><h3>By person</h3><span className="dim" style={{ fontSize: 13 }}>Worst average first</span></div>
            <table className="list"><thead><tr><th>Closed by</th><th className="num">Closes</th><th className="num">Within $1</th><th className="num">Over</th><th className="num">Short</th><th className="num">Average miss</th></tr></thead>
              <tbody>{d.people.map((p: any) => (
                <tr key={p.userId ?? p.name}><td><b>{p.name}</b>{p.worstCents !== 0 && <div className="dim" style={{ fontSize: 12 }}>Worst {signed(p.worstCents)}</div>}</td><td className="num">{p.closes}</td><td className="num">{p.balanced}</td>
                  <td className="num">{p.overCents ? money(p.overCents) : '-'}</td><td className="num">{p.shortCents ? money(p.shortCents) : '-'}</td><td className="num" style={{ color: varColor(p.avgAbsCents) }}>{money(p.avgAbsCents)}</td></tr>
              ))}</tbody></table>
          </section>
          <section className="panel"><div className="panel-h"><h3>Closes</h3></div>
            <table className="list"><thead><tr><th>When</th><th>By</th><th className="num">Counted</th><th className="num">Expected</th><th className="num">Over or short</th></tr></thead>
              <tbody>{d.closes.map((c: any) => (
                <tr key={c.id}><td>{when(c.closedAt)}</td><td>{c.name}</td><td className="num">{money(c.countedCents)}</td><td className="num">{money(c.expectedCents)}</td><td className="num" style={{ color: varColor(c.varianceCents) }}><b>{c.varianceCents === 0 ? 'Even' : signed(c.varianceCents)}</b></td></tr>
              ))}</tbody></table>
          </section>
        </div>
      )}
    </>
  );
}

/* ================= card tip adjustments ================= */
const REASONS: [string, string][] = [['slip', 'Signed slip says a different tip'], ['typo', 'Typed in wrong'], ['guest_request', 'The guest asked'], ['other', 'Something else']];
const reasonName = (k: string) => ({ slip: 'Slip', typo: 'Typo', guest_request: 'Guest asked', other: 'Other' } as any)[k] || k;
export function TipAdjustModal({ order, onClose }: { order: any; onClose: () => void }) {
  const toast = useToast();
  const [info, setInfo] = useState<any>(null);
  const [v, setV] = useState({ tip: '', reason: 'slip', note: '' });
  const load = () => api(`/staff/orders/${order.id}/tip-adjust`).then((r) => { setInfo(r); setV((x) => ({ ...x, tip: (r.tipCents / 100).toFixed(2) })); }).catch((e) => toast(e.message, 'err'));
  useEffect(() => { load(); }, [order.id]);
  if (!info) return null;
  const cents = dollars(v.tip);
  const save = () => run(toast, api(`/staff/orders/${order.id}/tip-adjust`, { method: 'POST', body: { tipCents: cents, reason: v.reason, note: v.note } }), 'Tip changed').then((r) => { if (r) onClose(); });
  return (
    <Modal title={`Tip on #${order.number}`} onClose={onClose} width={440}>
      <div className="totals">
        <div><span>Check</span><span>{money(info.subtotalCents)}</span></div>
        <div><span>Tip now</span><span>{money(info.tipCents)}</span></div>
      </div>
      {info.blocked ? <p className="muted">{info.blocked}</p> : (
        <div className="stack">
          <div className="row"><F label="New tip ($)" grow={false}><input className="input" inputMode="decimal" style={{ width: 110 }} value={v.tip} onChange={(e) => setV({ ...v, tip: e.target.value })} /></F>
            <F label="Why"><select className="input" value={v.reason} onChange={(e) => setV({ ...v, reason: e.target.value })}>{REASONS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></F></div>
          <F label={v.reason === 'other' ? 'Note (needed)' : 'Note (optional)'}><input className="input" maxLength={200} value={v.note} onChange={(e) => setV({ ...v, note: e.target.value })} placeholder="Slip said $8, typed $80" /></F>
          <div className="row" style={{ borderTop: '1px solid var(--line)', paddingTop: 10 }}><span className="grow muted">New total {money(info.totalCents - info.tipCents + cents)}</span><b className="num">{signed(cents - info.tipCents)}</b></div>
          <span className="dim" style={{ fontSize: 12.5 }}>Every change is kept with who made it. A big raise over half the check needs a manager.</span>
          <button className="btn primary block" disabled={cents === info.tipCents || (v.reason === 'other' && !v.note.trim())} onClick={save}>Change the tip</button>
        </div>
      )}
      {info.history.length > 0 && <div className="stack" style={{ gap: 4 }}><b style={{ fontSize: 13 }}>Changes</b>{info.history.map((h: any, i: number) => <div key={i} style={{ fontSize: 13 }}>{money(h.oldCents)} → {money(h.newCents)} · {reasonName(h.reason)}{h.note ? `: ${h.note}` : ''} <span className="dim">· {h.by}, {when(h.at)}</span></div>)}</div>}
    </Modal>
  );
}
const FLAG: any = { not_server: ['Not their check', 'amber'], repeat: ['Changed twice', 'rose'], large: ['$20 or more', 'rose'] };
export function TipAdjustments() {
  const [days, setDays] = useState(14);
  const [d] = useLive(['orders', 'settings'], () => api(`/staff/tip-adjustments?from=${localDay(days - 1)}`), [days]);
  if (!d) return null;
  return (
    <>
      <PageHead title="Tip adjustments" sub={d.hours ? `Card tips can be fixed for ${d.hours} hours after payment, until tips for that day are paid out. Use Adjust tip on a closed check in Orders.` : 'Tip adjustments are off. Turn them on in Settings under Payments.'}>
        <DaysPick days={days} setDays={setDays} opts={[7, 14, 30, 90]} />
      </PageHead>
      <Stats items={[[d.totals.count, 'changes'], [signed(d.totals.netCents), 'net tip change'], [d.totals.flagged, 'flagged to look at']]} />
      {!d.adjustments.length ? <Empty title="No tip changes in this range">When a tip is fixed it shows here with who changed it and why.</Empty> : (
        <div className="grid-2" style={{ gridTemplateColumns: '2fr 1fr', alignItems: 'start' }}>
          <section className="panel">
            <table className="list"><thead><tr><th>Check</th><th>Tip</th><th>Why</th><th>Changed by</th><th /></tr></thead>
              <tbody>{d.adjustments.map((a: any, i: number) => (
                <tr key={i}><td><b>#{a.number}</b><div className="dim" style={{ fontSize: 12 }}>{a.server || 'No server'}</div></td>
                  <td className="num" style={{ whiteSpace: 'nowrap' }}>{money(a.oldCents)} → {money(a.newCents)}<div className="dim" style={{ fontSize: 12 }}>{signed(a.deltaCents)}</div></td>
                  <td>{reasonName(a.reason)}{a.note && <div className="dim" style={{ fontSize: 12 }}>{a.note}</div>}</td><td>{a.by}<div className="dim" style={{ fontSize: 12 }}>{when(a.at)}</div></td>
                  <td>{a.flags.map((f: string) => <span key={f} className={`chip ${FLAG[f][1]}`} style={{ marginRight: 4 }}>{FLAG[f][0]}</span>)}</td></tr>
              ))}</tbody></table>
          </section>
          <section className="panel"><div className="panel-h"><h3>By person</h3></div>
            <table className="list"><thead><tr><th>Who</th><th className="num">Changes</th><th className="num">Up</th><th className="num">Down</th></tr></thead>
              <tbody>{d.people.map((p: any) => <tr key={p.name}><td>{p.name}</td><td className="num">{p.count}</td><td className="num">{p.upCents ? money(p.upCents) : '-'}</td><td className="num">{p.downCents ? money(p.downCents) : '-'}</td></tr>)}</tbody></table>
          </section>
        </div>
      )}
    </>
  );
}

/* ================= merchandise with sizes ================= */
export function Merchandise() {
  const toast = useToast();
  const [days, setDays] = useState(30);
  const [d, reload] = useLive(['menu', 'orders'], () => api(`/staff/merch?from=${localDay(days - 1)}`), [days]);
  const [add, setAdd] = useState<any>(null);
  const [stock, setStock] = useState<any>(null);
  const [moves, setMoves] = useState<any>(null);
  const [size, setSize] = useState<any>(null);
  if (!d) return null;
  const sizes = (p: string) => p.split(',').map((s) => s.trim()).filter(Boolean);
  const create = () => run(toast, api('/staff/merch', { method: 'POST', body: { name: add.name, priceCents: dollars(add.price), costCents: dollars(add.cost),
    variants: add.sized ? sizes(add.sizes).map((label) => ({ label, stock: Number(add.stock) || 0 })) : [{ label: '', stock: Number(add.stock) || 0 }] } }), 'Added to the menu under Merchandise').then((r) => { if (r) { setAdd(null); reload(); } });
  const saveStock = () => run(toast, api(`/staff/merch/variants/${stock.id}/stock`, { method: 'POST', body: { mode: stock.mode, qty: Number(stock.qty) || 0, note: stock.note } }), 'Stock saved').then((r) => { if (r) { setStock(null); reload(); } });
  const showMoves = (v: any, p: any) => api(`/staff/merch/variants/${v.id}/moves`).then((m) => setMoves({ title: `${p.name}${v.label ? ` (${v.label})` : ''}`, list: m })).catch((e) => toast(e.message, 'err'));
  return (
    <>
      <PageHead title="Merchandise" sub="Shirts, hats, bottled sauce and gift sets. Each size is its own button on the register with its own stock, under Merchandise. They never go to the kitchen screen or tickets.">
        <DaysPick days={days} setDays={setDays} opts={[7, 30, 90, 365]} />
        <button className="btn primary" onClick={() => setAdd({ name: '', price: '', cost: '', sized: true, sizes: 'S, M, L, XL', stock: '' })}>Add a product</button>
      </PageHead>
      <Stats items={[[d.totals.soldQty, 'sold'], [money(d.totals.soldCents), 'sales'], [money(d.totals.marginCents), 'margin after cost'], [money(d.totals.stockValueCents), 'stock on hand at cost']]} />
      {d.low.length > 0 && <div className="chip amber" style={{ textTransform: 'none', marginBottom: 12 }}>Low: {d.low.map((l: any) => `${l.product}${l.label ? ` ${l.label}` : ''} (${l.stock} of ${l.par})`).join(', ')}</div>}
      {!d.products.length ? <Empty title="No merchandise yet">Add a T-shirt with sizes S to XL, and each size gets a button on the register.</Empty> : (
        <div className="grid-2" style={{ alignItems: 'start' }}>
          {d.products.map((p: any) => (
            <section key={p.id} className="panel" style={{ opacity: p.active ? 1 : 0.6 }}>
              <div className="panel-h"><h3>{p.name}</h3><span className="dim" style={{ fontSize: 13 }}>{money(p.priceCents)}{p.costCents ? ` · costs ${money(p.costCents)}` : ''}</span><span className="grow" />
                <button className="btn sm ghost" onClick={() => run(toast, api(`/staff/merch/${p.id}`, { method: 'PUT', body: { active: !p.active } }), p.active ? 'Off the register' : 'Back on the register').then(reload)}>{p.active ? 'Turn off' : 'Turn on'}</button></div>
              <table className="list"><thead><tr><th>{p.variants.length > 1 || p.variants[0]?.label ? 'Size' : ''}</th><th className="num">In stock</th><th className="num">Par</th><th className="num">Sold</th><th /></tr></thead>
                <tbody>{p.variants.map((v: any) => (
                  <tr key={v.id}><td><b>{v.label || 'One size'}</b></td><td className="num" style={{ color: v.low ? 'var(--dirty)' : undefined }}>{v.stock}</td>
                    <td className="num"><input className="input" style={{ width: 60, padding: '2px 6px' }} type="number" min={0} defaultValue={v.par} onBlur={(e) => Number(e.target.value) !== v.par && run(toast, api(`/staff/merch/variants/${v.id}`, { method: 'PUT', body: { par: Number(e.target.value) || 0 } })).then(reload)} /></td>
                    <td className="num">{v.soldQty}</td>
                    <td className="num" style={{ whiteSpace: 'nowrap' }}><button className="btn sm ghost" onClick={() => setStock({ id: v.id, name: `${p.name}${v.label ? ` (${v.label})` : ''}`, mode: 'add', qty: '', note: '', now: v.stock })}>Stock</button>
                      <button className="btn sm ghost" onClick={() => showMoves(v, p)}>History</button>
                      {v.soldQty === 0 && p.variants.length > 1 && <button className="btn sm ghost danger" onClick={() => run(toast, api(`/staff/merch/variants/${v.id}`, { method: 'DELETE' }), 'Removed').then(reload)}>Remove</button>}</td></tr>
                ))}</tbody></table>
              <div className="panel-b row"><span className="dim grow" style={{ fontSize: 13 }}>{p.soldQty} sold, {money(p.soldCents)} · {p.stock} on hand</span>
                {(p.variants.length > 1 || p.variants[0]?.label) && <button className="btn sm" onClick={() => setSize({ id: p.id, name: p.name, label: '', stock: '' })}>Add a size</button>}</div>
            </section>
          ))}
        </div>
      )}
      {add && (
        <Modal title="Add a product" onClose={() => setAdd(null)} width={460}>
          <div className="stack">
            <F label="Name"><input className="input" maxLength={40} value={add.name} onChange={(e) => setAdd({ ...add, name: e.target.value })} placeholder="Logo T-shirt" /></F>
            <div className="row"><F label="Price ($)"><input className="input" inputMode="decimal" value={add.price} onChange={(e) => setAdd({ ...add, price: e.target.value })} /></F><F label="Cost to you ($)"><input className="input" inputMode="decimal" value={add.cost} onChange={(e) => setAdd({ ...add, cost: e.target.value })} /></F></div>
            <label className="row" style={{ gap: 8 }}><input type="checkbox" checked={add.sized} onChange={(e) => setAdd({ ...add, sized: e.target.checked })} /> It comes in sizes</label>
            {add.sized && <F label="Sizes, with commas"><input className="input" value={add.sizes} onChange={(e) => setAdd({ ...add, sizes: e.target.value })} /></F>}
            <F label={add.sized ? 'Starting stock of each size' : 'Starting stock'}><input className="input" type="number" min={0} value={add.stock} onChange={(e) => setAdd({ ...add, stock: e.target.value })} /></F>
            <button className="btn primary block" disabled={!add.name.trim() || dollars(add.price) < 1 || (add.sized && !sizes(add.sizes).length)} onClick={create}>Add</button>
          </div>
        </Modal>
      )}
      {size && (
        <Modal title={`Add a size to ${size.name}`} onClose={() => setSize(null)} width={380}>
          <div className="row"><F label="Size"><input className="input" maxLength={20} value={size.label} onChange={(e) => setSize({ ...size, label: e.target.value })} placeholder="XXL" /></F><F label="Stock"><input className="input" type="number" min={0} value={size.stock} onChange={(e) => setSize({ ...size, stock: e.target.value })} /></F></div>
          <button className="btn primary block" disabled={!size.label.trim()} onClick={() => run(toast, api(`/staff/merch/${size.id}/variants`, { method: 'POST', body: { label: size.label, stock: Number(size.stock) || 0 } }), 'Size added').then((r) => { if (r) { setSize(null); reload(); } })}>Add size</button>
        </Modal>
      )}
      {stock && (
        <Modal title={stock.name} onClose={() => setStock(null)} width={400}>
          <div className="row wrap" style={{ gap: 6 }}>{[['add', 'A delivery came in'], ['set', 'I counted it']].map(([k, l]) => <button key={k} className={`btn sm ${stock.mode === k ? 'primary' : 'ghost'}`} onClick={() => setStock({ ...stock, mode: k })}>{l}</button>)}</div>
          <div className="row"><F label={stock.mode === 'add' ? 'How many came in' : `How many are there (now ${stock.now})`}><input className="input" type="number" min={0} value={stock.qty} onChange={(e) => setStock({ ...stock, qty: e.target.value })} /></F></div>
          <F label="Note (optional)"><input className="input" maxLength={120} value={stock.note} onChange={(e) => setStock({ ...stock, note: e.target.value })} placeholder="Box from the printer" /></F>
          <button className="btn primary block" disabled={stock.qty === ''} onClick={saveStock}>Save</button>
        </Modal>
      )}
      {moves && (
        <Modal title={`Stock history: ${moves.title}`} onClose={() => setMoves(null)} width={440}>
          {!moves.list.length ? <p className="muted">No stock changes yet. Sales take stock off as they ring.</p> : moves.list.map((m: any, i: number) => <div key={i} className="row" style={{ fontSize: 13.5 }}><b className="num" style={{ width: 50 }}>{m.delta > 0 ? `+${m.delta}` : m.delta}</b><span className="grow">{m.reason}</span><span className="dim">{m.name}, {when(m.at)}</span></div>)}
        </Modal>
      )}
    </>
  );
}

/* ================= recipe change history ================= */
export function RecipeHistory() {
  const [days, setDays] = useState(90);
  const [item, setItem] = useState(0);
  const [d] = useLive(['menu'], () => api(`/staff/recipe-history?days=${days}${item ? `&itemId=${item}` : ''}`), [days, item]);
  const [all] = useLive(['menu'], () => api(`/staff/recipe-history?days=${days}`), [days]);
  if (!d || !all) return null;
  const dishes = [...new Map(all.changes.map((c: any) => [c.itemId, c.name])).entries()].sort((a: any, b: any) => a[1].localeCompare(b[1]));
  const qty = (n: number | null, u: string) => (n === null ? 'none' : `${n} ${u}`);
  return (
    <>
      <PageHead title="Recipe history" sub="Every saved change to a recipe card: who changed it, what moved, and what it did to the plate cost at today's ingredient prices.">
        <select className="input" style={{ width: 'auto' }} value={item} onChange={(e) => setItem(Number(e.target.value))}><option value={0}>All dishes</option>{dishes.map(([id, n]: any) => <option key={id} value={id}>{n}</option>)}</select>
        <DaysPick days={days} setDays={setDays} opts={[30, 90, 365]} />
      </PageHead>
      <Stats items={[[d.changes.length, 'changes'], [d.items, 'dishes changed'], [signed(d.changes.reduce((a: number, c: any) => a + c.deltaCents, 0)), 'plate cost moved']]} />
      {!d.changes.length ? <Empty title="No recipe changes in this range">Changes are kept from now on, each time a recipe card is saved with something different.</Empty> : (
        <section className="panel">
          <table className="list"><thead><tr><th>Dish</th><th>What changed</th><th className="num">Plate cost</th><th className="num">Of the price</th><th>By</th></tr></thead>
            <tbody>{d.changes.map((c: any) => (
              <tr key={c.id}><td><b>{c.name}</b><div className="dim" style={{ fontSize: 12 }}>{c.category}</div></td>
                <td>{c.diff.map((x: any) => <div key={x.ingredientId} style={{ fontSize: 13 }}>{x.before === null ? <span style={{ color: 'var(--seated)' }}>Added </span> : x.after === null ? <span style={{ color: 'var(--dirty)' }}>Took out </span> : null}<b>{x.name}</b> {x.before !== null && x.after !== null ? `${qty(x.before, x.unit)} → ${qty(x.after, x.unit)}` : qty(x.after ?? x.before, x.unit)}</div>)}</td>
                <td className="num" style={{ whiteSpace: 'nowrap' }}>{money(c.costBeforeCents)} → {money(c.costAfterCents)}<div style={{ fontSize: 12, color: c.deltaCents > 0 ? 'var(--dirty)' : c.deltaCents < 0 ? 'var(--seated)' : undefined }}>{signed(c.deltaCents)}</div></td>
                <td className="num">{c.pctBefore === null ? '-' : `${c.pctBefore}% → ${c.pctAfter}%`}</td>
                <td>{c.by || '?'}<div className="dim" style={{ fontSize: 12 }}>{when(c.at)}</div></td></tr>
            ))}</tbody></table>
        </section>
      )}
    </>
  );
}

/* ================= draft line cleaning log ================= */
export function LineCleaning() {
  const toast = useToast();
  const { user, can } = useCC();
  const [d, reload] = useLive(['bar', 'settings'], () => api('/staff/line-cleaning'));
  const [log, setLog] = useState<any>(null);
  if (!d) return null;
  const save = () => run(toast, api('/staff/line-cleaning', { method: 'POST', body: { lines: log.lines, method: log.method, note: log.note } }), 'Logged').then((r) => { if (r) { setLog(null); reload(); } });
  const toggle = (l: string) => setLog({ ...log, lines: log.lines.includes(l) ? log.lines.filter((x: string) => x !== l) : [...log.lines, l] });
  const recent = (at: string) => Date.now() - Date.parse(`${at.replace(' ', 'T')}Z`) < 3600000;
  return (
    <>
      <PageHead title="Line cleaning" sub={d.everyDays ? `Draft lines should be cleaned every ${d.everyDays} days. Managers get a push when a line on tap goes past that.` : 'No cleaning schedule is set. Set one in Settings, under Drawer counts, tips and draft lines.'}>
        <button className="btn primary" onClick={() => setLog({ lines: d.lines.filter((l: any) => l.overdue).map((l: any) => l.line), method: 'full', note: '' })}>Log a cleaning</button>
      </PageHead>
      <Stats items={[[d.lines.length, 'lines'], [d.overdue, 'overdue'], [d.history.length ? when(d.history[0].at) : '-', 'last cleaning']]} />
      {!d.lines.length ? <Empty title="No draft lines yet">Lines show here once a keg is tapped on the Draft beer page, or after you log a cleaning.</Empty> : (
        <div className="grid-2" style={{ alignItems: 'start' }}>
          <section className="panel"><div className="panel-h"><h3>Lines</h3></div>
            <table className="list"><thead><tr><th>Line</th><th>Pouring</th><th>Last cleaned</th><th className="num">Due</th></tr></thead>
              <tbody>{d.lines.map((l: any) => (
                <tr key={l.line}><td><b>{l.line}</b></td><td>{l.beer || <span className="dim">Nothing on</span>}</td>
                  <td>{l.lastAt ? <>{l.daysSince === 0 ? 'Today' : `${l.daysSince} days ago`}<div className="dim" style={{ fontSize: 12 }}>{l.lastMethod === 'flush' ? 'Water flush' : 'Full clean'}, {l.lastBy}</div></> : <span className="dim">Never logged</span>}</td>
                  <td className="num">{l.overdue ? <span className="chip rose">Overdue</span> : l.dueOn ? nice(l.dueOn) : '-'}</td></tr>
              ))}</tbody></table>
          </section>
          <section className="panel"><div className="panel-h"><h3>Log</h3></div>
            {!d.history.length ? <div className="panel-b muted">Nothing logged yet.</div> : (
              <table className="list"><tbody>{d.history.map((h: any) => (
                <tr key={h.id}><td><b>{h.line}</b></td><td>{h.method === 'flush' ? 'Water flush' : 'Full clean'}{h.note && <div className="dim" style={{ fontSize: 12 }}>{h.note}</div>}</td><td>{h.name}<div className="dim" style={{ fontSize: 12 }}>{when(h.at)}</div></td>
                  <td className="num">{(can('manager') || (h.user_id === user?.id && recent(h.at))) && <button className="btn sm ghost danger" onClick={() => run(toast, api(`/staff/line-cleaning/${h.id}`, { method: 'DELETE' }), 'Removed').then(reload)}>Remove</button>}</td></tr>
              ))}</tbody></table>
            )}
          </section>
        </div>
      )}
      {log && (
        <Modal title="Log a line cleaning" onClose={() => setLog(null)} width={440}>
          <div className="stack">
            <b style={{ fontSize: 13 }}>Lines you cleaned</b>
            <div className="row wrap" style={{ gap: 6 }}>{d.lines.map((l: any) => <button key={l.line} className={`btn sm ${log.lines.includes(l.line) ? 'primary' : 'ghost'}`} onClick={() => toggle(l.line)}>{l.line}{l.beer ? ` · ${l.beer}` : ''}</button>)}</div>
            <F label="Or another line"><input className="input" maxLength={20} placeholder="Tap 7, then Enter" onKeyDown={(e: any) => { if (e.key === 'Enter' && e.target.value.trim()) { toggle(e.target.value.trim()); e.target.value = ''; } }} /></F>
            <div className="row wrap" style={{ gap: 6 }}>{[['full', 'Full clean (chemical)'], ['flush', 'Water flush']].map(([k, l]) => <button key={k} className={`btn sm ${log.method === k ? 'primary' : 'ghost'}`} onClick={() => setLog({ ...log, method: k })}>{l}</button>)}</div>
            <F label="Note (optional)"><input className="input" maxLength={200} value={log.note} onChange={(e) => setLog({ ...log, note: e.target.value })} placeholder="Replaced a faucet seal" /></F>
            <button className="btn primary block" disabled={!log.lines.length} onClick={save}>Log {log.lines.length || ''} line{log.lines.length === 1 ? '' : 's'}</button>
          </div>
        </Modal>
      )}
    </>
  );
}

/* ================= settings ================= */
export function OpsBookPanel({ f, setF }: { f: any; setF: any }) {
  return (
    <section className="panel"><div className="panel-h"><h3>Drawer counts, tips and draft lines</h3></div><div className="panel-b stack">
      <label className="row" style={{ gap: 8 }}><input type="checkbox" checked={f.blind_count === '1'} onChange={(e) => setF({ ...f, blind_count: e.target.checked ? '1' : '0' })} /> Blind drawer counts (staff count before they see what should be there)</label>
      <div className="row">
        <F label="Hours to fix a card tip (0 is off)"><input className="input" type="number" min={0} max={168} value={f.tip_adjust_hours} onChange={(e) => setF({ ...f, tip_adjust_hours: e.target.value })} /></F>
        <F label="Clean draft lines every (days, 0 is off)"><input className="input" type="number" min={0} max={90} value={f.line_clean_days} onChange={(e) => setF({ ...f, line_clean_days: e.target.value })} /></F>
      </div>
      <span className="dim" style={{ fontSize: 12.5 }}>Managers always see the expected cash. Tip fixes stop once tips for that day are paid out. Most brewers say every 14 days for draft lines.</span>
    </div></section>
  );
}
