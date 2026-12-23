// Round 25: back office — permits, contacts, lost and found, keys and gear, price history, closed days,
// staff quizzes, guest watch list, privacy requests. Also the settings panels for hours and backups.
import { useEffect, useRef, useState } from 'react';
import { api, money } from '../lib';
import { Icon, Modal, useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';
import { LostPhoto, useLostPhotos } from './Upkeep';

const dollars = (v) => Math.round(Number(String(v).replace(/[^\d.-]/g, '') || 0) * 100);
const day = (sql) => (sql ? new Date(`${String(sql).replace(' ', 'T')}Z`).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }) : '');
const nice = (d) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }) : '');
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : '');
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const PERMIT_KINDS = ['license', 'permit', 'insurance', 'inspection', 'lease', 'other'];
const CONTACT_KINDS = ['repair', 'supplier', 'utility', 'landlord', 'security', 'tech', 'other'];
const GEAR_KINDS = ['key', 'fob', 'alarm_code', 'device', 'radio', 'uniform', 'tool', 'other'];
const GEAR_LABEL = { key: 'Key', fob: 'Fob or card', alarm_code: 'Alarm code', device: 'Device', radio: 'Radio', uniform: 'Uniform', tool: 'Tool', other: 'Other' };

const TABS = [
  { k: 'contacts', l: 'Contacts', min: 'staff' }, { k: 'lost', l: 'Lost and found', min: 'staff' }, { k: 'gear', l: 'Keys and gear', min: 'staff' },
  { k: 'quizzes', l: 'Quizzes', min: 'staff' }, { k: 'closed', l: 'Closed days', min: 'staff' }, { k: 'permits', l: 'Licenses and permits', min: 'manager' },
  { k: 'prices', l: 'Price history', min: 'manager' }, { k: 'watch', l: 'Watch list', min: 'manager' }, { k: 'privacy', l: 'Privacy requests', min: 'owner' },
];

export function Office() {
  const { can } = useCC();
  const [sum] = useLive(['office'], () => api('/staff/office/summary'));
  const tabs = TABS.filter((t) => can(t.min));
  const [tab, setTab] = useState(() => { const h = window.location.hash.slice(1); return tabs.some((t) => t.k === h) ? h : 'contacts'; });
  const go = (k) => { setTab(k); window.history.replaceState(null, '', `#${k}`); };
  const badge = (k) => {
    if (!sum) return null;
    const n = { lost: sum.lostOverdue, gear: sum.myGear, quizzes: sum.quizzesToDo, permits: sum.permitsSoon + sum.permitsExpired }[k];
    return n ? <span className={`chip ${k === 'permits' && sum.permitsExpired ? 'rose' : 'amber'}`} style={{ marginLeft: 6, padding: '0 7px' }}>{n}</span> : null;
  };
  return (
    <>
      <PageHead title="Back office" sub="The paperwork side of the business: who to call, what was left behind, who has the keys, renewals, training and records.">
        {sum?.today && <span className={`chip ${sum.today.closed ? 'rose' : 'teal'}`}>{sum.today.closed ? `Closed today${sum.today.reason ? `: ${sum.today.reason}` : ''}` : sum.today.open ? `Open today ${sum.today.open}–${sum.today.close}` : 'Open today'}</span>}
      </PageHead>
      <div className="seg office-tabs" role="tablist">{tabs.map((t) => <button key={t.k} role="tab" aria-pressed={tab === t.k} onClick={() => go(t.k)}>{t.l}{badge(t.k)}</button>)}</div>
      <div style={{ marginTop: 16 }}>
        {tab === 'contacts' && <Contacts />}
        {tab === 'lost' && <Lost />}
        {tab === 'gear' && <Gear />}
        {tab === 'quizzes' && <Quizzes />}
        {tab === 'closed' && <Closed />}
        {tab === 'permits' && can('manager') && <Permits />}
        {tab === 'prices' && can('manager') && <Prices />}
        {tab === 'watch' && can('manager') && <Watch />}
        {tab === 'privacy' && can('owner') && <Privacy />}
      </div>
    </>
  );
}

const Empty = ({ title, children }) => <div className="panel empty"><b>{title}</b><span>{children}</span></div>;
const run = (toast, p, ok?) => p.then(() => ok && toast(ok, 'ok')).catch((e) => toast(e.message, 'err'));

/* ===== contacts ===== */
function Contacts() {
  const { can } = useCC(); const toast = useToast();
  const [list] = useLive(['office'], () => api('/staff/office/contacts'));
  const [edit, setEdit] = useState(null);
  if (!list) return null;
  const save = () => run(toast, api(edit.id ? `/staff/office/contacts/${edit.id}` : '/staff/office/contacts', { method: edit.id ? 'PUT' : 'POST', body: { name: edit.name, company: edit.company || undefined, category: edit.category || 'other', phone: edit.phone || undefined, email: edit.email || undefined, notes: edit.notes || undefined, emergency: Boolean(edit.emergency) } }).then(() => setEdit(null)), 'Saved');
  return (
    <div className="stack">
      {can('manager') && <div className="row"><span className="muted grow" style={{ fontSize: 14 }}>The plumber, alarm company, landlord and POS support, one tap away for whoever is on shift.</span><button className="btn primary" onClick={() => setEdit({ name: '', category: 'repair' })}><Icon name="plus" size={16} />Add a contact</button></div>}
      {list.length === 0 && <Empty title="No contacts yet">Add the people you call when something breaks, so the team isn't searching at 11 pm.</Empty>}
      <div className="grid-2">{list.map((c) => (
        <section key={c.id} className="panel"><div className="panel-h"><h3 className="grow">{c.name}</h3>{c.emergency ? <span className="chip rose">Emergency</span> : null}<span className="chip">{cap(c.category)}</span></div>
          <div className="panel-b stack" style={{ gap: 8 }}>
            {c.company && <span className="muted">{c.company}</span>}
            <div className="row wrap">{c.phone && <a className="btn sm" href={`tel:${c.phone.replace(/[^\d+]/g, '')}`}><Icon name="phone" size={15} />{c.phone}</a>}{c.email && <a className="btn sm ghost" href={`mailto:${c.email}`}>{c.email}</a>}</div>
            {c.notes && <span className="dim" style={{ fontSize: 13.5 }}>{c.notes}</span>}
            {can('manager') && <div className="row"><button className="btn sm ghost" onClick={() => setEdit({ ...c, emergency: Boolean(c.emergency) })}>Edit</button><button className="btn sm ghost" onClick={() => confirm(`Remove ${c.name}?`) && run(toast, api(`/staff/office/contacts/${c.id}`, { method: 'DELETE' }))}>Remove</button></div>}
          </div></section>
      ))}</div>
      {edit && <Modal title={edit.id ? `Edit ${edit.name}` : 'Add a contact'} onClose={() => setEdit(null)} width={520}>
        <div className="row"><label className="field grow"><span>Name</span><input className="input" value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} maxLength={80} placeholder="Joe's Plumbing" /></label>
          <label className="field"><span>Kind</span><select className="input" value={edit.category} onChange={(e) => setEdit({ ...edit, category: e.target.value })}>{CONTACT_KINDS.map((k) => <option key={k} value={k}>{cap(k)}</option>)}</select></label></div>
        <label className="field"><span>Company (optional)</span><input className="input" value={edit.company || ''} onChange={(e) => setEdit({ ...edit, company: e.target.value })} maxLength={80} /></label>
        <div className="row"><label className="field grow"><span>Phone</span><input className="input" type="tel" value={edit.phone || ''} onChange={(e) => setEdit({ ...edit, phone: e.target.value })} maxLength={30} /></label><label className="field grow"><span>Email</span><input className="input" type="email" value={edit.email || ''} onChange={(e) => setEdit({ ...edit, email: e.target.value })} maxLength={120} /></label></div>
        <label className="field"><span>Notes (account number, gate code, hours)</span><input className="input" value={edit.notes || ''} onChange={(e) => setEdit({ ...edit, notes: e.target.value })} maxLength={500} /></label>
        <label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={edit.emergency} onChange={(e) => setEdit({ ...edit, emergency: e.target.checked })} />Show at the top as an emergency contact</label>
        <button className="btn primary lg block" disabled={!edit.name.trim()} onClick={save}>Save</button>
      </Modal>}
    </div>
  );
}

