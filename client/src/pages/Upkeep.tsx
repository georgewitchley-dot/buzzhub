// Round 28: staff birthdays and anniversaries, equipment downtime that 86s its dishes, quoted versus actual
// waits, delivery check-in problems that become supplier credits, lost and found photos, missed temperature
// checks, and the guest card on the floor.
import { useEffect, useState } from 'react';
import { api, imageToPng, money } from '../lib';
import { Icon, Modal, useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';

const when = (sql: string) => (sql ? new Date(`${String(sql).replace(' ', 'T')}Z`).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
const nice = (d: string) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }) : '');
const dur = (m: number) => (m < 60 ? `${m} min` : m < 1440 ? `${Math.floor(m / 60)}h ${m % 60 ? `${m % 60}m` : ''}`.trim() : `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`);
const dollars = (v: any) => Math.round(Number(String(v).replace(/[^\d.-]/g, '') || 0) * 100);
const run = (toast: any, p: Promise<any>, ok?: string) => p.then((r) => { if (ok) toast(ok, 'ok'); return r; }).catch((e) => { toast(e.message, 'err'); });
const loc = () => localStorage.getItem('bh_loc') || '';
const img = (path: string, v = 0) => `/api${path}?${loc() ? `l=${encodeURIComponent(loc())}&` : ''}v=${v}`;
const Empty = ({ title, children }: { title: string; children?: any }) => <div className="panel empty"><b>{title}</b><span>{children}</span></div>;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const ord = (n: number) => `${n}${['th', 'st', 'nd', 'rd'][n % 100 > 10 && n % 100 < 14 ? 0 : n % 10 < 4 ? n % 10 : 0]}`;
const celebLine = (c: any) => (c.kind === 'birthday' ? `${c.name.split(' ')[0]}'s birthday` : `${c.name.split(' ')[0]}'s ${ord(c.years)} year here`);

/* ================= Birthdays and anniversaries ================= */
export function CelebrationsCard() {
  const [d] = useLive(['staff'], () => api('/staff/celebrations?days=14'), []);
  if (!d || !d.upcoming.length) return null;
  return (
    <section className="panel"><div className="panel-h"><h3 className="grow">Coming up for the team</h3><Icon name="star" size={16} /></div>
      <div className="panel-b stack" style={{ gap: 6 }}>{d.upcoming.slice(0, 6).map((c: any, i: number) => (
        <div key={i} className="row"><span className="grow">{c.kind === 'birthday' ? '🎂' : '🎉'} {celebLine(c)}</span><span className={c.inDays === 0 ? 'chip teal' : 'dim'}>{c.inDays === 0 ? 'Today' : c.inDays === 1 ? 'Tomorrow' : nice(c.date)}</span></div>
      ))}</div>
    </section>
  );
}

