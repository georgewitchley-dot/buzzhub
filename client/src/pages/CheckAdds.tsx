// Round 38 (checkadds): corkage and cake-cutting fees, container deposits and bag fees, food and drink pairings, lost
// sales, and cash drop alerts.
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
const menuList = (menu: any) => (Array.isArray(menu) ? menu : menu?.items || []).slice().sort((a: any, b: any) => (a.category || '').localeCompare(b.category || '') || a.name.localeCompare(b.name));
const RangePick = ({ days, setDays }: { days: number; setDays: (n: number) => void }) => (
  <select className="input" style={{ width: 'auto' }} value={days} onChange={(e) => setDays(Number(e.target.value))}>
    {[7, 14, 28, 90].map((d) => <option key={d} value={d}>Last {d} days</option>)}
  </select>
);
const localDay = (n = 0) => { const d = new Date(Date.now() - n * 86400000); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
// the server ends the range on its own today, so only the start is sent
const rangeQ = (days: number) => `from=${localDay(days - 1)}`;

/* ================= corkage and cake-cutting (on an open check) ================= */
export function ByoModal({ order, onClose }: { order: any; onClose: () => void }) {
  const toast = useToast();
  const { can } = useCC();
  const [info, setInfo] = useState<any>(null);
  const [v, setV] = useState({ bottles: 0, cakeGuests: 0, waive: false, note: '' });
  useEffect(() => {
    api(`/staff/orders/${order.id}/byo`).then((r) => { setInfo(r); setV({ bottles: r.corkage?.qty || 0, cakeGuests: r.cake?.qty || 0, waive: Boolean(r.corkage?.waived_cents || r.cake?.waived_cents), note: r.corkage?.note || r.cake?.note || '' }); }).catch((e) => toast(e.message, 'err'));
  }, [order.id]);
  if (!info) return null;
  const off = !info.corkageCents && !info.cakeCents;
  const cork = Math.max(0, v.bottles - info.freeBottles) * info.corkageCents;
  const cake = v.cakeGuests * info.cakeCents;
  const save = () => run(toast, api(`/staff/orders/${order.id}/byo`, { method: 'POST', body: v })).then((r) => { if (r) { toast(v.waive ? 'Saved and waived' : `Added ${money(cork + cake)} to the check`, 'ok'); onClose(); } });
  return (
    <Modal title={`Bring your own on #${order.number}`} onClose={onClose} width={440}>
      {off ? <p className="muted">Corkage and cake fees are off. A manager can set them in Settings under Payments.</p> : (
        <div className="stack">
          {info.corkageCents > 0 && <F label={`Bottles brought in (${money(info.corkageCents)} each${info.freeBottles ? `, first ${info.freeBottles} free` : ''})`}><input className="input" type="number" min={0} max={20} value={v.bottles} onChange={(e) => setV({ ...v, bottles: Number(e.target.value) || 0 })} /></F>}
          {info.cakeCents > 0 && <F label={`Guests served the cake (${money(info.cakeCents)} each)`}><input className="input" type="number" min={0} max={100} value={v.cakeGuests} onChange={(e) => setV({ ...v, cakeGuests: Number(e.target.value) || 0 })} /></F>}
          {can('manager') && <label className="row" style={{ gap: 8 }}><input type="checkbox" checked={v.waive} onChange={(e) => setV({ ...v, waive: e.target.checked })} /> Waive it (regulars, a bottle bought here, a birthday)</label>}
          {(v.waive || v.note) && <F label="Why"><input className="input" maxLength={120} value={v.note} onChange={(e) => setV({ ...v, note: e.target.value })} placeholder="Bought a bottle off our list" /></F>}
          <div className="row" style={{ borderTop: '1px solid var(--line)', paddingTop: 10 }}><span className="grow muted">{v.waive ? 'Waived, nothing added' : 'Adds to the check'}</span><b className="num">{money(v.waive ? 0 : cork + cake)}</b></div>
          <button className="btn primary block" onClick={save}>Save</button>
        </div>
      )}
    </Modal>
  );
}

/* ================= container deposits, bag fees and the fee report ================= */
export function CheckFees() {
  const toast = useToast();
  const [days, setDays] = useState(28);
  const [fees, reload] = useLive(['menu', 'settings'], () => api('/staff/item-fees'));
  const [rep] = useLive(['orders'], () => api(`/staff/check-fees?${rangeQ(days)}`), [days]);
  const [menu] = useLive(['menu'], () => api('/staff/menu'));
  const [edit, setEdit] = useState<any>(null);
  if (!fees || !rep || !menu) return null;
  const items = menuList(menu);
  const save = () => run(toast, api(`/staff/item-fees/${edit.itemId}`, { method: 'PUT', body: { cents: dollars(edit.amount), label: edit.label } }), 'Saved').then((r) => { if (r) { setEdit(null); reload(); } });
  const K: any = { container: 'Container deposits', bag: 'Bag fees', corkage: 'Corkage', cake: 'Cake cutting' };
  return (
    <>
      <PageHead title="Check fees" sub="Container deposits and bag fees go on a check by themselves when it is rung. Corkage and cake cutting are added from the open order. Fees are not taxed and do not go to the kitchen.">
        <RangePick days={days} setDays={setDays} />
        <button className="btn primary" onClick={() => setEdit({ itemId: items[0]?.id, amount: '0.10', label: 'Bottle deposit', isNew: true })}>Add a container deposit</button>
      </PageHead>
      <Stats items={rep.kinds.map((k: any) => [money(k.cents), `${K[k.kind]}${k.waivedCents ? `, ${money(k.waivedCents)} waived` : ''}`])} />
      <div className="grid-2">
        <section className="panel"><div className="panel-h"><h3>Deposits by item</h3><span className="dim" style={{ fontSize: 13 }}>Bag fee {fees.bagFeeCents ? money(fees.bagFeeCents) : 'off'} (Settings, Payments)</span></div>
          {!fees.items.length ? <div className="panel-b muted">No deposits yet. Add one for canned and bottled drinks if your state charges a deposit.</div> : (
            <table className="list"><thead><tr><th>Item</th><th>Fee</th><th className="num">Each</th><th /></tr></thead>
              <tbody>{fees.items.map((f: any) => (
                <tr key={f.itemId}><td><b>{f.name}</b><div className="dim" style={{ fontSize: 12 }}>{f.category}</div></td><td>{f.label}</td><td className="num">{money(f.cents)}</td>
                  <td className="num" style={{ whiteSpace: 'nowrap' }}><button className="btn sm ghost" onClick={() => setEdit({ itemId: f.itemId, name: f.name, amount: (f.cents / 100).toFixed(2), label: f.label })}>Edit</button>
                    <button className="btn sm ghost danger" onClick={() => run(toast, api(`/staff/item-fees/${f.itemId}`, { method: 'DELETE' }), 'Removed').then(reload)}>Remove</button></td></tr>
              ))}</tbody></table>
          )}
        </section>
        <section className="panel"><div className="panel-h"><h3>Collected on paid checks</h3><b className="num">{money(rep.totalCents)}</b></div>
          {!rep.lines.length ? <div className="panel-b muted">No fees on paid checks in this range.</div> : (
            <table className="list"><thead><tr><th>Fee</th><th className="num">Checks</th><th className="num">Qty</th><th className="num">Charged</th></tr></thead>
              <tbody>{rep.lines.map((l: any) => <tr key={`${l.kind}${l.label}`}><td>{l.label}<div className="dim" style={{ fontSize: 12 }}>{K[l.kind]}</div></td><td className="num">{l.orders}</td><td className="num">{l.qty}</td><td className="num">{money(l.cents)}{l.waivedCents ? <div className="dim" style={{ fontSize: 12 }}>{money(l.waivedCents)} waived</div> : null}</td></tr>)}</tbody></table>
          )}
          {rep.waived.length > 0 && <div className="panel-b"><b style={{ fontSize: 13 }}>Waived</b>{rep.waived.slice(0, 8).map((w: any, i: number) => <div key={i} className="row" style={{ fontSize: 13 }}><span className="grow">#{w.number} {w.kind}: {w.note}</span><span className="dim">{w.name}, {when(w.at)}</span><b className="num">{money(w.waived_cents)}</b></div>)}</div>}
        </section>
      </div>
      {edit && (
        <Modal title={edit.isNew ? 'Add a container deposit' : `Deposit on ${edit.name}`} onClose={() => setEdit(null)} width={420}>
          {edit.isNew && <F label="Item"><select className="input" value={edit.itemId} onChange={(e) => setEdit({ ...edit, itemId: Number(e.target.value) })}>{items.map((m: any) => <option key={m.id} value={m.id}>{m.category ? `${m.category}: ` : ''}{m.name}</option>)}</select></F>}
          <div className="row"><F label="Name on the receipt"><input className="input" maxLength={40} value={edit.label} onChange={(e) => setEdit({ ...edit, label: e.target.value })} /></F><F label="Each ($)" grow={false}><input className="input" inputMode="decimal" style={{ width: 90 }} value={edit.amount} onChange={(e) => setEdit({ ...edit, amount: e.target.value })} /></F></div>
          <button className="btn primary block" disabled={!edit.label.trim() || dollars(edit.amount) < 1} onClick={save}>Save</button>
        </Modal>
      )}
    </>
  );
}

/* ================= food and drink pairings ================= */
export function Pairings() {
  const toast = useToast();
  const [days, setDays] = useState(28);
  const [rep, reload] = useLive(['menu', 'orders'], () => api(`/staff/pairings?${rangeQ(days)}`), [days]);
  const [menu] = useLive(['menu'], () => api('/staff/menu'));
  const [edit, setEdit] = useState<any>(null);
  if (!rep || !menu) return null;
  const items = menuList(menu);
  const save = () => run(toast, api(`/staff/pairings/${edit.itemId}`, { method: 'PUT', body: { pairs: edit.pairs.filter((p: any) => p.itemId) } }), 'Saved').then((r) => { if (r) { setEdit(null); reload(); } });
  const open = (d?: any) => setEdit(d ? { itemId: d.itemId, name: d.name, pairs: d.pairs.map((p: any) => ({ itemId: p.itemId, note: p.note })) } : { itemId: items[0]?.id, isNew: true, pairs: [{ itemId: 0, note: '' }] });
  const pick = (i: number, k: string, val: any) => setEdit({ ...edit, pairs: edit.pairs.map((p: any, j: number) => (j === i ? { ...p, [k]: val } : p)) });
  const done = rep.dishes.filter((d: any) => d.checks > 0);
  return (
    <>
      <PageHead title="Pairings" sub="Pick up to 3 things that go with a dish (a wine, a side, a dessert). Servers see them on the open order as a suggestion, and here you see how often the pairing actually sold with the dish.">
        <RangePick days={days} setDays={setDays} />
        <button className="btn primary" onClick={() => open()}>Add pairings</button>
      </PageHead>
      <Stats items={[[rep.dishes.length, 'dishes with pairings'], [done.length ? `${Math.round(done.reduce((a: number, d: any) => a + d.paired, 0) * 100 / done.reduce((a: number, d: any) => a + d.checks, 0))}%` : '-', 'of their checks had a pairing'], [done.reduce((a: number, d: any) => a + d.checks, 0), 'checks with these dishes']]} />
      {!rep.dishes.length ? <Empty title="No pairings yet">Pair the steak with the Cabernet, or the burger with the fries, and your servers get a nudge on every check.</Empty> : (
        <section className="panel">
          <table className="list"><thead><tr><th>Dish</th><th>Goes with</th><th className="num">Checks</th><th className="num">Paired</th><th /></tr></thead>
            <tbody>{rep.dishes.map((d: any) => (
              <tr key={d.itemId}><td><b>{d.name}</b><div className="dim" style={{ fontSize: 12 }}>{d.category}</div></td>
                <td>{d.pairs.map((p: any) => <div key={p.itemId} style={{ fontSize: 13 }}>{p.name}{!p.active && <span className="chip" style={{ marginLeft: 6 }}>Off menu</span>}{p.note && <span className="dim"> ({p.note})</span>} <span className="dim">· {p.checks} sold with it</span></div>)}</td>
                <td className="num">{d.checks}</td><td className="num">{d.pct === null ? '-' : `${d.pct}%`}</td>
                <td className="num"><button className="btn sm ghost" onClick={() => open(d)}>Edit</button></td></tr>
            ))}</tbody></table>
        </section>
      )}
      {edit && (
        <Modal title={edit.isNew ? 'Add pairings' : `Pairings for ${edit.name}`} onClose={() => setEdit(null)} width={480}>
          {edit.isNew && <F label="Dish"><select className="input" value={edit.itemId} onChange={(e) => setEdit({ ...edit, itemId: Number(e.target.value) })}>{items.map((m: any) => <option key={m.id} value={m.id}>{m.category ? `${m.category}: ` : ''}{m.name}</option>)}</select></F>}
          {edit.pairs.map((p: any, i: number) => (
            <div key={i} className="row" style={{ alignItems: 'flex-end' }}>
              <F label={`Pairing ${i + 1}`}><select className="input" value={p.itemId} onChange={(e) => pick(i, 'itemId', Number(e.target.value))}><option value={0}>Pick an item</option>{items.filter((m: any) => m.id !== edit.itemId).map((m: any) => <option key={m.id} value={m.id}>{m.category ? `${m.category}: ` : ''}{m.name}</option>)}</select></F>
              <F label="Tip for the server"><input className="input" maxLength={80} value={p.note} onChange={(e) => pick(i, 'note', e.target.value)} placeholder="Bold enough for the char" /></F>
              <button className="btn sm ghost danger" onClick={() => setEdit({ ...edit, pairs: edit.pairs.filter((_: any, j: number) => j !== i) })}>Remove</button>
            </div>
          ))}
          <div className="row">{edit.pairs.length < 3 && <button className="btn ghost" onClick={() => setEdit({ ...edit, pairs: [...edit.pairs, { itemId: 0, note: '' }] })}>Add another</button>}<span className="grow" /><button className="btn primary" onClick={save}>Save</button></div>
        </Modal>
      )}
    </>
  );
}

/** Suggestions for an open check: what goes with the dishes on it that is not on it yet. */
export function PairingHint({ order }: { order: any }) {
  const ids = [...new Set((order.items || []).map((i: any) => i.item_id).filter(Boolean))].join(',');
  const [list, setList] = useState<any[]>([]);
  useEffect(() => { if (!ids) { setList([]); return; } api(`/staff/pairings/for?items=${ids}`).then(setList).catch(() => setList([])); }, [ids]);
  if (!list.length) return null;
  return (
    <div className="dim" style={{ fontSize: 12.5, background: 'var(--soft, rgba(127,127,127,.08))', borderRadius: 8, padding: '6px 8px' }}>
      <b>Suggest: </b>{list.map((d) => d.pairs.map((p: any) => `${p.name}${p.note ? ` (${p.note})` : ''}`).join(' or ') + ` with the ${d.name}`).join('; ')}
    </div>
  );
}

/* ================= lost sales ================= */
const REASONS: [string, string][] = [['sold_out', 'Sold out (86)'], ['not_on_menu', 'We do not sell it'], ['too_long', 'Wait was too long'], ['price', 'Price'], ['other', 'Other']];
const reasonName = (k: string) => REASONS.find((r) => r[0] === k)?.[1] || k;
export function LostSales() {
  const toast = useToast();
  const { can } = useCC();
  const [days, setDays] = useState(28);
  const [mine, reloadMine] = useLive(['lostsales'], () => api('/staff/me/lost-sales'));
  const [rep, reloadRep] = useLive(['lostsales'], () => (can('manager') ? api(`/staff/lost-sales?${rangeQ(days)}`) : Promise.resolve(null)), [days]);
  const [menu] = useLive(['menu'], () => api('/staff/menu'));
  const [v, setV] = useState<any>({ itemId: 0, name: '', qty: 1, reason: 'sold_out', note: '' });
  if (!mine || !menu) return null;
  const items = menuList(menu);
  const reload = () => { reloadMine(); reloadRep(); };
  const log = () => run(toast, api('/staff/lost-sales', { method: 'POST', body: { itemId: v.itemId || null, name: v.name, qty: v.qty, reason: v.reason, note: v.note } }), 'Logged. Thanks, this is how we know what to stock and add.').then((r) => { if (r) { setV({ ...v, name: '', qty: 1, note: '' }); reload(); } });
  return (
    <>
      <PageHead title="Lost sales" sub="When a guest asks for something we cannot sell them, log it here in a few seconds. It shows what to order more of, what to add to the menu, and what the 86s cost.">
        {can('manager') && <RangePick days={days} setDays={setDays} />}
      </PageHead>
      <section className="panel" style={{ marginBottom: 16 }}><div className="panel-h"><h3>Log a lost sale</h3></div><div className="panel-b stack">
        <div className="row wrap">
          <F label="What they wanted"><select className="input" value={v.itemId} onChange={(e) => setV({ ...v, itemId: Number(e.target.value) })}><option value={0}>Not on our menu (type it)</option>{items.map((m: any) => <option key={m.id} value={m.id}>{m.name}{m.active ? '' : ' (86 or off)'}</option>)}</select></F>
          {!v.itemId && <F label="Name it"><input className="input" maxLength={60} value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} placeholder="Oat milk latte" /></F>}
          <F label="How many" grow={false}><input className="input" type="number" min={1} max={50} style={{ width: 80 }} value={v.qty} onChange={(e) => setV({ ...v, qty: Number(e.target.value) || 1 })} /></F>
          <F label="Why we lost it"><select className="input" value={v.reason} onChange={(e) => setV({ ...v, reason: e.target.value })}>{REASONS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></F>
        </div>
        <div className="row"><F label="Note (optional)"><input className="input" maxLength={200} value={v.note} onChange={(e) => setV({ ...v, note: e.target.value })} placeholder="Table of 6 left for the place next door" /></F><button className="btn primary" style={{ alignSelf: 'flex-end' }} disabled={!v.itemId && !v.name.trim()} onClick={log}>Log it</button></div>
        {mine.length > 0 && <div style={{ fontSize: 13 }}><b>You today: </b>{mine.map((l: any) => <span key={l.id} className="chip" style={{ marginRight: 6, textTransform: 'none' }}>{l.qty} × {l.name} · {reasonName(l.reason)} <a style={{ cursor: 'pointer', marginLeft: 4 }} onClick={() => run(toast, api(`/staff/lost-sales/${l.id}`, { method: 'DELETE' })).then(reload)}>✕</a></span>)}</div>}
      </div></section>
      {rep && (
        <>
          <Stats items={[[rep.total.qty, 'items lost'], [money(rep.total.lostCents), 'in menu sales (items we sell)'], [rep.items.filter((i: any) => !i.onMenu).length, 'things asked for we do not sell']]} />
          <div className="grid-2" style={{ alignItems: 'start' }}>
            <section className="panel"><div className="panel-h"><h3>Most asked for</h3></div>
              {!rep.items.length ? <div className="panel-b muted">Nothing logged in this range.</div> : (
                <table className="list"><thead><tr><th>Item</th><th>Mostly</th><th className="num">Qty</th><th className="num">Lost</th></tr></thead>
                  <tbody>{rep.items.slice(0, 15).map((i: any) => { const top = Object.entries(i.reasons).sort((a: any, b: any) => b[1] - a[1])[0]; return <tr key={`${i.itemId}${i.name}`}><td><b>{i.name}</b>{!i.onMenu && <span className="chip amber" style={{ marginLeft: 6 }}>Not on menu</span>}</td><td className="dim">{top ? reasonName(top[0]) : ''}</td><td className="num">{i.qty}</td><td className="num">{i.onMenu ? money(i.lostCents) : '-'}</td></tr>; })}</tbody></table>
              )}
            </section>
            <section className="panel"><div className="panel-h"><h3>Why</h3></div><div className="panel-b stack">
              {rep.reasons.map((r: any) => { const max = Math.max(1, ...rep.reasons.map((x: any) => x.qty)); return <div key={r.reason}><div className="row" style={{ fontSize: 13 }}><span className="grow">{reasonName(r.reason)}</span><b className="num">{r.qty}</b></div><div style={{ height: 6, borderRadius: 3, background: 'var(--line)' }}><div style={{ width: `${(r.qty * 100) / max}%`, height: 6, borderRadius: 3, background: 'var(--accent)' }} /></div></div>; })}
              {rep.recent.length > 0 && <><b style={{ fontSize: 13, marginTop: 6 }}>Latest</b>{rep.recent.slice(0, 8).map((l: any) => <div key={l.id} className="row" style={{ fontSize: 13 }}><span className="grow">{l.qty} × {l.name}{l.note ? <span className="dim"> ({l.note})</span> : null}</span><span className="dim">{l.by}, {when(l.at)}</span><a className="dim" style={{ cursor: 'pointer' }} onClick={() => run(toast, api(`/staff/lost-sales/${l.id}`, { method: 'DELETE' })).then(reload)}>✕</a></div>)}</>}
            </div></section>
          </div>
        </>
      )}
    </>
  );
}

/* ================= cash drop alerts ================= */
export function CashDrops() {
  const toast = useToast();
  const [v, reload] = useLive(['cash', 'orders', 'settings'], () => api('/staff/cash-drops'));
  const [amt, setAmt] = useState('');
  const [note, setNote] = useState('');
  if (!v) return null;
  const drop = () => run(toast, api('/staff/cash-drops', { method: 'POST', body: { amountCents: dollars(amt), note } }), 'Drop recorded').then((r) => { if (r) { setAmt(''); setNote(''); reload(); } });
  const d = v.drawer;
  return (
    <>
      <PageHead title="Cash drops" sub="Keep the drawer under a set amount. When the cash in it goes over the limit, managers get a push to drop cash to the safe, and again at each further limit. Set the limit in Settings under Payments.">
        <button className="btn" onClick={() => run(toast, api('/staff/cash-drops/check', { method: 'POST' })).then(reload)}>Check now</button>
      </PageHead>
      {!v.limitCents && <div className="panel empty" style={{ marginBottom: 16 }}><b>No limit set</b><span>Set a drawer limit (for example $500) in Settings under Payments and you get an alert when it is time to drop.</span></div>}
      <Stats items={[[d.open ? money(d.expectedCents) : 'Closed', 'in the drawer now'], [v.limitCents ? money(v.limitCents) : 'Off', 'drawer limit'], [v.openAlerts, 'alerts waiting for a drop'], [v.avgMinutesToDrop === null ? '-' : `${v.avgMinutesToDrop} min`, 'average from alert to drop']]} />
      <div className="grid-2" style={{ alignItems: 'start' }}>
        <section className="panel"><div className="panel-h"><h3>Drop cash now</h3>{d.needsDrop && <span className="chip rose">{money(d.overCents)} over</span>}</div><div className="panel-b stack">
          {v.safeLog ? <span className="muted">The safe log is on, so drop from the Safe page. It counts the cash into the safe with a witness, and this page clears itself.</span>
            : !d.open ? <span className="muted">Open the drawer first.</span> : (
              <>
                <div className="row"><F label="Amount ($)"><input className="input" inputMode="decimal" value={amt} onChange={(e) => setAmt(e.target.value)} placeholder={d.needsDrop ? (Math.ceil(d.overCents / 10000) * 100).toFixed(2) : ''} /></F><F label="Note (optional)"><input className="input" maxLength={60} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Bag 2" /></F></div>
                <button className="btn primary" disabled={dollars(amt) < 1} onClick={drop}>Record the drop</button>
                <span className="dim" style={{ fontSize: 12.5 }}>It comes out of the drawer's expected cash, like a paid-out marked as a drop.</span>
              </>
            )}
        </div></section>
        <section className="panel"><div className="panel-h"><h3>Alerts, last 30 days</h3></div>
          {!v.alerts.length ? <div className="panel-b muted">No alerts.</div> : (
            <table className="list"><thead><tr><th>When</th><th className="num">In drawer</th><th>Dropped</th></tr></thead>
              <tbody>{v.alerts.slice(0, 15).map((a: any) => <tr key={a.id}><td>{when(a.at)}{a.level > 1 && <span className="chip amber" style={{ marginLeft: 6 }}>{a.level}× limit</span>}</td><td className="num">{money(a.expectedCents)}</td><td>{a.clearedAt ? `${a.minutes} min later` : <span className="chip rose">Waiting</span>}</td></tr>)}</tbody></table>
          )}
          {v.drops.length > 0 && <div className="panel-b"><b style={{ fontSize: 13 }}>Drops</b>{v.drops.slice(0, 10).map((x: any, i: number) => <div key={i} className="row" style={{ fontSize: 13 }}><span className="grow">{x.reason}</span><span className="dim">{x.name}, {when(x.at)}</span><b className="num">{money(x.amount_cents)}</b></div>)}</div>}
        </section>
      </div>
    </>
  );
}

export function CheckAddsPanel({ f, setF }: { f: any; setF: any }) {
  // uncontrolled so a decimal point can be typed; the stored value stays in cents
  const c = (k: string) => (Number(f[k] || 0) / 100).toString();
  const setC = (k: string) => (e: any) => setF({ ...f, [k]: String(dollars(e.target.value)) });
  const m = (k: string) => <input className="input" inputMode="decimal" defaultValue={c(k)} onChange={setC(k)} />;
  return (
    <section className="panel"><div className="panel-h"><h3>Check fees and cash drops</h3></div><div className="panel-b stack">
      <div className="row">
        <F label="Corkage per bottle ($, 0 is off)">{m('corkage_cents')}</F>
        <F label="Free bottles per table"><input className="input" type="number" min={0} max={10} value={f.corkage_free_bottles} onChange={(e) => setF({ ...f, corkage_free_bottles: e.target.value })} /></F>
      </div>
      <div className="row">
        <F label="Cake cutting per guest ($, 0 is off)">{m('cake_fee_cents')}</F>
        <F label="Bag fee on takeout ($, 0 is off)">{m('bag_fee_cents')}</F>
      </div>
      <F label="Drawer limit before a cash drop ($, 0 is off)">{m('cash_drop_limit_cents')}</F>
      <span className="dim" style={{ fontSize: 12.5 }}>Fees are not taxed. Container deposits per item are on the Check fees page. Managers get a push when the drawer goes over the limit.</span>
    </div></section>
  );
}
