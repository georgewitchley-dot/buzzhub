// Round 37 (menulife): seasonal menu dates, the first 30 days of a new dish, health inspection results, dormant gift
// card balances, and attach rate by server.
import { useState } from 'react';
import { api, money } from '../lib';
import { Modal, useToast } from '../ui';
import { PageHead, useLive } from './CommandCenter';

const run = (toast: any, p: Promise<any>, ok?: string) => p.then((r) => { if (ok) toast(ok, 'ok'); return r ?? true; }).catch((e) => { toast(e.message, 'err'); return null; });
const Empty = ({ title, children }: { title: string; children?: any }) => <div className="panel empty"><b>{title}</b><span>{children}</span></div>;
const Stats = ({ items }: { items: [any, string][] }) => (
  <div className="grid-2" style={{ gridTemplateColumns: `repeat(${items.length}, 1fr)`, marginBottom: 16 }}>{items.map(([v, l]) => <section key={l} className="panel stat"><b>{v}</b><span>{l}</span></section>)}</div>
);
const F = ({ label, children, grow = true }: { label: string; children: any; grow?: boolean }) => <label className={`field${grow ? ' grow' : ''}`}><span>{label}</span>{children}</label>;
const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const nice = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const short = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
const md = (s: string) => new Date(`2024-${s}T12:00:00Z`).toLocaleDateString(undefined, { month: 'long', day: 'numeric', timeZone: 'UTC' });
const when = (ts: string) => (ts ? new Date(`${ts.replace(' ', 'T')}Z`).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }) : '');
const MONTHS = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12'];
const monthName = (m: string) => new Date(`2024-${m}-01T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', timeZone: 'UTC' });
const MdPick = ({ v, set }: { v: string; set: (v: string) => void }) => {
  const [m, d] = v.split('-');
  return (
    <div className="row" style={{ gap: 6 }}>
      <select className="input" style={{ width: 'auto' }} value={m} onChange={(e) => set(`${e.target.value}-${d}`)}>{MONTHS.map((x) => <option key={x} value={x}>{monthName(x)}</option>)}</select>
      <select className="input" style={{ width: 'auto' }} value={d} onChange={(e) => set(`${m}-${e.target.value}`)}>{Array.from({ length: 31 }, (_, i) => String(i + 1).padStart(2, '0')).map((x) => <option key={x} value={x}>{Number(x)}</option>)}</select>
    </div>
  );
};

/* ================= seasonal menu ================= */
export function MenuSeasons() {
  const toast = useToast();
  const [list, reload] = useLive(['menu'], () => api('/staff/menu-seasons'));
  const [menu] = useLive(['menu'], () => api('/staff/menu'));
  const [edit, setEdit] = useState<any>(null);
  if (!list || !menu) return null;
  const items = (Array.isArray(menu) ? menu : menu.items || []).slice().sort((a: any, b: any) => (a.category || '').localeCompare(b.category || '') || a.name.localeCompare(b.name));
  const save = () => run(toast, api(`/staff/menu-seasons/${edit.itemId}`, { method: 'PUT', body: { start: edit.start, end: edit.end } }), 'Saved').then((r) => { if (r) { setEdit(null); reload(); } });
  return (
    <>
      <PageHead title="Seasonal menu" sub="Give a dish its season and it comes on the menu on the first day and off after the last, every year. Seasons can run over New Year (Nov to Feb). If you turn a dish on or off by hand, it stays that way until its next season change.">
        <button className="btn primary" onClick={() => setEdit({ itemId: items[0]?.id, start: '10-01', end: '11-30', isNew: true })}>Add a seasonal dish</button>
      </PageHead>
      <Stats items={[[list.length, 'seasonal dishes'], [list.filter((s: any) => s.inSeason).length, 'in season now'], [list.filter((s: any) => s.nextChange && s.nextChange <= addDays(todayStr(), 14)).length, 'change in the next 2 weeks']]} />
      {!list.length ? <Empty title="No seasonal dishes">Add pumpkin soup for the fall or gazpacho for the summer and the menu changes itself.</Empty> : (
        <section className="panel">
          <table className="list"><thead><tr><th>Dish</th><th>Season</th><th>Now</th><th>Next change</th><th /></tr></thead>
            <tbody>{list.map((s: any) => (
              <tr key={s.itemId}><td><b>{s.name}</b><div className="dim" style={{ fontSize: 12 }}>{s.category}</div></td><td>{md(s.start)} to {md(s.end)}</td>
                <td>{s.inSeason ? <span className="chip teal">In season</span> : <span className="chip">Out of season</span>}{s.active !== s.inSeason && <span className="dim" style={{ fontSize: 12 }}> · {s.active ? 'on by hand' : 'off (86 or by hand)'}</span>}</td>
                <td>{s.nextChange ? `${s.inSeason ? 'Off' : 'On'} ${nice(s.nextChange)}` : '-'}</td>
                <td className="num" style={{ whiteSpace: 'nowrap' }}><button className="btn sm ghost" onClick={() => setEdit({ itemId: s.itemId, name: s.name, start: s.start, end: s.end })}>Edit</button>
                  <button className="btn sm ghost danger" onClick={() => run(toast, api(`/staff/menu-seasons/${s.itemId}`, { method: 'DELETE' }), 'Season removed. The dish stays as it is now.').then(reload)}>Remove</button></td></tr>
            ))}</tbody></table>
        </section>
      )}
      {edit && (
        <Modal title={edit.isNew ? 'Add a seasonal dish' : `Season for ${edit.name}`} onClose={() => setEdit(null)} width={420}>
          {edit.isNew && <F label="Dish"><select className="input" value={edit.itemId} onChange={(e) => setEdit({ ...edit, itemId: Number(e.target.value) })}>{items.map((m: any) => <option key={m.id} value={m.id}>{m.category ? `${m.category}: ` : ''}{m.name}</option>)}</select></F>}
          <div className="row"><F label="First day"><MdPick v={edit.start} set={(v) => setEdit({ ...edit, start: v })} /></F><F label="Last day"><MdPick v={edit.end} set={(v) => setEdit({ ...edit, end: v })} /></F></div>
          <button className="btn primary block" disabled={edit.start === edit.end} onClick={save}>Save</button>
        </Modal>
      )}
    </>
  );
}

/* ================= new dish: the first 30 days ================= */
export function DishLaunches() {
  const toast = useToast();
  const [list, reload] = useLive(['menu', 'orders'], () => api('/staff/dish-launches'));
  const [menu] = useLive(['menu'], () => api('/staff/menu'));
  const [tastings] = useLive(['tastings'], () => api('/staff/tastings'));
  const [add, setAdd] = useState<any>(null);
  if (!list || !menu) return null;
  const items = (Array.isArray(menu) ? menu : menu.items || []).filter((m: any) => !list.some((l: any) => l.itemId === m.id));
  const verdict = (l: any) => {
    if (l.daysIn < 7) return <span className="chip">Too early</span>;
    if (l.categoryPerDay === null) return <span className="chip">Only dish in its category</span>;
    if (l.perDay === l.categoryPerDay) return <span className="chip">Even with its category</span>;
    return l.perDay > l.categoryPerDay ? <span className="chip teal">Selling above its category</span> : <span className="chip rose">Selling below its category</span>;
  };
  return (
    <>
      <PageHead title="New dishes" sub="Track a new dish for its first 30 days: how many sell a day against the rest of its category, where it ranks, remakes, and its food cost against the target. Link the tasting it came from.">
        <button className="btn primary" disabled={!items.length} onClick={() => setAdd({ itemId: items[0]?.id, launchedOn: todayStr(), tastingId: '', target: '', note: '' })}>Track a new dish</button>
      </PageHead>
      {!list.length ? <Empty title="No new dishes tracked">Add a dish the day it goes on the menu.</Empty> : (
        <div className="stack" style={{ gap: 16 }}>{list.map((l: any) => {
          const maxW = Math.max(1, ...l.weeks.map((w: any) => w.units));
          return (
            <section key={l.id} className="panel"><div className="panel-h"><h3>{l.name}</h3><span className="dim" style={{ fontSize: 13 }}>{l.category} · launched {nice(l.launchedOn)} · {l.done ? '30 days done' : `day ${l.daysIn} of 30`}</span><span className="grow" />{verdict(l)}
              <button className="btn sm ghost" onClick={() => confirm(`Stop tracking ${l.name}?`) && run(toast, api(`/staff/dish-launches/${l.id}`, { method: 'DELETE' }), 'Removed').then(reload)}>Remove</button></div>
              <div className="panel-b">
                <div className="grid-2" style={{ gridTemplateColumns: 'repeat(6, 1fr)', gap: 10 }}>
                  {[[l.units, 'sold'], [money(l.salesCents), 'sales'], [l.perDay, 'a day'], [l.categoryPerDay ?? '-', 'category average a day'], [l.rank ? `${l.rank} of ${l.of}` : '-', 'rank in category'],
                    [l.remakePct === null ? '-' : `${l.remakePct}%`, `remakes (${l.remakes})`]].map(([v, t]) => <div key={t as string} className="stack" style={{ gap: 2 }}><b style={{ fontSize: 20 }}>{v}</b><span className="dim" style={{ fontSize: 12 }}>{t}</span></div>)}
                </div>
                <div className="row wrap" style={{ marginTop: 12, gap: 18, fontSize: 13 }}>
                  <span>Food cost: <b>{l.costPct === null ? 'no recipe yet' : `${l.costPct}%`}</b>{l.targetCostPct !== null && <> against a target of {l.targetCostPct}% {l.costPct !== null && <span className={`chip ${l.costPct <= l.targetCostPct ? 'teal' : 'rose'}`}>{l.costPct <= l.targetCostPct ? 'on target' : 'over'}</span>}</>}</span>
                  {l.note && <span className="dim">{l.note}</span>}
                </div>
                {l.weeks.length > 0 && <div className="row" style={{ marginTop: 12, alignItems: 'flex-end', gap: 8, height: 70, maxWidth: 420 }}>{l.weeks.map((w: any) => (
                  <div key={w.from} className="stack" style={{ alignItems: 'center', gap: 2, flex: 1 }}><span style={{ fontSize: 11 }}>{w.units}</span>
                    <div style={{ width: '100%', maxWidth: 60, height: Math.max(2, (w.units * 40) / maxW), background: '#2e86c1', borderRadius: 3 }} /><span className="dim" style={{ fontSize: 11 }}>wk of {short(w.from)}</span></div>))}</div>}
              </div></section>
          );
        })}</div>
      )}
      {add && (
        <Modal title="Track a new dish" onClose={() => setAdd(null)} width={420}>
          <F label="Dish"><select className="input" value={add.itemId} onChange={(e) => setAdd({ ...add, itemId: Number(e.target.value) })}>{items.map((m: any) => <option key={m.id} value={m.id}>{m.category ? `${m.category}: ` : ''}{m.name}</option>)}</select></F>
          <div className="row"><F label="Went on the menu"><input className="input" type="date" max={todayStr()} value={add.launchedOn} onChange={(e) => setAdd({ ...add, launchedOn: e.target.value })} /></F>
            <F label="Target food cost %"><input className="input" type="number" min={1} max={100} value={add.target} onChange={(e) => setAdd({ ...add, target: e.target.value })} /></F></div>
          <F label="From tasting"><select className="input" value={add.tastingId} onChange={(e) => setAdd({ ...add, tastingId: e.target.value })}><option value="">None</option>{(tastings || []).map((t: any) => <option key={t.id} value={t.id}>{t.name}{t.decision ? ` (${t.decision})` : ''}</option>)}</select></F>
          <F label="Note"><input className="input" maxLength={200} value={add.note} onChange={(e) => setAdd({ ...add, note: e.target.value })} /></F>
          <button className="btn primary block" onClick={() => run(toast, api('/staff/dish-launches', { method: 'POST', body: { itemId: Number(add.itemId), launchedOn: add.launchedOn, tastingId: add.tastingId ? Number(add.tastingId) : null, targetCostPct: add.target ? Number(add.target) : null, note: add.note } }), 'Tracking').then((r) => { if (r) { setAdd(null); reload(); } })}>Track it</button>
        </Modal>
      )}
    </>
  );
}

/* ================= health inspection results ================= */
const RESULT: Record<string, [string, string]> = { pass: ['Pass', 'teal'], conditional: ['Conditional', 'amber'], fail: ['Fail', 'rose'] };
const KINDS: [string, string][] = [['routine', 'Routine'], ['follow_up', 'Follow-up'], ['complaint', 'Complaint'], ['opening', 'Opening']];
const blankV = () => ({ code: '', description: '', critical: false, fixBy: '' });
export function Inspections() {
  const toast = useToast();
  const [d, reload] = useLive(['inspections'], () => api('/staff/inspections'));
  const [add, setAdd] = useState<any>(null);
  const [fix, setFix] = useState<any>(null);
  const [more, setMore] = useState<any>(null);
  if (!d) return null;
  const save = () => {
    const b = { day: add.day, agency: add.agency, inspector: add.inspector, kind: add.kind, score: add.score === '' ? null : Number(add.score), grade: add.grade, result: add.result, notes: add.notes, reinspectDue: add.reinspectDue || null,
      violations: add.violations.filter((v: any) => v.description.trim()).map((v: any) => ({ code: v.code, description: v.description, critical: v.critical, fixBy: v.fixBy || null })) };
    run(toast, api('/staff/inspections', { method: 'POST', body: b }), 'Inspection saved').then((r) => { if (r) { setAdd(null); reload(); } });
  };
  const setV = (i: number, k: string, val: any) => setAdd({ ...add, violations: add.violations.map((v: any, j: number) => (j === i ? { ...v, [k]: val } : v)) });
  return (
    <>
      <PageHead title="Health inspections" sub="Every visit from the health department with its score, grade and the violations cited. Mark each one fixed with what was done, and watch for the same code coming up twice. Your own walk-through checklist is under Counter tools.">
        <button className="btn primary" onClick={() => setAdd({ day: todayStr(), agency: '', inspector: '', kind: 'routine', score: '', grade: '', result: 'pass', notes: '', reinspectDue: '', violations: [blankV()] })}>Add an inspection</button>
      </PageHead>
      <Stats items={[[d.lastScore ?? '-', 'last score'], [d.openViolations, 'violations open'], [d.overdueFixes, 'past their fix-by date'], [d.nextReinspect ? nice(d.nextReinspect) : '-', 'next re-inspection']]} />
      {d.repeats.length > 0 && <div className="panel" style={{ padding: 12, marginBottom: 16, fontSize: 13.5 }}><b>Repeat violations:</b> {d.repeats.map((r: any) => `${r.code} (${r.times} inspections)`).join(', ')}. Inspectors look harder at repeats.</div>}
      {!d.inspections.length ? <Empty title="No inspections yet">Add the last report you got so the next one has something to compare to.</Empty> : (
        <div className="stack" style={{ gap: 16 }}>{d.inspections.map((i: any) => (
          <section key={i.id} className="panel"><div className="panel-h"><h3>{nice(i.day)} · {i.agency}</h3><span className={`chip ${RESULT[i.result][1]}`}>{RESULT[i.result][0]}</span>
            {i.score !== null && <b style={{ marginLeft: 8 }}>{i.score}{i.grade ? ` · ${i.grade}` : ''}</b>}<span className="dim" style={{ fontSize: 12.5, marginLeft: 8 }}>{KINDS.find((k) => k[0] === i.kind)?.[1]}{i.inspector ? ` · ${i.inspector}` : ''}{i.reinspect_due ? ` · re-inspection ${nice(i.reinspect_due)}` : ''}</span>
            <span className="grow" /><button className="btn sm ghost" onClick={() => setMore({ id: i.id, ...blankV() })}>Add violation</button>
            <button className="btn sm ghost danger" onClick={() => confirm('Delete this inspection and its violations?') && run(toast, api(`/staff/inspections/${i.id}`, { method: 'DELETE' }), 'Deleted').then(reload)}>Delete</button></div>
            {i.notes && <div className="panel-b dim" style={{ fontSize: 13, paddingBottom: 0 }}>{i.notes}</div>}
            {!i.violations.length ? <div className="panel-b dim">No violations.</div> : <table className="list"><tbody>{i.violations.map((v: any) => (
              <tr key={v.id}><td style={{ width: 80 }}>{v.code || '-'}</td><td style={{ width: '45%' }}>{v.description}{v.critical && <span className="chip rose" style={{ marginLeft: 6 }}>Critical</span>}</td>
                <td style={{ fontSize: 13 }}>{v.fixed_at ? <><span className="chip teal">Fixed</span> <span className="dim">{when(v.fixed_at)} · {v.fixed_by_name}: {v.fix_note}</span></>
                  : v.fix_by ? <span className={v.overdue ? 'chip rose' : 'dim'}>Fix by {nice(v.fix_by)}</span> : <span className="dim">Open</span>}</td>
                <td className="num" style={{ width: 90 }}>{!v.fixed_at && <button className="btn sm primary" onClick={() => setFix({ v, note: '' })}>Fixed</button>}</td></tr>
            ))}</tbody></table>}
          </section>
        ))}</div>
      )}
      {add && (
        <Modal title="Add an inspection" onClose={() => setAdd(null)} width={620}>
          <div className="row"><F label="Date"><input className="input" type="date" max={todayStr()} value={add.day} onChange={(e) => setAdd({ ...add, day: e.target.value })} /></F>
            <F label="Agency"><input className="input" maxLength={80} placeholder="County Health" value={add.agency} onChange={(e) => setAdd({ ...add, agency: e.target.value })} /></F>
            <F label="Inspector"><input className="input" maxLength={60} value={add.inspector} onChange={(e) => setAdd({ ...add, inspector: e.target.value })} /></F></div>
          <div className="row"><F label="Kind"><select className="input" value={add.kind} onChange={(e) => setAdd({ ...add, kind: e.target.value })}>{KINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></F>
            <F label="Result"><select className="input" value={add.result} onChange={(e) => setAdd({ ...add, result: e.target.value })}>{Object.entries(RESULT).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}</select></F>
            <F label="Score"><input className="input" type="number" min={0} value={add.score} onChange={(e) => setAdd({ ...add, score: e.target.value })} /></F>
            <F label="Grade"><input className="input" maxLength={10} value={add.grade} onChange={(e) => setAdd({ ...add, grade: e.target.value })} /></F>
            <F label="Re-inspection"><input className="input" type="date" value={add.reinspectDue} onChange={(e) => setAdd({ ...add, reinspectDue: e.target.value })} /></F></div>
          <b style={{ fontSize: 13.5 }}>Violations</b>
          {add.violations.map((v: any, i: number) => (
            <div key={i} className="row" style={{ gap: 6 }}><input className="input" style={{ width: 80 }} maxLength={20} placeholder="Code" value={v.code} onChange={(e) => setV(i, 'code', e.target.value)} />
              <input className="input grow" maxLength={300} placeholder="What was cited" value={v.description} onChange={(e) => setV(i, 'description', e.target.value)} />
              <label className="row" style={{ gap: 4, fontSize: 13 }}><input type="checkbox" checked={v.critical} onChange={(e) => setV(i, 'critical', e.target.checked)} />Critical</label>
              <input className="input" type="date" title="Fix by" style={{ width: 'auto' }} value={v.fixBy} onChange={(e) => setV(i, 'fixBy', e.target.value)} /></div>
          ))}
          <button className="btn sm ghost" style={{ alignSelf: 'flex-start' }} onClick={() => setAdd({ ...add, violations: [...add.violations, blankV()] })}>Add another violation</button>
          <F label="Notes"><textarea className="input" rows={2} maxLength={1000} value={add.notes} onChange={(e) => setAdd({ ...add, notes: e.target.value })} /></F>
          <button className="btn primary block" disabled={!add.agency.trim()} onClick={save}>Save inspection</button>
        </Modal>
      )}
      {more && (
        <Modal title="Add a violation" onClose={() => setMore(null)} width={440}>
          <div className="row"><F label="Code" grow={false}><input className="input" style={{ width: 90 }} maxLength={20} value={more.code} onChange={(e) => setMore({ ...more, code: e.target.value })} /></F>
            <F label="Fix by"><input className="input" type="date" value={more.fixBy} onChange={(e) => setMore({ ...more, fixBy: e.target.value })} /></F></div>
          <F label="What was cited"><input className="input" maxLength={300} value={more.description} onChange={(e) => setMore({ ...more, description: e.target.value })} /></F>
          <label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={more.critical} onChange={(e) => setMore({ ...more, critical: e.target.checked })} /> Critical</label>
          <button className="btn primary block" disabled={!more.description.trim()} onClick={() => run(toast, api(`/staff/inspections/${more.id}/violations`, { method: 'POST', body: { code: more.code, description: more.description, critical: more.critical, fixBy: more.fixBy || null } }), 'Added').then((r) => { if (r) { setMore(null); reload(); } })}>Add</button>
        </Modal>
      )}
      {fix && (
        <Modal title={`Fixed: ${fix.v.code || fix.v.description}`} onClose={() => setFix(null)} width={420}>
          <F label="What was done"><input className="input" autoFocus maxLength={300} placeholder="Replaced cutting boards" value={fix.note} onChange={(e) => setFix({ ...fix, note: e.target.value })} /></F>
          <button className="btn primary block" disabled={!fix.note.trim()} onClick={() => run(toast, api(`/staff/inspection-violations/${fix.v.id}/fix`, { method: 'POST', body: { note: fix.note } }), 'Marked fixed').then((r) => { if (r) { setFix(null); reload(); } })}>Mark fixed</button>
        </Modal>
      )}
    </>
  );
}

/* ================= dormant gift cards ================= */
export function DormantGiftCards() {
  const [days, setDays] = useState(365);
  const [d] = useLive(['giftcards', 'orders'], () => api(`/staff/gift-cards/dormant?days=${days}`), [days]);
  if (!d) return null;
  const max = Math.max(1, ...d.buckets.map((b: any) => b.balanceCents));
  return (
    <>
      <PageHead title="Dormant gift cards" sub="Gift card balances nobody has used in a long time. Reach out to the holder to bring them back in, and ask your accountant how your state treats unused balances (some require reporting them as unclaimed property).">
        <select className="input" style={{ width: 'auto' }} value={days} onChange={(e) => setDays(Number(e.target.value))}>{[180, 365, 730, 1095].map((n) => <option key={n} value={n}>Unused {n >= 365 ? `${n / 365} year${n > 365 ? 's' : ''}` : '6 months'} or more</option>)}</select>
      </PageHead>
      <Stats items={[[money(d.outstandingCents), 'on all active cards'], [d.cards, 'cards with a balance'], [money(d.dormantCents), 'on dormant cards'], [d.dormant.length, 'dormant cards']]} />
      <section className="panel" style={{ marginBottom: 16 }}><div className="panel-h"><h3>Balances by last use</h3></div><div className="panel-b stack" style={{ gap: 8 }}>
        {d.buckets.map((b: any) => <div key={b.label} className="row" style={{ gap: 10 }}><span style={{ width: 170, fontSize: 13 }}>{b.label}</span>
          <div className="grow" style={{ height: 10, borderRadius: 5, background: 'var(--line, #eee)', overflow: 'hidden' }}><div style={{ width: `${(b.balanceCents * 100) / max}%`, height: '100%', background: '#8e44ad' }} /></div>
          <b style={{ width: 90, textAlign: 'right' }}>{money(b.balanceCents)}</b><span className="dim" style={{ width: 70, textAlign: 'right', fontSize: 12 }}>{b.cards} cards</span></div>)}
      </div></section>
      {!d.dormant.length ? <Empty title="No dormant cards">Every card with a balance was used recently.</Empty> : (
        <section className="panel">
          <table className="list"><thead><tr><th>Card</th><th>Holder</th><th>Issued</th><th>Last used</th><th className="num">Idle</th><th className="num">Loaded</th><th className="num">Balance</th></tr></thead>
            <tbody>{d.dormant.map((c: any) => <tr key={c.id}><td>{c.code}</td><td>{c.name || '-'}</td><td>{when(c.issued)}</td><td>{c.lastUsed === c.issued ? <span className="dim">never</span> : when(c.lastUsed)}</td>
              <td className="num">{c.idleDays >= 365 ? `${(c.idleDays / 365).toFixed(1)} yr` : `${c.idleDays} d`}</td><td className="num">{money(c.initialCents)}</td><td className="num"><b>{money(c.balanceCents)}</b></td></tr>)}</tbody></table>
        </section>
      )}
    </>
  );
}

/* ================= attach rate by server ================= */
export function AttachRate() {
  const [days, setDays] = useState(28);
  const [d] = useLive(['orders'], () => api(`/staff/attach-rate?from=${addDays(todayStr(), -(days - 1))}&to=${todayStr()}`), [days]);
  const [cats, setCats] = useState<string[] | null>(null);
  if (!d) return null;
  const below = d.categories.filter((c: any) => c.pct < 90);
  const pick = cats ?? (below.length ? below : d.categories).slice(0, 4).map((c: any) => c.name);
  const avg = Object.fromEntries(d.categories.map((c: any) => [c.name, c.pct]));
  return (
    <>
      <PageHead title="Attach rate" sub="The share of each server's checks that include a dessert, a drink, a side or any other category. Find who's great at suggesting dessert and have them show the others.">
        <select className="input" style={{ width: 'auto' }} value={days} onChange={(e) => setDays(Number(e.target.value))}>{[7, 28, 91].map((n) => <option key={n} value={n}>Last {n} days</option>)}</select>
      </PageHead>
      {!d.checks ? <Empty title="No paid checks">Paid checks in this period show up here.</Empty> : (
        <>
          <section className="panel" style={{ marginBottom: 16 }}><div className="panel-b"><div className="row wrap" style={{ gap: 8 }}><span className="dim" style={{ fontSize: 13 }}>Compare:</span>
            {d.categories.map((c: any) => <button key={c.name} className={`btn sm ${pick.includes(c.name) ? 'primary' : 'ghost'}`} onClick={() => setCats(pick.includes(c.name) ? pick.filter((x: string) => x !== c.name) : [...pick, c.name])}>{c.name} · {c.pct}%</button>)}
          </div></div></section>
          <section className="panel">
            <table className="list"><thead><tr><th>Server</th><th className="num">Checks</th>{pick.map((c: string) => <th key={c} className="num">{c}</th>)}</tr></thead>
              <tbody>
                <tr><td className="dim">Everyone</td><td className="num dim">{d.checks}</td>{pick.map((c: string) => <td key={c} className="num dim">{avg[c]}%</td>)}</tr>
                {d.servers.map((s: any) => <tr key={s.userId}><td><b>{s.name}</b></td><td className="num">{s.checks}</td>{pick.map((c: string) => { const v = s.rates[c] ?? 0; const diff = v - (avg[c] ?? 0); return (
                  <td key={c} className="num">{v}%{s.checks >= 5 && Math.abs(diff) >= 5 && <span className={`chip ${diff > 0 ? 'teal' : 'rose'}`} style={{ marginLeft: 6 }}>{diff > 0 ? '+' : ''}{Math.round(diff)}</span>}</td>); })}</tr>)}
              </tbody></table>
          </section>
          <p className="dim" style={{ fontSize: 12.5, marginTop: 10 }}>A check counts once per category however many of that category it has. Free items and remakes don't count. Differences show for servers with 5 or more checks.</p>
        </>
      )}
    </>
  );
}