export function Celebrations() {
  const { can } = useCC();
  const toast = useToast();
  const [d, reload] = useLive(['staff'], () => api('/staff/celebrations?days=60'), []);
  const [edit, setEdit] = useState<any>(null);
  if (!d) return null;
  const save = () => {
    const birthday = edit.month && edit.day ? `${String(edit.month).padStart(2, '0')}-${String(edit.day).padStart(2, '0')}` : null;
    run(toast, api(`/staff/celebrations/${edit.userId}`, { method: 'PUT', body: { birthday, hiredOn: edit.hiredOn || null } }), 'Saved').then((r) => { if (r) { setEdit(null); reload(); } });
  };
  return (
    <>
      <PageHead title="Birthdays and anniversaries" sub="Never miss one. They show on the dashboard and in the pre-shift lineup on the day." />
      <div className="grid-2">
        <section className="panel"><div className="panel-h"><h3>Next 60 days</h3></div>
          {d.upcoming.length === 0 ? <div className="panel-b muted">{can('manager') ? 'Nothing coming up. Add birthdays and start dates on the right.' : 'Nothing coming up.'}</div> : (
            <table className="list"><tbody>{d.upcoming.map((c: any, i: number) => (
              <tr key={i}><td>{c.kind === 'birthday' ? '🎂' : '🎉'} {c.kind === 'birthday' ? `${c.name}'s birthday` : `${c.name}, ${c.years} year${c.years === 1 ? '' : 's'}`}</td><td className="num">{c.inDays === 0 ? <span className="chip teal">Today</span> : nice(c.date)}</td><td className="num dim">{c.inDays > 1 ? `in ${c.inDays} days` : ''}</td></tr>
            ))}</tbody></table>
          )}
        </section>
        {can('manager') && d.people && (
          <section className="panel"><div className="panel-h"><h3>The team</h3></div>
            <table className="list"><thead><tr><th>Name</th><th>Birthday</th><th>Started</th><th /></tr></thead><tbody>{d.people.map((p: any) => (
              <tr key={p.userId}><td>{p.name}</td><td>{p.birthday ? `${MONTHS[Number(p.birthday.slice(0, 2)) - 1].slice(0, 3)} ${Number(p.birthday.slice(3))}` : <span className="dim">not set</span>}</td><td>{p.hiredOn ? new Date(`${p.hiredOn}T12:00:00`).toLocaleDateString([], { month: 'short', year: 'numeric' }) : <span className="dim">not set</span>}</td>
                <td className="num"><button className="btn ghost sm" onClick={() => setEdit({ userId: p.userId, name: p.name, month: p.birthday ? Number(p.birthday.slice(0, 2)) : '', day: p.birthday ? Number(p.birthday.slice(3)) : '', hiredOn: p.hiredOn || '' })}>Edit</button></td></tr>
            ))}</tbody></table>
          </section>
        )}
      </div>
      {edit && (
        <Modal title={edit.name} onClose={() => setEdit(null)} width={420}>
          <div className="field"><span>Birthday (no year needed)</span><div className="row">
            <select className="input grow" value={edit.month} onChange={(e) => setEdit({ ...edit, month: e.target.value })} aria-label="Month"><option value="">Month</option>{MONTHS.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}</select>
            <input className="input" style={{ width: 90 }} type="number" min={1} max={31} placeholder="Day" value={edit.day} onChange={(e) => setEdit({ ...edit, day: e.target.value })} aria-label="Day" />
          </div></div>
          <label className="field"><span>Start date</span><input className="input" type="date" max={new Date().toLocaleDateString('en-CA')} value={edit.hiredOn} onChange={(e) => setEdit({ ...edit, hiredOn: e.target.value })} /></label>
          <div className="row" style={{ marginTop: 10 }}><button className="btn ghost" onClick={() => setEdit({ ...edit, month: '', day: '', hiredOn: '' })}>Clear both</button><span className="grow" /><button className="btn" onClick={() => setEdit(null)}>Cancel</button><button className="btn primary" onClick={save}>Save</button></div>
        </Modal>
      )}
    </>
  );
}

/* ================= Equipment downtime ================= */
export function useEquipmentDown() {
  const [d] = useLive(['equipment'], () => api('/staff/equipment-down'), []);
  return d || [];
}

