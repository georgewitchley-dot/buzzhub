import { useEffect, useState } from 'react';
import { api, enablePush, isIOS, isStandalone, timeOf } from '../lib';
import { Modal, useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';
import { AuditLog } from './Admin';

function TwoStep({ me, reload }: { me?: any; reload?: any; }) {
  const toast = useToast();
  const [setup, setSetup] = useState(null);
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState(null);
  const [off, setOff] = useState(false);
  const start = async () => { try { setSetup(await api('/staff/security/2fa/setup', { method: 'POST' })); } catch (e) { toast(e.message, 'err'); } };
  const enable = async () => { try { const r = await api('/staff/security/2fa/enable', { method: 'POST', body: { code } }); setSetup(null); setCode(''); setCodes(r.recoveryCodes); reload(); } catch (e) { toast(e.message, 'err'); } };
  const disable = async () => { try { await api('/staff/security/2fa/disable', { method: 'POST', body: { code } }); setOff(false); setCode(''); toast('Two-step sign-in is off', 'ok'); reload(); } catch (e) { toast(e.message, 'err'); } };
  return (
    <section className="panel"><div className="panel-h"><h3 className="grow">Two-step sign-in</h3><span className={`chip ${me.twoStep ? 'teal' : 'rose'}`}>{me.twoStep ? 'On' : 'Off'}</span></div><div className="panel-b stack">
      <p className="muted" style={{ margin: 0, fontSize: 14 }}>After your PIN, you'll also enter a 6-digit code from a free authenticator app (Google Authenticator, Microsoft Authenticator, 1Password…). Someone who learns your PIN still can't get in. You're asked once per 12 hours on each device.</p>
      {me.twoStep ? (
        <>
          <span className="muted" style={{ fontSize: 14 }}>{me.recoveryLeft} of 8 recovery codes left.</span>
          <button className="btn ghost danger" onClick={() => setOff(true)}>Turn off two-step sign-in</button>
        </>
      ) : <button className="btn primary block" onClick={start}>Set up two-step sign-in</button>}
    </div>
      {setup && (
        <Modal title="Set up two-step sign-in" onClose={() => setSetup(null)}>
          <ol className="steps" style={{ color: 'var(--text)' }}><li>Open your authenticator app and add an account.</li><li>Scan this code, or type the key below.</li><li>Enter the 6-digit code the app shows.</li></ol>
          <div className="qr" dangerouslySetInnerHTML={{ __html: setup.svg }} />
          <code style={{ textAlign: 'center', letterSpacing: 1, fontSize: 15 }}>{setup.secret}</code>
          <input className="input" inputMode="numeric" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} placeholder="6-digit code" aria-label="Code from app" style={{ textAlign: 'center', fontSize: 22, letterSpacing: 6, height: 54 }} />
          <button className="btn primary lg block" disabled={code.length !== 6} onClick={enable}>Turn on</button>
        </Modal>
      )}
      {codes && (
        <Modal title="Save your recovery codes" onClose={() => setCodes(null)}>
          <p className="muted" style={{ margin: 0 }}>If you lose your phone, each of these works once instead of the app code. Print them or store them somewhere safe. You won't see them again.</p>
          <div className="codes">{codes.map((c) => <code key={c}>{c.slice(0, 5)}-{c.slice(5)}</code>)}</div>
          <div className="row"><button className="btn grow" onClick={() => navigator.clipboard?.writeText(codes.join('\n')).then(() => toast('Copied', 'ok'))}>Copy</button><button className="btn primary grow" onClick={() => setCodes(null)}>I saved them</button></div>
        </Modal>
      )}
      {off && (
        <Modal title="Turn off two-step sign-in" onClose={() => setOff(false)}>
          <input className="input" value={code} onChange={(e) => setCode(e.target.value.trim())} placeholder="Code from your app, or a recovery code" aria-label="Code" />
          <button className="btn primary block" disabled={code.length < 6} onClick={disable}>Turn off</button>
        </Modal>
      )}
    </section>
  );
}