/* ===== lost and found ===== */
function Lost() {
  const { can, settings } = useCC(); const toast = useToast();
  const [status, setStatus] = useState('held');
  const [list] = useLive(['office'], () => api(`/staff/office/lost?status=${status}`), [status]);
  const [photos, reloadPhotos] = useLostPhotos();
  const [add, setAdd] = useState({ description: '', foundWhere: '' });
  const [claim, setClaim] = useState(null);
  if (!list) return null;
  const log = () => run(toast, api('/staff/office/lost', { method: 'POST', body: { description: add.description, foundWhere: add.foundWhere || undefined } }).then(() => setAdd({ description: '', foundWhere: '' })), 'Logged');
  return (
    <div className="stack">
      <section className="panel"><div className="panel-b row wrap">
        <input className="input grow" placeholder="What was found? (black umbrella, iPhone in a blue case)" value={add.description} onChange={(e) => setAdd({ ...add, description: e.target.value })} maxLength={200} />
        <input className="input" style={{ width: 180 }} placeholder="Where (table 4)" value={add.foundWhere} onChange={(e) => setAdd({ ...add, foundWhere: e.target.value })} maxLength={80} />
        <button className="btn primary" disabled={!add.description.trim()} onClick={log}>Log it</button>
      </div></section>
      <div className="seg">{[['held', 'Holding'], ['claimed', 'Returned'], ['disposed', 'Donated or discarded'], ['all', 'Everything']].map(([k, l]) => <button key={k} aria-pressed={status === k} onClick={() => setStatus(k)}>{l}</button>)}</div>
      {list.length === 0 && <Empty title="Nothing here">Items you log stay here until the owner picks them up. After {settings.lost_keep_days || 30} days a manager can donate or discard them.</Empty>}
      {list.length > 0 && <section className="panel"><table className="list"><thead><tr><th>Item</th><th>Found</th><th>By</th><th>Status</th><th /></tr></thead><tbody>{list.map((l) => (
        <tr key={l.id}><td><div className="row" style={{ gap: 10 }}><LostPhoto id={l.id} has={photos.has(l.id)} onChange={reloadPhotos} /><div><b>{l.description}</b>{l.found_where && <div className="dim" style={{ fontSize: 12.5 }}>{l.found_where}</div>}</div></div></td>
          <td>{day(l.found_at)}<div className="dim" style={{ fontSize: 12.5 }}>{l.days_held} day{l.days_held === 1 ? '' : 's'}</div></td><td className="muted">{l.found_by_name}</td>
          <td>{l.status === 'held' ? (l.overdue ? <span className="chip amber">Past {settings.lost_keep_days || 30} days</span> : <span className="chip">Holding</span>) : l.status === 'claimed' ? <span className="chip teal">Returned to {l.claimed_name}</span> : <span className="chip">{cap(l.closed_how)}</span>}</td>
          <td className="num">{l.status === 'held' && <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn sm" onClick={() => setClaim({ id: l.id, what: l.description, name: '', contact: '' })}>Returned</button>
            {can('manager') && <select className="input" style={{ width: 120, height: 32 }} value="" aria-label="Dispose" onChange={(e) => e.target.value && run(toast, api(`/staff/office/lost/${l.id}/dispose`, { method: 'POST', body: { how: e.target.value } }))}><option value="">Close out…</option><option value="donated">Donated</option><option value="discarded">Discarded</option><option value="kept">Kept by staff</option></select>}</div>}</td></tr>
      ))}</tbody></table></section>}
      {claim && <Modal title={`Return: ${claim.what}`} onClose={() => setClaim(null)} width={440}>
        <label className="field"><span>Who picked it up?</span><input className="input" value={claim.name} onChange={(e) => setClaim({ ...claim, name: e.target.value })} maxLength={60} autoFocus /></label>
        <label className="field"><span>Phone or email (optional)</span><input className="input" value={claim.contact} onChange={(e) => setClaim({ ...claim, contact: e.target.value })} maxLength={80} /></label>
        <span className="dim" style={{ fontSize: 12.5 }}>Ask them to describe it first, and check an ID for phones, wallets and keys.</span>
        <button className="btn primary lg block" disabled={!claim.name.trim()} onClick={() => run(toast, api(`/staff/office/lost/${claim.id}/claim`, { method: 'POST', body: { name: claim.name, contact: claim.contact || undefined } }).then(() => setClaim(null)), 'Marked as returned')}>Mark as returned</button>
      </Modal>}
    </div>
  );
}