export function DowntimeBox({ id, onChange }: { id: number; onChange?: () => void }) {
  const { can, settings } = useCC();
  const toast = useToast();
  const [d, reload] = useLive(['equipment', 'menu'], () => api(`/staff/equipment/${id}/downtime`), [id]);
  const [note, setNote] = useState('');
  const [cost, setCost] = useState('');
  const [pick, setPick] = useState<any>(null);
  const [menu, setMenu] = useState<any[]>([]);
  useEffect(() => { if (pick) api('/staff/menu').then((r) => setMenu(Array.isArray(r) ? r : r.items || [])).catch(() => {}); }, [!!pick]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!d) return null;
  const done = () => { setNote(''); setCost(''); reload(); onChange?.(); };
  const down = () => run(toast, api(`/staff/equipment/${id}/down`, { method: 'POST', body: note ? { note } : {} })).then((r) => { if (r) { toast(r.eightySixed.length ? `Marked down. 86'd: ${r.eightySixed.join(', ')}` : 'Marked out of service', 'ok'); done(); } });
  const up = () => run(toast, api(`/staff/equipment/${id}/up`, { method: 'POST', body: { ...(note ? { fixNote: note } : {}), ...(can('manager') && cost ? { costCents: dollars(cost) } : {}) } })).then((r) => { if (r) { toast(`Back in service after ${dur(r.minutes)}${r.restored.length ? `. Back on: ${r.restored.join(', ')}` : ''}`, 'ok'); done(); } });
  const saveItems = () => run(toast, api(`/staff/equipment/${id}/items`, { method: 'PUT', body: { itemIds: pick } }), 'Saved').then((r) => { if (r) { setPick(null); reload(); } });
  return (
    <div className={`downtime ${d.down ? 'is-down' : ''}`}>
      <div className="row"><b className="grow">{d.down ? `Out of service since ${when(d.since)}` : 'Working'}</b>{d.last90.count > 0 && <span className="dim" style={{ fontSize: 12.5 }}>Down {d.last90.count}× in 90 days, {dur(d.last90.minutes)} in all{can('manager') && d.last90.costCents ? `, ${money(d.last90.costCents, settings.currency)}` : ''}</span>}</div>
      <div className="row">
        <input className="input grow" placeholder={d.down ? 'What fixed it?' : "What's wrong?"} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
        {d.down && can('manager') && <input className="input" style={{ width: 100 }} inputMode="decimal" placeholder="Cost $" value={cost} onChange={(e) => setCost(e.target.value)} aria-label="Repair cost" />}
        {d.down ? <button className="btn primary" onClick={up}>Back in service</button> : <button className="btn danger" onClick={down}>Out of service</button>}
      </div>
      <div className="dim" style={{ fontSize: 12.5 }}>
        {d.items.length ? `When it's down, these come off the menu: ${d.items.map((i: any) => i.name).join(', ')}.` : 'No dishes linked. Link the dishes that need it and they come off the menu while it is down.'}
        {can('manager') && <button className="btn ghost sm" style={{ marginLeft: 6 }} onClick={() => setPick(d.items.map((i: any) => i.id))}>Choose dishes</button>}
      </div>
      {d.history.length > 0 && <details><summary className="dim" style={{ fontSize: 12.5, cursor: 'pointer' }}>Past outages</summary>
        <table className="list" style={{ fontSize: 13 }}><tbody>{d.history.map((x: any) => <tr key={x.id}><td>{when(x.downAt)}</td><td>{x.upAt ? dur(x.minutes) : <span className="chip rose">still down</span>}</td><td className="muted">{[x.note, x.fixNote].filter(Boolean).join(' → ')}</td>{can('manager') && <td className="num">{x.costCents ? money(x.costCents, settings.currency) : ''}</td>}</tr>)}</tbody></table>
      </details>}
      {pick && (
        <Modal title={`Dishes that need the ${d.name}`} onClose={() => setPick(null)} width={520}>
          <div className="row wrap" style={{ gap: 6, maxHeight: 360, overflow: 'auto' }}>{menu.map((m: any) => { const on = pick.includes(m.id); return (
            <label key={m.id} className={`chip ${on ? 'blue' : ''}`} style={{ cursor: 'pointer' }}><input type="checkbox" style={{ display: 'none' }} checked={on} onChange={() => setPick(on ? pick.filter((x: number) => x !== m.id) : [...pick, m.id])} />{m.name}</label>
          ); })}</div>
          <div className="row" style={{ marginTop: 12 }}><span className="grow" /><button className="btn" onClick={() => setPick(null)}>Cancel</button><button className="btn primary" onClick={saveItems}>Save</button></div>
        </Modal>
      )}
    </div>
  );
}