function Devices({ owner }: { owner?: any; }) {
  const toast = useToast();
  const [data, reload] = useLive(['devices'], () => api('/staff/security/devices'));
  if (!data) return null;
  const set = async (d, body, msg) => { try { await api(`/staff/security/devices/${d.id}`, { method: 'POST', body }); toast(msg, 'ok'); reload(); } catch (e) { toast(e.message, 'err'); } };
  const toggle = async () => { try { await api('/staff/security/require-devices', { method: 'POST', body: { on: !data.requireApproved } }); toast(data.requireApproved ? 'Any device can sign in' : 'Only approved devices can sign in. This one is approved.', 'ok'); reload(); } catch (e) { toast(e.message, 'err'); } };
  const pending = data.devices.filter((d) => d.status === 'pending');
  return (
    <section className="panel"><div className="panel-h"><h3 className="grow">Devices</h3>{owner && <button className={`btn sm ${data.requireApproved ? 'primary' : ''}`} onClick={toggle} aria-pressed={data.requireApproved}>{data.requireApproved ? 'Approved devices only' : 'Any device can sign in'}</button>}</div>
      <div className="panel-b muted" style={{ fontSize: 14, paddingBottom: 0 }}>{data.requireApproved ? 'A new tablet or phone has to be approved here before anyone can sign in on it. You get an alert with its code.' : 'Turn on "Approved devices only" so a stolen PIN only works on your own tablets.'}</div>
      <table className="list"><tbody>
        {[...pending, ...data.devices.filter((d) => d.status !== 'pending')].slice(0, 30).map((d) => (
          <tr key={d.id} style={{ opacity: d.status === 'blocked' ? 0.5 : 1 }}>
            <td><b>{d.name}</b>{d.this_device ? <span className="chip" style={{ marginLeft: 8 }}>This device</span> : null}<div className="dim" style={{ fontSize: 12.5 }}>{d.ip}, last used {d.last_seen ? `${new Date(d.last_seen.replace(' ', 'T') + 'Z').toLocaleDateString()} ${timeOf(d.last_seen)}` : 'never'}</div></td>
            <td>{d.status === 'pending' ? <span className="chip amber">Waiting, code {d.code}</span> : <span className={`chip ${d.status === 'approved' ? 'teal' : 'rose'}`}>{d.status === 'approved' ? 'Approved' : 'Blocked'}</span>}</td>
            <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>{owner && <>
              {d.status !== 'approved' && <button className="btn sm primary" onClick={() => set(d, { status: 'approved' }, `${d.name} approved`)}>Approve</button>}
              {d.status !== 'blocked' && !d.this_device && <button className="btn sm ghost danger" onClick={() => set(d, { status: 'blocked' }, `${d.name} blocked`)}>Block</button>}
              <button className="btn sm ghost" onClick={() => { const n = prompt('Name this device', d.name); if (n) set(d, { name: n }, 'Renamed'); }}>Rename</button>
            </>}</td>
          </tr>
        ))}
      </tbody></table>
    </section>
  );
}

function PhoneAlerts({ me, reload }: { me?: any; reload?: any; }) {
  const toast = useToast();
  const on = async () => {
    const r = await enablePush('/staff/security/push').catch(() => 'unsupported');
    if (r === 'on') { toast('Security alerts will come to this phone', 'ok'); reload(); api('/staff/security/push/test', { method: 'POST' }).catch(() => {}); }
    else toast(r === 'needs-install' ? 'On iPhone, add this page to your Home Screen first, then try again.' : r === 'denied' ? 'Notifications are blocked for this site in your browser settings.' : "This browser can't receive notifications.", 'err');
  };
  return (
    <section className="panel"><div className="panel-h"><h3 className="grow">Security alerts on your phone</h3><span className={`chip ${me.phoneAlerts ? 'teal' : ''}`}>{me.phoneAlerts ? `${me.phoneAlerts} phone${me.phoneAlerts === 1 ? '' : 's'}` : 'Off'}</span></div><div className="panel-b stack">
      <p className="muted" style={{ margin: 0, fontSize: 14 }}>Get a notification for repeated wrong PINs, new devices trying to sign in, big voids and refunds, drawers that come up short, and recovery code use.</p>
      {isIOS() && !isStandalone() && <span className="dim" style={{ fontSize: 13 }}>On iPhone: Share, then Add to Home Screen, open it from there and tap the button.</span>}
      <button className="btn block" onClick={on}>Send alerts to this phone</button>
    </div></section>
  );
}

