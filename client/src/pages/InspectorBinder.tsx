// Round 43: the inspector binder. Everything a health or fire inspector asks for, on one page: required service
// visits with certificates, licenses and permits, fire and safety gear checks, temperature logs for the period and
// the team's certificates. "Print / save as PDF" prints just the binder, in black on white.
// Round 45: pest control (sightings in the period, anything still open, and the pest control company's visits).
// Round 46: the allergens on the menu (every active dish against the allergens that are used).
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useParams } from 'react-router-dom';
import { api } from '../lib';
import { Icon, useToast } from '../ui';
import { PageHead, useLive } from './CommandCenter';

const PERIODS = [7, 14, 30, 60, 90, 180, 365];
const nice = (d: string) => (d ? new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '');
const when = (ts: string) => (ts ? new Date(`${ts.replace(' ', 'T')}Z`).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1).replace(/_/g, ' ') : '');
const SAFETY_KIND: Record<string, string> = { extinguisher: 'Fire extinguisher', first_aid: 'First aid kit', aed: 'AED', eyewash: 'Eyewash station', alarm: 'Alarm', sprinkler: 'Sprinklers', emergency_light: 'Emergency light', other: 'Other' };
const SERVICE_STATUS: Record<string, [string, string]> = { ok: ['teal', 'Up to date'], due_soon: ['amber', 'Due soon'], overdue: ['rose', 'Overdue'], never: ['rose', 'No visit on record'] };
const PERMIT_STATUS: Record<string, [string, string]> = { ok: ['teal', 'Current'], soon: ['amber', 'Renew soon'], expired: ['rose', 'Expired'], none: ['', 'No expiry'] };
const SAFETY_STATUS: Record<string, [string, string]> = { ok: ['teal', 'Checked'], due: ['amber', 'Due soon'], overdue: ['rose', 'Overdue'], never: ['rose', 'Never checked'], problem: ['rose', 'Problem found'] };
const CERT_STATUS: Record<string, [string, string]> = { ok: ['teal', 'Current'], soon: ['amber', 'Expires soon'], expired: ['rose', 'Expired'] };
const Chip = ({ s }: { s?: [string, string] }) => (s ? <span className={`chip ${s[0]}`}>{s[1]}</span> : null);

function Section({ title, note, children }: { title: string; note?: string; children: any }) {
  return (
    <section className="panel binder-sec"><div className="panel-h"><h3 className="grow">{title}</h3>{note && <span className="muted" style={{ fontSize: 13 }}>{note}</span>}</div>{children}</section>
  );
}
const None = ({ children }: { children: any }) => <div className="panel-b muted">{children}</div>;