/* ================= Quoted versus actual waits ================= */
export function QuoteButton({ guest }: { guest: any }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  if (!open) return <button type="button" className="btn ghost sm" onClick={() => setOpen(true)}>Quote</button>;
  const set = (m: number) => run(toast, api(`/staff/guests/${guest.id}/quote`, { method: 'POST', body: { minutes: m } }), `Quoted ${m} min`).then(() => setOpen(false));
  return <span className="row" style={{ gap: 4 }}>{[5, 10, 15, 20, 30, 45].map((m) => <button key={m} type="button" className="btn sm" onClick={() => set(m)}>{m}</button>)}<button type="button" className="btn ghost sm" onClick={() => setOpen(false)}>×</button></span>;
}
export const recordQuote = (guestId: number, minutes: any) => (minutes === '' || minutes === undefined || minutes === null ? Promise.resolve() : api(`/staff/guests/${guestId}/quote`, { method: 'POST', body: { minutes: Number(minutes) } }).catch(() => {}));

export function WaitAccuracy() {
  const [days, setDays] = useState(30);
  const [d] = useLive(['guests'], () => api(`/staff/wait-accuracy?days=${days}`), [days]);
  if (!d) return null;
  const o = d.overall;
  const verdict = (x: any) => (x.avgOverBy > 5 ? <span className="chip rose">{x.avgOverBy} min longer</span> : x.avgOverBy < -5 ? <span className="chip amber">{-x.avgOverBy} min shorter</span> : <span className="chip teal">on target</span>);
  const hourLabel = (h: number) => new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: 'numeric' });
  return (
    <>
      <PageHead title="Wait times: quoted vs real" sub="How close the waits you tell guests are to how long they really wait. Quote a wait when you add a party to fill this in.">
        <select className="input" style={{ width: 140 }} value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="Period">{[7, 30, 90].map((n) => <option key={n} value={n}>Last {n} days</option>)}</select>
      </PageHead>
      {o.parties === 0 ? <Empty title="No quoted waits yet">When you add a party to the waitlist, pick the wait you told them. Once they're seated it shows up here.</Empty> : (
        <>
          <div className="grid-2" style={{ gridTemplateColumns: 'repeat(4, 1fr)', marginBottom: 16 }}>
            {[[o.parties, 'parties quoted'], [`${o.avgQuoted} min`, 'average quote'], [`${o.avgActual} min`, 'average real wait'], [`${o.withinPct}%`, 'within 5 minutes']].map(([v, l]) => <section key={l as string} className="panel stat"><b>{v}</b><span>{l}</span></section>)}
          </div>
          <p className="muted">{o.longerPct}% waited more than 5 minutes longer than told, {o.shorterPct}% were seated more than 5 minutes early. {o.avgOverBy > 0 ? `Add about ${Math.round(o.avgOverBy)} minutes to your quotes.` : o.avgOverBy < -2 ? `You could quote about ${Math.round(-o.avgOverBy)} minutes less.` : 'Your quotes are about right.'}</p>
          <div className="grid-2">
            <section className="panel"><div className="panel-h"><h3>By host</h3></div><table className="list"><thead><tr><th>Host</th><th>Parties</th><th>Within 5 min</th><th /></tr></thead><tbody>{d.byHost.map((x: any) => <tr key={x.name}><td>{x.name}</td><td className="num">{x.parties}</td><td className="num">{x.withinPct}%</td><td>{verdict(x)}</td></tr>)}</tbody></table></section>
            <section className="panel"><div className="panel-h"><h3>By party size</h3></div><table className="list"><thead><tr><th>Size</th><th>Parties</th><th>Quoted</th><th>Real</th><th /></tr></thead><tbody>{d.bySize.map((x: any) => <tr key={x.size}><td>{x.size}</td><td className="num">{x.parties}</td><td className="num">{x.avgQuoted}</td><td className="num">{x.avgActual}</td><td>{verdict(x)}</td></tr>)}</tbody></table></section>
          </div>
          <div className="grid-2" style={{ marginTop: 16 }}>
            <section className="panel"><div className="panel-h"><h3>By time of day</h3></div><table className="list"><tbody>{d.byHour.map((x: any) => <tr key={x.hour}><td>{hourLabel(x.hour)}</td><td className="num">{x.parties} {x.parties === 1 ? "party" : "parties"}</td><td>{verdict(x)}</td></tr>)}</tbody></table></section>
            <section className="panel"><div className="panel-h"><h3>Latest</h3></div><table className="list"><thead><tr><th>Guest</th><th>Told</th><th>Waited</th><th>Host</th></tr></thead><tbody>{d.recent.map((x: any, i: number) => <tr key={i}><td>{x.name} <span className="dim">({x.partySize})</span></td><td className="num">{x.quoted}</td><td className="num">{x.actual}</td><td className="muted">{x.host || ''}</td></tr>)}</tbody></table></section>
          </div>
        </>
      )}
    </>
  );
}