/* ===== key check-in (every 3 months) ===== */
const STATE_CHIP = { confirmed: ['teal', 'Confirmed'], waiting: ['blue', 'Waiting for an answer'], late: ['amber', 'No answer after a week'], gone: ['rose', 'Says they don’t have it'], not_asked: ['', 'Not asked yet'] };
const gearLabel = (g) => (g.kind === 'alarm_code' ? `The code for ${g.name}` : g.name);
function MyKeyCheck() {
  const toast = useToast();
  const [list] = useLive(['office'], () => api('/staff/office/gear/checkin/mine'));
  if (!list?.length) return null;
  const answer = (g, have) => run(toast, api(`/staff/office/gear/loans/${g.loanId}/answer`, { method: 'POST', body: { have } }), have ? 'Thanks. Noted that you still have it.' : 'Thanks. A manager will follow up.');
  return (
    <section className="panel" style={{ borderColor: 'var(--amber, #f59e0b)' }}><div className="panel-h"><h3 className="grow">Key check-in</h3></div>
      <div className="panel-b stack" style={{ gap: 8 }}><span className="muted" style={{ fontSize: 14 }}>Do you still have:</span>
        {list.map((g) => <div key={g.loanId} className="row wrap" style={{ fontSize: 14 }}><b className="grow">{gearLabel(g)}{g.tag && <span className="dim" style={{ fontWeight: 500 }}> · {g.tag}</span>}</b>
          <button className="btn sm primary" onClick={() => answer(g, true)}>Yes</button><button className="btn sm ghost" onClick={() => answer(g, false)}>Not anymore</button></div>)}
      </div></section>
  );
}
function KeyCheckManager() {
  const toast = useToast();
  const [d] = useLive(['office', 'settings'], () => api('/staff/office/gear/checkin'));
  const [all, setAll] = useState(false);
  if (!d || !d.items.length) return null;
  const attention = d.items.filter((x) => x.state === 'gone' || x.state === 'late');
  const shown = all ? d.items : attention;
  const askNow = () => confirm('Ask everyone now to confirm the keys, fobs and codes they hold?') && run(toast, api('/staff/office/gear/checkin', { method: 'POST' }).then((r) => toast(`Asked about ${r.asked} item${r.asked === 1 ? '' : 's'}. People see it after their PIN.`, 'ok')));
  return (
    <section className="panel"><div className="panel-h"><h3 className="grow">Key check-in</h3>
      {d.counts.gone > 0 && <span className="chip rose">{d.counts.gone} not anymore</span>}{d.counts.late > 0 && <span className="chip amber">{d.counts.late} no answer</span>}{d.counts.waiting > 0 && <span className="chip blue">{d.counts.waiting} waiting</span>}</div>
      <div className="panel-b stack" style={{ gap: 8 }}>
        <div className="row wrap"><span className="muted grow" style={{ fontSize: 13.5 }}>
          {d.on ? `Every 3 months, everyone who holds something confirms they still have it after their PIN.` : 'The 3-month check-in is turned off (Settings, Back office).'}
          {d.lastRound ? ` Last asked ${day(d.lastRound.openedAt)}${d.lastRound.by ? ` by ${d.lastRound.by}` : ''}.` : ' Nobody has been asked yet.'}
          {d.nextRound ? ` Next: ${nice(d.nextRound)}.` : ''} Managers hear about anyone who hasn’t answered after {d.lateDays} days.</span>
          <button className="btn sm" onClick={askNow}>Ask everyone now</button></div>
        {shown.length === 0 ? <span className="dim" style={{ fontSize: 13.5 }}>Nothing needs you right now.</span> : (
          <table className="list"><thead><tr><th>Person</th><th>Item</th><th>Last confirmed</th><th>Status</th><th /></tr></thead><tbody>{shown.map((x) => (
            <tr key={x.loanId}><td><b>{x.userName}</b>{!x.userActive && <div className="dim" style={{ fontSize: 12 }}>No longer works here</div>}</td><td>{gearLabel(x)}{x.tag && <span className="dim"> · {x.tag}</span>}</td>
              <td className="muted">{x.confirmedAt ? day(x.confirmedAt) : 'Never'}</td>
              <td><span className={`chip ${STATE_CHIP[x.state][0]}`}>{STATE_CHIP[x.state][1]}</span>{x.daysWaiting > 0 && <div className="dim" style={{ fontSize: 12 }}>Asked {x.daysWaiting} day{x.daysWaiting === 1 ? '' : 's'} ago</div>}</td>
              <td className="num">{x.state !== 'gone' && <button className="btn sm ghost" onClick={() => confirm(`Mark ${gearLabel(x)} as lost? ${LOCK_KINDS.includes(x.kind) ? 'BuzzHub will add it to “Locks and codes to change”.' : ''}`) && run(toast, api(`/staff/office/gear/loans/${x.loanId}/lost`, { method: 'POST' }), 'Marked as lost')}>Lost</button>}
                {x.state === 'gone' && <div className="row" style={{ justifyContent: 'flex-end', gap: 6 }}>
                <button className="btn sm" onClick={() => run(toast, api(`/staff/office/gear/${x.gearId}/back`, { method: 'POST' }), 'Checked in')}>{x.kind === 'alarm_code' ? 'Code deleted' : 'Got it back'}</button>
                <button className="btn sm ghost" onClick={() => run(toast, api(`/staff/office/gear/loans/${x.loanId}/clear`, { method: 'POST' }), 'Marked as still with them')}>They still have it</button></div>}</td></tr>
          ))}</tbody></table>
        )}
        <button className="btn sm ghost" style={{ justifySelf: 'start' }} onClick={() => setAll(!all)}>{all ? 'Show only what needs you' : `Show everyone (${d.items.length})`}</button>
        {attention.some((x) => x.state === 'gone') && <span className="dim" style={{ fontSize: 12.5 }}>For a lost key, think about changing the lock. For a code, delete it at the panel.</span>}
      </div></section>
  );
}

/* ===== locks and codes to change (after a key, fob or code went missing) ===== */
const LOCK_KINDS = ['key', 'fob', 'alarm_code'];
const LOCK_REASON = { gone: 'They said they don’t have it anymore', lost: 'Marked as lost', left: 'Left the team still holding it' };
function LockChanges() {
  const toast = useToast();
  const [d] = useLive(['office'], () => api('/staff/office/lock-changes'));
  const [done, setDone] = useState(null);
  const [showDone, setShowDone] = useState(false);
  if (!d || (!d.open.length && !d.done.length)) return null;
  const save = () => run(toast, api(`/staff/office/lock-changes/${done.id}/done`, { method: 'POST', body: { doneOn: done.doneOn || undefined, costCents: done.cost ? dollars(done.cost) : undefined, vendor: done.vendor || undefined, note: done.note || undefined } }).then(() => setDone(null)), 'Marked as done');
  const skip = (x) => confirm(`No need to ${x.task.toLowerCase()} for ${x.name}?`) && run(toast, api(`/staff/office/lock-changes/${x.id}/skip`, { method: 'POST', body: {} }), 'Taken off the list');
  return (
    <section className="panel" style={d.counts.late ? { borderColor: 'var(--amber, #f59e0b)' } : undefined}><div className="panel-h"><h3 className="grow">Locks and codes to change</h3>
      {d.counts.late > 0 && <span className="chip amber">{d.counts.late} waiting over a week</span>}{d.counts.open > 0 && <span className="chip rose">{d.counts.open} to do</span>}</div>
      <div className="panel-b stack" style={{ gap: 8 }}>
        {d.open.length === 0 ? <span className="dim" style={{ fontSize: 13.5 }}>Nothing to change right now.</span> : (
          <table className="list"><thead><tr><th>What to do</th><th>Why</th><th>Since</th><th /></tr></thead><tbody>{d.open.map((x) => (
            <tr key={x.id}><td><b>{x.task}</b><div className="dim" style={{ fontSize: 12 }}>{gearLabel(x)}{x.tag && ` · ${x.tag}`}</div></td>
              <td>{LOCK_REASON[x.reason] || cap(x.reason)}{x.holder && <div className="dim" style={{ fontSize: 12 }}>{x.holder}</div>}</td>
              <td>{day(x.openedAt)}{x.late && <div><span className="chip amber">{x.daysOpen} days</span></div>}</td>
              <td className="num"><div className="row" style={{ justifyContent: 'flex-end', gap: 6 }}>
                <button className="btn sm primary" onClick={() => setDone({ ...x, doneOn: '', cost: '', vendor: '', note: '' })}>Mark done</button>
                <button className="btn sm ghost" onClick={() => skip(x)}>Not needed</button></div></td></tr>
          ))}</tbody></table>
        )}
        {d.done.length > 0 && <button className="btn sm ghost" style={{ justifySelf: 'start' }} onClick={() => setShowDone(!showDone)}>{showDone ? 'Hide finished ones' : `Show finished ones (${d.done.length})`}</button>}
        {showDone && <table className="list"><thead><tr><th>What</th><th>Done</th><th className="num">Cost</th><th>Who did it / note</th></tr></thead><tbody>{d.done.map((x) => (
          <tr key={x.id}><td>{x.task}<div className="dim" style={{ fontSize: 12 }}>{gearLabel(x)}</div></td>
            <td>{x.status === 'skipped' ? <span className="chip">Not needed</span> : nice(x.doneOn)}{x.doneBy && <div className="dim" style={{ fontSize: 12 }}>by {x.doneBy}</div>}</td>
            <td className="num">{x.costCents ? money(x.costCents) : '—'}</td><td>{x.vendor || ''}{x.note && <div className="dim" style={{ fontSize: 12 }}>{x.note}</div>}</td></tr>
        ))}</tbody></table>}
      </div>
      {done && <Modal title={`${done.task}: ${done.name}`} onClose={() => setDone(null)}>
        <label className="field"><span>Done on (leave empty for today)</span><input className="input" type="date" value={done.doneOn} onChange={(e) => setDone({ ...done, doneOn: e.target.value })} /></label>
        <label className="field"><span>Cost (optional)</span><input className="input" inputMode="decimal" placeholder="$0.00" value={done.cost} onChange={(e) => setDone({ ...done, cost: e.target.value })} /></label>
        <label className="field"><span>Who did it (optional)</span><input className="input" maxLength={80} placeholder="Locksmith or alarm company" value={done.vendor} onChange={(e) => setDone({ ...done, vendor: e.target.value })} /></label>
        <label className="field"><span>Note (optional)</span><input className="input" maxLength={300} placeholder="New keys given to…" value={done.note} onChange={(e) => setDone({ ...done, note: e.target.value })} /></label>
        <button className="btn primary lg block" onClick={save}>Mark done</button>
      </Modal>}
    </section>
  );
}