/** The binder itself. `pub`: the inspector's read-only copy (no "add this" hints, photos through the link). */
function Binder({ d, allTemps, pub = false }: { d: any; allTemps: boolean; pub?: boolean }) {
  const empty = (hint: string) => (pub ? 'None on file.' : hint);
  const s = d.summary;
  const temps = allTemps ? d.temps.readings : d.temps.readings.filter((r: any) => !r.ok);
  return (
    <div className="binder stack">
      <div className="binder-top">
        <h1>{d.business}</h1>
        {(d.address || d.phone) && <div className="muted">{[d.address, d.phone].filter(Boolean).join(' · ')}</div>}
        <div style={{ marginTop: 6 }}><b>Inspection records</b> · {nice(d.from)} to {nice(d.to)} ({d.days} day{d.days === 1 ? '' : 's'}) · printed {nice(d.to)}</div>
      </div>
      <div className="binder-sum">
        <span><b>{s.servicesDue}</b> required service{s.servicesDue === 1 ? '' : 's'} overdue or missing</span>
        <span><b>{s.permitsExpired}</b> expired permit{s.permitsExpired === 1 ? '' : 's'}</span>
        <span><b>{s.safetyProblems}</b> safety item{s.safetyProblems === 1 ? '' : 's'} needing a check</span>
        <span><b>{s.tempReadings}</b> temperature reading{s.tempReadings === 1 ? '' : 's'}, <b>{s.tempsOut}</b> out of range{s.tempsOutNoAction ? `, ${s.tempsOutNoAction} with no action written down` : ''}</span>
        <span><b>{s.certsExpired}</b> expired staff certificate{s.certsExpired === 1 ? '' : 's'}</span>
        {s.pestOpen !== undefined && <span className={s.pestOpen ? 'binder-out' : ''}><b>{s.pestOpen}</b> pest sighting{s.pestOpen === 1 ? '' : 's'} not dealt with yet</span>}
        {s.allergensNoInfo !== undefined && <span><b>{s.allergensNoInfo}</b> dish{s.allergensNoInfo === 1 ? '' : 'es'} with no allergen info</span>}
      </div>

      <Section title="Required service visits" note="Hood cleaning, grease trap, fire suppression and others">
        {!d.services.length ? <None>{empty('No required services set up. Add them on the Equipment page.')}</None> : (
          <table className="list"><thead><tr><th>Service</th><th>Vendor</th><th>Last visit</th><th>Next due</th><th>Certificate</th><th>Status</th></tr></thead>
            <tbody>{d.services.map((x: any, i: number) => (
              <tr key={x.id ?? i} className={x.status === 'overdue' || x.status === 'never' ? 'binder-bad' : ''}>
                <td><b>{x.name}</b>{x.name !== x.kindLabel && <div className="dim" style={{ fontSize: 12 }}>{x.kindLabel}</div>}</td>
                <td>{x.vendor || '—'}{x.vendorPhone && <div className="dim" style={{ fontSize: 12 }}>{x.vendorPhone}</div>}</td>
                <td>{x.lastVisit ? nice(x.lastVisit) : 'None on record'}</td>
                <td>{x.nextDue ? nice(x.nextDue) : '—'}{x.everyDays ? <div className="dim" style={{ fontSize: 12 }}>every {x.everyDays} days</div> : null}</td>
                <td>{x.lastCertificate ? <div className="row" style={{ gap: 8, alignItems: 'center' }}>
                  {(x.lastCertificate.photo || x.lastCertificate.hasPhoto) && <a href={x.lastCertificate.photo || `/api/staff/equipment-events/${x.lastCertificate.eventId}/photo`} target="_blank" rel="noreferrer"><img className="binder-photo" src={x.lastCertificate.photo || `/api/staff/equipment-events/${x.lastCertificate.eventId}/photo`} alt={`Certificate for ${x.name}`} /></a>}
                  <div>{x.lastCertificate.number ? <b>No. {x.lastCertificate.number}</b> : 'Photo on file'}<div className="dim" style={{ fontSize: 12 }}>{nice(x.lastCertificate.at)}</div></div></div> : '—'}</td>
                <td><Chip s={SERVICE_STATUS[x.status]} /></td>
              </tr>
            ))}</tbody></table>
        )}
      </Section>

      <Section title="Licenses and permits">
        {!d.permits.length ? <None>{empty('No licenses or permits on file. Add them in Back office.')}</None> : (
          <table className="list"><thead><tr><th>Name</th><th>Number</th><th>Issued by</th><th>Expires</th><th>Status</th></tr></thead>
            <tbody>{d.permits.map((p: any, i: number) => (
              <tr key={p.id ?? i} className={p.status === 'expired' ? 'binder-bad' : ''}><td><b>{p.name}</b><div className="dim" style={{ fontSize: 12 }}>{cap(p.kind)}</div></td><td>{p.number || '—'}</td><td>{p.issuer || '—'}</td>
                <td>{p.expires_on ? nice(p.expires_on) : '—'}</td><td><Chip s={PERMIT_STATUS[p.status]} /></td></tr>
            ))}</tbody></table>
        )}
      </Section>

      <Section title="Fire and safety gear">
        {!d.safety.length ? <None>{empty('No safety gear listed. Add extinguishers and first aid kits on the Fire and safety gear page.')}</None> : (
          <table className="list"><thead><tr><th>Item</th><th>Where</th><th>Last check</th><th>Next due</th><th>Expires</th><th>Status</th></tr></thead>
            <tbody>{d.safety.map((g: any, i: number) => (
              <tr key={g.id ?? i} className={g.status === 'overdue' || g.status === 'never' || g.status === 'problem' ? 'binder-bad' : ''}>
                <td><b>{g.name}</b><div className="dim" style={{ fontSize: 12 }}>{SAFETY_KIND[g.kind] || cap(g.kind)}</div></td><td>{g.location || '—'}</td>
                <td>{g.lastCheck ? <>{when(g.lastCheck.at)}{g.lastCheck.by && <div className="dim" style={{ fontSize: 12 }}>by {g.lastCheck.by}</div>}{!g.lastCheck.ok && g.lastCheck.note && <div style={{ fontSize: 12 }}>Problem: {g.lastCheck.note}</div>}</> : 'Never'}</td>
                <td>{g.nextDue ? nice(g.nextDue) : '—'}</td><td>{g.expires ? nice(g.expires) : '—'}</td><td><Chip s={SAFETY_STATUS[g.status]} /></td></tr>
            ))}</tbody></table>
        )}
      </Section>

      <Section title="Temperature logs" note={allTemps ? 'Every reading in the period' : 'Only readings out of range'}>
        {!d.temps.units.length ? <None>{empty('No fridges or freezers set up for temperature logs. Add them on the Checklists page.')}</None> : (
          <>
            <div className="panel-b stack" style={{ gap: 4 }}>{d.temps.units.map((u: any) => (
              <div key={u.name} style={{ fontSize: 14 }}><b>{u.name}</b> <span className="muted">({u.min}–{u.max}°{u.scale})</span>: {u.readings} reading{u.readings === 1 ? '' : 's'}{u.outOfRange ? <>, <b className="binder-out">{u.outOfRange} out of range</b></> : ', all in range'}</div>
            ))}</div>
            {!temps.length ? <None>{allTemps ? 'No readings in this period.' : 'No readings out of range in this period.'}</None> : (
              <table className="list"><thead><tr><th>When</th><th>Unit</th><th className="num">Reading</th><th>By</th><th>Note or what was done</th></tr></thead>
                <tbody>{temps.map((r: any, i: number) => (
                  <tr key={i} className={r.ok ? '' : 'binder-bad'}><td>{when(r.at)}</td><td>{r.unit}</td>
                    <td className="num"><b>{r.value}°{r.scale}</b>{!r.ok && <div className="binder-out" style={{ fontSize: 11.5 }}>OUT OF RANGE ({r.min}–{r.max})</div>}</td><td>{r.by || '—'}</td>
                    <td>{!r.ok && (r.corrective ? <div><b>Action:</b> {r.corrective}</div> : <div className="binder-out">No action written down</div>)}{r.note && <div className="dim" style={{ fontSize: 12.5 }}>{r.note}</div>}</td></tr>
                ))}</tbody></table>
            )}
          </>
        )}
      </Section>

      {d.pest && <PestSection p={d.pest} empty={empty} />}

      {d.allergens && <AllergenSection a={d.allergens} empty={empty} />}

      <Section title="Staff certificates" note="Food handler, food protection manager, alcohol server and others">
        {!d.certificates.length ? <None>{empty('No staff certificates on file. Staff can add theirs on the Certificates page.')}</None> : (
          <table className="list"><thead><tr><th>Person</th><th>Certificate</th><th>Number</th><th>Issued</th><th>Expires</th><th>Status</th></tr></thead>
            <tbody>{d.certificates.map((c: any, i: number) => (
              <tr key={i} className={c.status === 'expired' ? 'binder-bad' : ''}><td><b>{c.name}</b></td><td>{c.kind}{c.photo && <div style={{ fontSize: 12 }}><a href={c.photo} target="_blank" rel="noreferrer">See the copy on file</a></div>}</td><td>{c.number || '—'}</td>
                <td>{c.issued ? nice(c.issued) : '—'}</td><td>{c.expires ? nice(c.expires) : '—'}</td><td><Chip s={CERT_STATUS[c.status]} />{c.verified && <div className="dim" style={{ fontSize: 12 }}>Checked by a manager</div>}</td></tr>
            ))}</tbody></table>
        )}
      </Section>
    </div>
  );
}

