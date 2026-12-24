// Round 27: pre-shift lineup, floor sections, supplier price comparison, driver mileage,
// recipe cards with step photos and scaling, and menu engineering on its own page with a price what-if.
import { useEffect, useState } from 'react';
import { api, imageToPng, money } from '../lib';
import { Icon, Modal, useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';
import { MenuEngineering } from './House';

const today = () => new Date().toLocaleDateString('en-CA');
const nice = (d: string) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }) : '');
const when = (sql: string) => (sql ? new Date(`${String(sql).replace(' ', 'T')}Z`).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
const clock = (t: string) => { if (!t) return ''; const [h, m] = t.split(':').map(Number); return new Date(2000, 0, 1, h, m).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); };
const cents = (n: number) => money(Math.round(n));
const run = (toast: any, p: Promise<any>, ok?: string) => p.then((r) => { if (ok) toast(ok, 'ok'); return r; }).catch((e) => { toast(e.message, 'err'); });
const Empty = ({ title, children }: { title: string; children?: any }) => <div className="panel empty"><b>{title}</b><span>{children}</span></div>;
const loc = () => localStorage.getItem('bh_loc') || '';

/* ================= Pre-shift lineup ================= */
export function Lineup() {
  const { can } = useCC();
  const toast = useToast();
  const mgr = can('manager');
  const [day, setDay] = useState(today());
  const [d, reload] = useLive(['lineup', 'menu', 'bookings'], () => api(`/staff/huddle/lineup?day=${day}`), [day]);
  const [f, setF] = useState<any>(null);
  useEffect(() => { if (d) setF({ note: d.note, specials: d.specials, focus: d.focus }); }, [d?.day, d?.updatedAt]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!d || !f) return null;
  const save = () => run(toast, api('/staff/huddle/lineup', { method: 'PUT', body: { day, ...f } }), 'Lineup saved. Everyone sees it when they clock in.').then(reload);
  const read = () => run(toast, api('/staff/huddle/lineup/read', { method: 'POST' }), 'Marked as read').then(reload);
  return (
    <>
      <PageHead title="Pre-shift lineup" sub="What the team needs to know before doors open. It shows on the time card when people clock in.">
        <input className="input" type="date" style={{ width: 160 }} value={day} onChange={(e) => setDay(e.target.value || today())} aria-label="Day" />
      </PageHead>
      <div className="grid-2">
        <section className="panel"><div className="panel-h"><h3 className="grow">{nice(day)}</h3>{d.updatedBy && <span className="dim" style={{ fontSize: 12.5 }}>Last changed by {d.updatedBy}, {when(d.updatedAt)}</span>}</div>
          <div className="panel-b stack">
            {mgr ? (
              <>
                <label className="field"><span>Notes for the team</span><textarea className="input" rows={3} maxLength={600} value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} placeholder="Big catering pickup at 6, patio opens at 5..." /></label>
                <label className="field"><span>Specials</span><textarea className="input" rows={3} maxLength={600} value={f.specials} onChange={(e) => setF({ ...f, specials: e.target.value })} placeholder="Halibut with lemon butter, $28. Push the rosé." /></label>
                <label className="field"><span>Today's focus</span><input className="input" maxLength={200} value={f.focus} onChange={(e) => setF({ ...f, focus: e.target.value })} placeholder="Offer dessert at every table" /></label>
                <div className="row"><button className="btn primary" onClick={save}>Save lineup</button><span className="dim" style={{ fontSize: 12.5 }}>Saving again asks everyone to read it again.</span></div>
              </>
            ) : (
              <>
                {d.note && <p>{d.note}</p>}
                {d.specials && <p><b>Specials:</b> {d.specials}</p>}
                {d.focus && <p><b>Focus:</b> {d.focus}</p>}
                {!d.note && !d.specials && !d.focus && <p className="muted">No lineup written for this day yet.</p>}
                {day === today() && (d.note || d.specials || d.focus) && <button className="btn" onClick={read}><Icon name="check" size={16} />I've read it</button>}
              </>
            )}
          </div>
        </section>
        <div className="stack">
          <section className="panel"><div className="panel-h"><h3>Filled in for you</h3></div><div className="panel-b stack tight" style={{ gap: 8 }}>
            <p><b>86'd:</b> {d.eightySixed.length ? d.eightySixed.join(', ') : <span className="muted">nothing</span>}</p>
            <p><b>Running low:</b> {d.low.length ? d.low.map((l: any) => `${l.name} (${l.left} left)`).join(', ') : <span className="muted">nothing</span>}</p>
            <p><b>Bookings:</b> {d.bookings} for {d.bookingCovers} guests</p>
            {d.equipmentDown?.length > 0 && <p><b>Out of service:</b> {d.equipmentDown.join(', ')}</p>}
            {d.mod && <p><b>Manager on duty:</b> {[d.mod.open && `${d.mod.open} (open)`, d.mod.close && `${d.mod.close} (close)`].filter(Boolean).join(', ')}</p>}
            {d.events?.length > 0 && <p><b>Events:</b> {d.events.map((e: any) => `${e.title}${e.start ? ` at ${e.start}` : ''}${e.guests ? `, ${e.guests} guests` : ''}`).join('; ')}</p>}
            {d.celebrations?.length > 0 && <p><b>Celebrate:</b> {d.celebrations.map((c: any) => (c.kind === 'birthday' ? `${c.name.split(' ')[0]}'s birthday` : `${c.name.split(' ')[0]}, ${c.years} year${c.years === 1 ? '' : 's'} here`)).join(', ')}</p>}
            {d.bigParties.length > 0 && <p><b>Big parties:</b> {d.bigParties.map((b: any) => `${b.size} at ${clock(b.time)}`).join(', ')}</p>}
          </div></section>
          {mgr && d.readBy && (
            <section className="panel"><div className="panel-h"><h3 className="grow">Read by</h3><span className="chip">{d.readBy.length}</span></div>
              <div className="panel-b">{d.readBy.length ? d.readBy.map((r: any, i: number) => <div key={i} className="row"><span className="grow">{r.name}</span><span className="dim">{when(r.at)}</span></div>) : <span className="muted">Nobody yet. People mark it read when they clock in.</span>}</div>
            </section>
          )}
        </div>
      </div>
    </>
  );
}