/* ===== keys and gear ===== */
function Gear() {
  const { can } = useCC(); const toast = useToast();
  const [list] = useLive(['office'], () => api('/staff/office/gear'));
  const [people] = useLive([], () => (can('manager') ? api('/staff/users') : Promise.resolve([])));
  const [collect] = useLive(['office'], () => (can('manager') ? api('/staff/office/gear/collect') : Promise.resolve([])));
  const [add, setAdd] = useState(null);
  const [hist, setHist] = useState(null);
  if (!list) return null;
  const out = list.filter((g) => g.out).length;
  return (
    <div className="stack">
      <div className="row wrap"><span className="muted grow" style={{ fontSize: 14 }}>{list.length ? `${out} of ${list.length} signed out right now.` : 'Track keys, tablets, radios, uniforms and tools so you always know who has what.'}</span>{can('manager') && <button className="btn primary" onClick={() => setAdd({ name: '', kind: 'key', tag: '' })}><Icon name="plus" size={16} />Add an item</button>}</div>
      <MyKeyCheck />
      {can('manager') && <KeyCheckManager />}
      {can('manager') && <LockChanges />}
      {collect?.length > 0 && <section className="panel" style={{ borderColor: 'var(--rose, #e11d48)' }}><div className="panel-h"><h3 className="grow">Collect from people who left</h3><span className="chip rose">{collect.length}</span></div>
        <div className="panel-b stack" style={{ gap: 6 }}>{collect.map((c) => <div key={c.gearId} className="row wrap" style={{ fontSize: 14 }}><b className="grow">{c.userName}</b><span>{c.name}{c.tag && <span className="dim"> · {c.tag}</span>}</span><span className="chip">{GEAR_LABEL[c.kind] || cap(c.kind)}</span>
          {c.kind === 'alarm_code' ? <button className="btn sm" onClick={() => confirm(`Did you delete ${c.userName}'s code at ${c.name}?`) && run(toast, api(`/staff/office/gear/${c.gearId}/back`, { method: 'POST' }), 'Marked as deleted')}>Code deleted</button>
            : <button className="btn sm" onClick={() => run(toast, api(`/staff/office/gear/${c.gearId}/back`, { method: 'POST' }), 'Checked in')}>Got it back</button>}</div>)}
          <span className="dim" style={{ fontSize: 12.5 }}>These people are turned off but still have these signed out. Get keys and fobs back, and delete their alarm code at the panel (or change the lock if a key is lost).</span></div></section>}
      {list.length === 0 && <Empty title="No keys or gear yet">Add the front door key, the safe key, the iPads and the radios.</Empty>}
      <div className="grid-2">{list.map((g) => (
        <section key={g.id} className="panel"><div className="panel-h"><h3 className="grow">{g.name}{g.tag && <span className="dim" style={{ fontWeight: 500 }}> · {g.tag}</span>}</h3><span className="chip">{GEAR_LABEL[g.kind] || cap(g.kind)}</span></div>
          <div className="panel-b row wrap">
            {g.out ? <span className="grow"><span className={`chip ${g.out.mine ? 'amber' : 'blue'}`}>{g.out.mine ? 'You have it' : `With ${g.out.userName}`}</span> <span className="dim" style={{ fontSize: 12.5 }}>{g.out.hours < 1 ? 'just now' : g.out.hours < 48 ? `${Math.round(g.out.hours)} h` : `${Math.round(g.out.hours / 24)} days`}</span></span> : <span className="chip teal grow" style={{ flex: 'none' }}>In the office</span>}
            {g.out ? <button className="btn sm" onClick={() => run(toast, api(`/staff/office/gear/${g.id}/back`, { method: 'POST' }), 'Checked in')}>Check in</button>
              : can('manager') && <select className="input" style={{ width: 160, height: 32 }} value="" aria-label="Sign out to" onChange={(e) => e.target.value && run(toast, api(`/staff/office/gear/${g.id}/out`, { method: 'POST', body: { userId: Number(e.target.value) } }), 'Signed out')}><option value="">Sign out to…</option>{(people || []).filter((p) => p.active).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select>}
            {can('manager') && <><button className="btn sm ghost" onClick={() => api(`/staff/office/gear/${g.id}/history`).then((h) => setHist({ g, h }))}>History</button>{!g.out && <button className="btn sm ghost" onClick={() => confirm(`Remove ${g.name}?`) && run(toast, api(`/staff/office/gear/${g.id}`, { method: 'DELETE' }))}>Remove</button>}</>}
          </div></section>
      ))}</div>
      {add && <Modal title="Add an item" onClose={() => setAdd(null)} width={460}>
        <div className="row"><label className="field grow"><span>Name</span><input className="input" value={add.name} onChange={(e) => setAdd({ ...add, name: e.target.value })} maxLength={60} placeholder={add.kind === 'alarm_code' ? 'Front door panel' : 'Front door key'} autoFocus /></label>
          <label className="field"><span>Kind</span><select className="input" value={add.kind} onChange={(e) => setAdd({ ...add, kind: e.target.value })}>{GEAR_KINDS.map((k) => <option key={k} value={k}>{GEAR_LABEL[k]}</option>)}</select></label></div>
        <label className="field"><span>{add.kind === 'alarm_code' ? 'Which slot (optional)' : 'Tag or number (optional)'}</span><input className="input" value={add.tag} onChange={(e) => setAdd({ ...add, tag: e.target.value })} maxLength={30} placeholder={add.kind === 'alarm_code' ? 'User slot 4' : 'K-3'} /></label>
        {add.kind === 'alarm_code' && <div className="muted" style={{ fontSize: 13.5 }}>BuzzHub never keeps the code itself, only who has one. Name the panel (like "Front door panel") and the user slot, then sign it out to the person who has that code.</div>}
        <button className="btn primary lg block" disabled={!add.name.trim()} onClick={() => run(toast, api('/staff/office/gear', { method: 'POST', body: { name: add.name, kind: add.kind, tag: add.tag || undefined } }).then(() => setAdd(null)), 'Added')}>Add</button>
      </Modal>}
      {hist && <Modal title={`${hist.g.name}: history`} onClose={() => setHist(null)} width={520}>
        {hist.h.length === 0 ? <span className="muted">Never signed out.</span> : <div className="stack" style={{ gap: 6 }}>{hist.h.map((x) => <div key={x.id} className="row" style={{ fontSize: 14 }}><b className="grow">{x.user_name}</b><span className="muted">{day(x.out_at)} → {x.back_at ? day(x.back_at) : 'still out'}</span></div>)}</div>}
      </Modal>}
    </div>
  );
}

/* ===== quizzes ===== */
function Quizzes() {
  const { can } = useCC(); const toast = useToast();
  const [list] = useLive(['office'], () => api('/staff/office/quizzes'));
  const [take, setTake] = useState(null);
  const [edit, setEdit] = useState(null);
  const [results, setResults] = useState(null);
  if (!list) return null;
  const start = (id) => api(`/staff/office/quizzes/${id}`).then((q) => setTake({ q, answers: q.questions.map(() => -1), result: null })).catch((e) => toast(e.message, 'err'));
  const editQuiz = (id) => api(`/staff/office/quizzes/${id}`).then((q) => setEdit({ id: q.id, title: q.title, passPct: q.pass_pct, questions: q.questions.map((x) => ({ q: x.q, choices: x.choices, answer: x.answer })) }));
  const saveQuiz = () => run(toast, api(edit.id ? `/staff/office/quizzes/${edit.id}` : '/staff/office/quizzes', { method: edit.id ? 'PUT' : 'POST', body: { title: edit.title, passPct: Number(edit.passPct) || 80, questions: edit.questions.map((x) => ({ q: x.q, choices: x.choices.filter((c) => c.trim()), answer: x.answer })) } }).then(() => setEdit(null)), 'Quiz saved');
  const setQ = (i, patch) => setEdit({ ...edit, questions: edit.questions.map((x, k) => (k === i ? { ...x, ...patch } : x)) });
  return (
    <div className="stack">
      <div className="row wrap"><span className="muted grow" style={{ fontSize: 14 }}>Short quizzes on allergens, the menu, opening and closing, and safety. Managers see who passed.</span>{can('manager') && <button className="btn primary" onClick={() => setEdit({ title: '', passPct: 80, questions: [{ q: '', choices: ['', ''], answer: 0 }] })}><Icon name="plus" size={16} />New quiz</button>}</div>
      {list.length === 0 && <Empty title="No quizzes yet">{can('manager') ? 'Write a few questions your team should know cold, like which dishes have nuts.' : 'Your manager hasn’t added any quizzes yet.'}</Empty>}
      <div className="grid-2">{list.map((q) => (
        <section key={q.id} className="panel"><div className="panel-h"><h3 className="grow">{q.title}</h3>{q.passed ? <span className="chip teal">Passed {q.myBest}%</span> : q.myBest !== null ? <span className="chip amber">Best {q.myBest}%</span> : <span className="chip">To do</span>}</div>
          <div className="panel-b row wrap"><span className="muted grow" style={{ fontSize: 13.5 }}>{q.questions} question{q.questions === 1 ? '' : 's'} · pass at {q.pass_pct}% · {q.teamPassed} passed</span>
            <button className="btn sm primary" onClick={() => start(q.id)}>{q.myBest === null ? 'Start' : 'Try again'}</button>
            {can('manager') && <><button className="btn sm ghost" onClick={() => api(`/staff/office/quizzes/${q.id}/results`).then(setResults)}>Results</button><button className="btn sm ghost" onClick={() => editQuiz(q.id)}>Edit</button></>}
          </div></section>
      ))}</div>
      {take && <Modal title={take.q.title} onClose={() => setTake(null)} width={600}>
        {take.q.questions.map((x, i) => (
          <div key={x.id} className="stack" style={{ gap: 6 }}><b>{i + 1}. {x.q}</b>
            <div className="stack" style={{ gap: 4 }}>{x.choices.map((c, j) => <label key={j} className="row" style={{ fontSize: 14, color: take.result ? (take.result.correct[i] && take.answers[i] === j ? 'var(--seated)' : !take.result.correct[i] && take.answers[i] === j ? 'var(--dirty)' : undefined) : undefined }}><input type="radio" name={`q${i}`} disabled={Boolean(take.result)} checked={take.answers[i] === j} onChange={() => setTake({ ...take, answers: take.answers.map((a, k) => (k === i ? j : a)) })} />{c}</label>)}</div></div>
        ))}
        {take.result ? <div className={`panel empty`} style={{ borderColor: take.result.passed ? 'var(--seated)' : 'var(--dirty)' }}><b>{take.result.passed ? 'Passed' : 'Not yet'}: {take.result.scorePct}%</b><span>{take.result.right} of {take.result.total} right. {take.result.passed ? 'Nice work.' : `You need ${take.q.pass_pct}%. Look over the ones in red and try again.`}</span></div>
          : <button className="btn primary lg block" disabled={take.answers.some((a) => a < 0)} onClick={() => api(`/staff/office/quizzes/${take.q.id}/attempt`, { method: 'POST', body: { answers: take.answers } }).then((result) => setTake({ ...take, result })).catch((e) => toast(e.message, 'err'))}>Check my answers</button>}
      </Modal>}
      {results && <Modal title={`${results.title}: results`} onClose={() => setResults(null)} width={520}>
        <div className="stack" style={{ gap: 6 }}>{results.people.map((p) => <div key={p.user_id} className="row" style={{ fontSize: 14 }}><b className="grow">{p.name}</b>{p.passed ? <span className="chip teal">Passed {p.best}%</span> : p.best !== null ? <span className="chip amber">Best {p.best}% · {p.attempts} tries</span> : <span className="chip">Not taken</span>}</div>)}</div>
      </Modal>}
      {edit && <Modal title={edit.id ? 'Edit quiz' : 'New quiz'} onClose={() => setEdit(null)} width={640}>
        <div className="row"><label className="field grow"><span>Title</span><input className="input" value={edit.title} onChange={(e) => setEdit({ ...edit, title: e.target.value })} maxLength={80} placeholder="Allergens on our menu" /></label>
          <label className="field" style={{ width: 120 }}><span>Pass at %</span><input className="input" type="number" min={10} max={100} value={edit.passPct} onChange={(e) => setEdit({ ...edit, passPct: e.target.value })} /></label></div>
        {edit.questions.map((x, i) => (
          <div key={i} className="panel" style={{ padding: 12 }}><div className="stack" style={{ gap: 8 }}>
            <div className="row"><input className="input grow" value={x.q} onChange={(e) => setQ(i, { q: e.target.value })} maxLength={300} placeholder={`Question ${i + 1}`} /><button className="btn sm ghost" onClick={() => setEdit({ ...edit, questions: edit.questions.filter((_, k) => k !== i) })} disabled={edit.questions.length === 1}>Remove</button></div>
            {x.choices.map((c, j) => <div key={j} className="row"><input type="radio" name={`ans${i}`} checked={x.answer === j} onChange={() => setQ(i, { answer: j })} aria-label="Right answer" /><input className="input grow" value={c} onChange={(e) => setQ(i, { choices: x.choices.map((y, k) => (k === j ? e.target.value : y)) })} maxLength={120} placeholder={`Answer ${j + 1}`} />{x.choices.length > 2 && <button className="btn sm ghost" onClick={() => setQ(i, { choices: x.choices.filter((_, k) => k !== j), answer: x.answer === j ? 0 : x.answer > j ? x.answer - 1 : x.answer })}>×</button>}</div>)}
            {x.choices.length < 6 && <button className="btn sm ghost" style={{ justifySelf: 'start' }} onClick={() => setQ(i, { choices: [...x.choices, ''] })}>Add an answer</button>}
          </div></div>
        ))}
        <span className="dim" style={{ fontSize: 12.5 }}>Pick the right answer with the round button next to it.</span>
        <div className="row">{edit.questions.length < 40 && <button className="btn" onClick={() => setEdit({ ...edit, questions: [...edit.questions, { q: '', choices: ['', ''], answer: 0 }] })}>Add a question</button>}<span className="grow" />
          {edit.id && <button className="btn ghost" onClick={() => confirm('Remove this quiz?') && run(toast, api(`/staff/office/quizzes/${edit.id}`, { method: 'DELETE' }).then(() => setEdit(null)))}>Remove quiz</button>}
          <button className="btn primary" disabled={!edit.title.trim() || edit.questions.some((x) => !x.q.trim() || x.choices.filter((c) => c.trim()).length < 2)} onClick={saveQuiz}>Save quiz</button></div>
      </Modal>}
    </div>
  );
}

/* ===== closed days ===== */
function Closed() {
  const { can } = useCC(); const toast = useToast();
  const [d] = useLive(['office', 'settings'], () => api('/staff/office/closures'));
  const [f, setF] = useState({ day: '', reason: '' });
  if (!d) return null;
  const today = d.today.day;
  return (
    <div className="stack">
      {can('manager') && <section className="panel"><div className="panel-b row wrap">
        <input className="input" type="date" min={today} value={f.day} onChange={(e) => setF({ ...f, day: e.target.value })} aria-label="Day" />
        <input className="input grow" placeholder="Why (Thanksgiving, private event, repairs)" value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} maxLength={80} />
        <button className="btn primary" disabled={!f.day || !f.reason.trim()} onClick={() => run(toast, api('/staff/office/closures', { method: 'POST', body: f }).then(() => setF({ day: '', reason: '' })), 'Added')}>Close that day</button>
      </div></section>}
      <span className="muted" style={{ fontSize: 14 }}>Guests see closed days and your weekly hours on the join page. Set the weekly hours in Settings → Business.</span>
      {d.closures.length === 0 ? <Empty title="No closed days">Add holidays and private events so guests know before they come.</Empty>
        : <section className="panel"><div className="panel-b stack" style={{ gap: 6 }}>{d.closures.map((c) => <div key={c.id} className="row" style={{ fontSize: 14, opacity: c.day < today ? 0.55 : 1 }}><b style={{ width: 200 }}>{nice(c.day)}</b><span className="grow">{c.reason}</span>{c.day === today && <span className="chip rose">Today</span>}{can('manager') && c.day >= today && <button className="btn sm ghost" onClick={() => run(toast, api(`/staff/office/closures/${c.id}`, { method: 'DELETE' }))}>Remove</button>}</div>)}</div></section>}
    </div>
  );
}