function AllergenSection({ a, empty }: { a: any; empty: (hint: string) => string }) {
  const note = a.updatedAt ? `Allergen info last changed ${when(a.updatedAt)}` : 'What each dish on the menu contains';
  return (
    <Section title="Allergens on the menu" note={note}>
      {!a.dishes.length ? <None>{empty('No dishes on the menu yet.')}</None> : (
        <>
          <div className="panel-b muted" style={{ fontSize: 13.5 }}>
            {a.used.length ? `A ✓ means the dish contains that allergen. Only allergens used on the menu are shown.` : 'No allergens are marked on any dish.'}
            {a.noInfo > 0 && <> <b className="binder-out">{a.noInfo} dish{a.noInfo === 1 ? ' has' : 'es have'} no allergen info</b>{empty(' (mark them under Allergens, diets and Spanish names on the Admin page)')}.</>}
          </div>
          <div className="binder-allergens" style={{ overflowX: 'auto' }}>
            <table className="list"><thead><tr><th>Dish</th>{a.used.map((x: string) => <th key={x} className="num" style={{ textAlign: 'center' }}>{cap(x)}</th>)}</tr></thead>
              <tbody>{a.dishes.map((m: any, i: number) => (
                <tr key={i} className={m.noInfo ? 'binder-bad' : ''}>
                  <td><b>{m.name}</b>{m.category && <div className="dim" style={{ fontSize: 12 }}>{m.category}</div>}{m.noInfo && <div className="binder-out" style={{ fontSize: 11.5 }}>No allergen info</div>}</td>
                  {a.used.map((x: string) => <td key={x} style={{ textAlign: 'center' }}>{m.allergens.includes(x) ? <b aria-label={`Contains ${x}`}>✓</b> : ''}</td>)}
                </tr>
              ))}</tbody></table>
          </div>
        </>
      )}
    </Section>
  );
}