/** Notifications: which kinds of phone alerts this person gets. Safety and security alerts are always on. */
function Notifications({ owner }: { owner: boolean }) {
  const toast = useToast();
  const [data, reload] = useLive([], () => api('/staff/me/push-choices'));
  const [busy, setBusy] = useState('');
  const [who, setWho] = useState<{ label: string; on: string[]; off: string[] } | null>(null);
  if (!data) return null;
  const off = data.kinds.filter((k) => !k.on).length;
  const flip = async (k, on) => {
    setBusy(k.key);
    const next = data.kinds.filter((x) => !x.always && (x.key === k.key ? !on : !x.on)).map((x) => x.key);
    try { await api('/staff/me/push-choices', { method: 'PUT', body: { off: next } }); reload(); toast(on ? `${k.label}: on` : `${k.label}: off for you`, 'ok'); }
    catch (e) { toast(e.message, 'err'); }
    setBusy('');
  };
  const show = async (k) => { try { setWho(await api(`/staff/push-choices/preview?kind=${k.key}`)); } catch (e) { toast(e.message, 'err'); } };
  return (
    <section className="panel"><div className="panel-h"><h3 className="grow">Notifications</h3><span className="dim" style={{ fontSize: 13 }}>{off ? `${off} turned off` : 'All on'}</span></div><div className="panel-b stack" style={{ fontSize: 14 }}>
      <p className="muted" style={{ margin: 0 }}>Pick which alerts come to your phone. This only changes your own alerts, on every phone you use. Changes save straight away.</p>
      {!data.phones && <p className="dim" style={{ margin: 0, fontSize: 13 }}>No phone gets your alerts yet. Use "Send alerts to this phone" above first.</p>}
      {data.kinds.map((k) => (
        <label key={k.key} className="row" style={{ alignItems: 'flex-start', gap: 10 }}>
          <input type="checkbox" role="switch" checked={k.on} disabled={k.always || busy === k.key} onChange={(e) => flip(k, e.target.checked)} aria-label={`${k.label} ${k.on ? 'on' : 'off'}`} style={{ marginTop: 3 }} />
          <span className="grow"><span>{k.label}</span>{k.always && <span className="chip teal" style={{ marginLeft: 8 }}>Always on</span>}<br /><span className="muted" style={{ fontSize: 13 }}>{k.help}</span></span>
          {owner && <button type="button" className="btn sm ghost" onClick={(e) => { e.preventDefault(); show(k); }}>Who gets it</button>}
        </label>
      ))}
      <QuietHours data={data} reload={reload} />
      {who && (
        <Modal title={`Who gets "${who.label}"`} onClose={() => setWho(null)}>
          <div className="stack" style={{ fontSize: 14 }}>
            <div><b>Gets it:</b> {who.on.length ? who.on.join(', ') : 'Nobody'}</div>
            {who.off.length > 0 && <div><b>Turned it off:</b> {who.off.join(', ')}</div>}
            <p className="dim" style={{ margin: 0, fontSize: 13 }}>Managers and owners only, and only on phones where they turned alerts on.</p>
          </div>
        </Modal>
      )}
    </div></section>
  );
}

const heldWhen = (at: string) => { const d = new Date(`${String(at).replace(' ', 'T')}Z`); return Number.isNaN(d.getTime()) ? at : d.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }); };