/* ================= Delivery check-in problems ================= */
const KINDS: [string, string][] = [['short', 'Short'], ['damaged', 'Damaged'], ['wrong', 'Wrong item'], ['quality', 'Poor quality']];
export function DeliveryCheck({ po, onClose }: { po: any; onClose: () => void }) {
  const toast = useToast();
  const { settings } = useCC();
  const [list, reload] = useLive(['purchasing'], () => api(`/staff/purchase-orders/${po.id}/issues`), [po.id]);
  const [f, setF] = useState<any>({ lineId: po.lines[0]?.id, kind: 'short', qty: '1', note: '', photo: '' });
  const line = po.lines.find((l: any) => l.id === Number(f.lineId)) || po.lines[0];
  const add = () => run(toast, api(`/staff/purchase-orders/${po.id}/issues`, { method: 'POST', body: { lineId: Number(f.lineId), kind: f.kind, qty: Number(f.qty), ...(f.note ? { note: f.note } : {}), ...(f.photo ? { photo: f.photo } : {}) } }))
    .then((r) => { if (r) { toast(`Logged. Ask ${po.supplier?.name || 'the supplier'} for ${money(r.creditCents, settings.currency)}.`, 'ok'); setF({ ...f, qty: '1', note: '', photo: '' }); reload(); } });
  return (
    <Modal title={`Problems with order ${po.id}`} onClose={onClose} width={600}>
      <p className="muted" style={{ margin: 0, fontSize: 14 }}>Log anything short, damaged or wrong as you check the delivery in. Add a photo for proof. Each one waits in Delivery problems until the supplier credits it.</p>
      <div className="row wrap">
        <label className="field grow"><span>Item</span><select className="input" value={f.lineId} onChange={(e) => setF({ ...f, lineId: e.target.value })}>{po.lines.map((l: any) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></label>
        <label className="field"><span>How many {line?.unit}</span><input className="input" style={{ width: 90 }} inputMode="decimal" value={f.qty} onChange={(e) => setF({ ...f, qty: e.target.value })} /></label>
      </div>
      <div className="seg" style={{ width: '100%' }}>{KINDS.map(([k, l]) => <button key={k} type="button" aria-pressed={f.kind === k} onClick={() => setF({ ...f, kind: k })}>{l}</button>)}</div>
      <input className="input" placeholder="Note (crushed box, 2 cases instead of 3)" maxLength={300} value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} />
      <div className="row">
        <label className="btn ghost"><input type="file" accept="image/*" capture="environment" style={{ display: 'none' }} onChange={(e) => { const file = e.target.files?.[0]; if (file) imageToPng(file, 1000, 'image/jpeg').then((photo) => setF({ ...f, photo })).catch(() => toast('That picture could not be read', 'err')); }} /><Icon name="plus" size={14} />{f.photo ? 'Photo added' : 'Add a photo'}</label>
        {f.photo && <img src={f.photo} alt="" style={{ height: 40, borderRadius: 6 }} />}
        <span className="grow" /><span className="dim">Credit about {money(Math.round(Number(f.qty || 0) * (line?.cost_cents || 0)), settings.currency)}</span>
        <button className="btn primary" disabled={!(Number(f.qty) > 0)} onClick={add}>Log problem</button>
      </div>
      {list?.length > 0 && <table className="list" style={{ fontSize: 13.5 }}><tbody>{list.map((x: any) => <tr key={x.id}><td>{x.qty} {x.unit} {x.ingredient}</td><td>{KINDS.find((k) => k[0] === x.kind)?.[1]}</td><td className="num">{money(x.creditCents, settings.currency)}</td><td><span className={`chip ${x.status === 'credited' ? 'teal' : x.status === 'declined' ? '' : 'amber'}`}>{x.status === 'open' ? 'waiting' : x.status}</span></td></tr>)}</tbody></table>}
    </Modal>
  );
}

export function DeliveryProblems() {
  const { settings } = useCC();
  const toast = useToast();
  const [all, setAll] = useState(false);
  const [d, reload] = useLive(['purchasing'], () => api(`/staff/delivery-issues${all ? '?status=all' : ''}`), [all]);
  const [res, setRes] = useState<any>(null);
  const [photo, setPhoto] = useState<number | null>(null);
  if (!d) return null;
  const cur = settings.currency;
  const open = d.list.filter((x: any) => x.status === 'open');
  const bySup = new Map<string, any[]>(); for (const x of open) { const k = x.supplier?.name || 'No supplier'; bySup.set(k, [...(bySup.get(k) || []), x]); }
  const mail = (name: string, rows: any[]) => {
    const to = rows[0].supplier?.email || '';
    const body = `Hello ${name},\n\nWe had these problems with recent deliveries and would like a credit:\n\n${rows.map((x) => `- Order ${x.poId}: ${x.qty} ${x.unit} ${x.ingredient}, ${KINDS.find((k) => k[0] === x.kind)?.[1].toLowerCase()}${x.note ? ` (${x.note})` : ''}: ${money(x.creditCents, cur)}`).join('\n')}\n\nTotal: ${money(rows.reduce((a, x) => a + x.creditCents, 0), cur)}\n\nThank you,\n${settings.business_name}`;
    window.location.href = `mailto:${encodeURIComponent(to)}?subject=${encodeURIComponent(`Credit request from ${settings.business_name}`)}&body=${encodeURIComponent(body)}`;
  };
  const resolve = () => run(toast, api(`/staff/delivery-issues/${res.id}/resolve`, { method: 'POST', body: { status: res.status, ...(res.note ? { note: res.note } : {}), ...(res.status === 'credited' && res.amount !== '' ? { creditCents: dollars(res.amount) } : {}) } }))
    .then((r) => { if (r) { toast(r.creditId ? 'Credit added. Apply it on their next bill in Supplier bills.' : 'Closed', 'ok'); setRes(null); reload(); } });
  return (
    <>
      <PageHead title="Delivery problems" sub="Short, damaged and wrong items from deliveries, with photos, until the supplier credits you.">
        <label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />Show settled ones</label>
      </PageHead>
      <div className="grid-2" style={{ gridTemplateColumns: 'repeat(3, 1fr)', marginBottom: 16 }}>
        <section className="panel stat"><b>{d.totals.openCount}</b><span>waiting on a credit</span></section>
        <section className="panel stat"><b>{money(d.totals.openCents, cur)}</b><span>owed to you</span></section>
        <section className="panel stat"><b>{money(d.totals.creditedCents90, cur)}</b><span>credited in 90 days</span></section>
      </div>
      {[...bySup.entries()].map(([name, rows]) => (
        <div key={name} className="panel" style={{ padding: '10px 16px', marginBottom: 10 }}><div className="row"><b className="grow">{name}: {rows.length} waiting, {money(rows.reduce((a, x) => a + x.creditCents, 0), cur)}</b><button className="btn sm" onClick={() => mail(name, rows)}>Email a credit request</button></div></div>
      ))}
      {d.list.length === 0 ? <Empty title="No problems logged">When a delivery arrives short or damaged, open the order in Purchasing and tap Problems.</Empty> : (
        <section className="panel"><table className="list"><thead><tr><th>When</th><th>Supplier</th><th>Item</th><th>Problem</th><th>Credit</th><th /></tr></thead><tbody>{d.list.map((x: any) => (
          <tr key={x.id}><td>{when(x.at)}<div className="dim" style={{ fontSize: 12 }}>Order {x.poId}</div></td><td>{x.supplier?.name}</td><td>{x.qty} {x.unit} {x.ingredient}</td>
            <td>{KINDS.find((k) => k[0] === x.kind)?.[1]}{x.note && <div className="dim" style={{ fontSize: 12 }}>{x.note}</div>}{x.photo && <button className="btn ghost sm" onClick={() => setPhoto(x.id)}>Photo</button>}</td>
            <td className="num">{money(x.creditCents, cur)}</td>
            <td className="num">{x.status === 'open' ? <><button className="btn sm primary" onClick={() => setRes({ id: x.id, status: 'credited', amount: (x.creditCents / 100).toFixed(2), note: '' })}>Credited</button> <button className="btn sm ghost" onClick={() => setRes({ id: x.id, status: 'declined', amount: '', note: '' })}>Declined</button></>
              : <span className={`chip ${x.status === 'credited' ? 'teal' : ''}`}>{x.status}{x.resolvedNote ? `: ${x.resolvedNote}` : ''}</span>}</td></tr>
        ))}</tbody></table></section>
      )}
      {res && (
        <Modal title={res.status === 'credited' ? 'They credited it' : 'They declined it'} onClose={() => setRes(null)} width={420}>
          {res.status === 'credited' && <label className="field"><span>Credit amount ($)</span><input className="input" inputMode="decimal" value={res.amount} onChange={(e) => setRes({ ...res, amount: e.target.value })} /></label>}
          <label className="field"><span>Note</span><input className="input" maxLength={300} value={res.note} onChange={(e) => setRes({ ...res, note: e.target.value })} placeholder={res.status === 'credited' ? 'Credit memo 4471' : 'Said it left them fine'} /></label>
          {res.status === 'credited' && <p className="dim" style={{ fontSize: 12.5 }}>This adds a supplier credit you can take off their next bill.</p>}
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setRes(null)}>Cancel</button><button className="btn primary" onClick={resolve}>Save</button></div>
        </Modal>
      )}
      {photo && <Modal title="Photo" onClose={() => setPhoto(null)} width={640}><img src={img(`/staff/delivery-issues/${photo}/photo`)} alt="Delivery problem" style={{ maxWidth: '100%', borderRadius: 8 }} /></Modal>}
    </>
  );
}