const SEVERITY: Record<string, string> = { low: 'Low', medium: 'Medium', high: 'High' };
function PestSection({ p, empty }: { p: any; empty: (hint: string) => string }) {
  const v = p.lastVisit;
  return (
    <Section title="Pest control" note="Sightings in the period, anything still open, and the pest control company's visits">
      <div className="panel-b stack binder-pest" style={{ gap: 4, fontSize: 14 }}>
        {v ? (
          <>
            <div><b>Last visit by the pest control company:</b> {nice(v.day)}, {v.company}{v.technician ? ` (${v.technician})` : ''}{v.reportNo ? `, report no. ${v.reportNo}` : ''}</div>
            {v.treatments && <div><b>Treatments:</b> {v.treatments}</div>}
            {v.findings && <div><b>Findings:</b> {v.findings}</div>}
            {v.areas && <div><b>Areas:</b> {v.areas}</div>}
            <div>{p.nextDue ? <>Next visit due <b className={p.overdue ? 'binder-out' : ''}>{nice(p.nextDue)}</b>{p.overdue ? ' (overdue)' : ''}</> : 'No next visit date on file.'}</div>
          </>
        ) : <div className="muted">{empty('No pest control company visit on record. Log visits on the Pest log page.')}</div>}
      </div>
      {p.visits.length > 1 && (
        <table className="list"><thead><tr><th>Visit</th><th>Company</th><th>Report</th><th>Treatments and findings</th></tr></thead>
          <tbody>{p.visits.map((x: any, i: number) => (
            <tr key={i}><td>{nice(x.day)}</td><td>{x.company}{x.technician && <div className="dim" style={{ fontSize: 12 }}>{x.technician}</div>}</td><td>{x.reportNo || '—'}</td>
              <td>{x.treatments || '—'}{x.findings && <div className="dim" style={{ fontSize: 12.5 }}>{x.findings}</div>}</td></tr>
          ))}</tbody></table>
      )}
      {!p.sightings.length ? <None>No pest sightings in this period.</None> : (
        <table className="list"><thead><tr><th>Date</th><th>Where</th><th>Pest</th><th>How bad</th><th>Seen by</th><th>What was done</th></tr></thead>
          <tbody>{p.sightings.map((x: any, i: number) => (
            <tr key={i} className={x.resolved ? '' : 'binder-bad'}><td>{nice(x.day)}</td><td>{x.area}</td>
              <td><b>{cap(x.pest)}</b>{x.note && <div className="dim" style={{ fontSize: 12.5 }}>{x.note}</div>}</td><td>{SEVERITY[x.severity] || cap(x.severity)}</td><td>{x.by || '—'}</td>
              <td>{x.resolved ? <>{x.resolution || 'Dealt with'}<div className="dim" style={{ fontSize: 12 }}>{nice(x.resolvedAt)}{x.resolvedBy ? ` by ${x.resolvedBy}` : ''}</div></> : <span className="binder-out">Not dealt with yet</span>}</td></tr>
          ))}</tbody></table>
      )}
    </Section>
  );
}