/** Quiet hours: alerts wait until the morning (safety and security still come through), then arrive as one summary. */
function QuietHours({ data, reload }) {
  const toast = useToast();
  const q = data.quietHours || { on: false, start: '23:00', end: '07:00' };
  const [start, setStart] = useState(q.start);
  const [end, setEnd] = useState(q.end);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setStart(q.start); setEnd(q.end); }, [q.start, q.end]);
  const save = async (next) => {
    setBusy(true);
    try { await api('/staff/me/push-choices', { method: 'PUT', body: { quietHours: next } }); reload(); toast(next.on ? `Quiet hours ${next.start} to ${next.end}` : 'Quiet hours off', 'ok'); }
    catch (e) { toast(e.message, 'err'); }
    setBusy(false);
  };
  const clear = async () => {
    try { await api('/staff/me/push-held', { method: 'DELETE' }); reload(); toast('Held list cleared', 'ok'); } catch (e) { toast(e.message, 'err'); }
  };
  const held = data.held || [];
  const waiting = held.filter((h) => !h.sent).length;
  return (
    <div className="stack" style={{ borderTop: '1px solid var(--line, rgba(127,127,127,.25))', paddingTop: 12, marginTop: 4 }}>
      <label className="row" style={{ alignItems: 'flex-start', gap: 10 }}>
        <input type="checkbox" role="switch" checked={q.on} disabled={busy} onChange={(e) => save({ on: e.target.checked, start, end })} aria-label={`Quiet hours ${q.on ? 'on' : 'off'}`} style={{ marginTop: 3 }} />
        <span className="grow"><span>Quiet hours</span>{q.on && data.quietNow && <span className="chip" style={{ marginLeft: 8 }}>Quiet now</span>}<br />
          <span className="muted" style={{ fontSize: 13 }}>During these hours your alerts wait instead of buzzing your phone. When they end you get one message with what you missed. Safety and security alerts always come through.</span></span>
      </label>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <span>From</span><input type="time" value={start} onChange={(e) => setStart(e.target.value)} aria-label="Quiet hours start" style={{ width: 120 }} />
        <span>to</span><input type="time" value={end} onChange={(e) => setEnd(e.target.value)} aria-label="Quiet hours end" style={{ width: 120 }} />
        {(start !== q.start || end !== q.end) && <button type="button" className="btn sm" disabled={busy} onClick={() => save({ on: q.on, start, end })}>Save times</button>}
      </div>
      <div className="row" style={{ alignItems: 'center' }}>
        <b className="grow">Held overnight{waiting ? ` (${waiting} waiting)` : ''}</b>
        {held.length > 0 && <button type="button" className="btn sm ghost" onClick={clear}>Clear list</button>}
      </div>
      {!held.length && <p className="dim" style={{ margin: 0, fontSize: 13 }}>Nothing held. Alerts that wait during your quiet hours show up here.</p>}
      {held.map((h, i) => (
        <div key={i} className="row" style={{ gap: 10, alignItems: 'flex-start', fontSize: 13 }}>
          <span className="grow"><b>{h.title || h.label}</b>{h.body && <><br /><span className="muted">{h.body}</span></>}<br />
            <span className="dim">{h.label} · {heldWhen(h.at)}{h.sent ? '' : ' · waiting'}</span></span>
          {h.url && <a className="btn sm ghost" href={h.url}>Open</a>}
        </div>
      ))}
    </div>
  );
}