/* ================= Floor sections ================= */
const COLORS = ['#7aa7ff', '#4fd1c5', '#f6ad55', '#f687b3', '#b794f4', '#68d391', '#fc8181', '#f6e05e'];
export function Sections() {
  const { can } = useCC();
  const toast = useToast();
  const mgr = can('manager');
  const [d, reload] = useLive(['tables', 'shifts'], () => api('/staff/huddle/sections'), []);
  const [edit, setEdit] = useState<any>(null);
  const [tables, setTables] = useState<any[]>([]);
  useEffect(() => { if (edit) api('/staff/tables').then(setTables).catch(() => {}); }, [!!edit]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!d) return null;
  const assign = (id: number, userId: number | null) => run(toast, api(`/staff/huddle/sections/${id}/assign`, { method: 'POST', body: { userId } })).then(reload);
  const save = () => run(toast, api(edit.id ? `/staff/huddle/sections/${edit.id}` : '/staff/huddle/sections', { method: edit.id ? 'PUT' : 'POST', body: { name: edit.name, color: edit.color, tableIds: edit.tableIds } }), 'Section saved').then((r) => { if (r) { setEdit(null); reload(); } });
  const remove = () => run(toast, api(`/staff/huddle/sections/${edit.id}`, { method: 'DELETE' }), 'Section removed').then((r) => { if (r) { setEdit(null); reload(); } });
  const clear = () => run(toast, api('/staff/huddle/sections/clear', { method: 'POST' }), 'Everyone taken off their sections').then(reload);
  const owner = (tid: number) => d.sections.find((s: any) => s.tables.some((t: any) => t.id === tid) && s.id !== edit?.id);
  return (
    <>
      <PageHead title="Floor sections" sub="Name your sections once, then hand each one to a server with one tap. Every table in it goes to them.">
        {mgr && <button className="btn" onClick={clear}>Clear all</button>}
        {mgr && <button className="btn primary" onClick={() => setEdit({ name: '', color: COLORS[d.sections.length % COLORS.length], tableIds: [] })}><Icon name="plus" size={16} />New section</button>}
      </PageHead>
      {d.sections.length === 0 ? <Empty title="No sections yet">{mgr ? 'Make one for each part of the room, like Patio or Bar, and pick its tables.' : 'A manager sets these up.'}</Empty> : (
        <div className="grid-2" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))' }}>
          {d.sections.map((s: any) => (
            <section key={s.id} className="panel" style={{ borderTop: `4px solid ${s.color}` }}>
              <div className="panel-h"><h3 className="grow">{s.name}</h3><span className="dim" style={{ fontSize: 12.5 }}>{s.tables.length} tables, {s.seats} seats</span>{mgr && <button className="btn ghost sm" onClick={() => setEdit({ id: s.id, name: s.name, color: s.color, tableIds: s.tables.map((t: any) => t.id) })}>Edit</button>}</div>
              <div className="panel-b stack" style={{ gap: 10 }}>
                <div className="row wrap" style={{ gap: 4 }}>{s.tables.map((t: any) => <span key={t.id} className="chip">{t.label}</span>)}</div>
                <div className="row" style={{ gap: 8 }}>
                  <b className="grow">{s.mixed ? 'Split between servers' : s.server ? s.server.name : <span className="muted">Nobody</span>}</b>
                  {mgr && s.server && <button className="btn ghost sm" onClick={() => assign(s.id, null)}>Take off</button>}
                </div>
                {mgr && d.onClock.length > 0 && <div className="row wrap" style={{ gap: 4 }}>{d.onClock.filter((u: any) => u.id !== s.server?.id).map((u: any) => <button key={u.id} className="btn sm" onClick={() => assign(s.id, u.id)}>{u.name.split(' ')[0]}</button>)}</div>}
              </div>
            </section>
          ))}
        </div>
      )}
      <div className="grid-2" style={{ marginTop: 16 }}>
        <section className="panel"><div className="panel-h"><h3>On the clock</h3></div>
          {d.onClock.length === 0 ? <div className="panel-b muted">Nobody is clocked in.</div> : <table className="list"><thead><tr><th>Name</th><th>Section</th><th>Guests today</th></tr></thead><tbody>{d.onClock.map((u: any) => <tr key={u.id}><td>{u.name}</td><td>{u.section || <span className="muted">none</span>}</td><td className="num">{u.covers}</td></tr>)}</tbody></table>}
        </section>
        {d.unsectioned.length > 0 && <section className="panel"><div className="panel-h"><h3>Tables not in a section</h3></div><div className="panel-b row wrap" style={{ gap: 4 }}>{d.unsectioned.map((t: any) => <span key={t.id} className="chip">{t.label}</span>)}</div></section>}
      </div>
      {edit && (
        <Modal title={edit.id ? 'Edit section' : 'New section'} onClose={() => setEdit(null)} width={520}>
          <label className="field"><span>Name</span><input className="input" maxLength={30} value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} placeholder="Patio" autoFocus /></label>
          <div className="field"><span>Color</span><div className="row" style={{ gap: 6 }}>{COLORS.map((c) => <button key={c} type="button" aria-label={c} aria-pressed={edit.color === c} onClick={() => setEdit({ ...edit, color: c })} style={{ width: 28, height: 28, borderRadius: 14, background: c, border: edit.color === c ? '3px solid var(--text)' : '1px solid var(--line)' }} />)}</div></div>
          <div className="field"><span>Tables</span><div className="row wrap" style={{ gap: 6 }}>{tables.map((t) => { const on = edit.tableIds.includes(t.id); const o = owner(t.id); return (
            <label key={t.id} className={`chip ${on ? 'blue' : ''}`} style={{ cursor: 'pointer' }} title={o && !on ? `Now in ${o.name}` : ''}><input type="checkbox" style={{ display: 'none' }} checked={on} onChange={() => setEdit({ ...edit, tableIds: on ? edit.tableIds.filter((x: number) => x !== t.id) : [...edit.tableIds, t.id] })} />{t.label}{o && !on ? ` (${o.name})` : ''}</label>
          ); })}</div><span className="dim" style={{ fontSize: 12 }}>A table can be in one section. Picking it here moves it.</span></div>
          <div className="row" style={{ marginTop: 12 }}>{edit.id && <button className="btn ghost" onClick={remove}>Remove section</button>}<span className="grow" /><button className="btn" onClick={() => setEdit(null)}>Cancel</button><button className="btn primary" disabled={!edit.name.trim()} onClick={save}>Save</button></div>
        </Modal>
      )}
    </>
  );
}