export function InspectorBinder() {
  const [days, setDays] = useState(30);
  const [allTemps, setAllTemps] = useState(true);
  const [d] = useLive(['equipment', 'office', 'safety', 'checklists', 'certs', 'pest', 'menu'], () => api(`/staff/inspector-binder?days=${days}`), [days]);
  const [printing, setPrinting] = useState(false);
  useEffect(() => {
    if (!printing) return;
    document.body.classList.add('printing-binder');
    const done = () => { document.body.classList.remove('printing-binder'); setPrinting(false); };
    window.addEventListener('afterprint', done, { once: true });
    const t = setTimeout(() => window.print(), 400); // give the certificate photos a moment to show
    return () => { clearTimeout(t); window.removeEventListener('afterprint', done); document.body.classList.remove('printing-binder'); };
  }, [printing]);
  return (
    <>
      <PageHead title="Inspector binder" sub="Everything a health or fire inspector asks for, on one page. Print it, or choose “Save as PDF” in the print window.">
        <select className="input" style={{ width: 'auto' }} value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="Period">{PERIODS.map((n) => <option key={n} value={n}>Last {n} days</option>)}</select>
        <label className="row" style={{ gap: 6, fontSize: 14 }}><input type="checkbox" checked={allTemps} onChange={(e) => setAllTemps(e.target.checked)} />Every temperature reading</label>
        <button className="btn primary" disabled={!d} onClick={() => setPrinting(true)}><Icon name="print" size={17} />Print / save as PDF</button>
      </PageHead>
      <SharePanel days={days} />
      {!d ? null : <Binder d={d} allTemps={allTemps} />}
      {d && printing && createPortal(<div className="binder-print"><Binder d={d} allTemps={allTemps} /></div>, document.body)}
    </>
  );
}