/** Command Center sign-in: email and password for signing in from outside the store at /command. */
function CommandLogin({ owner }: { owner: boolean }) {
  const toast = useToast();
  const [me, reload] = useLive(['security'], () => api('/staff/me/login'));
  const [people, reloadPeople] = useLive(['security'], () => (owner ? api('/staff/command-logins') : Promise.resolve(null)), [owner]);
  const [v, setV] = useState<{ email: string | null; password: string; pin: string }>({ email: null, password: '', pin: '' });
  if (!me) return null;
  const email = v.email ?? me.email;
  const link = `${window.location.origin}/command`;
  const save = () => api('/staff/me/login', { method: 'PUT', body: { email, password: v.password, pin: v.pin } })
    .then(() => { toast('Saved. You can sign in at /command.', 'ok'); setV({ email: null, password: '', pin: '' }); reload(); reloadPeople(); }).catch((e) => toast(e.message, 'err'));
  const remove = () => confirm('Remove your Command Center sign-in?') && api('/staff/me/login', { method: 'DELETE' }).then(() => { reload(); reloadPeople(); }).catch((e) => toast(e.message, 'err'));
  const toggle = () => api('/staff/command-logins/enabled', { method: 'POST', body: { on: !me.enabled } }).then(() => { reload(); }).catch((e) => toast(e.message, 'err'));
  return (
    <section className="panel"><div className="panel-h"><h3 className="grow">Command Center sign-in</h3>
      {owner ? <button className={`btn sm ${me.enabled ? 'primary' : ''}`} onClick={toggle} aria-pressed={me.enabled}>{me.enabled ? 'On' : 'Off'}</button> : <span className={`chip ${me.enabled ? 'teal' : ''}`}>{me.enabled ? 'On' : 'Off'}</span>}</div>
      <div className="panel-b stack">
        <span className="muted" style={{ fontSize: 13.5 }}>Sign in from home or your phone at <a href={link} target="_blank" rel="noreferrer">{link}</a> with your own email and password. Two-step codes and device approval still apply. Owners and managers only.</span>
        <label className="field"><span>Email</span><input className="input" type="email" autoComplete="username" value={email} onChange={(e) => setV({ ...v, email: e.target.value })} /></label>
        <div className="row">
          <label className="field grow"><span>{me.hasPassword ? 'New password (leave blank to keep)' : 'Password (10+ characters)'}</span><input className="input" type="password" autoComplete="new-password" value={v.password} onChange={(e) => setV({ ...v, password: e.target.value })} /></label>
          <label className="field" style={{ width: 120 }}><span>Your PIN</span><input className="input" type="password" inputMode="numeric" maxLength={8} value={v.pin} onChange={(e) => setV({ ...v, pin: e.target.value.replace(/\D/g, '') })} /></label>
        </div>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <span className="dim" style={{ fontSize: 12.5 }}>{me.hasPassword ? `Password set ${me.setAt ? new Date(me.setAt.replace(' ', 'T') + 'Z').toLocaleDateString() : ''}` : 'No password yet'}</span>
          <div className="row">{me.hasPassword && <button className="btn sm ghost danger" onClick={remove}>Remove</button>}<button className="btn sm primary" disabled={!email || v.pin.length < 4 || (!me.hasPassword && v.password.length < 10)} onClick={save}>Save</button></div>
        </div>
        {people && people.length > 0 && (
          <table className="list"><tbody>{people.map((p: any) => (
            <tr key={p.userId}><td><b>{p.name}</b> <span className="dim" style={{ fontSize: 12 }}>{p.role}</span></td><td className="muted">{p.hasPassword ? p.email : 'Not set up'}</td>
              <td style={{ textAlign: 'right' }}>{p.hasPassword && p.userId !== undefined && <button className="btn sm ghost danger" onClick={() => confirm(`Remove ${p.name}'s Command Center sign-in? They are signed out everywhere.`) && api(`/staff/users/${p.userId}/login`, { method: 'DELETE' }).then(() => { reloadPeople(); reload(); }).catch((e) => toast(e.message, 'err'))}>Remove</button>}</td></tr>
          ))}</tbody></table>
        )}
      </div>
    </section>
  );
}

export default function Security() {
  const { user } = useCC();
  const [me, reload] = useLive([], () => api('/staff/security/me'));
  return (
    <>
      <PageHead title="Security" sub="Protect the command center beyond the PIN." />
      {me && (
        <div className="settings-grid" style={{ marginBottom: 18 }}>
          <TwoStep me={me} reload={reload} />
          <PhoneAlerts me={me} reload={reload} />
          {user.role !== 'staff' && <div style={{ gridColumn: '1 / -1' }}><Notifications owner={user.role === 'owner'} /></div>}
          <div style={{ gridColumn: '1 / -1' }}><CommandLogin owner={user.role === 'owner'} /></div>
          <div style={{ gridColumn: '1 / -1' }}><Devices owner={user.role === 'owner'} /></div>
        </div>
      )}
      <AuditLog embedded />
    </>
  );
}