/* ================= Lost and found photos ================= */
export function useLostPhotos() {
  const [d, reload] = useLive(['office'], () => api('/staff/office/lost-photos'), []);
  return [new Set<number>(d || []), reload] as const;
}
export function LostPhoto({ id, has, onChange }: { id: number; has: boolean; onChange: () => void }) {
  const toast = useToast();
  const [v, setV] = useState(0);
  const [big, setBig] = useState(false);
  const up = (file?: File) => { if (!file) return; imageToPng(file, 900, 'image/jpeg').then((image) => run(toast, api(`/staff/office/lost/${id}/photo`, { method: 'PUT', body: { image } }), 'Photo added')).then(() => { setV(Date.now()); onChange(); }).catch(() => toast('That picture could not be read', 'err')); };
  return (
    <>
      {has ? <button type="button" className="lost-thumb" onClick={() => setBig(true)} aria-label="See photo"><img src={img(`/staff/office/lost/${id}/photo`, v)} alt="" /></button>
        : <label className="btn ghost sm" title="Add a photo"><input type="file" accept="image/*" capture="environment" style={{ display: 'none' }} onChange={(e) => up(e.target.files?.[0])} /><Icon name="plus" size={14} />Photo</label>}
      {big && <Modal title="Photo" onClose={() => setBig(false)} width={560}><img src={img(`/staff/office/lost/${id}/photo`, v)} alt="" style={{ maxWidth: '100%', borderRadius: 8 }} />
        <div className="row" style={{ marginTop: 10 }}><button className="btn ghost" onClick={() => run(toast, api(`/staff/office/lost/${id}/photo`, { method: 'DELETE' }), 'Photo removed').then(() => { setBig(false); onChange(); })}>Remove photo</button></div></Modal>}
    </>
  );
}

