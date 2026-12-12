// Round 40 (backline): repeat no-show flags, donation and sponsorship requests, ingredient substitutions with
// allergen warnings, utility meter readings, and supplier contracts with agreed prices.
import { useState } from 'react';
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
const nice = (d: string) => (d ? new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '');
const localDay = (n = 0) => { const d = new Date(Date.now() + n * 86400000); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const num = (v: number) => v.toLocaleString(undefined, { maximumFractionDigits: 2 });

/* ================= repeat no-shows ================= */
export function NoShows() {
  const [days, setDays] = useState(365);
  const [d] = useLive(['bookings'], () => api(`/staff/no-shows?days=${days}`), [days]);
  if (!d) return null;
  return (
    <>
      <PageHead title="No-shows" sub={d.flagAt ? `Guests with ${d.flagAt} or more no-shows in a year are flagged on Bookings.${d.block ? ' They are asked to call instead of booking online.' : ' Turn on the online booking block in Settings (Guests) to make them call.'}` : 'Flags are off. Set a no-show count in Settings (Guests).'}>
        <select className="input" style={{ width: 'auto' }} value={days} onChange={(e) => setDays(Number(e.target.value))}>{[30, 90, 180, 365, 730].map((n) => <option key={n} value={n}>Last {n} days</option>)}</select>
      </PageHead>
      <Stats items={[[d.totals.bookings, 'bookings so far'], [d.totals.noShows, 'no-shows'], [`${d.totals.rate}%`, 'no-show rate'], [d.totals.flagged, 'guests flagged']]} />
      <div className="grid-2" style={{ alignItems: 'start' }}>
        <section className="panel"><div className="panel-h"><h3>Guests who did not show</h3></div>
          {!d.guests.length ? <div className="panel-b muted">Nobody missed a booking in this range.</div> : (
            <table className="list"><thead><tr><th>Guest</th><th className="num">No-shows</th><th className="num">Kept</th><th>Last</th></tr></thead>
              <tbody>{d.guests.map((g: any) => (
                <tr key={g.customerId}><td><b>{g.name}</b>{g.flagged && <span className="chip rose" style={{ marginLeft: 6 }}>Flagged</span>}<div className="dim" style={{ fontSize: 12 }}>{g.phone || g.email}{g.upcoming ? ` · ${g.upcoming} upcoming` : ''}</div></td>
                  <td className="num"><b>{g.noShows}</b></td><td className="num">{g.kept}</td><td>{nice(g.lastNoShow)}</td></tr>
              ))}</tbody></table>
          )}
        </section>
        <section className="panel"><div className="panel-h"><h3>Coming up from flagged guests</h3></div>
          {!d.upcoming.length ? <div className="panel-b muted">No flagged guests are booked.</div> : (
            <table className="list"><tbody>{d.upcoming.map((u: any) => (
              <tr key={u.bookingId}><td><b>{u.name}</b><div className="dim" style={{ fontSize: 12 }}>{u.noShows} no-shows</div></td><td>{new Date(u.start.replace(' ', 'T')).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</td><td className="num">Party of {u.partySize}</td></tr>
            ))}</tbody></table>
          )}
          <div className="panel-b dim" style={{ fontSize: 12.5 }}>Call to confirm, or ask for a deposit. Deposits are set in Settings (Guests).</div>
        </section>
      </div>
    </>
  );
}

/* ================= donations ================= */
const DKINDS: [string, string][] = [['gift_card', 'Gift card'], ['food', 'Food or catering'], ['cash', 'Cash or check'], ['other', 'Other']];
const dkName = (k: string) => (DKINDS.find((x) => x[0] === k) || [k, k])[1];
const DSTAT: Record<string, [string, string]> = { new: ['New', 'amber'], approved: ['Approved', 'blue'], declined: ['Declined', ''], fulfilled: ['Given', 'teal'] };
export function Donations() {
  const toast = useToast();
  const [year, setYear] = useState(localDay().slice(0, 4));
  const [d] = useLive(['donations', 'giftcards'], () => api(`/staff/donations?year=${year}`), [year]);
  const [adding, setAdding] = useState(false);
  const [give, setGive] = useState<any>(null);
  if (!d) return null;
  const decide = (r: any, approve: boolean) => { const note = approve ? '' : prompt(`Why say no to ${r.org}? (optional)`); if (note === null) return; run(toast, api(`/staff/donations/${r.id}/decide`, { method: 'POST', body: { approve, note: note || '' } }), approve ? 'Approved' : 'Declined'); };
  const y = Number(localDay().slice(0, 4));
  return (
    <>
      <PageHead title="Donations" sub="Every school raffle, team sponsorship and charity ask in one place: say yes or no, give, and see if the gift cards come back as sales.">
        <select className="input" style={{ width: 'auto' }} value={year} onChange={(e) => setYear(e.target.value)}>{[y, y - 1, y - 2].map((n) => <option key={n} value={String(n)}>{n}</option>)}</select>
        <button className="btn primary" onClick={() => setAdding(true)}>New request</button>
      </PageHead>
      <Stats items={[[money(d.spentCents), `given in ${d.year}`], [d.budgetCents ? money(d.leftCents) : 'No budget', 'left in the budget'], [d.counts.new, 'waiting for an answer'], [d.cards.issued ? `${money(d.cards.usedCents)} of ${money(d.cards.valueCents)}` : '-', 'donated gift cards used']]} />
      {!d.requests.length ? <Empty title="No requests yet">Add one when a group asks you for a donation.</Empty> : (
        <section className="panel">
          <table className="list"><thead><tr><th>Group</th><th>Event</th><th>Status</th><th>Given</th><th /></tr></thead>
            <tbody>{d.requests.map((r: any) => (
              <tr key={r.id}><td><b>{r.org}</b><div className="dim" style={{ fontSize: 12 }}>{[r.contact, r.ask].filter(Boolean).join(' · ')}</div></td><td>{r.eventDay ? nice(r.eventDay) : '-'}</td>
                <td><span className={`chip ${DSTAT[r.status][1]}`}>{DSTAT[r.status][0]}</span>{r.note && <div className="dim" style={{ fontSize: 12 }}>{r.note}</div>}</td>
                <td>{r.status === 'fulfilled' ? <>{dkName(r.kind)} {money(r.valueCents)}{r.card && <div className="dim" style={{ fontSize: 12 }}>Card {r.card.code}: {r.card.usedCents ? `${money(r.card.usedCents)} used` : 'not used yet'}</div>}</> : '-'}</td>
                <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                  {r.status === 'new' && <><button className="btn sm primary" onClick={() => decide(r, true)}>Approve</button> <button className="btn sm ghost" onClick={() => decide(r, false)}>Decline</button></>}
                  {r.status === 'approved' && <button className="btn sm primary" onClick={() => setGive(r)}>Give</button>}
                  {['new', 'declined'].includes(r.status) && <button className="btn sm ghost danger" onClick={() => confirm(`Delete ${r.org}'s request?`) && run(toast, api(`/staff/donations/${r.id}`, { method: 'DELETE' }), 'Deleted')}>Delete</button>}
                </td></tr>
            ))}</tbody></table>
        </section>
      )}
      {adding && <DonationModal onClose={() => setAdding(false)} />}
      {give && <GiveModal r={give} onClose={() => setGive(null)} />}
    </>
  );
}
function DonationModal({ onClose }: { onClose: () => void }) {
  const toast = useToast(); const [v, setV] = useState({ org: '', contact: '', eventDay: '', ask: '' });
  const save = () => run(toast, api('/staff/donations', { method: 'POST', body: { ...v, eventDay: v.eventDay || null } }), 'Request added').then((r) => { if (r) onClose(); });
  return (
    <Modal title="New donation request" onClose={onClose} width={460}>
      <div className="stack">
        <F label="Group"><input className="input" maxLength={80} value={v.org} onChange={(e) => setV({ ...v, org: e.target.value })} placeholder="Lincoln Elementary PTA" /></F>
        <div className="row"><F label="Contact"><input className="input" maxLength={120} value={v.contact} onChange={(e) => setV({ ...v, contact: e.target.value })} placeholder="Name, phone or email" /></F>
          <F label="Event day" grow={false}><input className="input" type="date" value={v.eventDay} onChange={(e) => setV({ ...v, eventDay: e.target.value })} /></F></div>
        <F label="What they asked for"><input className="input" maxLength={300} value={v.ask} onChange={(e) => setV({ ...v, ask: e.target.value })} placeholder="A $50 gift card for the raffle" /></F>
        <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={!v.org.trim()} onClick={save}>Add</button></div>
      </div>
    </Modal>
  );
}
function GiveModal({ r, onClose }: { r: any; onClose: () => void }) {
  const toast = useToast(); const [v, setV] = useState({ kind: 'gift_card', value: '', note: '' });
  const save = () => run(toast, api(`/staff/donations/${r.id}/fulfil`, { method: 'POST', body: { kind: v.kind, valueCents: dollars(v.value), note: v.note } })).then((x) => { if (x) { toast(x.code ? `Gift card ${x.code} issued` : 'Recorded', 'ok'); onClose(); } });
  return (
    <Modal title={`Give to ${r.org}`} onClose={onClose} width={440}>
      <div className="stack">
        <div className="seg" style={{ flexWrap: 'wrap' }}>{DKINDS.map(([k, l]) => <button key={k} aria-pressed={v.kind === k} onClick={() => setV({ ...v, kind: k })}>{l}</button>)}</div>
        <div className="row"><F label="Worth ($)" grow={false}><input className="input" inputMode="decimal" style={{ width: 110 }} value={v.value} onChange={(e) => setV({ ...v, value: e.target.value })} /></F>
          <F label="Note"><input className="input" maxLength={200} value={v.note} onChange={(e) => setV({ ...v, note: e.target.value })} placeholder="Dropped off Friday" /></F></div>
        {v.kind === 'gift_card' && <span className="dim" style={{ fontSize: 12.5 }}>A gift card is issued now. Its code shows here so you can track whether it comes back.</span>}
        <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={!dollars(v.value)} onClick={save}>Give</button></div>
      </div>
    </Modal>
  );
}

/* ================= ingredient substitutions ================= */
export function Substitutions() {
  const { can } = useCC();
  const toast = useToast();
  const [d] = useLive(['menu'], () => api('/staff/substitutions'));
  const [adding, setAdding] = useState(false);
  if (!d) return null;
  return (
    <>
      <PageHead title="Ingredient swaps" sub="When something runs out and you use something else, log it here. Everyone is told, and any dish where the swap adds an allergen is called out.">
        {can('manager') && <button className="btn primary" onClick={() => setAdding(true)}>New swap</button>}
      </PageHead>
      {!d.active.length ? <Empty title="No swaps right now">Everything is made the usual way.</Empty> : (
        <div className="grid-2" style={{ alignItems: 'start' }}>{d.active.map((x: any) => (
          <section key={x.id} className="panel" style={x.warn ? { borderColor: 'var(--dirty)' } : undefined}>
            <div className="panel-h"><h3>{x.ingredient} → {x.subName}</h3>{can('manager') && <button className="btn sm ghost" onClick={() => confirm(`Back to ${x.ingredient}?`) && run(toast, api(`/staff/substitutions/${x.id}/end`, { method: 'POST', body: {} }), 'Swap ended')}>End</button>}</div>
            <div className="panel-b stack">
              <div className="dim" style={{ fontSize: 12.5 }}>{x.by} · {when(x.at)}{x.untilDay ? ` · until ${nice(x.untilDay)}` : ''}{x.note ? ` · ${x.note}` : ''}</div>
              {x.addsAllergens.length > 0 && <div>Contains: {x.addsAllergens.map((a: string) => <span key={a} className="chip amber" style={{ marginRight: 4 }}>{a}</span>)}</div>}
              {!x.dishes.length ? <span className="muted">No recipes use {x.ingredient}.</span> : (
                <table className="list"><tbody>{x.dishes.map((m: any) => (
                  <tr key={m.itemId}><td><b>{m.name}</b><div className="dim" style={{ fontSize: 12 }}>{m.category}</div></td>
                    <td>{m.newAllergens.length ? <><b style={{ color: 'var(--dirty)' }}>Now has </b>{m.newAllergens.map((a: string) => <span key={a} className="chip rose" style={{ marginRight: 4 }}>{a}</span>)}</> : <span className="dim">No new allergens</span>}</td></tr>
                ))}</tbody></table>
              )}
            </div>
          </section>
        ))}</div>
      )}
      {d.past.length > 0 && (
        <section className="panel" style={{ marginTop: 16 }}><div className="panel-h"><h3>Recent swaps</h3></div>
          <table className="list"><tbody>{d.past.map((x: any) => <tr key={x.id}><td><b>{x.ingredient} → {x.subName}</b></td><td className="dim">{when(x.at)}</td><td className="dim">{x.endedAt ? `Ended ${when(x.endedAt)}${x.endedBy ? ` by ${x.endedBy}` : ''}` : `Ran to ${nice(x.untilDay)}`}</td></tr>)}</tbody></table>
        </section>
      )}
      {adding && <SubModal allergens={d.allergens} onClose={() => setAdding(false)} />}
    </>
  );
}
function SubModal({ allergens, onClose }: { allergens: string[]; onClose: () => void }) {
  const toast = useToast();
  const [ings] = useLive([], () => api('/staff/ingredients').then((r) => r.ingredients));
  const [v, setV] = useState({ ingredientId: '', subName: '', addsAllergens: [] as string[], note: '', untilDay: '' });
  const tog = (a: string) => setV({ ...v, addsAllergens: v.addsAllergens.includes(a) ? v.addsAllergens.filter((x) => x !== a) : [...v.addsAllergens, a] });
  const save = () => run(toast, api('/staff/substitutions', { method: 'POST', body: { ...v, ingredientId: Number(v.ingredientId), untilDay: v.untilDay || null } }), 'Swap posted. Everyone has been told.').then((r) => { if (r) onClose(); });
  return (
    <Modal title="New ingredient swap" onClose={onClose} width={480}>
      <div className="stack">
        <F label="Ran out of"><select className="input" value={v.ingredientId} onChange={(e) => setV({ ...v, ingredientId: e.target.value })}><option value="">Pick an ingredient</option>{(ings || []).map((i: any) => <option key={i.id} value={i.id}>{i.name}</option>)}</select></F>
        <F label="Using instead"><input className="input" maxLength={80} value={v.subName} onChange={(e) => setV({ ...v, subName: e.target.value })} placeholder="Soy margarine" /></F>
        <div><div className="dim" style={{ fontSize: 13, marginBottom: 6 }}>Allergens in the swap</div>
          <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>{allergens.map((a) => <button key={a} className={`chip${v.addsAllergens.includes(a) ? ' amber' : ''}`} aria-pressed={v.addsAllergens.includes(a)} onClick={() => tog(a)}>{a}</button>)}</div></div>
        <div className="row"><F label="Until (optional)" grow={false}><input className="input" type="date" min={localDay()} value={v.untilDay} onChange={(e) => setV({ ...v, untilDay: e.target.value })} /></F>
          <F label="Note"><input className="input" maxLength={300} value={v.note} onChange={(e) => setV({ ...v, note: e.target.value })} placeholder="Truck comes Thursday" /></F></div>
        <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={!v.ingredientId || !v.subName.trim()} onClick={save}>Post swap</button></div>
      </div>
    </Modal>
  );
}

/* ================= utility meters ================= */
const MKINDS: [string, string][] = [['electric', 'Electric'], ['gas', 'Gas'], ['water', 'Water'], ['other', 'Other']];
export function Meters() {
  const toast = useToast();
  const [d] = useLive(['meters'], () => api('/staff/meters'));
  const [edit, setEdit] = useState<any>(null);
  const [reading, setReading] = useState<Record<number, { day: string; value: string }>>({});
  if (!d) return null;
  const rd = (m: any) => reading[m.id] || { day: localDay(), value: '' };
  const save = (m: any) => { const r = rd(m); run(toast, api(`/staff/meters/${m.id}/readings`, { method: 'POST', body: { day: r.day, value: Number(r.value) } }), 'Reading saved').then((x) => { if (x) setReading({ ...reading, [m.id]: { day: localDay(), value: '' } }); }); };
  return (
    <>
      <PageHead title="Utility meters" sub="Read the meters every week or so. Use is worked out per day and per check, and a jump of half again over the usual is flagged, often a leak or a stuck appliance.">
        <button className="btn primary" onClick={() => setEdit({})}>Add meter</button>
      </PageHead>
      <Stats items={[[d.meters.filter((m: any) => m.active).length, 'meters'], [d.spikes, 'jumping now'], [d.costPerDayCents ? money(d.costPerDayCents) : '-', 'about a day, latest period']]} />
      {!d.meters.length ? <Empty title="No meters yet">Add your electric, gas and water meters, with the price per unit from your bill.</Empty> : (
        <div className="grid-2" style={{ alignItems: 'start' }}>{d.meters.map((m: any) => (
          <section key={m.id} className="panel" style={{ opacity: m.active ? 1 : 0.6, ...(m.spike ? { borderColor: 'var(--dirty)' } : {}) }}>
            <div className="panel-h"><h3>{m.name}{m.spike && <span className="chip rose" style={{ marginLeft: 6 }}>Up {m.last.vsAvgPct}%</span>}</h3><button className="btn sm ghost" onClick={() => setEdit(m)}>Edit</button></div>
            <div className="panel-b stack">
              {m.last ? <div className="row" style={{ gap: 18, flexWrap: 'wrap' }}>
                <div><b>{num(m.last.perDay)}</b> <span className="dim">{m.unit}/day</span></div>
                {m.last.perCheck !== null && <div><b>{num(m.last.perCheck)}</b> <span className="dim">{m.unit}/check</span></div>}
                {m.last.costCents > 0 && <div><b>{money(m.last.costCents)}</b> <span className="dim">over {m.last.days} days</span></div>}
              </div> : <span className="muted">Two readings are needed to show use.</span>}
              {m.active && <div className="row"><input className="input" type="date" max={localDay()} style={{ width: 'auto' }} value={rd(m).day} onChange={(e) => setReading({ ...reading, [m.id]: { ...rd(m), day: e.target.value } })} />
                <input className="input" inputMode="decimal" placeholder={m.lastReading ? `Last ${num(m.lastReading.value)}` : 'Reading'} value={rd(m).value} onChange={(e) => setReading({ ...reading, [m.id]: { ...rd(m), value: e.target.value } })} />
                <button className="btn" disabled={rd(m).value === ''} onClick={() => save(m)}>Save</button></div>}
              {m.periods.length > 0 && <table className="list"><thead><tr><th>Period</th><th className="num">Use</th><th className="num">Per day</th><th className="num">Checks</th></tr></thead>
                <tbody>{m.periods.map((p: any) => <tr key={p.to}><td>{nice(p.from)} to {nice(p.to)}</td><td className="num">{num(p.usage)}</td><td className="num" style={{ color: p.spike ? 'var(--dirty)' : undefined }}><b>{num(p.perDay)}</b></td><td className="num">{p.checks}</td></tr>)}</tbody></table>}
            </div>
          </section>
        ))}</div>
      )}
      {edit && <MeterModal m={edit} onClose={() => setEdit(null)} />}
    </>
  );
}
function MeterModal({ m, onClose }: { m: any; onClose: () => void }) {
  const toast = useToast();
  const [v, setV] = useState({ name: m.name || '', kind: m.kind || 'electric', unit: m.unit || 'kWh', cost: m.costPerUnitCents ? String(m.costPerUnitCents) : '', active: m.active ?? true });
  const body = { name: v.name, kind: v.kind, unit: v.unit, costPerUnitCents: Number(v.cost || 0), active: v.active };
  const save = () => run(toast, api(m.id ? `/staff/meters/${m.id}` : '/staff/meters', { method: m.id ? 'PUT' : 'POST', body }), 'Saved').then((r) => { if (r) onClose(); });
  return (
    <Modal title={m.id ? m.name : 'Add meter'} onClose={onClose} width={440}>
      <div className="stack">
        <F label="Name"><input className="input" maxLength={40} value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} placeholder="Main electric" /></F>
        <div className="row"><F label="Kind"><select className="input" value={v.kind} onChange={(e) => setV({ ...v, kind: e.target.value, unit: { electric: 'kWh', gas: 'therms', water: 'gal' }[e.target.value as 'gas'] || v.unit })}>{MKINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></F>
          <F label="Unit" grow={false}><input className="input" style={{ width: 90 }} maxLength={12} value={v.unit} onChange={(e) => setV({ ...v, unit: e.target.value })} /></F>
          <F label="Cents per unit" grow={false}><input className="input" style={{ width: 100 }} inputMode="decimal" value={v.cost} onChange={(e) => setV({ ...v, cost: e.target.value })} placeholder="14.5" /></F></div>
        {m.id && <label className="row" style={{ gap: 8 }}><input type="checkbox" checked={v.active} onChange={(e) => setV({ ...v, active: e.target.checked })} /> Still in use</label>}
        <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={!v.name.trim() || !v.unit.trim()} onClick={save}>Save</button></div>
      </div>
    </Modal>
  );
}

/* ================= supplier contracts ================= */
const CSTAT: Record<string, [string, string]> = { expiring: ['Ending soon', 'amber'], active: ['Active', 'teal'], upcoming: ['Starts later', 'blue'], ended: ['Ended', ''] };
export function SupplierContracts() {
  const { can } = useCC();
  const toast = useToast();
  const [d] = useLive(['purchasing'], () => api('/staff/supplier-contracts'));
  const [edit, setEdit] = useState<any>(null);
  if (!d) return null;
  return (
    <>
      <PageHead title="Supplier contracts" sub="Agreed prices and end dates. Received orders billed above the agreed price are listed so you can ask for a credit, and you are told before a contract runs out.">
        <button className="btn primary" onClick={() => setEdit({})}>Add contract</button>
      </PageHead>
      <Stats items={[[d.contracts.filter((c: any) => c.status !== 'ended').length, 'contracts in force'], [d.expiring, 'ending soon'], [money(d.overCents), 'billed over agreed prices']]} />
      {!d.contracts.length ? <Empty title="No contracts yet">Add the deals you have with suppliers, with the prices you agreed.</Empty> : (
        <div className="stack">{d.contracts.map((c: any) => (
          <section key={c.id} className="panel">
            <div className="panel-h"><h3>{c.supplier}: {c.title} <span className={`chip ${CSTAT[c.status][1]}`}>{CSTAT[c.status][0]}</span></h3>
              <div className="row"><button className="btn sm ghost" onClick={() => setEdit(c)}>Edit</button>{can('owner') && <button className="btn sm ghost danger" onClick={() => confirm(`Delete "${c.title}"?`) && run(toast, api(`/staff/supplier-contracts/${c.id}`, { method: 'DELETE' }), 'Deleted')}>Delete</button>}</div></div>
            <div className="panel-b stack">
              <div className="dim" style={{ fontSize: 13 }}>{nice(c.startsOn)} to {nice(c.endsOn)}{c.daysLeft !== null && c.status !== 'upcoming' ? ` · ${c.daysLeft} days left` : ''}{c.note ? ` · ${c.note}` : ''}</div>
              <div className="grid-2" style={{ alignItems: 'start' }}>
                <table className="list"><thead><tr><th>Item</th><th className="num">Agreed</th></tr></thead>
                  <tbody>{c.prices.length ? c.prices.map((p: any) => <tr key={p.ingredientId}><td>{p.name}</td><td className="num">{money(Math.round(p.cents))}/{p.unit}</td></tr>) : <tr><td className="muted" colSpan={2}>No prices listed</td></tr>}</tbody></table>
                <table className="list"><thead><tr><th>Billed over</th><th className="num">Paid</th><th className="num">Over</th></tr></thead>
                  <tbody>{c.overcharges.length ? c.overcharges.slice(0, 8).map((o: any, i: number) => <tr key={i}><td>{o.ingredient}<div className="dim" style={{ fontSize: 12 }}>{nice(o.day)} · {o.qty}</div></td><td className="num">{money(Math.round(o.paidCents))} vs {money(Math.round(o.agreedCents))}</td><td className="num" style={{ color: 'var(--dirty)' }}><b>{money(o.overCents)}</b></td></tr>) : <tr><td className="muted" colSpan={3}>Every delivery matched the deal</td></tr>}</tbody></table>
              </div>
            </div>
          </section>
        ))}</div>
      )}
      {edit && <ContractModal c={edit} onClose={() => setEdit(null)} />}
    </>
  );
}
function ContractModal({ c, onClose }: { c: any; onClose: () => void }) {
  const toast = useToast();
  const [lists] = useLive([], () => api('/staff/ingredients'));
  const [v, setV] = useState({ supplierId: c.supplierId ? String(c.supplierId) : '', title: c.title || '', startsOn: c.startsOn || localDay(), endsOn: c.endsOn || localDay(365), noticeDays: String(c.noticeDays ?? 30), note: c.note || '' });
  const [prices, setPrices] = useState<{ ingredientId: string; price: string }[]>((c.prices || []).map((p: any) => ({ ingredientId: String(p.ingredientId), price: (p.cents / 100).toFixed(2) })));
  const body = { supplierId: Number(v.supplierId), title: v.title, startsOn: v.startsOn, endsOn: v.endsOn, noticeDays: Number(v.noticeDays || 0), note: v.note, prices: prices.filter((p) => p.ingredientId).map((p) => ({ ingredientId: Number(p.ingredientId), cents: dollars(p.price) })) };
  const save = () => run(toast, api(c.id ? `/staff/supplier-contracts/${c.id}` : '/staff/supplier-contracts', { method: c.id ? 'PUT' : 'POST', body }), 'Saved').then((r) => { if (r) onClose(); });
  return (
    <Modal title={c.id ? c.title : 'Add contract'} onClose={onClose} width={560}>
      <div className="stack">
        <div className="row"><F label="Supplier"><select className="input" value={v.supplierId} onChange={(e) => setV({ ...v, supplierId: e.target.value })}><option value="">Pick a supplier</option>{(lists?.suppliers || []).map((s: any) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></F>
          <F label="Name"><input className="input" maxLength={80} value={v.title} onChange={(e) => setV({ ...v, title: e.target.value })} placeholder="2027 produce pricing" /></F></div>
        <div className="row"><F label="Starts"><input className="input" type="date" value={v.startsOn} onChange={(e) => setV({ ...v, startsOn: e.target.value })} /></F>
          <F label="Ends"><input className="input" type="date" value={v.endsOn} onChange={(e) => setV({ ...v, endsOn: e.target.value })} /></F>
          <F label="Warn days before" grow={false}><input className="input" type="number" min={0} max={180} style={{ width: 90 }} value={v.noticeDays} onChange={(e) => setV({ ...v, noticeDays: e.target.value })} /></F></div>
        <div><div className="dim" style={{ fontSize: 13, marginBottom: 6 }}>Agreed prices (per the ingredient's unit)</div>
          <div className="stack" style={{ gap: 6 }}>{prices.map((p, i) => (
            <div key={i} className="row"><select className="input" value={p.ingredientId} onChange={(e) => setPrices(prices.map((x, j) => (j === i ? { ...x, ingredientId: e.target.value } : x)))}><option value="">Pick an item</option>{(lists?.ingredients || []).map((g: any) => <option key={g.id} value={g.id}>{g.name} ({g.unit})</option>)}</select>
              <input className="input" inputMode="decimal" style={{ width: 100 }} placeholder="$" value={p.price} onChange={(e) => setPrices(prices.map((x, j) => (j === i ? { ...x, price: e.target.value } : x)))} />
              <button className="btn sm ghost" onClick={() => setPrices(prices.filter((_, j) => j !== i))} aria-label="Remove">✕</button></div>
          ))}<button className="btn sm" style={{ alignSelf: 'start' }} onClick={() => setPrices([...prices, { ingredientId: '', price: '' }])}>Add item</button></div></div>
        <F label="Note"><input className="input" maxLength={500} value={v.note} onChange={(e) => setV({ ...v, note: e.target.value })} placeholder="Free delivery over $300" /></F>
        <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={!v.supplierId || !v.title.trim()} onClick={save}>Save</button></div>
      </div>
    </Modal>
  );
}

/* ================= settings ================= */
export function BackLinePanel({ f, setF }: { f: any; setF: any }) {
  return (
    <section className="panel"><div className="panel-h"><h3>No-shows and donations</h3></div><div className="panel-b stack">
      <div className="row">
        <F label="Flag guests after this many no-shows in a year (0 is off)"><input className="input" type="number" min={0} max={10} value={f.noshow_flag_count} onChange={(e) => setF({ ...f, noshow_flag_count: e.target.value })} /></F>
        <F label="Flagged guests booking online" grow={false}><select className="input" value={f.noshow_block} onChange={(e) => setF({ ...f, noshow_block: e.target.value })}><option value="0">Can still book</option><option value="1">Must call us</option></select></F>
      </div>
      <F label="Yearly giving budget ($, 0 is no limit)"><input className="input" inputMode="decimal" defaultValue={(Number(f.donation_budget_cents || 0) / 100).toString()} onChange={(e) => setF({ ...f, donation_budget_cents: String(dollars(e.target.value)) })} /></F>
      <span className="dim" style={{ fontSize: 12.5 }}>Managers cannot give past the budget. The owner can.</span>
    </div></section>
  );
}
