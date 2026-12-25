// Catering on the prep list (the kitchen Prep list page and the Scale for catering page): what the catering events
// prepped on a day need, added up per ingredient, against what is on hand. Also the owner's calendar link for phones.
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../lib';
import { Icon, useToast } from '../ui';
import { useCC, useLive } from './CommandCenter';
import { AllergyWarnings, DietLine, DietTotals } from './cateringDiet';

const num = (v: number) => (v ?? 0).toLocaleString(undefined, { maximumFractionDigits: 2 });
const addDay = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/** One table: each ingredient the catering events need, how much is on hand, and what is short. */
export function CateringNeeds({ n }: { n: any }) {
  if (!n) return null;
  return (
    <section className="panel" style={{ marginTop: 16 }}>
      <div className="panel-h"><h3 className="grow">Catering: everything to prep</h3>{n.shortCount > 0 && <span className="chip rose">{n.shortCount} short</span>}</div>
      <div className="panel-b" style={{ paddingBottom: 6 }}>{n.sentence}</div>
      {n.ingredients.length > 0 && (
        <table className="list"><thead><tr><th>Ingredient</th><th className="num">Needed</th><th className="num">On hand</th><th>For</th><th /></tr></thead>
          <tbody>{n.ingredients.map((g: any) => (
            <tr key={g.ingredientId}><td><b>{g.name}</b></td><td className="num"><b>{num(g.qty)} {g.unit}</b></td>
              <td className="num muted">{g.tracked ? <>{num(g.onHand)} {g.unit}{g.setAside > 0 && <div className="dim" style={{ fontSize: 12 }}>{num(g.setAside)} kept for other events</div>}</> : 'Not counted'}</td>
              <td className="muted" style={{ fontSize: 13 }}>{g.events.join(', ')}</td>
              <td>{g.short ? <span className="chip rose">Short {num(g.shortBy)} {g.unit}</span> : g.tracked ? <span className="chip teal">Enough</span> : <span className="chip">Check by hand</span>}</td></tr>
          ))}</tbody></table>
      )}
    </section>
  );
}

/** The catering part of the kitchen's prep list for a day, with a day picker and a print button (Scale for catering). */
export function CateringPrepSection({ today }: { today: string }) {
  const [date, setDate] = useState(addDay(today, 1));
  const [printing, setPrinting] = useState(false);
  const [d] = useLive(['menu'], () => api(`/staff/prep?date=${date}`), [date]);
  useEffect(() => {
    if (!printing) return undefined;
    document.body.classList.add('printing-prep');
    const done = () => { document.body.classList.remove('printing-prep'); setPrinting(false); };
    window.addEventListener('afterprint', done, { once: true });
    const t = setTimeout(() => window.print(), 50);
    return () => { clearTimeout(t); window.removeEventListener('afterprint', done); document.body.classList.remove('printing-prep'); };
  }, [printing]);
  const n = d?.cateringNeeds;
  const body = (forPrint?: boolean) => (
    <>
      {forPrint && <h1 style={{ margin: '0 0 8px' }}>Catering prep for {n.day}</h1>}
      <DietTotals t={d.dietaryTotals} />
      <CateringNeeds n={n} />
      {(d.catering || []).filter((g: any) => n.events.some((x: any) => x.holdId === g.holdId)).map((g: any) => (
        <section key={g.holdId} className="panel" style={{ marginTop: 12 }}><div className="panel-h"><h3 className="grow">{g.title}</h3><span className="chip blue">{g.dayBefore ? 'Event is the next day' : 'Event day'}</span></div>
          <DietLine x={g} red style={{ margin: '6px 12px' }} />
          <AllergyWarnings x={g} style={{ margin: '6px 12px' }} />
          <table className="list"><tbody>{g.lines.map((l: any) => <tr key={l.id}><td>{l.name}</td><td className="num">{num(l.qty)} {l.unit}</td><td>{l.doneBy ? <span className="chip teal">Done · {l.doneBy}</span> : forPrint ? '☐' : null}</td></tr>)}</tbody></table></section>
      ))}
    </>
  );
  return (
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-h"><h3 className="grow">Prep list</h3>
        <input className="input" type="date" style={{ width: 160 }} value={date} onChange={(e) => e.target.value && setDate(e.target.value)} aria-label="Prep day" />
        <button className="btn sm" disabled={!n || !n.events.length} onClick={() => setPrinting(true)}><Icon name="print" size={16} />Print</button></div>
      <div className="panel-b dim" style={{ fontSize: 12.5, paddingBottom: 0 }}>What the kitchen preps for catering that day: events on that day, and events the next day marked "Prep the day before". The same list shows on the kitchen's Prep list page.</div>
      {n ? body() : <div className="panel-b muted">Loading…</div>}
      {printing && n && createPortal(<div className="prep-print">{body(true)}</div>, document.body)}
    </section>
  );
}

/** Owners: a private calendar link so catering events show on their phone's calendar. */
export function CateringFeed() {
  const { user } = useCC() as any;
  const toast = useToast();
  const [f, setF] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const owner = user?.role === 'owner';
  useEffect(() => { if (owner) api('/staff/catering-holds/feed').then(setF).catch(() => {}); }, [owner]);
  if (!owner || !f) return null;
  const run = async (method: 'POST' | 'DELETE', ask: string, done: string) => {
    if (ask && !window.confirm(ask)) return;
    setBusy(true);
    try { setF(await api('/staff/catering-holds/feed', { method, body: method === 'POST' ? {} : undefined })); toast(done, 'ok'); } catch (e: any) { toast(e.message, 'err'); }
    setBusy(false);
  };
  const copy = () => { navigator.clipboard?.writeText(f.url).then(() => toast('Calendar link copied.', 'ok')).catch(() => toast('Copy it from the box.', 'err')); };
  return (
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-h"><h3 className="grow">Catering on your phone's calendar</h3>{f.on && <span className="chip teal">On</span>}</div>
      <div className="panel-b" style={{ display: 'grid', gap: 10 }}>
        {!f.on ? <>
          <p className="muted" style={{ margin: 0 }}>Get a private link your phone's calendar can follow. Every catering event shows on its day with what is still owed, the client and when to prep. It updates on its own.</p>
          <div><button className="btn primary" disabled={busy} onClick={() => run('POST', '', 'Calendar link made.')}>Make my calendar link</button></div>
        </> : <>
          <p className="muted" style={{ margin: 0 }}>On your phone, press "Add to my calendar", or copy the link and add it as a subscribed calendar (Google Calendar: Other calendars, From URL). Keep it private: anyone with the link can see your catering events.</p>
          <input className="input" readOnly value={f.url} onFocus={(e) => e.target.select()} aria-label="Calendar link" />
          <div className="row wrap" style={{ gap: 8 }}>
            <a className="btn primary" href={f.webcal}>Add to my calendar</a>
            <button className="btn" onClick={copy}>Copy link</button>
            <span className="grow" />
            <button className="btn ghost" disabled={busy} onClick={() => run('POST', 'Make a new link? The old link stops working, so add the new one to your calendar again.', 'New link made. The old one no longer works.')}>New link</button>
            <button className="btn ghost danger" disabled={busy} onClick={() => run('DELETE', 'Turn off the calendar link? Calendars following it stop updating.', 'Calendar link turned off.')}>Turn off</button>
          </div>
        </>}
      </div>
    </section>
  );
}
