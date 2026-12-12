// Round 36 (menuplus): spend per guest, delivery app prices with margin after the app's fee, prix fixe and tasting
// menus rung in at the register and fired by course, and theme nights with their sales lift.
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
const nice = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const short = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const dollars = (s: string) => Math.round(Number(String(s).replace(/[^\d.]/g, '')) * 100) || 0;
const pct = (n: number | null) => (n === null || n === undefined ? '-' : `${n > 0 ? '+' : ''}${n}%`);
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const hm = (t: string) => { const [h, m] = t.split(':').map(Number); return new Date(2000, 0, 1, h, m).toLocaleTimeString([], { hour: 'numeric', minute: m ? '2-digit' : undefined }); };
const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/* ================= spend per guest ================= */
const Bars = ({ rows, label }: { rows: any[]; label: (r: any) => any }) => {
  const max = Math.max(1, ...rows.map((r) => r.perGuestCents));
  return (
    <div className="stack" style={{ gap: 8 }}>{rows.map((r) => (
      <div key={r.label} className="row" style={{ gap: 10 }}><span style={{ width: 120 }}>{label(r)}</span>
        <div className="grow" style={{ height: 10, borderRadius: 5, background: 'var(--line, #eee)', overflow: 'hidden' }}><div style={{ width: `${(r.perGuestCents * 100) / max}%`, height: '100%', background: '#2e86c1' }} /></div>
        <b style={{ width: 70, textAlign: 'right' }}>{money(r.perGuestCents)}</b><span className="dim" style={{ width: 70, textAlign: 'right', fontSize: 12 }}>{r.guests} guests</span></div>
    ))}</div>
  );
};
export function SpendPerGuest() {
  const [days, setDays] = useState(28);
  const [d] = useLive(['orders'], () => { const t = todayStr(); const f = new Date(Date.parse(`${t}T12:00:00Z`) - (days - 1) * 86400000).toISOString().slice(0, 10); return api(`/staff/spend-per-guest?from=${f}&to=${t}`); }, [days]);
  if (!d) return null;
  const o = d.overall;
  return (
    <>
      <PageHead title="Spend per guest" sub="Average check per guest for seated parties, using the party size on the waitlist or table. Orders with no party (takeout, the bar) are left out and counted below.">
        <select className="input" style={{ width: 'auto' }} value={days} onChange={(e) => setDays(Number(e.target.value))}>{[7, 28, 91, 182].map((n) => <option key={n} value={n}>Last {n} days</option>)}</select>
      </PageHead>
      <Stats items={[[money(o.perGuestCents), 'per guest'], [money(o.perPartyCents), 'per party'], [o.guests, 'guests'], [pct(d.trendPct), 'first week to last']]} />
      {!o.parties ? <Empty title="No seated parties yet">Seat parties from the waitlist or the floor plan and their orders show up here.</Empty> : (
        <>
          <div className="grid-2">
            <section className="panel"><div className="panel-h"><h3>By time of day</h3></div><div className="panel-b"><Bars rows={d.byDaypart} label={(r) => cap(r.label)} /></div></section>
            <section className="panel"><div className="panel-h"><h3>By weekday</h3></div><div className="panel-b"><Bars rows={d.byWeekday} label={(r) => r.label} /></div></section>
          </div>
          <div className="grid-2" style={{ marginTop: 16 }}>
            <section className="panel"><div className="panel-h"><h3>By server</h3></div>
              <table className="list"><thead><tr><th>Server</th><th className="num">Parties</th><th className="num">Guests</th><th className="num">Per guest</th><th className="num">vs average</th></tr></thead>
                <tbody>{d.byServer.map((s: any) => <tr key={s.label}><td><b>{s.label}</b></td><td className="num">{s.parties}</td><td className="num">{s.guests}</td><td className="num">{money(s.perGuestCents)}</td>
                  <td className="num"><span className={`chip ${s.vsAvgPct >= 0 ? 'teal' : 'rose'}`}>{pct(s.vsAvgPct)}</span></td></tr>)}</tbody></table></section>
            <section className="panel"><div className="panel-h"><h3>Week by week</h3></div><div className="panel-b"><Bars rows={d.byWeek} label={(r) => `Week of ${short(r.label)}`} /></div></section>
          </div>
        </>
      )}
      {d.unmatched.orders > 0 && <p className="dim" style={{ fontSize: 12.5, marginTop: 10 }}>{d.unmatched.orders} orders ({money(d.unmatched.salesCents)}) had no seated party and aren't counted.</p>}
    </>
  );
}

/* ================= delivery app prices ================= */
export function AppPrices() {
  const toast = useToast();
  const [apps] = useLive(['apppay'], () => api('/staff/delivery-apps'));
  const [appId, setAppId] = useState<number | null>(null);
  const id = appId ?? apps?.[0]?.id ?? null;
  const [d, setD] = useState<any>(null);
  const [mk, setMk] = useState<any>(null);
  const [edit, setEdit] = useState<any>(null);
  const load = () => (id ? api(`/staff/delivery-apps/${id}/prices`).then((x) => { setD(x); setMk({ markupPct: String(x.markupPct), roundTo: x.roundTo }); }).catch(() => {}) : null);
  useEffect(() => { setD(null); load(); }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!apps) return null;
  if (!apps.length) return <><PageHead title="Delivery app prices" /><Empty title="No delivery apps yet">Add the apps you sell on under Delivery app payouts, with their commission, then set your prices here.</Empty></>;
  return (
    <>
      <PageHead title="Delivery app prices" sub="Set a markup for each app to cover its commission, override single items, and see what you keep on each dish after the app's cut and the food cost.">
        <div className="row" style={{ gap: 8 }}>
          <select className="input" value={id ?? ''} onChange={(e) => setAppId(Number(e.target.value))}>{apps.map((a: any) => <option key={a.id} value={a.id}>{a.name}</option>)}</select>
          {d && <a className="btn" style={{ whiteSpace: 'nowrap' }} href={`/api/staff/delivery-apps/${id}/prices?format=csv`}>Download price list</a>}
        </div>
      </PageHead>
      {d && mk && (
        <>
          <section className="panel" style={{ marginBottom: 16 }}><div className="panel-b row" style={{ gap: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}>
            <F label={`Markup on ${d.app.name}`} grow={false}><input className="input" inputMode="decimal" style={{ width: 90 }} value={mk.markupPct} onChange={(e) => setMk({ ...mk, markupPct: e.target.value })} /></F>
            <F label="Round up to" grow={false}><select className="input" value={mk.roundTo} onChange={(e) => setMk({ ...mk, roundTo: Number(e.target.value) })}>{[[0, 'the cent'], [5, '5¢'], [10, '10¢'], [25, '25¢'], [50, '50¢'], [100, 'the dollar']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></F>
            <button className="btn primary" onClick={() => run(toast, api(`/staff/delivery-apps/${id}/markup`, { method: 'PUT', body: { markupPct: Number(mk.markupPct) || 0, roundTo: mk.roundTo } }), 'Markup saved').then((r) => r && load())}>Apply</button>
            <span className="dim grow" style={{ fontSize: 12.5 }}>{d.app.name} takes {d.app.commissionPct}%. A markup of about {Math.round((d.app.commissionPct * 100) / Math.max(1, 100 - d.app.commissionPct))}% keeps you whole. {d.summary.belowInHouse} of {d.summary.items} dishes earn less than in the room.</span>
          </div></section>
          <section className="panel"><table className="list"><thead><tr><th>Dish</th><th className="num">In the room</th><th className="num">On the app</th><th className="num">App's cut</th><th className="num">You keep</th><th className="num">Food cost</th><th className="num">Margin</th><th /></tr></thead>
            <tbody>{d.items.map((i: any) => (
              <tr key={i.itemId}><td><b>{i.name}</b> <span className="dim" style={{ fontSize: 12 }}>{i.category}</span></td><td className="num">{money(i.inHouseCents)}</td>
                <td className="num"><b>{money(i.appCents)}</b>{i.custom && <span className="chip violet" style={{ marginLeft: 6 }}>set</span>}</td><td className="num">{money(i.feeCents)}</td>
                <td className="num">{money(i.netCents)} {i.vsInHouseCents < 0 && <span className="chip rose" title="Less than you take in the room">{money(i.vsInHouseCents)}</span>}</td>
                <td className="num">{i.costCents === null ? <span className="dim">no recipe</span> : money(i.costCents)}</td><td className="num">{i.marginPct === null ? '-' : `${i.marginPct}%`}</td>
                <td className="num"><button className="btn sm ghost" onClick={() => setEdit({ ...i, amount: (i.appCents / 100).toFixed(2) })}>Set price</button></td></tr>
            ))}</tbody></table></section>
        </>
      )}
      {edit && (
        <Modal title={`${edit.name} on ${d.app.name}`} onClose={() => setEdit(null)} width={380}>
          <div className="stack"><F label="App price"><input className="input" inputMode="decimal" value={edit.amount} onChange={(e) => setEdit({ ...edit, amount: e.target.value })} /></F>
            <div className="row" style={{ gap: 8 }}>
              <button className="btn primary grow" onClick={() => run(toast, api(`/staff/delivery-apps/${id}/prices/${edit.itemId}`, { method: 'PUT', body: { priceCents: dollars(edit.amount) } }), 'Saved').then((r) => { if (r) { setEdit(null); load(); } })}>Save</button>
              {edit.custom && <button className="btn" onClick={() => run(toast, api(`/staff/delivery-apps/${id}/prices/${edit.itemId}`, { method: 'PUT', body: { priceCents: null } }), 'Back to the markup').then((r) => { if (r) { setEdit(null); load(); } })}>Use the markup</button>}
            </div></div>
        </Modal>
      )}
    </>
  );
}

/* ================= prix fixe and tasting menus ================= */
export function PrixFixe() {
  const toast = useToast();
  const { can } = useCC();
  const mgr = can('manager');
  const [d, reload] = useLive(['menu'], () => api('/staff/prix-fixe'));
  const [edit, setEdit] = useState<any>(null);
  const [ring, setRing] = useState<any>(null);
  if (!d) return null;
  return (
    <>
      <PageHead title="Set menus" sub="Prix fixe and tasting menus: one price per guest, a choice for each course. Ring them in here and each course waits for the kitchen to fire it.">
        {mgr && <button className="btn primary" onClick={() => setEdit({ name: '', description: '', price: '', active: true, courses: [{ name: 'Starter', fire: 1, itemIds: [] }, { name: 'Main', fire: 2, itemIds: [] }, { name: 'Dessert', fire: 3, itemIds: [] }] })}>New set menu</button>}
      </PageHead>
      {!d.length ? <Empty title="No set menus">{mgr ? 'Build one for a holiday, a wine dinner or a chef\'s tasting.' : 'A manager hasn\'t set one up yet.'}</Empty> : (
        <div className="grid-2">{d.map((p: any) => (
          <section key={p.id} className={`panel${p.active ? '' : ' dim'}`}><div className="panel-h"><h3 className="grow">{p.name}{!p.active && ' (off)'}</h3><b>{money(p.priceCents)}</b><span className="dim" style={{ fontSize: 12, marginLeft: 4 }}>per guest</span></div>
            <div className="panel-b stack" style={{ gap: 8 }}>
              {p.description && <span className="dim">{p.description}</span>}
              {p.courses.map((c: any, i: number) => <div key={i}><b>{c.name}</b> <span className="chip blue">fires {c.fire === 1 ? 'right away' : `as course ${c.fire}`}</span><div className="dim" style={{ fontSize: 13 }}>{c.items.map((it: any) => it.name + (it.available ? '' : ' (off the menu)')).join(' · ')}</div></div>)}
              {mgr && <span className="dim" style={{ fontSize: 12.5 }}>Last 30 days: {p.last30.guests} guests, {money(p.last30.salesCents)}</span>}
              <div className="row" style={{ gap: 6 }}>
                {p.active && <button className="btn primary" onClick={() => setRing({ menu: p, tableId: '', customerName: '', guests: [{ picks: p.courses.map((c: any) => (c.itemIds.length === 1 ? c.itemIds[0] : 0)), note: '' }] })}>Ring in</button>}
                {mgr && <button className="btn" onClick={() => setEdit({ ...p, price: (p.priceCents / 100).toFixed(2), courses: p.courses.map((c: any) => ({ name: c.name, fire: c.fire, itemIds: c.itemIds })) })}>Edit</button>}
                {mgr && p.active && <button className="btn ghost" onClick={() => run(toast, api(`/staff/prix-fixe/${p.id}`, { method: 'DELETE' }), 'Turned off').then(reload)}>Turn off</button>}
              </div>
            </div></section>
        ))}</div>
      )}
      {edit && <SetMenuForm m={edit} toast={toast} onClose={() => { setEdit(null); reload(); }} />}
      {ring && <RingIn r={ring} setR={setRing} toast={toast} onDone={() => { setRing(null); reload(); }} />}
    </>
  );
}
function SetMenuForm({ m, toast, onClose }: { m: any; toast: any; onClose: () => void }) {
  const [f, setF] = useState<any>(m);
  const [menu, setMenu] = useState<any[]>([]);
  useEffect(() => { api('/staff/menu/full').then((x) => setMenu(x.filter((i: any) => i.active))).catch(() => {}); }, []);
  const setC = (i: number, c: any) => setF({ ...f, courses: f.courses.map((x: any, k: number) => (k === i ? c : x)) });
  const cats = [...new Set(menu.map((i) => i.category))];
  const save = () => run(toast, api(m.id ? `/staff/prix-fixe/${m.id}` : '/staff/prix-fixe', { method: m.id ? 'PUT' : 'POST', body: { name: f.name, description: f.description, priceCents: dollars(f.price), active: f.active, courses: f.courses } }), 'Saved').then((r) => r && onClose());
  return (
    <Modal title={m.id ? `Edit ${m.name}` : 'New set menu'} onClose={onClose} width={620}>
      <div className="stack">
        <div className="row" style={{ gap: 10 }}><F label="Name"><input className="input" maxLength={60} value={f.name} placeholder="Winter tasting" onChange={(e) => setF({ ...f, name: e.target.value })} /></F>
          <F label="Price per guest" grow={false}><input className="input" inputMode="decimal" style={{ width: 110 }} value={f.price} onChange={(e) => setF({ ...f, price: e.target.value })} /></F></div>
        <F label="Description (optional)"><input className="input" maxLength={300} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></F>
        {f.courses.map((c: any, i: number) => (
          <section key={i} className="panel" style={{ padding: 10 }}>
            <div className="row" style={{ gap: 8 }}><input className="input grow" maxLength={40} value={c.name} onChange={(e) => setC(i, { ...c, name: e.target.value })} />
              <select className="input" value={c.fire} onChange={(e) => setC(i, { ...c, fire: Number(e.target.value) })}><option value={1}>Fire right away</option><option value={2}>Hold as course 2</option><option value={3}>Hold as course 3</option></select>
              {f.courses.length > 2 && <button className="btn sm ghost" onClick={() => setF({ ...f, courses: f.courses.filter((_: any, k: number) => k !== i) })}>Remove</button>}</div>
            <select className="input" style={{ marginTop: 8 }} value="" onChange={(e) => { const id = Number(e.target.value); if (id && !c.itemIds.includes(id)) setC(i, { ...c, itemIds: [...c.itemIds, id] }); }}>
              <option value="">Add a dish...</option>{cats.map((cat) => <optgroup key={cat} label={cat}>{menu.filter((it) => it.category === cat).map((it) => <option key={it.id} value={it.id}>{it.name}</option>)}</optgroup>)}
            </select>
            <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginTop: 6 }}>{c.itemIds.map((id: number) => <button key={id} className="chip teal" style={{ border: 0, cursor: 'pointer' }} onClick={() => setC(i, { ...c, itemIds: c.itemIds.filter((x: number) => x !== id) })}>{menu.find((it) => it.id === id)?.name || `#${id}`} ×</button>)}</div>
          </section>
        ))}
        {f.courses.length < 8 && <button className="btn ghost" onClick={() => setF({ ...f, courses: [...f.courses, { name: `Course ${f.courses.length + 1}`, fire: 3, itemIds: [] }] })}>Add a course</button>}
        <span className="dim" style={{ fontSize: 12.5 }}>The kitchen has three firing steps. Courses after the third fire with course 3.</span>
        {m.id && <label className="row" style={{ gap: 8 }}><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> On sale</label>}
        <button className="btn primary lg block" disabled={!f.name.trim() || !dollars(f.price) || f.courses.some((c: any) => !c.itemIds.length)} onClick={save}>Save</button>
      </div>
    </Modal>
  );
}
function RingIn({ r, setR, toast, onDone }: { r: any; setR: (x: any) => void; toast: any; onDone: () => void }) {
  const [tables, setTables] = useState<any[]>([]);
  useEffect(() => { api('/staff/tables').then(setTables).catch(() => {}); }, []);
  const p = r.menu;
  const setG = (gi: number, g: any) => setR({ ...r, guests: r.guests.map((x: any, k: number) => (k === gi ? g : x)) });
  const ready = r.guests.every((g: any) => g.picks.every((x: number) => x));
  const send = () => run(toast, api(`/staff/prix-fixe/${p.id}/order`, { method: 'POST', body: { tableId: r.tableId ? Number(r.tableId) : null, customerName: r.customerName, guests: r.guests } }))
    .then((x) => { if (x) { toast(`Order #${x.number} sent: ${money(x.totalCents)}`, 'ok'); onDone(); } });
  return (
    <Modal title={`Ring in ${p.name}`} onClose={() => setR(null)} width={640}>
      <div className="stack">
        <div className="row" style={{ gap: 10 }}>
          <F label="Table"><select className="input" value={r.tableId} onChange={(e) => setR({ ...r, tableId: e.target.value })}><option value="">No table</option>{tables.map((t: any) => <option key={t.id} value={t.id}>{t.label}</option>)}</select></F>
          <F label="Name (optional)"><input className="input" maxLength={40} value={r.customerName} onChange={(e) => setR({ ...r, customerName: e.target.value })} /></F>
        </div>
        {r.guests.map((g: any, gi: number) => (
          <section key={gi} className="panel" style={{ padding: 10 }}>
            <div className="row"><b className="grow">Guest {gi + 1}</b>{r.guests.length > 1 && <button className="btn sm ghost" onClick={() => setR({ ...r, guests: r.guests.filter((_: any, k: number) => k !== gi) })}>Remove</button>}</div>
            {p.courses.map((c: any, ci: number) => (
              <div key={ci} className="row" style={{ gap: 6, flexWrap: 'wrap', marginTop: 6 }}><span className="dim" style={{ width: 90 }}>{c.name}</span>
                {c.items.map((it: any) => <button key={it.id} disabled={!it.available} className={`btn sm${g.picks[ci] === it.id ? ' primary' : ''}`} onClick={() => setG(gi, { ...g, picks: g.picks.map((x: number, k: number) => (k === ci ? it.id : x)) })}>{it.name}</button>)}</div>
            ))}
            <input className="input" style={{ marginTop: 8 }} maxLength={80} placeholder="Note for the kitchen (allergy, temperature)" value={g.note} onChange={(e) => setG(gi, { ...g, note: e.target.value })} />
          </section>
        ))}
        {r.guests.length < 20 && <button className="btn ghost" onClick={() => setR({ ...r, guests: [...r.guests, { picks: p.courses.map((c: any) => (c.itemIds.length === 1 ? c.itemIds[0] : 0)), note: '' }] })}>Add a guest</button>}
        <button className="btn primary lg block" disabled={!ready} onClick={send}>Send {r.guests.length} × {money(p.priceCents)} = {money(r.guests.length * p.priceCents)} plus tax</button>
      </div>
    </Modal>
  );
}

/* ================= theme nights ================= */
export function ThemeNights() {
  const toast = useToast();
  const { can } = useCC();
  const mgr = can('manager');
  const [d, reload] = useLive(['menu'], () => api('/staff/theme-nights'));
  const [add, setAdd] = useState<any>(null);
  const [lift, setLift] = useState<any>(null);
  if (!d) return null;
  return (
    <>
      <PageHead title="Theme nights" sub="Trivia, taco night, live music: the nights that repeat every week. Everyone sees what's coming up, and managers see whether each one brings in more than a normal night.">
        {mgr && <button className="btn primary" onClick={() => setAdd({ name: '', dow: 2, start: '17:00', end: '21:00', startsOn: todayStr(), endsOn: '', note: '' })}>New theme night</button>}
      </PageHead>
      {!d.nights.length ? <Empty title="No theme nights">{mgr ? 'Add one to put it on the calendar and track its sales lift.' : 'Nothing is planned yet.'}</Empty> : (
        <div className="grid-2">
          <section className="panel"><div className="panel-h"><h3>Every week</h3></div>
            <table className="list"><tbody>{d.nights.map((t: any) => (
              <tr key={t.id}><td><b>{t.name}</b>{t.note && <div className="dim" style={{ fontSize: 12 }}>{t.note}</div>}</td><td>{t.weekday}s, {hm(t.start)} to {hm(t.end)}{t.endsOn && <div className="dim" style={{ fontSize: 12 }}>until {short(t.endsOn)}</div>}</td>
                <td className="num">{mgr && <div className="row" style={{ gap: 6, justifyContent: 'flex-end' }}><button className="btn sm" onClick={() => api(`/staff/theme-nights/${t.id}/lift`).then(setLift).catch((e) => toast(e.message, 'err'))}>Sales lift</button>
                  <button className="btn sm ghost" onClick={() => run(toast, api(`/staff/theme-nights/${t.id}`, { method: 'DELETE' }), 'Ended').then(reload)}>End</button></div>}</td></tr>
            ))}</tbody></table></section>
          <section className="panel"><div className="panel-h"><h3>Next four weeks</h3></div><div className="panel-b stack" style={{ gap: 6 }}>
            {!d.calendar.length && <span className="muted">Nothing in the next four weeks.</span>}
            {d.calendar.map((c: any) => <div key={c.day} className="row" style={{ gap: 10 }}><b style={{ width: 110 }}>{nice(c.day)}</b><span className="grow">{c.nights.map((n: any) => `${n.name} (${hm(n.start)})`).join(', ')}</span></div>)}
          </div></section>
        </div>
      )}
      {add && (
        <Modal title="New theme night" onClose={() => setAdd(null)} width={460}>
          <div className="stack">
            <F label="Name"><input className="input" maxLength={60} value={add.name} placeholder="Trivia night" onChange={(e) => setAdd({ ...add, name: e.target.value })} /></F>
            <div className="row" style={{ gap: 10 }}><F label="Every"><select className="input" value={add.dow} onChange={(e) => setAdd({ ...add, dow: Number(e.target.value) })}>{DOW.map((n, i) => <option key={n} value={i}>{n}</option>)}</select></F>
              <F label="From" grow={false}><input className="input" type="time" value={add.start} onChange={(e) => setAdd({ ...add, start: e.target.value })} /></F>
              <F label="To" grow={false}><input className="input" type="time" value={add.end} onChange={(e) => setAdd({ ...add, end: e.target.value })} /></F></div>
            <div className="row" style={{ gap: 10 }}><F label="Starting"><input className="input" type="date" value={add.startsOn} onChange={(e) => setAdd({ ...add, startsOn: e.target.value })} /></F>
              <F label="Ending (optional)"><input className="input" type="date" value={add.endsOn} min={add.startsOn} onChange={(e) => setAdd({ ...add, endsOn: e.target.value })} /></F></div>
            <F label="Note (optional)"><input className="input" maxLength={200} value={add.note} placeholder="$3 tacos, $5 margaritas" onChange={(e) => setAdd({ ...add, note: e.target.value })} /></F>
            <button className="btn primary lg block" disabled={!add.name.trim() || !add.startsOn} onClick={() => run(toast, api('/staff/theme-nights', { method: 'POST', body: { ...add, endsOn: add.endsOn || null } }), 'Added').then((r) => { if (r) { setAdd(null); reload(); } })}>Save</button>
          </div>
        </Modal>
      )}
      {lift && (
        <Modal title={`${lift.night.name}: sales lift`} onClose={() => setLift(null)} width={560}>
          <div className="stack">
            <Stats items={[[money(lift.avgCents), 'average theme night'], [lift.baselineNights ? money(lift.baselineAvgCents) : '-', `normal ${lift.night.weekday}`], [pct(lift.liftPct), 'lift']]} />
            <span className="dim" style={{ fontSize: 12.5 }}>Sales between {hm(lift.night.start)} and {hm(lift.night.end)}{lift.baselineNights ? `, compared with the same hours on the ${lift.baselineNights} ${lift.night.weekday}${lift.baselineNights === 1 ? '' : 's'} with sales in the 8 weeks before it started.` : `. There were no sales in those hours on ${lift.night.weekday}s in the 8 weeks before it started, so there is nothing to compare with yet.`}</span>
            {!lift.nights.length ? <span className="muted">No theme nights have happened yet.</span> : (
              <table className="list"><thead><tr><th>Night</th><th className="num">Orders</th><th className="num">Sales</th></tr></thead>
                <tbody>{lift.nights.slice().reverse().map((n: any) => <tr key={n.day}><td>{nice(n.day)}</td><td className="num">{n.orders}</td><td className="num">{money(n.salesCents)}</td></tr>)}</tbody></table>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}
