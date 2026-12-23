// Prices and reviews: plan a price change across the menu (see sales and food cost before you commit, apply it in one
// go, undo it later), and a Google reviews desk (read your Google reviews, get a suggested reply, mark it answered).
import { Fragment, useEffect, useState } from 'react';
import { api, money } from '../lib';
import { Modal, useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';

const run = (toast: any, p: Promise<any>, ok?: string) => p.then((r) => { if (ok) toast(ok, 'ok'); return r ?? true; }).catch((e) => { toast(e.message, 'err'); return null; });
const F = ({ label, children, grow = true }: { label: string; children: any; grow?: boolean }) => <label className={`field${grow ? ' grow' : ''}`}><span>{label}</span>{children}</label>;
const when = (ts: string) => (ts ? new Date(`${ts.replace(' ', 'T')}Z`).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
const pct = (v: number | null) => (v === null || v === undefined ? '-' : `${v}%`);
const signed = (c: number) => `${c > 0 ? '+' : c < 0 ? '-' : ''}${money(Math.abs(c))}`;
const stars = (n: number) => '★★★★★'.slice(0, Math.max(0, Math.min(5, n))) + '☆☆☆☆☆'.slice(0, 5 - Math.max(0, Math.min(5, n)));
const ROUNDS: [string, string][] = [['none', 'No rounding'], ['0.05', 'Nearest 5¢'], ['0.25', 'Nearest 25¢'], ['0.99', 'End in .99']];

export function PriceDesk() {
  const [tab, setTab] = useState<'prices' | 'reviews'>('prices');
  return (
    <>
      <PageHead title="Prices and reviews" sub="Try out a price change before it goes live, and keep up with your Google reviews.">
        <div className="seg">
          <button className={`btn sm${tab === 'prices' ? ' primary' : ''}`} onClick={() => setTab('prices')}>Price planner</button>
          <button className={`btn sm${tab === 'reviews' ? ' primary' : ''}`} onClick={() => setTab('reviews')}>Google reviews</button>
        </div>
      </PageHead>
      {tab === 'prices' ? <><PricePlanner /><PlannedPrices /><PriceResults /><PriceHistory /></> : <ReviewsDesk />}
    </>
  );
}

/* ================= price planner ================= */
function PricePlanner() {
  const toast = useToast();
  const { can } = useCC();
  const [menu] = useLive(['menu'], () => api('/staff/menu'), []);
  const [scope, setScope] = useState<'all' | 'category' | 'items'>('all');
  const [category, setCategory] = useState('');
  const [picked, setPicked] = useState<number[]>([]);
  const [mode, setMode] = useState<'pct' | 'cents'>('pct');
  const [amount, setAmount] = useState('3');
  const [round, setRound] = useState('none');
  const [plan, setPlan] = useState<any>(null);
  const [confirm, setConfirm] = useState(false);
  const [later, setLater] = useState<{ date: string; time: string } | null>(null);
  const active = (menu || []).filter((m: any) => m.active);
  const cats = [...new Set(active.map((m: any) => m.category || ''))].filter(Boolean).sort() as string[];
  const body = () => ({ scope, category, itemIds: picked, mode, amount: mode === 'pct' ? Number(amount) : Math.round(Number(amount) * 100), round });
  const ready = Number(amount) !== 0 && !Number.isNaN(Number(amount)) && (scope !== 'category' || category) && (scope !== 'items' || picked.length);
  useEffect(() => {
    if (!ready) { setPlan(null); return; }
    const t = setTimeout(() => api('/staff/price-plan/preview', { method: 'POST', body: body() }).then(setPlan).catch((e) => setPlan({ error: e.message })), 300);
    return () => clearTimeout(t);
  }, [scope, category, picked.join(','), mode, amount, round, menu]);
  const apply = async () => {
    const r = await run(toast, api('/staff/price-plan/apply', { method: 'POST', body: body() }));
    setConfirm(false);
    if (r) { toast(`${r.changed} prices updated`, 'ok'); setPlan(null); }
  };
  const schedule = async () => {
    if (!later) return;
    const r = await run(toast, api('/staff/price-schedule', { method: 'POST', body: { ...body(), date: later.date, time: later.time } }));
    if (r) { toast(`Planned for ${startsAt(r.startLocal)}`, 'ok'); setLater(null); }
  };
  const t = plan?.totals;
  return (
    <section className="panel" style={{ marginBottom: 16 }}><div className="panel-h"><h3>Plan a price change</h3></div><div className="panel-b stack">
      <div className="row wrap">
        <F label="Which dishes" grow={false}><select className="input" value={scope} onChange={(e) => setScope(e.target.value as any)}><option value="all">The whole menu</option><option value="category">One category</option><option value="items">Dishes I pick</option></select></F>
        {scope === 'category' && <F label="Category" grow={false}><select className="input" value={category} onChange={(e) => setCategory(e.target.value)}><option value="">Pick one</option>{cats.map((c) => <option key={c} value={c}>{c}</option>)}</select></F>}
        <F label="Change by" grow={false}><select className="input" value={mode} onChange={(e) => { setMode(e.target.value as any); setAmount(e.target.value === 'pct' ? '3' : '0.50'); }}><option value="pct">Percent</option><option value="cents">Dollar amount</option></select></F>
        <F label={mode === 'pct' ? 'Percent (use - to lower)' : 'Dollars (use - to lower)'} grow={false}><input className="input" style={{ width: 120 }} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></F>
        <F label="Round new prices" grow={false}><select className="input" value={round} onChange={(e) => setRound(e.target.value)}>{ROUNDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></F>
      </div>
      {scope === 'items' && (
        <div className="row wrap" style={{ gap: 6 }}>{active.map((m: any) => {
          const on = picked.includes(m.id);
          return <button key={m.id} className={`chip${on ? ' blue' : ''}`} style={{ cursor: 'pointer', border: 0 }} onClick={() => setPicked(on ? picked.filter((x) => x !== m.id) : [...picked, m.id])}>{m.name}</button>;
        })}</div>
      )}
      {plan?.error && <div className="dim">{plan.error}</div>}
      {t && (
        <>
          <div className="tc-stats">
            <div><b>{t.changing}</b><span>of {t.dishes} prices change</span></div>
            <div><b>{money(t.revenueCents)}</b><span>sales in the last 30 days</span></div>
            <div className={t.liftCents < 0 ? 'warn' : ''}><b>{signed(t.liftCents)}</b><span>more over 30 days if you sell the same amount</span></div>
            <div><b>{pct(t.foodCostPct)} → {pct(t.newFoodCostPct)}</b><span>food cost {t.costedDishes ? `(${t.costedDishes} dishes with recipes)` : '(add recipes to see this)'}</span></div>
          </div>
          <table className="list"><thead><tr><th>Dish</th><th className="num">Now</th><th className="num">New</th><th className="num">Sold (30 days)</th><th className="num">Sales</th><th className="num">At the new price</th><th className="num">Food cost</th></tr></thead>
            <tbody>{plan.items.map((i: any) => (
              <tr key={i.id}><td><b>{i.name}</b>{i.category && <div className="dim" style={{ fontSize: 12 }}>{i.category}</div>}</td>
                <td className="num">{money(i.currentCents)}</td><td className="num"><b>{money(i.newCents)}</b>{i.changeCents !== 0 && <div className="dim" style={{ fontSize: 12 }}>{signed(i.changeCents)}</div>}</td>
                <td className="num">{i.units}</td><td className="num">{money(i.revenueCents)}</td><td className="num">{money(i.projectedCents)}</td>
                <td className="num">{i.costCents === null ? <span className="dim">No recipe</span> : <>{pct(i.foodCostPct)} → <b>{pct(i.newFoodCostPct)}</b></>}</td></tr>
            ))}</tbody></table>
          <div className="row"><span className="dim grow" style={{ fontSize: 12.5 }}>This assumes you sell the same amount. Raising prices can lower sales a little, so start small.</span>
            {can('owner') ? <>
              <button className="btn" disabled={!t.changing} onClick={() => setLater({ date: tomorrow(), time: '06:00' })}>Start later…</button>
              <button className="btn primary" disabled={!t.changing} onClick={() => setConfirm(true)}>Apply {t.changing} new prices</button>
            </> : <span className="dim" style={{ fontSize: 12.5 }}>Only the owner can apply prices.</span>}
          </div>
        </>
      )}
      {confirm && t && (
        <Modal title="Change these prices?" onClose={() => setConfirm(false)} width={460}>
          <p>{plan.summary}. {t.changing} prices change on the menu, the register and online ordering right away.</p>
          <p className="dim" style={{ fontSize: 13 }}>You can undo it below if you change your mind.</p>
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setConfirm(false)}>Cancel</button><button className="btn primary" onClick={apply}>Change prices</button></div>
        </Modal>
      )}
      {later && t && (
        <Modal title="When should the new prices start?" onClose={() => setLater(null)} width={460}>
          <p>{plan.summary}. {t.changing} prices will change on their own at the time you pick (your business's time).</p>
          <div className="row wrap"><F label="Date" grow={false}><input className="input" type="date" value={later.date} onChange={(e) => setLater({ ...later, date: e.target.value })} /></F>
            <F label="Time" grow={false}><input className="input" type="time" value={later.time} onChange={(e) => setLater({ ...later, time: e.target.value })} /></F></div>
          <p className="dim" style={{ fontSize: 13 }}>If someone changes one of these prices by hand before then, that dish is left as it is and you get a message.</p>
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setLater(null)}>Cancel</button><button className="btn primary" onClick={schedule}>Plan it</button></div>
        </Modal>
      )}
    </div></section>
  );
}

/* ================= planned price changes ================= */
const pad = (n: number) => String(n).padStart(2, '0');
const tomorrow = () => { const d = new Date(Date.now() + 86400000); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const startsAt = (s: string) => (s ? new Date(`${s.replace(' ', 'T')}:00`).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
const STATUS: Record<string, [string, string]> = { applied: ['Done', 'teal'], skipped: ['Skipped', 'amber'], cancelled: ['Cancelled', ''] };
function PlannedPrices() {
  const toast = useToast();
  const { can } = useCC();
  const [d, reload] = useLive(['menu'], () => api('/staff/price-schedule'), []);
  const [menu] = useLive(['menu'], () => api('/staff/menu'), []);
  const [f, setF] = useState({ itemId: '', price: '', date: tomorrow(), time: '06:00' });
  const [showDone, setShowDone] = useState(false);
  if (!d) return null;
  const active = (menu || []).filter((m: any) => m.active);
  const dish = active.find((m: any) => String(m.id) === f.itemId);
  const add = async () => {
    const cents = Math.round(Number(f.price) * 100);
    if (!f.itemId || !(cents >= 0) || f.price.trim() === '') { toast('Pick a dish and enter its new price.', 'err'); return; }
    const r = await run(toast, api('/staff/price-schedule', { method: 'POST', body: { itemId: Number(f.itemId), newCents: cents, date: f.date, time: f.time } }));
    if (r) { toast(`Planned for ${startsAt(r.startLocal)}`, 'ok'); setF({ ...f, itemId: '', price: '' }); reload(); }
  };
  const cancel = async (s: any) => {
    if (!confirm(`Cancel the price change planned for ${startsAt(s.startLocal)}?`)) return;
    if (await run(toast, api(`/staff/price-schedule/${s.id}/cancel`, { method: 'POST', body: {} }), 'Cancelled. Prices stay as they are.')) reload();
  };
  const Items = ({ s }: { s: any }) => (
    <div className="dim" style={{ fontSize: 12.5 }}>{s.items.map((i: any) => `${i.name} ${money(i.oldCents)} → ${money(i.newCents)}`).join(', ')}
      {s.items.filter((i: any) => i.note).map((i: any) => <div key={i.itemId} style={{ color: 'var(--dirty)' }}>{i.name}: {i.note}</div>)}</div>
  );
  return (
    <section className="panel" style={{ marginBottom: 16 }}><div className="panel-h"><h3 className="grow">Planned price changes</h3>
      {d.done.length > 0 && <button className="btn ghost sm" onClick={() => setShowDone(!showDone)}>{showDone ? 'Hide past ones' : 'Show past ones'}</button>}</div>
      <div className="panel-b stack">
        {can('owner') && (
          <div className="row wrap" style={{ alignItems: 'flex-end' }}>
            <F label="Dish"><select className="input" value={f.itemId} onChange={(e) => setF({ ...f, itemId: e.target.value })}><option value="">Pick a dish</option>{active.map((m: any) => <option key={m.id} value={m.id}>{m.name} ({money(m.price_cents)})</option>)}</select></F>
            <F label="New price" grow={false}><input className="input" style={{ width: 110 }} inputMode="decimal" value={f.price} onChange={(e) => setF({ ...f, price: e.target.value })} placeholder={dish ? (dish.price_cents / 100).toFixed(2) : '0.00'} /></F>
            <F label="Date" grow={false}><input className="input" type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></F>
            <F label="Time" grow={false}><input className="input" type="time" value={f.time} onChange={(e) => setF({ ...f, time: e.target.value })} /></F>
            <button className="btn primary" onClick={add}>Plan new price</button>
          </div>
        )}
        {d.pending.length === 0 ? <div className="muted">Nothing planned. Set a new price for one dish here, or use "Start later" in the planner above for a bigger change.</div> : (
          <table className="list"><tbody>{d.pending.map((s: any) => (
            <tr key={s.id}><td style={{ width: 180 }}><b>{startsAt(s.startLocal)}</b><div className="dim" style={{ fontSize: 12 }}>{s.by || 'Someone'} planned it</div></td>
              <td><b>{s.summary}</b><Items s={s} /></td>
              <td className="num">{can('owner') && <button className="btn sm" onClick={() => cancel(s)}>Cancel</button>}</td></tr>
          ))}</tbody></table>
        )}
        {showDone && d.done.length > 0 && (
          <table className="list"><tbody>{d.done.map((s: any) => (
            <tr key={s.id}><td style={{ width: 180 }}>{startsAt(s.startLocal)}</td><td>{s.summary}{s.note && <span className="dim"> · {s.note}</span>}<Items s={s} /></td>
              <td className="num"><span className={`chip ${STATUS[s.status]?.[1] || ''}`}>{STATUS[s.status]?.[0] || s.status}</span></td></tr>
          ))}</tbody></table>
        )}
      </div>
    </section>
  );
}

function PriceHistory() {
  const toast = useToast();
  const { can } = useCC();
  const [d] = useLive(['menu'], () => api('/staff/price-plan/history'), []);
  const [open, setOpen] = useState<string | null>(null);
  if (!d) return null;
  const undo = async (b: any) => {
    if (!confirm(`Put back the old prices for the ${b.count} dishes changed ${when(b.at)}?`)) return;
    const r = await run(toast, api(`/staff/price-plan/undo/${b.batch}`, { method: 'POST', body: {} }));
    if (r) toast(`${r.restored} prices put back${r.skipped ? `. ${r.skipped} skipped because they were changed since` : ''}`, 'ok');
  };
  return (
    <section className="panel"><div className="panel-h"><h3>Price changes made here</h3></div>
      {!d.batches.length ? <div className="panel-b muted">No planned price changes yet. Every other price edit is in Office, under price history.</div> : (
        <table className="list"><tbody>{d.batches.map((b: any) => (
          <Fragment key={b.batch}>
            <tr><td><b>{when(b.at)}</b><div className="dim" style={{ fontSize: 12 }}>{b.by || 'Someone'} · {b.count} dishes · {signed(b.upCents)} in total</div></td>
              <td>{b.undone ? <span className="chip">Undone {when(b.undoneAt)}</span> : <span className="chip teal">Live</span>}</td>
              <td className="num"><button className="btn ghost sm" onClick={() => setOpen(open === b.batch ? null : b.batch)}>{open === b.batch ? 'Hide' : 'Show dishes'}</button>
                {can('owner') && !b.undone && <button className="btn sm" onClick={() => undo(b)}>Undo</button>}</td></tr>
            {open === b.batch && b.items.map((i: any) => (
              <tr key={`${b.batch}-${i.itemId}`}><td style={{ paddingLeft: 24 }}>{i.name}</td><td>{money(i.oldCents)} → {money(i.newCents)}</td>
                <td className="num dim" style={{ fontSize: 12.5 }}>{!b.undone && i.changedSince ? `Changed since (now ${i.nowCents === null ? 'removed' : money(i.nowCents)})` : ''}</td></tr>
            ))}
          </Fragment>
        ))}</tbody></table>
      )}
    </section>
  );
}

/* ================= did the price change work? ================= */
const day = (ts: string) => (ts ? new Date(`${ts.replace(' ', 'T')}Z`).toLocaleDateString([], { month: 'short', day: 'numeric' }) : '');
const moved = (v: number | null) => (v === null || v === undefined ? <span className="dim">-</span> : <b style={{ color: v > 0 ? 'var(--ok, #2e9e6a)' : v < 0 ? 'var(--dirty)' : undefined }}>{v > 0 ? '+' : ''}{v}%</b>);
function verdict(c: any) {
  if (!c.daysAfter) return 'Too soon to tell. Check back tomorrow.';
  if (c.salesPct === null) return c.before.units ? '' : 'It was not selling before the change, so there is nothing to compare.';
  const sales = c.salesPct >= 2 ? 'Sales of this dish went up' : c.salesPct <= -2 ? 'Sales of this dish went down' : 'Sales of this dish held steady';
  const units = c.unitsPct === null ? '' : c.unitsPct <= -10 ? ', but you are selling noticeably fewer' : c.unitsPct >= 2 ? ' and you are selling more of it' : '';
  return `${sales}${units}.`;
}

function PriceResults() {
  const toast = useToast();
  const { can } = useCC();
  const [days, setDays] = useState(14);
  const [d, reload] = useLive(['menu', 'orders'], () => api(`/staff/price-desk/results?days=${days}`), [days]);
  if (!d) return null;
  const putBack = async (c: any) => {
    if (!confirm(`Put ${c.name} back to ${money(c.oldCents)}? It changes on the menu, the register and online ordering right away.`)) return;
    if (await run(toast, api(`/staff/price-desk/put-back/${c.id}`, { method: 'POST', body: {} }), `${c.name} is back to ${money(c.oldCents)}`)) reload();
  };
  return (
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-h" style={{ flexWrap: 'wrap', gap: 8 }}><h3>Did it work?</h3><span className="grow" />
        <select className="input" style={{ width: 'auto' }} value={days} onChange={(e) => setDays(Number(e.target.value))}>
          {[7, 14, 21, 30].map((n) => <option key={n} value={n}>{n} days before and after</option>)}
        </select>
      </div>
      <div className="panel-b dim" style={{ fontSize: 13 }}>
        Every price change in the last {d.lookbackDays} days, newest first: how much of that dish you sold, and for how much, in the {d.days} days before the
        change and the {d.days} days after it. Until {d.days} days have passed it compares the days so far, day for day. Busy weeks, holidays and weather
        move sales too, so read these as a hint, not proof. When a change has had its full 14 days, the owner gets a push with the result.
      </div>
      {!d.changes.length ? <div className="panel-b muted">No price changes in the last {d.lookbackDays} days yet.</div> : (
        <div style={{ overflowX: 'auto' }}>
          <table className="list" style={{ minWidth: 680 }}>
            <thead><tr><th>Dish</th><th className="num">Price</th><th className="num">Sold before → after</th><th className="num">Sales before → after</th><th className="num">Sold</th><th className="num">Sales</th></tr></thead>
            <tbody>{d.changes.map((c: any) => (
              <tr key={c.id}>
                <td><b>{c.name}</b><div className="dim" style={{ fontSize: 12 }}>Changed {day(c.at)} · {c.complete ? `${d.days} days after` : <span className="chip amber" style={{ fontSize: 11 }}>Still collecting: {c.daysAfter} of {d.days} days</span>}</div>
                  <div style={{ fontSize: 12.5, marginTop: 2 }}>{verdict(c)}</div>
                  {c.putBackAt ? <div style={{ marginTop: 4 }}><span className="chip">Old price put back {day(c.putBackAt)}</span></div>
                    : c.worse && (c.canPutBack ? (can('owner') ? <div style={{ marginTop: 6 }}><button className="btn sm" onClick={() => putBack(c)}>Put the old price back ({money(c.oldCents)})</button></div>
                      : <div className="dim" style={{ fontSize: 12, marginTop: 4 }}>The owner can put the old price back.</div>)
                      : c.putBackNote && <div className="dim" style={{ fontSize: 12, marginTop: 4 }}>{c.putBackNote}, so the old price can't be put back from here.</div>)}</td>
                <td className="num">{money(c.oldCents)} → <b>{money(c.newCents)}</b>{c.pricePct !== null && <div className="dim" style={{ fontSize: 12 }}>{c.pricePct > 0 ? '+' : ''}{c.pricePct}%</div>}</td>
                <td className="num">{c.before.units} → {c.daysAfter ? c.after.units : '-'}</td>
                <td className="num">{money(c.before.salesCents)} → {c.daysAfter ? money(c.after.salesCents) : '-'}</td>
                <td className="num">{moved(c.unitsPct)}</td>
                <td className="num">{moved(c.salesPct)}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/* ================= Google rating trend ================= */
function RatingTrend() {
  const [d] = useLive(['reviews'], () => api('/staff/reviews-desk/trend'), []);
  if (!d) return null;
  const pts: any[] = d.days;
  const W = 600; const H = 90; const pad = 6;
  const lo = pts.length ? Math.min(...pts.map((p) => p.rating)) : 0; const hi = pts.length ? Math.max(...pts.map((p) => p.rating)) : 5;
  const rlo = Math.max(1, Math.floor((lo - 0.1) * 10) / 10); const rhi = Math.min(5, Math.ceil((hi + 0.1) * 10) / 10);
  const maxCount = Math.max(1, ...pts.map((p) => p.count));
  const x = (dd: string) => { const back = (Date.parse(`${d.today}T12:00:00Z`) - Date.parse(`${dd}T12:00:00Z`)) / 86400000; return pad + ((89 - back) / 89) * (W - 2 * pad); };
  const y = (r: number) => pad + (1 - (r - rlo) / Math.max(0.1, rhi - rlo)) * (H - 2 * pad);
  const ch = d.change30;
  return (
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-h"><h3>Your Google rating over time</h3></div>
      {!pts.length ? <div className="panel-b muted">Nothing saved yet. Each day you open this page, BuzzHub keeps that day's rating and review count, so the picture builds up over time.</div> : (
        <div className="panel-b stack">
          <div className="row wrap" style={{ gap: 18, fontSize: 13.5 }}>
            <span>Now: <b>{d.latest.rating}</b> stars from <b>{d.latest.count}</b> reviews</span>
            {ch ? <span>Since {new Date(`${ch.since}T12:00:00Z`).toLocaleDateString([], { month: 'short', day: 'numeric', timeZone: 'UTC' })}: rating <b>{ch.rating > 0 ? '+' : ''}{ch.rating}</b>, <b>{ch.count > 0 ? '+' : ''}{ch.count}</b> reviews</span>
              : <span className="dim">Come back in a few days to see the change.</span>}
          </div>
          <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', height: 110 }} role="img" aria-label="Rating and review count over the last 90 days">
            {pts.map((p) => <rect key={`c${p.day}`} x={x(p.day) - 2} width={4} y={H - pad - (p.count / maxCount) * (H - 2 * pad) * 0.5} height={(p.count / maxCount) * (H - 2 * pad) * 0.5} fill="currentColor" opacity={0.15}><title>{`${p.day}: ${p.count} reviews`}</title></rect>)}
            {pts.length > 1 && <polyline fill="none" stroke="#e0a400" strokeWidth={2} points={pts.map((p) => `${x(p.day)},${y(p.rating)}`).join(' ')} />}
            {pts.map((p) => <circle key={`r${p.day}`} cx={x(p.day)} cy={y(p.rating)} r={3} fill="#e0a400"><title>{`${p.day}: ${p.rating} stars`}</title></circle>)}
          </svg>
          <span className="dim" style={{ fontSize: 12.5 }}>Last 90 days. The gold line is your star rating ({rlo} to {rhi}); the grey bars are how many reviews you had. A day is saved whenever the reviews are loaded here.</span>
        </div>
      )}
    </section>
  );
}

/* ================= how fast low reviews get a reply ================= */
const monthName = (ym: string) => new Date(`${ym}-15T12:00:00Z`).toLocaleDateString([], { month: 'long', year: 'numeric', timeZone: 'UTC' });
const hoursText = (h: number | null) => (h === null || h === undefined ? '-' : h < 48 ? `${h} h` : `${Math.round(h / 24 * 10) / 10} days`);
function ReplySpeed() {
  const [months, setMonths] = useState(6);
  const [d] = useLive(['reviews'], () => api(`/staff/reviews-desk/reply-speed?months=${months}`), [months]);
  const [open, setOpen] = useState<string | null>(null);
  if (!d) return null;
  return (
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-h" style={{ flexWrap: 'wrap', gap: 8 }}><h3>How fast low reviews get a reply</h3><span className="grow" />
        <select className="input" style={{ width: 'auto' }} value={months} onChange={(e) => setMonths(Number(e.target.value))}>
          {[3, 6, 12].map((n) => <option key={n} value={n}>Last {n} months</option>)}
        </select>
      </div>
      <div className="panel-b dim" style={{ fontSize: 12.5 }}>
        Reviews of {d.stars} stars or fewer, by the month they were posted. The time runs from when the review was posted to when someone pressed "I replied" or
        "Mark replied" here. Replies marked before the review's posted time can't be timed, so they count as answered but are left out of the hours.
      </div>
      {!d.total.low ? <div className="panel-b muted">No low reviews saved in these months. Reviews are saved each time this page loads them from Google.</div> : (
        <div style={{ overflowX: 'auto' }}>
          <table className="list" style={{ minWidth: 520 }}>
            <thead><tr><th>Month</th><th className="num">Low reviews</th><th className="num">Answered</th><th className="num">Typical wait</th><th className="num">Average wait</th><th /></tr></thead>
            <tbody>{d.list.filter((m: any) => m.low).map((m: any) => (
              <Fragment key={m.month}>
                <tr>
                  <td><b>{monthName(m.month)}</b></td>
                  <td className="num">{m.low}</td>
                  <td className="num">{m.replied}{m.waiting ? <div className="dim" style={{ fontSize: 12 }}>{m.waiting} still waiting</div> : null}</td>
                  <td className="num">{hoursText(m.medianHours)}</td>
                  <td className="num">{hoursText(m.avgHours)}</td>
                  <td className="num">{m.slowest.length ? <button className="btn ghost sm" onClick={() => setOpen(open === m.month ? null : m.month)}>{open === m.month ? 'Hide' : 'Slowest'}</button> : null}</td>
                </tr>
                {open === m.month && (
                  <tr><td colSpan={6}><div className="stack" style={{ gap: 4, fontSize: 13 }}>{m.slowest.map((x: any, i: number) => (
                    <div key={i} className="row" style={{ gap: 10 }}><span style={{ color: '#e0a400' }}>{stars(x.stars)}</span><b>{x.name}</b><span className="grow" />
                      {x.replied ? <span>answered after {hoursText(x.hours)}</span> : <span className="chip amber">waiting {hoursText(x.hours)}</span>}</div>
                  ))}</div></td></tr>
                )}
              </Fragment>
            ))}
            <tr><td><b>All {d.months} months</b></td><td className="num"><b>{d.total.low}</b></td><td className="num"><b>{d.total.replied}</b></td>
              <td className="num"><b>{hoursText(d.total.medianHours)}</b></td><td className="num"><b>{hoursText(d.total.avgHours)}</b></td><td /></tr>
            </tbody>
          </table>
        </div>
      )}
      <div className="panel-b dim" style={{ fontSize: 12 }}>"Typical wait" is the middle one: half the replies came faster, half slower.</div>
    </section>
  );
}

/* ================= Google reviews desk ================= */
function ReviewsDesk() {
  const toast = useToast();
  const [refresh, setRefresh] = useState(0);
  const [d] = useLive(['reviews', 'settings'], () => api(`/staff/reviews-desk${refresh ? '?refresh=1' : ''}`), [refresh]);
  const [w] = useLive(['reviews'], () => api('/staff/reviews-desk/waiting'), [refresh]);
  const [draft, setDraft] = useState<any>(null);
  if (!d) return null;
  if (!d.configured) {
    return (
      <section className="panel"><div className="panel-h"><h3>Connect your Google reviews</h3></div><div className="panel-b stack">
        <p style={{ margin: 0 }}>BuzzHub can show your latest Google reviews and help you write replies. It needs two things, added in Settings under "Google reviews":</p>
        <ol style={{ margin: 0, paddingLeft: 20, lineHeight: 1.6 }}>
          <li><b>Your Google place ID</b> {d.placeIdSet ? <span className="chip teal">Added</span> : <span className="chip amber">Missing</span>}. Look up your business on Google's "Place ID Finder" page and copy the ID (it starts with ChIJ).</li>
          <li><b>A Google Places API key</b> {d.keySet ? <span className="chip teal">Added</span> : <span className="chip amber">Missing</span>}. Make one in Google Cloud with the Places API (New) turned on. Only the owner can add it, and it is never shown again after saving.</li>
        </ol>
        <p className="dim" style={{ fontSize: 12.5, margin: 0 }}>Google only shares your 5 most relevant reviews this way, and replies are posted from your Google Business Profile. BuzzHub writes the reply for you to copy.</p>
      </div></section>
    );
  }
  if (d.error) return <section className="panel"><div className="panel-b stack"><b>{d.error}</b><div><button className="btn sm" onClick={() => setRefresh(refresh + 1)}>Try again</button></div></div></section>;
  const getDraft = async (rv: any) => {
    const r = await run(toast, api('/staff/reviews-desk/draft', { method: 'POST', body: { author: rv.author, rating: Math.max(1, rv.rating || 1), text: (rv.text || '').slice(0, 4000) } }));
    if (r) setDraft({ review: rv, reply: rv.reply || r.reply });
  };
  const mark = async (rv: any, reply: string, replied = true) => {
    if (await run(toast, api('/staff/reviews-desk/replied', { method: 'POST', body: { reviewKey: rv.key, reply: reply.slice(0, 4000), replied } }), replied ? 'Marked as answered' : 'Marked as not answered')) setDraft(null);
  };
  const copy = (text: string) => navigator.clipboard?.writeText(text).then(() => toast('Reply copied', 'ok')).catch(() => toast('Could not copy. Select the text and copy it.', 'err'));
  return (
    <>
      <div className="grid-2" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', marginBottom: 16 }}>
        <section className="panel stat"><b>{d.rating ?? '-'}</b><span>Google rating</span></section>
        <section className="panel stat"><b>{d.count}</b><span>reviews on Google</span></section>
        <section className="panel stat"><b>{d.reviews.filter((r: any) => !r.replied).length}</b><span>shown here not answered yet</span></section>
        <section className={`panel stat${w?.count ? ' warn' : ''}`}><b>{w ? w.count : '-'}</b><span>low reviews waiting for a reply</span></section>
      </div>
      {w?.count > 0 && (
        <section className="panel" style={{ marginBottom: 16 }}>
          <div className="panel-h"><h3>Low reviews waiting for a reply</h3></div>
          <div className="panel-b dim" style={{ fontSize: 12.5 }}>Reviews of {w.stars} stars or fewer that nobody has marked as answered. Managers get one reminder about each after {w.afterDays} days.</div>
          <table className="list"><tbody>{w.reviews.map((rv: any) => (
            <tr key={rv.key}><td><b>{rv.author}</b> <span style={{ color: '#e0a400' }}>{stars(rv.rating)}</span>
              <div className="dim" style={{ fontSize: 12 }}>{rv.days === 0 ? 'Today' : `${rv.days} ${rv.days === 1 ? 'day' : 'days'} ago`}{rv.alertedAt ? ' · alert sent' : ''}{rv.remindedAt ? ' · reminder sent' : ''}</div>
              {rv.text && <div style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>{rv.text}</div>}</td>
              <td className="num" style={{ whiteSpace: 'nowrap' }}><button className="btn sm" onClick={() => getDraft(rv)}>Write a reply</button>
                <div style={{ marginTop: 6 }}><button className="btn ghost sm" onClick={() => mark(rv, '')}>Mark replied</button></div></td></tr>
          ))}</tbody></table>
        </section>
      )}
      <RatingTrend />
      <ReplySpeed />
      <section className="panel"><div className="panel-h"><h3>Latest reviews</h3><span className="grow" /><button className="btn ghost sm" onClick={() => setRefresh(refresh + 1)}>Refresh</button></div>
        {!d.reviews.length ? <div className="panel-b muted">Google did not send any reviews yet.</div> : (
          <table className="list"><tbody>{d.reviews.map((rv: any) => (
            <tr key={rv.key}><td><b>{rv.author}</b> <span style={{ color: '#e0a400' }}>{stars(rv.rating)}</span><div className="dim" style={{ fontSize: 12 }}>{rv.ago}</div>
              {rv.text && <div style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>{rv.text}</div>}
              {rv.replied && <div className="dim" style={{ fontSize: 12, marginTop: 4 }}>Answered {when(rv.repliedAt)}{rv.repliedBy ? ` by ${rv.repliedBy}` : ''}</div>}</td>
              <td className="num" style={{ whiteSpace: 'nowrap' }}>{rv.replied ? <span className="chip teal">Answered</span> : <span className="chip amber">Needs a reply</span>}
                <div style={{ marginTop: 6 }}><button className="btn sm" onClick={() => getDraft(rv)}>{rv.replied ? 'See reply' : 'Write a reply'}</button></div>
                {!rv.replied && <div style={{ marginTop: 6 }}><button className="btn ghost sm" onClick={() => mark(rv, '')}>Mark replied</button></div>}</td></tr>
          ))}</tbody></table>
        )}
        <div className="panel-b dim" style={{ fontSize: 12.5 }}>Updated {new Date(d.fetchedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}. Google refreshes these about every 30 minutes.</div>
      </section>
      {draft && (
        <Modal title={`Reply to ${draft.review.author}`} onClose={() => setDraft(null)} width={560}>
          <div className="stack">
            {draft.review.text && <div className="dim" style={{ fontSize: 13, whiteSpace: 'pre-wrap' }}>"{draft.review.text}"</div>}
            <textarea className="input" rows={8} maxLength={4000} value={draft.reply} onChange={(e) => setDraft({ ...draft, reply: e.target.value })} />
            <span className="dim" style={{ fontSize: 12.5 }}>Make it personal: mention something from their review. Then copy it, open Google and paste it as your reply.</span>
            <div className="row wrap">
              <button className="btn" onClick={() => copy(draft.reply)}>Copy reply</button>
              <a className="btn" href="https://business.google.com/reviews" target="_blank" rel="noreferrer">Reply on Google</a>
              <span className="grow" />
              {draft.review.replied && <button className="btn ghost" onClick={() => mark(draft.review, '', false)}>Not answered</button>}
              <button className="btn primary" onClick={() => mark(draft.review, draft.reply)}>I replied</button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}

/* ================= settings panel ================= */
export function GoogleReviewsPanel({ f, setF }: { f: any; setF: any }) {
  const toast = useToast();
  const { can } = useCC();
  const [setup, setSetup] = useState<any>(null);
  const [key, setKey] = useState('');
  useEffect(() => { api('/staff/reviews-desk/setup').then(setSetup).catch(() => {}); }, []);
  const saveKey = async (k: string) => {
    const r = await run(toast, api('/staff/reviews-desk/key', { method: 'PUT', body: { key: k } }), k ? 'Key saved' : 'Key removed');
    if (r) { setSetup({ ...setup, keySet: r.keySet }); setKey(''); }
  };
  return (
    <section className="panel"><div className="panel-h"><h3>Google reviews</h3></div><div className="panel-b stack">
      <F label="Google place ID (starts with ChIJ)"><input className="input" value={f.google_place_id || ''} maxLength={300} onChange={(e) => setF({ ...f, google_place_id: e.target.value.trim() })} placeholder="ChIJ…" /></F>
      {can('owner') ? (
        <div className="row">
          <F label={setup?.keySet ? 'Places API key (saved, type a new one to replace it)' : 'Places API key'}><input className="input" type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} placeholder={setup?.keySet ? '••••••••' : 'AIza…'} /></F>
          <button className="btn" type="button" disabled={!key.trim()} onClick={() => saveKey(key.trim())}>Save key</button>
          {setup?.keySet && <button className="btn ghost" type="button" onClick={() => saveKey('')}>Remove</button>}
        </div>
      ) : <span className="dim" style={{ fontSize: 12.5 }}>Places API key: {setup?.keySet ? 'added by the owner' : 'not added yet (the owner adds it)'}.</span>}
      <span className="dim" style={{ fontSize: 12.5 }}>Used on Prices and reviews to show your latest Google reviews. The key is kept private and never shown again. Save the place ID with the Save button below.</span>
      <label className="row" style={{ gap: 8, fontSize: 14 }}><input type="checkbox" checked={f.review_alert_instant !== '0'} onChange={(e) => setF({ ...f, review_alert_instant: e.target.checked ? '1' : '0' })} />
        Tell managers and owners right away about a new 1 or 2 star review</label>
      <span className="dim" style={{ fontSize: 12.5 }}>One push per review, as soon as we see it on Google. If nobody marks it replied, a second reminder still comes after 2 days.</span>
    </div></section>
  );
}