/* ===== share with an inspector: a read-only link that stops working on its own ===== */
const VALID = [1, 3, 7, 14, 30];
const ago = (ts: string) => (ts ? when(ts) : '');
/** "Dec 24, 9:12 AM" from a database time (UTC). */
const openedAt = (ts: string) => new Date(`${ts.replace(' ', 'T')}Z`).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
function SharePanel({ days }: { days: number }) {
  const toast = useToast();
  const [links, reload] = useLive(['binder'], () => api('/staff/inspector-binder/links'));
  const [valid, setValid] = useState(7);
  const [made, setMade] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const copy = (link: string) => navigator.clipboard?.writeText(link).then(() => toast('Link copied', 'ok')).catch(() => toast('Select the link and copy it', 'err'));
  const create = async () => {
    setBusy(true);
    try { const r = await api('/staff/inspector-binder/links', { method: 'POST', body: { days, validDays: valid } }); setMade(r); copy(r.link); reload(); } catch (e: any) { toast(e.message, 'err'); }
    setBusy(false);
  };
  const turnOff = async (l: any) => {
    if (!confirm('Turn this link off? Anyone who has it will see “This link has expired”.')) return;
    try { await api(`/staff/inspector-binder/links/${l.id}`, { method: 'DELETE' }); toast('Link turned off', 'ok'); if (made?.id === l.id) setMade(null); reload(); } catch (e: any) { toast(e.message, 'err'); }
  };
  return (
    <section className="panel" style={{ marginBottom: 14 }}>
      <div className="panel-h"><h3 className="grow">Share with an inspector</h3>{links?.length > 0 && <span className="chip teal">{links.length} link{links.length === 1 ? '' : 's'} working</span>}</div>
      <div className="panel-b stack" style={{ gap: 10 }}>
        <span className="muted" style={{ fontSize: 13.5 }}>Send the inspector a link to this binder (last {days} day{days === 1 ? '' : 's'}). They can look at it and print it without signing in. They can’t change anything, and they don’t see phone numbers or full staff names. The link stops working on its own.</span>
        <div className="row wrap" style={{ gap: 8 }}>
          <label className="row" style={{ gap: 6, fontSize: 14 }}>Link works for
            <select className="input" style={{ width: 'auto' }} value={valid} onChange={(e) => setValid(Number(e.target.value))}>{VALID.map((n) => <option key={n} value={n}>{n} day{n === 1 ? '' : 's'}</option>)}</select></label>
          <button className="btn primary" disabled={busy} onClick={create}><Icon name="plus" size={16} />Make a link</button>
        </div>
        {made && <div className="stack" style={{ gap: 6 }}>
          <span style={{ fontSize: 13.5 }}><b>Here is the link.</b> Copy it now: for safety it is only shown once.</span>
          <div className="row" style={{ gap: 8 }}><input className="input grow" readOnly value={made.link} onFocus={(e) => e.target.select()} aria-label="Inspector link" />
            <button className="btn" onClick={() => copy(made.link)}>Copy</button></div>
        </div>}
        {links?.length > 0 && <table className="list"><thead><tr><th>Made</th><th>Shows</th><th>Works until</th><th>Opened</th><th /></tr></thead>
          <tbody>{links.map((l: any) => (
            <tr key={l.id}><td>{ago(l.createdAt)}{l.by && <div className="dim" style={{ fontSize: 12 }}>by {l.by}</div>}</td><td>Last {l.days} day{l.days === 1 ? '' : 's'}</td><td>{when(l.expiresAt)}</td>
              <td>{l.firstViewedAt && <div>Opened {openedAt(l.firstViewedAt)}</div>}{l.views ? <div className={l.firstViewedAt ? 'dim' : undefined} style={l.firstViewedAt ? { fontSize: 12 } : undefined}>{`${l.views} time${l.views === 1 ? '' : 's'}, last ${ago(l.lastViewedAt)}`}</div> : 'Not yet'}</td>
              <td className="num"><button className="btn sm ghost" onClick={() => turnOff(l)}>Turn off</button></td></tr>
          ))}</tbody></table>}
      </div>
    </section>
  );
}

/* ===== the inspector's page: /inspect/:token, no sign-in, no staff menus ===== */
export function InspectPage() {
  const { token } = useParams();
  const l = new URLSearchParams(window.location.search).get('l');
  const [d, setD] = useState<any>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    fetch(`/api/public/binder/${encodeURIComponent(token || '')}${l ? `?l=${encodeURIComponent(l)}` : ''}`, { cache: 'no-store', referrerPolicy: 'no-referrer' })
      .then(async (r) => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || 'This link has expired'); return j; })
      .then(setD).catch((e) => setErr(e.message));
  }, [token, l]);
  useEffect(() => {
    const m = document.createElement('meta'); m.name = 'robots'; m.content = 'noindex, nofollow'; document.head.appendChild(m);
    const r = document.createElement('meta'); r.name = 'referrer'; r.content = 'no-referrer'; document.head.appendChild(r);
    return () => { m.remove(); r.remove(); };
  }, []);
  useEffect(() => { if (d) document.title = `${d.business}: inspection records`; }, [d]);
  if (!d) return <div style={{ maxWidth: 440, margin: '60px auto', padding: 16 }}><div className="panel" style={{ padding: 24, textAlign: 'center' }}>{err ? <><b style={{ fontSize: 18 }}>{err}</b><div className="muted" style={{ marginTop: 8 }}>Ask the business for a new link.</div></> : 'Loading…'}</div></div>;
  return (
    <div className="inspect-page" style={{ maxWidth: 1100, margin: '0 auto', padding: 16 }}>
      <div className="row wrap inspect-bar" style={{ marginBottom: 12, gap: 8 }}>
        <span className="muted grow" style={{ fontSize: 13.5 }}>Read-only copy for an inspector. This link works until {when(d.expiresAt)}.</span>
        <button className="btn primary" onClick={() => window.print()}><Icon name="print" size={17} />Print / save as PDF</button>
      </div>
      <Binder d={d} allTemps pub />
    </div>
  );
}