/* ================= Supplier price comparison ================= */
export function Prices() {
  const toast = useToast();
  const [d, reload] = useLive(['purchasing', 'inventory'], () => api('/staff/huddle/prices'), []);
  const [add, setAdd] = useState<any>(null);
  const [hist, setHist] = useState<any>(null);
  if (!d) return null;
  const cur = (n: number) => money(Math.round(n * 100) / 100);
  const quote = () => run(toast, api('/staff/huddle/quotes', { method: 'POST', body: { ingredientId: Number(add.ingredientId), supplierId: Number(add.supplierId), costCents: Math.round(Number(add.price) * 10000) / 100, ...(add.note ? { note: add.note } : {}) } }), 'Price saved').then((r) => { if (r) { setAdd(null); reload(); } });
  const open = (id: number) => api(`/staff/huddle/prices/${id}`).then(setHist).catch((e) => toast(e.message, 'err'));
  const dropQuote = (id: number) => run(toast, api(`/staff/huddle/quotes/${id}`, { method: 'DELETE' }), 'Quote removed').then(() => { reload(); open(hist.ingredientId); });
  const saving = d.items.filter((i: any) => i.savingsPct > 0);
  return (
    <>
      <PageHead title="Supplier prices" sub="What each supplier last charged you, from received orders and price quotes, side by side.">
        <button className="btn primary" disabled={!d.suppliers.length || !d.ingredients.length} onClick={() => setAdd({ ingredientId: d.ingredients[0]?.id, supplierId: d.suppliers[0]?.id, price: '', note: '' })}><Icon name="plus" size={16} />Add a quote</button>
      </PageHead>
      {saving.length > 0 && <div className="panel" style={{ padding: '12px 16px', marginBottom: 16 }}><b>{saving.length} {saving.length === 1 ? 'ingredient is' : 'ingredients are'} cheaper somewhere else.</b> <span className="muted">Top: {saving.slice(0, 3).map((i: any) => `${i.name} ${i.savingsPct}% less at ${i.cheapest.name}`).join(', ')}.</span></div>}
      {d.items.length === 0 ? <Empty title="No prices yet">Receive a purchase order or add a quote from a supplier and the comparison fills in here.</Empty> : (
        <section className="panel"><table className="list"><thead><tr><th>Ingredient</th><th>You pay now</th><th>Suppliers</th><th>Cheapest</th><th>Could save</th></tr></thead>
          <tbody>{d.items.map((i: any) => (
            <tr key={i.ingredientId} onClick={() => open(i.ingredientId)} style={{ cursor: 'pointer' }}>
              <td><b>{i.name}</b> <span className="dim">per {i.unit}</span></td>
              <td className="num">{cur(i.currentCents)}<div className="dim" style={{ fontSize: 12 }}>{i.currentSupplier || ''}</div></td>
              <td>{i.suppliers.map((s: any) => <div key={s.supplierId} style={{ fontSize: 13 }}>{s.name}: {cur(s.latestCents)} <span className="dim">{s.source === 'quote' ? 'quote' : 'paid'}, {when(s.latestAt)}</span></div>)}</td>
              <td>{i.cheapest.name}</td>
              <td className="num">{i.savingsPct > 0 ? <span className="chip teal">{i.savingsPct}%</span> : <span className="dim">best price</span>}</td>
            </tr>
          ))}</tbody></table></section>
      )}
      {add && (
        <Modal title="Add a supplier quote" onClose={() => setAdd(null)} width={460}>
          <label className="field"><span>Ingredient</span><select className="input" value={add.ingredientId} onChange={(e) => setAdd({ ...add, ingredientId: e.target.value })}>{d.ingredients.map((g: any) => <option key={g.id} value={g.id}>{g.name} ({g.unit})</option>)}</select></label>
          <label className="field"><span>Supplier</span><select className="input" value={add.supplierId} onChange={(e) => setAdd({ ...add, supplierId: e.target.value })}>{d.suppliers.map((s: any) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
          <label className="field"><span>Price per {d.ingredients.find((g: any) => String(g.id) === String(add.ingredientId))?.unit || 'unit'} ($)</span><input className="input" inputMode="decimal" value={add.price} onChange={(e) => setAdd({ ...add, price: e.target.value })} autoFocus /></label>
          <label className="field"><span>Note</span><input className="input" maxLength={120} value={add.note} onChange={(e) => setAdd({ ...add, note: e.target.value })} placeholder="Phone quote from Maria, good until Friday" /></label>
          <div className="row" style={{ marginTop: 12 }}><span className="grow" /><button className="btn" onClick={() => setAdd(null)}>Cancel</button><button className="btn primary" disabled={!(Number(add.price) > 0)} onClick={quote}>Save</button></div>
        </Modal>
      )}
      {hist && (
        <Modal title={`${hist.name} price history`} onClose={() => setHist(null)} width={560}>
          <p className="muted">You pay {cur(hist.currentCents)} per {hist.unit} now.</p>
          <table className="list"><thead><tr><th>When</th><th>Supplier</th><th>From</th><th>Price</th><th /></tr></thead><tbody>{[...hist.history].reverse().map((p: any) => (
            <tr key={`${p.source}${p.id}`}><td>{when(p.at)}</td><td>{p.supplier}</td><td>{p.source === 'quote' ? `Quote${p.note ? `: ${p.note}` : ''}` : 'Received order'}</td><td className="num">{cur(p.cents)}</td><td>{p.source === 'quote' && <button className="btn ghost sm" onClick={() => dropQuote(p.id)}>Remove</button>}</td></tr>
          ))}</tbody></table>
        </Modal>
      )}
    </>
  );
}

/* ================= Driver mileage ================= */
export function Mileage() {
  const { can, settings } = useCC();
  const toast = useToast();
  const mgr = can('manager');
  const [range, setRange] = useState(() => { const t = today(); const f = new Date(`${t}T12:00:00`); f.setDate(f.getDate() - 13); return { from: f.toLocaleDateString('en-CA'), to: t }; });
  const [d, reload] = useLive(['orders'], () => api(`/staff/huddle/mileage?from=${range.from}&to=${range.to}`), [range.from, range.to]);
  const [team, setTeam] = useState<any[]>([]);
  const [f, setF] = useState<any>({ day: today(), miles: '', orders: 0, note: '', userId: '', source: 'manual' });
  const [est, setEst] = useState<any>(null);
  useEffect(() => { if (mgr) api('/staff/team').then(setTeam).catch(() => {}); }, [mgr]);
  if (!d) return null;
  const estimate = () => api(`/staff/huddle/mileage/estimate?day=${f.day}${mgr && f.userId ? `&userId=${f.userId}` : ''}`).then((r) => { setEst(r); if (!r.needsLocation && r.miles > 0) setF({ ...f, miles: String(r.miles), orders: r.deliveries, source: 'auto' }); }).catch((e) => toast(e.message, 'err'));
  const log = () => run(toast, api('/staff/huddle/mileage', { method: 'POST', body: { day: f.day, miles: Number(f.miles), orders: Number(f.orders) || 0, source: f.source, ...(f.note ? { note: f.note } : {}), ...(mgr && f.userId ? { userId: Number(f.userId) } : {}) } })).then((r) => { if (r) { toast(`Logged. That's ${money(r.payCents)} back at the mileage rate.`, 'ok'); setF({ ...f, miles: '', orders: 0, note: '', source: 'manual' }); setEst(null); reload(); } });
  const drop = (id: number) => run(toast, api(`/staff/huddle/mileage/${id}`, { method: 'DELETE' }), 'Trip removed').then(reload);
  const csv = () => { const rows = [['Day', 'Driver', 'Miles', 'Deliveries', 'Pay back', 'How', 'Note'], ...d.list.map((x: any) => [x.day, x.name, x.miles, x.orders, (x.payCents / 100).toFixed(2), x.source === 'auto' ? 'From deliveries' : 'Typed in', x.note || ''])]; const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n')], { type: 'text/csv' })); a.download = `mileage-${range.from}-to-${range.to}.csv`; a.click(); };
  return (
    <>
      <PageHead title="Driver mileage" sub={`Log the miles you drive for deliveries. Paid back at ${money(d.rateCents)} a mile${settings.mileage_round_trip === '0' ? ', one way' : ', counting the trip back'}.`}>
        <input className="input" type="date" style={{ width: 150 }} value={range.from} onChange={(e) => setRange({ ...range, from: e.target.value })} aria-label="From" />
        <input className="input" type="date" style={{ width: 150 }} value={range.to} onChange={(e) => setRange({ ...range, to: e.target.value })} aria-label="To" />
        {d.list.length > 0 && <button className="btn" onClick={csv}>Download</button>}
      </PageHead>
      <div className="grid-2">
        <section className="panel"><div className="panel-h"><h3>Log a day</h3></div><div className="panel-b stack">
          <div className="row">
            {mgr && <label className="field grow"><span>Driver</span><select className="input" value={f.userId} onChange={(e) => { setF({ ...f, userId: e.target.value }); setEst(null); }}><option value="">Me</option>{team.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></label>}
            <label className="field grow"><span>Day</span><input className="input" type="date" max={today()} value={f.day} onChange={(e) => { setF({ ...f, day: e.target.value }); setEst(null); }} /></label>
          </div>
          <div className="row">
            <label className="field grow"><span>Miles</span><input className="input" inputMode="decimal" value={f.miles} onChange={(e) => setF({ ...f, miles: e.target.value, source: 'manual' })} /></label>
            <label className="field grow"><span>Deliveries</span><input className="input" type="number" min={0} max={200} value={f.orders} onChange={(e) => setF({ ...f, orders: e.target.value })} /></label>
          </div>
          <label className="field"><span>Note</span><input className="input" maxLength={120} value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} placeholder="Odometer 41,220 to 41,262" /></label>
          {est && (est.needsLocation ? <p className="muted">Add the business address with a map pin in Settings to work miles out from deliveries.</p>
            : <p className="muted">{est.deliveries} deliveries that day{est.located < est.deliveries ? `, ${est.located} with a map spot` : ''}: about {est.miles} miles.</p>)}
          <div className="row"><button className="btn" onClick={estimate}>Work it out from deliveries</button><span className="grow" /><button className="btn primary" disabled={!(Number(f.miles) > 0)} onClick={log}>Log miles</button></div>
        </div></section>
        <section className="panel"><div className="panel-h"><h3>Totals</h3></div><div className="panel-b stack">
          <div className="tc-stats"><div><b>{d.totals.miles}</b><span>miles</span></div><div><b>{d.totals.trips}</b><span>days logged</span></div><div><b>{money(d.totals.payCents)}</b><span>to pay back</span></div></div>
          {mgr && d.people.length > 0 && <table className="list"><thead><tr><th>Driver</th><th>Miles</th><th>Deliveries</th><th>Pay back</th></tr></thead><tbody>{d.people.map((p: any) => <tr key={p.userId}><td>{p.name}</td><td className="num">{p.miles}</td><td className="num">{p.orders}</td><td className="num">{money(p.payCents)}</td></tr>)}</tbody></table>}
        </div></section>
      </div>
      <section className="panel" style={{ marginTop: 16 }}><div className="panel-h"><h3>Trips</h3></div>
        {d.list.length === 0 ? <div className="panel-b muted">No miles logged in these dates.</div> : <table className="list"><thead><tr><th>Day</th>{mgr && <th>Driver</th>}<th>Miles</th><th>Deliveries</th><th>Pay back</th><th>Note</th><th /></tr></thead><tbody>{d.list.map((x: any) => (
          <tr key={x.id}><td>{nice(x.day)}</td>{mgr && <td>{x.name}</td>}<td className="num">{x.miles}{x.source === 'auto' && <span className="dim" title="Worked out from deliveries"> (auto)</span>}</td><td className="num">{x.orders}</td><td className="num">{money(x.payCents)}</td><td className="muted">{x.note}</td>
            <td>{(mgr || x.day === today()) && <button className="btn ghost sm" onClick={() => drop(x.id)}>Remove</button>}</td></tr>
        ))}</tbody></table>}
      </section>
    </>
  );
}

/* ================= Recipe cards ================= */
const fmtQty = (n: number) => (n >= 10 ? Math.round(n * 10) / 10 : Math.round(n * 100) / 100).toString();
export function Recipes() {
  const [d] = useLive(['menu'], () => api('/staff/huddle/recipes'), []);
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<number | null>(() => { const h = Number(window.location.hash.slice(1)); return h > 0 ? h : null; });
  if (open) return <RecipeCard id={open} onBack={() => { setOpen(null); window.history.replaceState(null, '', '#'); }} />;
  if (!d) return null;
  const list = d.filter((r: any) => !q || r.name.toLowerCase().includes(q.toLowerCase()) || (r.category || '').toLowerCase().includes(q.toLowerCase()));
  const cats = [...new Set(list.map((r: any) => r.category || 'Other'))] as string[];
  return (
    <>
      <PageHead title="Recipe cards" sub="How each dish is made, step by step with photos. Scale any recipe up or down for prep.">
        <input className="input" style={{ width: 220 }} placeholder="Find a dish" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Find a dish" />
      </PageHead>
      {list.length === 0 ? <Empty title="No dishes found">Add items to your menu first.</Empty> : cats.map((c) => (
        <section key={c} className="panel" style={{ marginBottom: 12 }}><div className="panel-h"><h3>{c}</h3></div>
          <div className="panel-b row wrap" style={{ gap: 8 }}>{list.filter((r: any) => (r.category || 'Other') === c).map((r: any) => (
            <button key={r.itemId} className="btn" onClick={() => { setOpen(r.itemId); window.history.replaceState(null, '', `#${r.itemId}`); }}>
              {r.name}{r.hasCard ? <span className="chip teal" style={{ marginLeft: 6 }}>{r.steps} steps</span> : <span className="dim" style={{ marginLeft: 6 }}>no card</span>}
            </button>
          ))}</div>
        </section>
      ))}
    </>
  );
}

function RecipeCard({ id, onBack }: { id: number; onBack: () => void }) {
  const { can } = useCC();
  const toast = useToast();
  const mgr = can('manager');
  const [d, reload] = useLive(['menu'], () => api(`/staff/huddle/recipes/${id}`), [id]);
  const [want, setWant] = useState<string>('');
  const [edit, setEdit] = useState<any>(null);
  const [bust, setBust] = useState(0);
  useEffect(() => { if (d && want === '') setWant(String(d.yieldQty)); }, [d?.itemId]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!d) return null;
  const factor = Number(want) > 0 && d.yieldQty > 0 ? Number(want) / d.yieldQty : 1;
  const photoUrl = (n: number) => `/api/staff/huddle/recipes/${id}/steps/${n}/photo?${loc() ? `l=${encodeURIComponent(loc())}&` : ''}v=${bust}`;
  const save = () => run(toast, api(`/staff/huddle/recipes/${id}`, { method: 'PUT', body: { yieldQty: Number(edit.yieldQty) || 1, yieldUnit: edit.yieldUnit || 'portion', prepMinutes: edit.prepMinutes === '' ? null : Number(edit.prepMinutes), notes: edit.notes, steps: edit.steps.map((s: string) => s.trim()).filter(Boolean).map((text: string) => ({ text })) } }), 'Recipe card saved').then((r) => { if (r) { setEdit(null); setWant(''); reload(); } });
  const upload = (n: number, file?: File) => { if (!file) return; imageToPng(file, 1000, 'image/jpeg').then((image) => run(toast, api(`/staff/huddle/recipes/${id}/steps/${n}/photo`, { method: 'PUT', body: { image } }), 'Photo added')).then(() => { setBust(Date.now()); reload(); }).catch(() => toast('That picture could not be read', 'err')); };
  const dropPhoto = (n: number) => run(toast, api(`/staff/huddle/recipes/${id}/steps/${n}/photo`, { method: 'DELETE' }), 'Photo removed').then(() => { setBust(Date.now()); reload(); });
  return (
    <>
      <PageHead title={d.name} sub={`${d.category || 'Menu item'}${d.prepMinutes ? `, about ${d.prepMinutes} min` : ''}${d.priceCents ? `, sells for ${money(d.priceCents)}` : ''}`}>
        <button className="btn ghost" onClick={onBack}>All recipes</button>
        <button className="btn" onClick={() => window.print()}><Icon name="print" size={16} />Print</button>
        {mgr && <button className="btn primary" onClick={() => setEdit({ yieldQty: String(d.yieldQty), yieldUnit: d.yieldUnit, prepMinutes: d.prepMinutes ?? '', notes: d.notes, steps: d.steps.length ? d.steps.map((s: any) => s.text) : [''] })}>Edit card</button>}
      </PageHead>
      <div className="grid-2">
        <section className="panel"><div className="panel-h"><h3 className="grow">Ingredients</h3>
          <label className="row" style={{ gap: 6, fontSize: 13 }}>Make <input className="input" inputMode="decimal" style={{ width: 70, height: 30 }} value={want} onChange={(e) => setWant(e.target.value)} aria-label="How many to make" /> {d.yieldUnit}{Number(want) !== 1 ? 's' : ''}</label></div>
          <div className="panel-b">
            {factor !== 1 && <p className="dim" style={{ fontSize: 12.5, marginTop: 0 }}>Scaled {fmtQty(factor)}× from {d.yieldQty} {d.yieldUnit}{d.yieldQty !== 1 ? 's' : ''}.</p>}
            {d.ingredients.length === 0 ? <p className="muted">No ingredients linked. Add the recipe in Purchasing to list them and their cost here.</p> : (
              <table className="list"><tbody>{d.ingredients.map((g: any, i: number) => <tr key={i}><td>{g.name}</td><td className="num"><b>{fmtQty(g.qty * factor)}</b> {g.unit}</td><td className="num dim">{cents(g.costCents * factor)}</td></tr>)}
                <tr><td><b>Food cost</b></td><td /><td className="num"><b>{cents(d.costCents * factor)}</b></td></tr></tbody></table>
            )}
            {d.notes && <p style={{ whiteSpace: 'pre-wrap' }}>{d.notes}</p>}
          </div>
        </section>
        <section className="panel"><div className="panel-h"><h3>Steps</h3></div><div className="panel-b stack">
          {d.steps.length === 0 ? <p className="muted">{mgr ? 'No steps yet. Use Edit card to write them.' : 'No steps written yet.'}</p> : d.steps.map((s: any, i: number) => (
            <div key={i} className="recipe-step">
              <div className="row" style={{ alignItems: 'flex-start', gap: 10 }}><span className="chip">{i + 1}</span><p className="grow" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{s.text}</p></div>
              {s.photo && <img src={photoUrl(i)} alt={`Step ${i + 1}`} loading="lazy" />}
              {mgr && <div className="row" style={{ gap: 6 }}>
                <label className="btn ghost sm"><input type="file" accept="image/*" capture="environment" style={{ display: 'none' }} onChange={(e) => upload(i, e.target.files?.[0])} />{s.photo ? 'Change photo' : 'Add photo'}</label>
                {s.photo && <button className="btn ghost sm" onClick={() => dropPhoto(i)}>Remove photo</button>}
              </div>}
            </div>
          ))}
        </div></section>
      </div>
      {edit && (
        <Modal title={`Recipe card: ${d.name}`} onClose={() => setEdit(null)} width={620}>
          <div className="row">
            <label className="field grow"><span>Makes</span><input className="input" inputMode="decimal" value={edit.yieldQty} onChange={(e) => setEdit({ ...edit, yieldQty: e.target.value })} /></label>
            <label className="field grow"><span>Unit</span><input className="input" maxLength={20} value={edit.yieldUnit} onChange={(e) => setEdit({ ...edit, yieldUnit: e.target.value })} placeholder="portion" /></label>
            <label className="field grow"><span>Minutes</span><input className="input" type="number" min={0} max={1440} value={edit.prepMinutes} onChange={(e) => setEdit({ ...edit, prepMinutes: e.target.value })} /></label>
          </div>
          {edit.steps.map((s: string, i: number) => (
            <div key={i} className="row" style={{ alignItems: 'flex-start', marginBottom: 6 }}>
              <span className="chip" style={{ marginTop: 8 }}>{i + 1}</span>
              <textarea className="input grow" rows={2} maxLength={500} value={s} onChange={(e) => setEdit({ ...edit, steps: edit.steps.map((x: string, j: number) => (j === i ? e.target.value : x)) })} aria-label={`Step ${i + 1}`} />
              <button className="btn ghost sm" aria-label={`Remove step ${i + 1}`} onClick={() => setEdit({ ...edit, steps: edit.steps.filter((_: string, j: number) => j !== i) })}>×</button>
            </div>
          ))}
          {edit.steps.length < 40 && <button className="btn ghost sm" onClick={() => setEdit({ ...edit, steps: [...edit.steps, ''] })}><Icon name="plus" size={14} />Add a step</button>}
          <label className="field" style={{ marginTop: 10 }}><span>Notes</span><textarea className="input" rows={2} maxLength={1000} value={edit.notes} onChange={(e) => setEdit({ ...edit, notes: e.target.value })} placeholder="Plate on the warm side of the pass. Garnish last." /></label>
          <p className="dim" style={{ fontSize: 12.5 }}>Removing steps from the end also removes their photos.</p>
          <div className="row" style={{ marginTop: 8 }}><span className="grow" /><button className="btn" onClick={() => setEdit(null)}>Cancel</button><button className="btn primary" onClick={save}>Save</button></div>
        </Modal>
      )}
    </>
  );
}

/* ================= Menu engineering, with a price what-if ================= */
export function MenuEngineeringPage() {
  return (
    <>
      <PageHead title="Menu engineering" sub="Which dishes earn their spot. Popularity against profit, from your real sales and recipe costs." />
      <PriceWhatIf />
      <MenuMix />
      <MenuEngineering />
    </>
  );
}

/* ================= Menu mix shift: share of sales now vs the period before ================= */
const pts = (n: number) => (n === 0 ? 'no change' : `${n > 0 ? '+' : ''}${n} pt${Math.abs(n) === 1 ? '' : 's'}`);
function MenuMix() {
  const [period, setPeriod] = useState<'month' | '4w'>('month');
  const [by, setBy] = useState<'money' | 'qty'>('money');
  const [showAll, setShowAll] = useState(false);
  const [d] = useLive(['menu', 'orders'], () => api(`/staff/menu-mix?period=${period}`), [period]);
  if (!d) return null;
  const share = (x: any) => (by === 'money' ? [x.prevMoneyShare, x.moneyShare, x.moneyPoints] : [x.prevQtyShare, x.qtyShare, x.qtyPoints]);
  const line = (x: any) => (by === 'money' ? x.text : x.qtyText);
  const sold = d.dishes.filter((x: any) => x.qty > 0 || x.prevQty > 0);
  const dishes = showAll ? sold : sold.slice(0, 12);
  const tone = (n: number) => (n > 0 ? 'var(--teal, #0f9d8a)' : n < 0 ? 'var(--rose, #d14b6a)' : undefined);
  return (
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-h"><h3>What people are ordering more and less of</h3></div>
      <div className="panel-b stack">
        <div className="row wrap">
          <div className="seg">{([['month', 'This month vs last month'], ['4w', 'Last 4 weeks vs the 4 before']] as const).map(([k, l]) => <button key={k} aria-pressed={period === k} onClick={() => setPeriod(k)}>{l}</button>)}</div>
          <div className="seg">{([['money', 'By sales ($)'], ['qty', 'By number sold']] as const).map(([k, l]) => <button key={k} aria-pressed={by === k} onClick={() => setBy(k)}>{l}</button>)}</div>
        </div>
        <p className="dim" style={{ fontSize: 12.5, margin: 0 }}>
          {d.current.label} ({nice(d.current.from)} to {nice(d.current.to)}) against {d.previous.label.toLowerCase()} ({nice(d.previous.from)} to {nice(d.previous.to)}).
          Each dish's share of {by === 'money' ? 'sales' : 'dishes sold'}, so a busier or quieter month does not hide what changed. Paid orders only.
        </p>
        <div className="tc-stats">
          <div><b>{by === 'money' ? money(d.totals.cents) : d.totals.qty}</b><span>{by === 'money' ? 'dish sales' : 'dishes sold'} now</span></div>
          <div><b>{by === 'money' ? money(d.totals.prevCents) : d.totals.prevQty}</b><span>in the period before</span></div>
        </div>
        {!d.totals.qty && !d.totals.prevQty ? <p className="dim" style={{ margin: 0 }}>No paid orders in either period yet.</p> : (
          <>
            <div className="row wrap" style={{ alignItems: 'flex-start', gap: 16 }}>
              <div className="grow" style={{ minWidth: 240 }}>
                <b>Gaining</b>
                {d.gainers.length ? <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>{d.gainers.map((x: any) => <li key={x.key}>{x.text}</li>)}</ul> : <p className="dim" style={{ margin: '6px 0 0' }}>No dish grew its share.</p>}
              </div>
              <div className="grow" style={{ minWidth: 240 }}>
                <b>Slipping</b>
                {d.losers.length ? <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>{d.losers.map((x: any) => <li key={x.key}>{x.text}</li>)}</ul> : <p className="dim" style={{ margin: '6px 0 0' }}>No dish lost share.</p>}
              </div>
            </div>
            {d.newDishes.length > 0 && <p style={{ margin: 0 }}><b>New on the menu: </b>{d.newDishes.map((x: any) => x.text).join('. ')}.</p>}
            {d.notSold.length > 0 && <p style={{ margin: 0 }}><b>Did not sell at all: </b>{d.notSold.map((x: any) => x.prevQty > 0 ? `${x.name} (was ${by === 'money' ? x.prevMoneyShare : x.prevQtyShare}%)` : x.name).join(', ')}.</p>}
            <table className="list"><thead><tr><th>Category</th><th>Before</th><th>Now</th><th>Change</th></tr></thead><tbody>
              {d.categories.map((c: any) => { const [a, b, n] = share(c); return <tr key={c.category}><td>{c.category}</td><td>{a}%</td><td>{b}%</td><td style={{ color: tone(n) }}>{pts(n)}</td></tr>; })}
            </tbody></table>
            <table className="list"><thead><tr><th>Dish</th><th>Before</th><th>Now</th><th>Change</th></tr></thead><tbody>
              {dishes.map((x: any) => { const [a, b, n] = share(x); return <tr key={x.key} title={line(x)}><td>{x.name}{x.isNew && <span className="dim"> (new)</span>}<div className="dim" style={{ fontSize: 12 }}>{x.category}</div></td><td>{a}%</td><td>{b}%</td><td style={{ color: tone(n) }}>{pts(n)}</td></tr>; })}
            </tbody></table>
            {sold.length > 12 && <button className="btn ghost" onClick={() => setShowAll(!showAll)}>{showAll ? 'Show fewer' : `Show all ${sold.length} dishes`}</button>}
          </>
        )}
      </div>
    </section>
  );
}

function PriceWhatIf() {
  const [d] = useLive(['menu', 'orders'], () => api('/staff/menu-engineering?days=30'), []);
  const [id, setId] = useState<string>('');
  const [price, setPrice] = useState('');
  const [drop, setDrop] = useState('0');
  if (!d || !d.items.length) return null;
  const it = d.items.find((i: any) => String(i.id) === id) || d.items[0];
  const cost = it.price_cents - it.marginCents;
  const newPrice = price === '' ? it.price_cents : Math.round(Number(price) * 100);
  const newQty = Math.max(0, Math.round(it.qty * (1 - Number(drop || 0) / 100)));
  const nowProfit = it.marginCents * it.qty;
  const thenProfit = (newPrice - cost) * newQty;
  const diff = thenProfit - nowProfit;
  const breakEven = newPrice - cost > 0 ? Math.ceil(nowProfit / (newPrice - cost)) : null;
  return (
    <section className="panel" style={{ marginBottom: 16 }}><div className="panel-h"><h3>What if I changed a price?</h3></div><div className="panel-b stack">
      <div className="row wrap">
        <label className="field grow"><span>Dish</span><select className="input" value={it.id} onChange={(e) => { setId(e.target.value); setPrice(''); }}>{d.items.map((i: any) => <option key={i.id} value={i.id}>{i.name}</option>)}</select></label>
        <label className="field"><span>New price ($)</span><input className="input" style={{ width: 120 }} inputMode="decimal" placeholder={(it.price_cents / 100).toFixed(2)} value={price} onChange={(e) => setPrice(e.target.value)} /></label>
        <label className="field"><span>Sell fewer by (%)</span><input className="input" style={{ width: 120 }} type="number" min={-100} max={100} value={drop} onChange={(e) => setDrop(e.target.value)} /></label>
      </div>
      <div className="tc-stats">
        <div><b>{money(newPrice - cost)}</b><span>profit each (now {money(it.marginCents)})</span></div>
        <div><b>{newQty}</b><span>sold in 30 days (now {it.qty})</span></div>
        <div className={diff < 0 ? 'warn' : ''}><b>{diff >= 0 ? '+' : ''}{money(diff)}</b><span>profit over 30 days</span></div>
        {breakEven !== null && newPrice > it.price_cents && <div><b>{breakEven}</b><span>sales needed to break even</span></div>}
      </div>
      <p className="dim" style={{ fontSize: 12.5, margin: 0 }}>Uses {it.costCents === null ? 'an estimated cost from your food cost target' : 'the recipe cost'} of {money(cost)}. Nothing changes on the menu until you edit the price in Menu.</p>
    </div></section>
  );
}

/* ================= Settings panel ================= */
export function MileagePanel({ f, setF }: { f?: any; setF?: any }) {
  return (
    <section className="panel"><div className="panel-h"><h3>Driver mileage</h3></div><div className="panel-b stack">
      <label className="field"><span>Pay back per mile (cents)</span><input className="input" type="number" min={0} max={500} value={f.mileage_rate_cents} onChange={(e) => setF({ ...f, mileage_rate_cents: e.target.value })} /></label>
      <label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={f.mileage_round_trip !== '0'} onChange={(e) => setF({ ...f, mileage_round_trip: e.target.checked ? '1' : '0' })} />Count the drive back when working out miles from deliveries</label>
    </div></section>
  );
}