/* ================= Missed temperature checks ================= */
export function TempOverdue() {
  const [d] = useLive(['checklists'], () => api('/staff/temps/overdue'), []);
  if (!d || !d.everyHours || !d.overdue.length) return null;
  return (
    <div className="panel" style={{ padding: '10px 16px', marginBottom: 12, borderLeft: '4px solid var(--rose, #f56565)' }}>
      <b>Temperature checks due:</b> {d.overdue.map((u: any) => `${u.name} (${u.hoursSince === null ? 'never checked' : `${u.hoursSince}h ago`})`).join(', ')}. <span className="muted">Check every {d.everyHours} hours.</span>
    </div>
  );
}

/* ================= The guest card on the floor ================= */
export function TableGuestCard({ tableId }: { tableId: number }) {
  const [card, setCard] = useState<any>(null);
  useEffect(() => {
    let live = true;
    api(`/staff/tables/${tableId}/guest`).then((g) => (g.customerId ? api(`/staff/customers/${g.customerId}/card`) : null)).then((c) => { if (live) setCard(c); }).catch(() => {});
    return () => { live = false; };
  }, [tableId]);
  if (!card) return null;
  const allergy = (card.tags || []).filter((t: string) => /allerg|free|vegan|celiac|dairy|lactose|nut|shellfish/i.test(t));
  return (
    <div className="guest-card">
      <div className="row"><b className="grow">{card.name}</b><span className="chip">{card.visits} visit{card.visits === 1 ? '' : 's'}</span>{card.birthdayToday && <span className="chip teal">Birthday today</span>}</div>
      {allergy.length > 0 && <div><span className="chip rose">{allergy.join(', ')}</span></div>}
      {card.notes && <div className="muted" style={{ fontSize: 13.5 }}>{card.notes}</div>}
      {card.usual?.length > 0 && <div className="dim" style={{ fontSize: 13 }}>Usually orders: {card.usual.map((u: any) => u.name || u).join(', ')}</div>}
    </div>
  );
}

/* ================= Settings panel ================= */
export function UpkeepPanel({ f, setF }: { f?: any; setF?: any }) {
  return (
    <section className="panel"><div className="panel-h"><h3>Temperature checks and team days</h3></div><div className="panel-b stack">
      <label className="field"><span>Alert managers when a fridge or freezer hasn't been checked for (hours, 0 = off)</span><input className="input" type="number" min={0} max={24} value={f.temp_check_hours} onChange={(e) => setF({ ...f, temp_check_hours: e.target.value })} /></label>
      <label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={f.celebrate_lineup !== '0'} onChange={(e) => setF({ ...f, celebrate_lineup: e.target.checked ? '1' : '0' })} />Show birthdays and work anniversaries in the pre-shift lineup</label>
    </div></section>
  );
}