/* ===== licenses and permits ===== */
function Permits() {
  const { settings } = useCC(); const toast = useToast(); const cur = settings.currency;
  const [list] = useLive(['office'], () => api('/staff/office/permits'));
  const [edit, setEdit] = useState(null);
  if (!list) return null;
  const save = () => run(toast, api(edit.id ? `/staff/office/permits/${edit.id}` : '/staff/office/permits', { method: edit.id ? 'PUT' : 'POST', body: { name: edit.name, kind: edit.kind, number: edit.number || undefined, issuer: edit.issuer || undefined, expiresOn: edit.expires_on || null, costCents: dollars(edit.cost || 0), notes: edit.notes || undefined } }).then(() => setEdit(null)), 'Saved');
  const chip = (p) => (p.status === 'expired' ? <span className="chip rose">Expired {-p.days_left} days ago</span> : p.status === 'soon' ? <span className="chip amber">Renew in {p.days_left} day{p.days_left === 1 ? '' : 's'}</span> : p.status === 'ok' ? <span className="chip teal">Good until {nice(p.expires_on)}</span> : <span className="chip">No expiry</span>);
  const yearly = list.reduce((a, p) => a + (p.cost_cents || 0), 0);
  return (
    <div className="stack">
      <div className="row wrap"><span className="muted grow" style={{ fontSize: 14 }}>Owners get a phone alert {settings.permit_alert_days || 30} days before anything expires, again a week out, and when it lapses.{yearly ? ` Renewals add up to ${money(yearly, cur)}.` : ''}</span><button className="btn primary" onClick={() => setEdit({ name: '', kind: 'license', cost: '' })}><Icon name="plus" size={16} />Add one</button></div>
      {list.length === 0 && <Empty title="Nothing tracked yet">Add your business license, health permit, liquor license, insurance policies and lease so renewals never sneak up on you.</Empty>}
      {list.length > 0 && <section className="panel"><table className="list"><thead><tr><th>Name</th><th>Number</th><th>Expires</th><th className="num">Cost</th><th /></tr></thead><tbody>{list.map((p) => (
        <tr key={p.id}><td><b>{p.name}</b><div className="dim" style={{ fontSize: 12.5 }}>{cap(p.kind)}{p.issuer ? ` · ${p.issuer}` : ''}</div></td><td className="muted">{p.number || '—'}</td><td>{chip(p)}</td><td className="num">{p.cost_cents ? money(p.cost_cents, cur) : '—'}</td>
          <td className="num"><button className="btn sm ghost" onClick={() => setEdit({ ...p, cost: p.cost_cents ? (p.cost_cents / 100).toFixed(2) : '' })}>Edit</button></td></tr>
      ))}</tbody></table></section>}
      {edit && <Modal title={edit.id ? `Edit ${edit.name}` : 'Add a license or permit'} onClose={() => setEdit(null)} width={540}>
        <div className="row"><label className="field grow"><span>Name</span><input className="input" value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} maxLength={80} placeholder="Health permit" autoFocus /></label>
          <label className="field"><span>Kind</span><select className="input" value={edit.kind} onChange={(e) => setEdit({ ...edit, kind: e.target.value })}>{PERMIT_KINDS.map((k) => <option key={k} value={k}>{cap(k)}</option>)}</select></label></div>
        <div className="row"><label className="field grow"><span>Number</span><input className="input" value={edit.number || ''} onChange={(e) => setEdit({ ...edit, number: e.target.value })} maxLength={60} /></label><label className="field grow"><span>Issued by</span><input className="input" value={edit.issuer || ''} onChange={(e) => setEdit({ ...edit, issuer: e.target.value })} maxLength={80} placeholder="County health dept." /></label></div>
        <div className="row"><label className="field grow"><span>Expires</span><input className="input" type="date" value={edit.expires_on || ''} onChange={(e) => setEdit({ ...edit, expires_on: e.target.value })} /></label><label className="field grow"><span>Renewal cost</span><input className="input" inputMode="decimal" value={edit.cost} onChange={(e) => setEdit({ ...edit, cost: e.target.value })} placeholder="0.00" /></label></div>
        <label className="field"><span>Notes</span><input className="input" value={edit.notes || ''} onChange={(e) => setEdit({ ...edit, notes: e.target.value })} maxLength={500} placeholder="Where the paper copy is, who to call" /></label>
        <div className="row">{edit.id && <button className="btn ghost" onClick={() => confirm(`Stop tracking ${edit.name}?`) && run(toast, api(`/staff/office/permits/${edit.id}`, { method: 'DELETE' }).then(() => setEdit(null)))}>Remove</button>}<span className="grow" /><button className="btn primary" disabled={!edit.name.trim()} onClick={save}>Save</button></div>
      </Modal>}
    </div>
  );
}

