// Round 43: the inspector binder. Everything a health or fire inspector asks for, on one page: required service
// visits with certificates, licenses and permits, fire and safety gear checks, temperature logs for the period and
// the team's certificates. "Print / save as PDF" prints just the binder, in black on white.
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../lib';
import { Icon } from '../ui';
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

function Binder({ d, allTemps }: { d: any; allTemps: boolean }) {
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
      </div>

      <Section title="Required service visits" note="Hood cleaning, grease trap, fire suppression and others">
        {!d.services.length ? <None>No required services set up. Add them on the Equipment page.</None> : (
          <table className="list"><thead><tr><th>Service</th><th>Vendor</th><th>Last visit</th><th>Next due</th><th>Certificate</th><th>Status</th></tr></thead>
            <tbody>{d.services.map((x: any) => (
              <tr key={x.id} className={x.status === 'overdue' || x.status === 'never' ? 'binder-bad' : ''}>
                <td><b>{x.name}</b>{x.name !== x.kindLabel && <div className="dim" style={{ fontSize: 12 }}>{x.kindLabel}</div>}</td>
                <td>{x.vendor || '—'}{x.vendorPhone && <div className="dim" style={{ fontSize: 12 }}>{x.vendorPhone}</div>}</td>
                <td>{x.lastVisit ? nice(x.lastVisit) : 'None on record'}</td>
                <td>{x.nextDue ? nice(x.nextDue) : '—'}{x.everyDays ? <div className="dim" style={{ fontSize: 12 }}>every {x.everyDays} days</div> : null}</td>
                <td>{x.lastCertificate ? <div className="row" style={{ gap: 8, alignItems: 'center' }}>
                  {x.lastCertificate.hasPhoto && <img className="binder-photo" src={`/api/staff/equipment-events/${x.lastCertificate.eventId}/photo`} alt={`Certificate for ${x.name}`} />}
                  <div>{x.lastCertificate.number ? <b>No. {x.lastCertificate.number}</b> : 'Photo on file'}<div className="dim" style={{ fontSize: 12 }}>{nice(x.lastCertificate.at)}</div></div></div> : '—'}</td>
                <td><Chip s={SERVICE_STATUS[x.status]} /></td>
              </tr>
            ))}</tbody></table>
        )}
      </Section>

      <Section title="Licenses and permits">
        {!d.permits.length ? <None>No licenses or permits on file. Add them in Back office.</None> : (
          <table className="list"><thead><tr><th>Name</th><th>Number</th><th>Issued by</th><th>Expires</th><th>Status</th></tr></thead>
            <tbody>{d.permits.map((p: any) => (
              <tr key={p.id} className={p.status === 'expired' ? 'binder-bad' : ''}><td><b>{p.name}</b><div className="dim" style={{ fontSize: 12 }}>{cap(p.kind)}</div></td><td>{p.number || '—'}</td><td>{p.issuer || '—'}</td>
                <td>{p.expires_on ? nice(p.expires_on) : '—'}</td><td><Chip s={PERMIT_STATUS[p.status]} /></td></tr>
            ))}</tbody></table>
        )}
      </Section>

      <Section title="Fire and safety gear">
        {!d.safety.length ? <None>No safety gear listed. Add extinguishers and first aid kits on the Fire and safety gear page.</None> : (
          <table className="list"><thead><tr><th>Item</th><th>Where</th><th>Last check</th><th>Next due</th><th>Expires</th><th>Status</th></tr></thead>
            <tbody>{d.safety.map((g: any) => (
              <tr key={g.id} className={g.status === 'overdue' || g.status === 'never' || g.status === 'problem' ? 'binder-bad' : ''}>
                <td><b>{g.name}</b><div className="dim" style={{ fontSize: 12 }}>{SAFETY_KIND[g.kind] || cap(g.kind)}</div></td><td>{g.location || '—'}</td>
                <td>{g.lastCheck ? <>{when(g.lastCheck.at)}{g.lastCheck.by && <div className="dim" style={{ fontSize: 12 }}>by {g.lastCheck.by}</div>}{!g.lastCheck.ok && g.lastCheck.note && <div style={{ fontSize: 12 }}>Problem: {g.lastCheck.note}</div>}</> : 'Never'}</td>
                <td>{g.nextDue ? nice(g.nextDue) : '—'}</td><td>{g.expires ? nice(g.expires) : '—'}</td><td><Chip s={SAFETY_STATUS[g.status]} /></td></tr>
            ))}</tbody></table>
        )}
      </Section>

      <Section title="Temperature logs" note={allTemps ? 'Every reading in the period' : 'Only readings out of range'}>
        {!d.temps.units.length ? <None>No fridges or freezers set up for temperature logs. Add them on the Checklists page.</None> : (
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

      <Section title="Staff certificates" note="Food handler, food protection manager, alcohol server and others">
        {!d.certificates.length ? <None>No staff certificates on file. Staff can add theirs on the Certificates page.</None> : (
          <table className="list"><thead><tr><th>Person</th><th>Certificate</th><th>Number</th><th>Issued</th><th>Expires</th><th>Status</th></tr></thead>
            <tbody>{d.certificates.map((c: any, i: number) => (
              <tr key={i} className={c.status === 'expired' ? 'binder-bad' : ''}><td><b>{c.name}</b></td><td>{c.kind}{c.photo && <div className="dim" style={{ fontSize: 12 }}>Copy on file</div>}</td><td>{c.number || '—'}</td>
                <td>{c.issued ? nice(c.issued) : '—'}</td><td>{c.expires ? nice(c.expires) : '—'}</td><td><Chip s={CERT_STATUS[c.status]} />{c.verified && <div className="dim" style={{ fontSize: 12 }}>Checked by a manager</div>}</td></tr>
            ))}</tbody></table>
        )}
      </Section>
    </div>
  );
}

export function InspectorBinder() {
  const [days, setDays] = useState(30);
  const [allTemps, setAllTemps] = useState(true);
  const [d] = useLive(['equipment', 'office', 'safety', 'checklists', 'certs'], () => api(`/staff/inspector-binder?days=${days}`), [days]);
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
      {!d ? null : <Binder d={d} allTemps={allTemps} />}
      {d && printing && createPortal(<div className="binder-print"><Binder d={d} allTemps={allTemps} /></div>, document.body)}
    </>
  );
}