/* ===== price history ===== */
function Prices() {
  const { settings } = useCC(); const cur = settings.currency;
  const [days, setDays] = useState(90);
  const [d] = useLive(['menu'], () => api(`/staff/office/prices?days=${days}`), [days]);
  if (!d) return null;
  return (
    <div className="stack">
      <div className="row wrap"><span className="muted grow" style={{ fontSize: 14 }}>Every menu price change is recorded, so you can see when and how much prices moved. {d.ups} up, {d.downs} down, on {d.items} item{d.items === 1 ? '' : 's'}.</span>
        <div className="seg">{[[30, '30 days'], [90, '90 days'], [365, 'A year']].map(([k, l]) => <button key={k} aria-pressed={days === k} onClick={() => setDays(Number(k))}>{l}</button>)}</div></div>
      {d.changes.length === 0 ? <Empty title="No price changes">Changes you make in Menu show up here from now on.</Empty>
        : <section className="panel"><table className="list"><thead><tr><th>When</th><th>Item</th><th className="num">Was</th><th className="num">Now</th><th className="num">Change</th></tr></thead><tbody>{d.changes.map((c) => (
          <tr key={c.id}><td className="muted">{day(c.at)}</td><td><b>{c.name}</b></td><td className="num">{money(c.old_cents, cur)}</td><td className="num">{money(c.new_cents, cur)}</td><td className="num"><span className={`chip ${c.new_cents > c.old_cents ? 'amber' : 'teal'}`}>{c.pct === null ? 'new' : `${c.pct > 0 ? '+' : ''}${c.pct}%`}</span></td></tr>
        ))}</tbody></table></section>}
    </div>
  );
}

/* ===== watch list ===== */
const LEVELS = { ban: ['rose', 'Do not serve'], warn: ['amber', 'Heads up'], note: ['blue', 'Note'] };
function Watch() {
  const toast = useToast();
  const [list] = useLive(['office'], () => api('/staff/office/watch'));
  const [f, setF] = useState({ name: '', phone: '', email: '', level: 'warn', reason: '' });
  if (!list) return null;
  const add = () => run(toast, api('/staff/office/watch', { method: 'POST', body: { name: f.name || undefined, phone: f.phone || undefined, email: f.email || undefined, level: f.level, reason: f.reason } }).then(() => setF({ name: '', phone: '', email: '', level: 'warn', reason: '' })), 'Added');
  return (
    <div className="stack">
      <span className="muted" style={{ fontSize: 14 }}>When someone on this list joins the waitlist, the host sees a warning. Only managers can see the full list. Keep reasons factual.</span>
      <section className="panel"><div className="panel-b stack">
        <div className="row wrap"><input className="input grow" placeholder="Full name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} maxLength={60} /><input className="input" type="tel" placeholder="Phone" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} maxLength={30} style={{ width: 160 }} /><input className="input" type="email" placeholder="Email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} maxLength={120} style={{ width: 200 }} /></div>
        <div className="row wrap"><div className="seg">{Object.entries(LEVELS).map(([k, [, l]]) => <button key={k} aria-pressed={f.level === k} onClick={() => setF({ ...f, level: k })}>{l}</button>)}</div><input className="input grow" placeholder="Reason (what happened, when)" value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} maxLength={300} /><button className="btn primary" disabled={!f.reason.trim() || !(f.name.trim() || f.phone.trim() || f.email.trim())} onClick={add}>Add</button></div>
      </div></section>
      {list.length === 0 ? <Empty title="Nobody on the list">Hopefully it stays that way.</Empty>
        : <section className="panel"><table className="list"><thead><tr><th>Who</th><th>Level</th><th>Reason</th><th>Added</th><th /></tr></thead><tbody>{list.map((w) => (
          <tr key={w.id}><td><b>{w.name || '—'}</b><div className="dim" style={{ fontSize: 12.5 }}>{[w.phone, w.email].filter(Boolean).join(' · ')}</div></td><td><span className={`chip ${LEVELS[w.level][0]}`}>{LEVELS[w.level][1]}</span></td><td style={{ fontSize: 14 }}>{w.reason}</td><td className="muted" style={{ fontSize: 13 }}>{day(w.created_at)}{w.by_name ? `, ${w.by_name}` : ''}</td>
            <td className="num"><button className="btn sm ghost" onClick={() => confirm('Take them off the list?') && run(toast, api(`/staff/office/watch/${w.id}`, { method: 'DELETE' }))}>Remove</button></td></tr>
        ))}</tbody></table></section>}
    </div>
  );
}

/** Warn the host when the name or phone they're typing is on the watch list. */
export function WatchAlert({ name, phone }: { name?: string; phone?: string }) {
  const [hits, setHits] = useState([]);
  useEffect(() => {
    const n = (name || '').trim(); const p = (phone || '').replace(/\D/g, '');
    if (n.split(/\s+/).length < 2 && p.length < 7) { setHits([]); return undefined; }
    const t = setTimeout(() => api(`/staff/office/watch/check?name=${encodeURIComponent(n)}&phone=${encodeURIComponent(p)}`).then(setHits).catch(() => setHits([])), 350);
    return () => clearTimeout(t);
  }, [name, phone]);
  if (!hits.length) return null;
  return <div className="stack" style={{ gap: 6 }}>{hits.map((h) => <div key={h.id} className={`chip ${LEVELS[h.level][0]}`} style={{ borderRadius: 10, padding: '8px 12px', whiteSpace: 'normal', fontSize: 13.5 }}><b>{LEVELS[h.level][1]}{h.name ? `: ${h.name}` : ''}.</b> {h.reason}</div>)}</div>;
}

/* ===== privacy requests ===== */
function Privacy() {
  const toast = useToast();
  const [log, reload] = useLive(['customers'], () => api('/staff/office/privacy'));
  const [q, setQ] = useState('');
  const [hits, setHits] = useState([]);
  const [erase, setErase] = useState(null);
  useEffect(() => { const t = setTimeout(() => (q.trim().length >= 2 ? api(`/staff/office/privacy/search?q=${encodeURIComponent(q.trim())}`).then(setHits).catch(() => setHits([])) : setHits([])), 300); return () => clearTimeout(t); }, [q]);
  if (!log) return null;
  const exportOne = (c) => api(`/staff/office/privacy/${c.id}/export`).then((d) => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(d, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a'); a.href = url; a.download = `customer-${c.id}-data.json`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 2000); reload();
  }).catch((e) => toast(e.message, 'err'));
  return (
    <div className="stack">
      <span className="muted" style={{ fontSize: 14 }}>When a customer asks for a copy of their data or to be forgotten, do it here. Each request is logged. Erasing removes their name, contact details, notes and sign-in, and keeps sales totals so your books still add up.</span>
      <section className="panel"><div className="panel-b stack">
        <input className="input" placeholder="Find a customer by name, email or phone" value={q} onChange={(e) => setQ(e.target.value)} maxLength={60} />
        {hits.map((c) => <div key={c.id} className="row wrap" style={{ fontSize: 14 }}><b className="grow">{c.name}<span className="dim" style={{ fontWeight: 400 }}> · {c.email}{c.phone ? ` · ${c.phone}` : ''}</span></b><button className="btn sm" onClick={() => exportOne(c)}>Download their data</button>{c.name !== 'Erased customer' && <button className="btn sm ghost" onClick={() => setErase({ ...c, confirm: '', note: '' })}>Erase</button>}</div>)}
      </div></section>
      <section className="panel"><div className="panel-h"><h3>Request log</h3></div><div className="panel-b stack" style={{ gap: 6 }}>
        {log.length === 0 ? <span className="muted">No requests yet.</span> : log.map((r) => <div key={r.id} className="row" style={{ fontSize: 14 }}><span className={`chip ${r.kind === 'erase' ? 'rose' : 'blue'}`}>{r.kind === 'erase' ? 'Erased' : 'Exported'}</span><b>Customer {r.label}</b><span className="muted grow">{r.note || ''}</span><span className="dim">{day(r.at)}{r.by_name ? `, ${r.by_name}` : ''}</span></div>)}
      </div></section>
      {erase && <Modal title={`Erase ${erase.name}?`} onClose={() => setErase(null)} width={460}>
        <p className="muted" style={{ margin: 0 }}>This can't be undone. Download their data first if they asked for a copy.</p>
        <label className="field"><span>Note (how they asked)</span><input className="input" value={erase.note} onChange={(e) => setErase({ ...erase, note: e.target.value })} maxLength={200} placeholder="Email on Dec 9" /></label>
        <label className="field"><span>Type ERASE to confirm</span><input className="input" value={erase.confirm} onChange={(e) => setErase({ ...erase, confirm: e.target.value })} /></label>
        <button className="btn primary danger-outline lg block" disabled={erase.confirm !== 'ERASE'} onClick={() => run(toast, api(`/staff/office/privacy/${erase.id}/erase`, { method: 'POST', body: { confirm: 'ERASE', note: erase.note || undefined } }).then(() => { setErase(null); setHits([]); setQ(''); reload(); }), 'Customer erased')}>Erase for good</button>
      </Modal>}
    </div>
  );
}

/* ===== settings panels ===== */
export function HoursPanel({ f, setF }: { f?: any; setF?: any; }) {
  let week = []; try { week = JSON.parse(f.hours_week || '[]'); } catch { week = []; }
  const on = week.length === 7;
  const setWeek = (w) => setF({ ...f, hours_week: JSON.stringify(w) });
  return (
    <section className="panel"><div className="panel-h"><h3>Opening hours</h3></div><div className="panel-b stack" style={{ gap: 10 }}>
      <label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={on} onChange={(e) => setWeek(e.target.checked ? DAYS.map((_, i) => (i === 0 ? null : { open: '11:00', close: '22:00' })) : [])} />Show weekly hours on the join page</label>
      {on && week.map((d, i) => (
        <div key={i} className="row" style={{ fontSize: 14 }}>
          <label className="row" style={{ flex: '0 0 130px' }}><input type="checkbox" checked={d !== null} onChange={(e) => setWeek(week.map((x, k) => (k === i ? (e.target.checked ? { open: '11:00', close: '22:00' } : null) : x)))} />{DAYS[i]}</label>
          {d ? <><input className="input" type="time" value={d.open} onChange={(e) => setWeek(week.map((x, k) => (k === i ? { ...x, open: e.target.value } : x)))} aria-label={`${DAYS[i]} open`} style={{ height: 34 }} /><span className="dim">to</span><input className="input" type="time" value={d.close} onChange={(e) => setWeek(week.map((x, k) => (k === i ? { ...x, close: e.target.value } : x)))} aria-label={`${DAYS[i]} close`} style={{ height: 34 }} /></> : <span className="dim">Closed</span>}
        </div>
      ))}
      <span className="dim" style={{ fontSize: 12.5 }}>Holidays and one-off closures go in Back office → Closed days.</span>
    </div></section>
  );
}

export function OfficePanel({ f, setF }: { f?: any; setF?: any; }) {
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  return (
    <section className="panel"><div className="panel-h"><h3>Back office</h3></div><div className="panel-b stack">
      <div className="row">
        <label className="field grow"><span>Warn owners this many days before a license or permit expires</span><input className="input" type="number" min={1} max={180} value={f.permit_alert_days} onChange={set('permit_alert_days')} /></label>
        <label className="field grow"><span>Hold lost-and-found items for (days)</span><input className="input" type="number" min={1} max={365} value={f.lost_keep_days} onChange={set('lost_keep_days')} /></label>
      </div>
      <label className="field"><span>Key check-in every 3 months</span><select className="input" value={f.gear_checkin ?? '1'} onChange={set('gear_checkin')}><option value="1">On: ask everyone to confirm the keys, fobs and codes they hold</option><option value="0">Off</option></select></label>
    </div></section>
  );
}

/** Settings that aren't business choices: counters, versions, secrets and server flags. Never exported or restored. */
const NOT_BACKED_UP = /_version$|^cash_balance|^auto_last_run$|^online_paused_until$|^email_enabled$|^terminal_location_id$/;

export function BackupPanel() {
  const { settings, reloadSettings } = useCC(); const toast = useToast();
  const [plan, setPlan] = useState(null);
  const fileRef = useRef(null);
  const keys = Object.keys(settings).filter((k) => !NOT_BACKED_UP.test(k)).sort();
  const download = () => {
    const data = { app: 'buzzhub', kind: 'settings', version: 1, exportedAt: new Date().toISOString(), business: settings.business_name, settings: Object.fromEntries(keys.map((k) => [k, settings[k]])) };
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a'); a.href = url; a.download = `buzzhub-settings-${new Date().toISOString().slice(0, 10)}.json`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 2000);
  };
  const read = async (file) => {
    if (!file) return;
    try {
      const d = JSON.parse(await file.text());
      if (d?.app !== 'buzzhub' || d?.kind !== 'settings' || typeof d.settings !== 'object') throw new Error('That file is not a BuzzHub settings backup');
      const changes = Object.entries<any>(d.settings).filter(([k, v]) => k in settings && !NOT_BACKED_UP.test(k) && typeof v === 'string' && v !== settings[k]).map(([k, v]) => ({ k, from: settings[k], to: v }));
      setPlan({ from: d.business, at: d.exportedAt, changes });
    } catch (e) { toast(e.message.startsWith('That') ? e.message : 'That file could not be read', 'err'); }
    if (fileRef.current) fileRef.current.value = '';
  };
  const apply = () => api('/staff/settings', { method: 'PUT', body: Object.fromEntries(plan.changes.map((c) => [c.k, c.to])) })
    .then(() => { toast(`Restored ${plan.changes.length} setting${plan.changes.length === 1 ? '' : 's'}`, 'ok'); setPlan(null); reloadSettings(); }).catch((e) => toast(e.message, 'err'));
  const short = (v) => (String(v).length > 40 ? `${String(v).slice(0, 40)}…` : String(v) || '(empty)');
  return (
    <section className="panel"><div className="panel-h"><h3>Backup and restore</h3></div><div className="panel-b stack">
      <span className="muted" style={{ fontSize: 14 }}>Download every setting as a file before big changes, or copy your setup to a new location. Restoring shows you each change first.</span>
      <div className="row wrap"><button type="button" className="btn" onClick={download}>Download settings</button>
        <label className="btn ghost" style={{ cursor: 'pointer' }}>Restore from a file<input ref={fileRef} type="file" accept="application/json,.json" className="sr" onChange={(e) => read(e.target.files?.[0])} /></label></div>
      <span className="dim" style={{ fontSize: 12.5 }}>{keys.length} settings. Your logo, menu, team and history aren't in the file.</span>
      {plan && <Modal title="Restore settings" onClose={() => setPlan(null)} width={600}>
        <span className="muted">From {plan.from || 'a backup'}{plan.at ? `, saved ${new Date(plan.at).toLocaleString()}` : ''}.</span>
        {plan.changes.length === 0 ? <span>Everything already matches. Nothing to change.</span> : <div className="stack" style={{ gap: 4, maxHeight: 320, overflow: 'auto', fontSize: 13.5 }}>{plan.changes.map((c) => <div key={c.k} className="row"><code style={{ width: 210, flex: 'none' }}>{c.k}</code><span className="dim grow">{short(c.from)}</span><span>→ {short(c.to)}</span></div>)}</div>}
        {plan.changes.length > 0 && <button className="btn primary lg block" onClick={apply}>Apply {plan.changes.length} change{plan.changes.length === 1 ? '' : 's'}</button>}
      </Modal>}
    </div></section>
  );
}
