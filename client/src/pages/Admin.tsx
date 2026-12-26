import { useEffect, useState } from 'react';
import { BudgetPanel, PtoPanel } from './Ledger';
import { CheckbackPanel } from './GuestDesk';
import { CompLimitPanel, DriverFloatPanel } from './Backroom';
import { EmployeeDiscountPanel } from './Frontline';
import { CheckAddsPanel } from './CheckAdds';
import { OpsBookPanel } from './OpsBook';
import { CrewPathPanel } from './CrewPath';
import { ShiftRulesPanel } from './ShiftRules';
import { BackLinePanel } from './BackLine';
import { GoogleReviewsPanel } from './PriceDesk';
import { AccountantAccess } from './Accountant';
import { api, imageToPng, logoUrl, money, timeOf } from '../lib';
import { Icon, Modal, useToast } from '../ui';
import { PrintSign } from './PrintSign';
import { OnlinePanel, OptionsAdmin } from './Commerce';
import { TeamPanel } from './Team';
import { MenuDetails } from './Reach';
import { GrowPanel, MenuSync } from './House';
import { FloorPanel, RecipeCard } from './Plus';
import { OwnerPanel } from './Owner';
import { SmartPanel } from './Smart';
import { KioskPanel, MorePanel, PaymentsSetup, ReadersPanel } from './Field';
import { PageHead, useCC, useLive } from './CommandCenter';
import { DeskPanel } from './Desk';
import { MenuBoardPanel } from './Areas';
import { CrewPanel } from './Crew';
import { PacePanel } from './Pace';
import { LinePanel } from './Line';
import { PassPanel } from './Pass';
import { RunPanel } from './Run';
import { TablePanel } from './Table';
import { BackupPanel, HoursPanel, OfficePanel } from './Office';
import { LicensePanel } from './License';
import { AutomationsPanel } from './Automations';
import { CounterPayPanel, ReceiptFooterPanel, StaffMealPanel } from './Counter';
import { MileagePanel } from './Huddle';
import { UpkeepPanel } from './Upkeep';
import { OilPanel } from './Sidework';
import { MinorsPanel, ModPanel } from './Backbar';
import { RestPanel, SurveyPanel, TipCreditPanel } from './TeamCare';
import { VoidReasonPanel } from './Books';
import { TimesheetPanel } from './TeamDesk';
import { NeedsPanel } from './FloorLog';

/* ================= Menu ================= */
function ItemModal({ item, onClose, currency }: { item?: any; onClose?: any; currency?: any; }) {
  const toast = useToast();
  const [f, setF] = useState(item ? { ...item, price: (item.price_cents / 100).toFixed(2) } : { name: '', category: '', price: '', color: '#ffb020' });
  const save = async (e) => {
    e.preventDefault();
    const body = { name: f.name, category: f.category, price_cents: Math.round(Number(f.price) * 100), color: f.color };
    try { await api(item ? `/staff/menu/${item.id}` : '/staff/menu', { method: item ? 'PUT' : 'POST', body }); onClose(); } catch (e2) { toast(e2.message, 'err'); }
  };
  return (
    <Modal title={item ? `Edit ${item.name}` : 'Add an item'} onClose={onClose}>
      <form className="stack" onSubmit={save}>
        <label className="field"><span>Name</span><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} maxLength={40} required /></label>
        <div className="row">
          <label className="field grow"><span>Category</span><input className="input" value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })} maxLength={24} required /></label>
          <label className="field" style={{ width: 120 }}><span>Price ({currency})</span><input className="input" inputMode="decimal" value={f.price} onChange={(e) => setF({ ...f, price: e.target.value.replace(/[^\d.]/g, '') })} required /></label>
          <label className="field" style={{ width: 70 }}><span>Color</span><input className="input" type="color" value={f.color} onChange={(e) => setF({ ...f, color: e.target.value })} style={{ padding: 4 }} /></label>
        </div>
        <button className="btn primary block">{item ? 'Save changes' : 'Add item'}</button>
      </form>
    </Modal>
  );
}

export function MenuAdmin() {
  const { settings } = useCC();
  const toast = useToast();
  const [menu] = useLive(['menu'], () => api('/staff/menu'));
  const [edit, setEdit] = useState(undefined);
  const [card, setCard] = useState(null);
  const toggle = (m) => api(`/staff/menu/${m.id}`, { method: 'PUT', body: { active: !m.active } }).catch((e) => toast(e.message, 'err'));
  const toggleAhead = (m) => api(`/staff/menu/${m.id}`, { method: 'PUT', body: { guest_orderable: !m.guest_orderable } }).catch((e) => toast(e.message, 'err'));
  const del = (m) => confirm(`Delete ${m.name}?`) && api(`/staff/menu/${m.id}`, { method: 'DELETE' }).catch((e) => toast(e.message, 'err'));
  return (
    <>
      <PageHead title="Menu" sub="What shows on the register. Items set to order ahead show on the guest's phone while they wait."><MenuSync /><button className="btn primary" onClick={() => setEdit(null)}>Add an item</button></PageHead>
      <section className="panel"><table className="list">
        <thead><tr><th>Item</th><th>Category</th><th>Price</th><th>On register</th><th>Guests can order ahead</th><th /></tr></thead>
        <tbody>{(menu || []).map((m) => (
          <tr key={m.id} style={{ opacity: m.active ? 1 : 0.5 }}>
            <td><span style={{ display: 'inline-block', width: 10, height: 10, borderRadius: 3, background: m.color, marginRight: 10 }} />{m.name}</td>
            <td className="muted">{m.category}</td><td className="num">{money(m.price_cents, settings.currency)}</td>
            <td><button className={`btn sm ${m.active ? '' : 'ghost'}`} onClick={() => toggle(m)}>{m.active ? 'On' : 'Sold out'}</button></td>
            <td><button className={`btn sm ${m.guest_orderable ? 'primary' : 'ghost'}`} onClick={() => toggleAhead(m)} aria-pressed={Boolean(m.guest_orderable)}>{m.guest_orderable ? 'Yes' : 'No'}</button></td>
            <td style={{ textAlign: 'right' }}><button className="btn sm ghost" onClick={() => setCard(m.id)}>Recipe card</button><button className="btn sm ghost" onClick={() => setEdit(m)}>Edit</button><button className="btn sm ghost danger" onClick={() => del(m)}>Delete</button></td>
          </tr>
        ))}</tbody>
      </table></section>
      <OptionsAdmin />
      <MenuDetails />
      {edit !== undefined && <ItemModal item={edit} currency={settings.currency} onClose={() => setEdit(undefined)} />}
      {card && <RecipeCard itemId={card} onClose={() => setCard(null)} />}
    </>
  );
}

/* ================= Staff ================= */
function StaffModal({ person, onClose, myRole }: { person?: any; onClose?: any; myRole?: any; }) {
  const toast = useToast();
  const [f, setF] = useState<any>({ name: person?.name || '', role: person?.role || 'staff', pin: '' });
  const save = async (e) => {
    e.preventDefault();
    try {
      if (person) {
        const body: Record<string, any> = { name: f.name };
        if (f.pin) body.pin = f.pin;
        if (myRole === 'owner' && f.role !== person.role) body.role = f.role;
        await api(`/staff/users/${person.id}`, { method: 'PUT', body });
        toast(f.pin ? `${f.name}'s PIN was reset and their sessions were signed out` : 'Saved', 'ok');
      } else { await api('/staff/users', { method: 'POST', body: f }); toast(`${f.name} can now unlock with their PIN`, 'ok'); }
      onClose();
    } catch (e2) { toast(e2.message, 'err'); }
  };
  return (
    <Modal title={person ? `Edit ${person.name}` : 'Add a team member'} onClose={onClose}>
      <form className="stack" onSubmit={save}>
        <label className="field"><span>Name</span><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} maxLength={40} required /></label>
        <label className="field"><span>Role</span>
          <select className="input" value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })} disabled={person && myRole !== 'owner'}>
            <option value="staff">Staff: waitlist, floor, register, orders</option>
            <option value="manager">Manager: also menu, staff, settings, voids, big discounts</option>
            {myRole === 'owner' && <option value="owner">Owner: everything, including roles</option>}
            {(myRole === 'owner' || f.role === 'accountant') && <option value="accountant">Accountant: can only look at reports (sales, sales tax, payroll, bills)</option>}
          </select>
          {f.role === 'accountant' && <span className="dim" style={{ fontSize: 12.5 }}>Your accountant signs in with this PIN and sees only the money reports. They can't change anything, see PINs or pay rate screens, or use the phone Command Center. Up to 3 accountants.</span>}
        </label>
        <label className="field"><span>{person ? 'New PIN (leave blank to keep the current one)' : 'PIN (4–8 digits, unique to this person)'}</span>
          <input className="input" type="password" inputMode="numeric" pattern="\d{4,8}" value={f.pin} onChange={(e) => setF({ ...f, pin: e.target.value.replace(/\D/g, '') })} required={!person} autoComplete="new-password" />
        </label>
        <button className="btn primary block">{person ? 'Save changes' : 'Add team member'}</button>
      </form>
    </Modal>
  );
}

export function StaffAdmin() {
  const { user } = useCC();
  const toast = useToast();
  const [people, reload] = useLive([], () => api('/staff/users'));
  const [edit, setEdit] = useState(undefined);
  const call = async (path, method, body, msg) => { try { const r = await api(path, { method, body }); toast(msg, 'ok'); if (r?.stillHeld?.length) toast(`Still has: ${r.stillHeld.map((g) => g.name + (g.kind === 'alarm_code' ? ' (alarm code)' : '')).join(', ')}. See Keys and gear to collect it.`, 'err'); reload(); } catch (e) { toast(e.message, 'err'); } };
  return (
    <>
      <PageHead title="Staff" sub="Everyone signs in with their own PIN, so every action in the security log has a name on it."><button className="btn primary" onClick={() => setEdit(null)}>Add a team member</button></PageHead>
      <section className="panel"><table className="list">
        <thead><tr><th>Name</th><th>Role</th><th>Last unlock</th><th /></tr></thead>
        <tbody>{(people || []).map((p) => (
          <tr key={p.id} style={{ opacity: p.active ? 1 : 0.5 }}>
            <td>{p.name}{p.id === user.id && <span className="chip" style={{ marginLeft: 8 }}>You</span>}</td>
            <td style={{ textTransform: 'capitalize' }}>{p.role}{p.totp_enabled ? <span className="chip teal" style={{ marginLeft: 8, textTransform: 'none' }}>Two-step</span> : null}
              {p.role !== 'accountant' && <button className={`chip ${p.is_driver ? 'blue' : ''}`} style={{ marginLeft: 8, textTransform: 'none', cursor: 'pointer', border: 0 }} onClick={() => api(`/staff/users/${p.id}/driver`, { method: 'PUT', body: { driver: !p.is_driver } }).then(reload)} title="Drivers see their deliveries and share their location while delivering">{p.is_driver ? 'Driver' : 'Not a driver'}</button>}</td>
            <td className="muted">{p.last_login_at ? `${new Date(p.last_login_at.replace(' ', 'T') + 'Z').toLocaleDateString()} ${timeOf(p.last_login_at)}` : 'Never'}</td>
            <td style={{ textAlign: 'right' }}>
              <button className="btn sm ghost" onClick={() => setEdit(p)}>Edit</button>
              <button className="btn sm ghost" onClick={() => call(`/staff/users/${p.id}/revoke`, 'POST', undefined, `${p.name} signed out everywhere`)}>Sign out everywhere</button>
              {user.role === 'owner' && p.totp_enabled ? <button className="btn sm ghost" onClick={() => confirm(`Reset ${p.name}'s two-step sign-in? They'll set it up again.`) && call(`/staff/users/${p.id}/reset-2fa`, 'POST', undefined, `${p.name}'s two-step sign-in was reset`)}>Reset two-step</button> : null}
              {p.id !== user.id && <button className="btn sm ghost danger" onClick={() => call(`/staff/users/${p.id}`, 'PUT', { active: !p.active }, p.active ? `${p.name} disabled` : `${p.name} enabled`)}>{p.active ? 'Disable' : 'Enable'}</button>}
            </td>
          </tr>
        ))}</tbody>
      </table></section>
      {user.role === 'owner' && <AccountantAccess />}
      {edit !== undefined && <StaffModal person={edit} myRole={user.role} onClose={() => { setEdit(undefined); reload(); }} />}
    </>
  );
}

/* ================= Settings ================= */
const PRESETS = {
  restaurant: { unit_label: 'Table' }, cafe: { unit_label: 'Order' }, service: { unit_label: 'Appointment' },
};
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const ZONES = ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix', 'America/Los_Angeles', 'America/Anchorage', 'Pacific/Honolulu', 'America/Toronto', 'America/Puerto_Rico', 'Europe/London', 'Europe/Paris', 'Australia/Sydney'];

function LogoBox({ settings, onChange }: { settings?: any; onChange?: any; }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const upload = async (file) => {
    if (!file) return;
    setBusy(true);
    try { const dataUrl = await imageToPng(file); await api('/staff/logo', { method: 'PUT', body: { dataUrl } }); toast('Logo saved', 'ok'); onChange(); }
    catch (e) { toast(e.message, 'err'); } finally { setBusy(false); }
  };
  const remove = async () => { await api('/staff/logo', { method: 'DELETE' }); onChange(); };
  const has = settings.logo_version && settings.logo_version !== '0';
  return (
    <div className="row" style={{ alignItems: 'center' }}>
      <div className="logo-box">{has ? <img src={logoUrl(settings.logo_version)} alt="Your logo" /> : <span className="dim">No logo</span>}</div>
      <div className="stack grow" style={{ gap: 8 }}>
        <label className="btn" style={{ cursor: 'pointer' }}>{busy ? 'Uploading…' : has ? 'Replace logo' : 'Upload logo'}
          <input type="file" accept="image/png,image/jpeg,image/webp" className="sr" onChange={(e) => upload(e.target.files?.[0])} disabled={busy} />
        </label>
        {has && <button type="button" className="btn ghost sm" onClick={remove}>Remove</button>}
        <span className="dim" style={{ fontSize: 12.5 }}>PNG, JPG or WebP. A square logo looks best in the QR code.</span>
      </div>
    </div>
  );
}

function PaymentsPanel() {
  const [p] = useLive([], () => api('/staff/payments/status'));
  if (!p) return null;
  return (
    <section className="panel"><div className="panel-h"><h3 className="grow">Card payments by phone</h3><span className={`chip ${p.cardsEnabled ? 'teal' : ''}`}>{p.cardsEnabled ? (p.mode === 'live' ? 'Live' : 'Test mode') : 'Not connected'}</span></div><div className="panel-b stack">
      <p className="muted" style={{ margin: 0, fontSize: 14 }}>Guests scan a code (or get their check on their phone), add a tip and pay with card, Apple Pay or Google Pay. Money goes straight to your Stripe account and the order closes itself.</p>
      {p.cardsEnabled ? (
        <span className="muted" style={{ fontSize: 14 }}>{p.webhook ? 'Payments are confirmed instantly, even if a guest closes the page.' : 'Payments are confirmed when the guest returns from checkout. For extra safety, add a webhook in Stripe pointing to the address below and set STRIPE_WEBHOOK_SECRET.'}</span>
      ) : (
        <ol className="steps"><li>Create a free Stripe account at stripe.com (they charge per payment, nothing monthly).</li><li>Copy your secret key from Stripe → Developers → API keys.</li><li>Add it to the server as STRIPE_SECRET_KEY. Ask me to do this and I'll set it on Railway.</li></ol>
      )}
      <label className="field"><span>Webhook address for Stripe</span><input className="input" readOnly value={p.webhookUrl} onFocus={(e) => e.target.select()} /></label>
    </div></section>
  );
}

/**
 * Settings sections. To add settings: write a panel (`({ f, setF }) => <section className="panel">…`) and add ONE entry here
 * with its category. The page groups, searches and packs the panels itself (CSS columns, so there are no gaps), and Save
 * sends only the keys that changed, so there is no list of keys to keep up to date. Add the key to the server's settings
 * schema (server/src/index.js and backend/internal/server/settings.go) and its default (db.js and defaults.json).
 */
type SettingsCtx = { f: any; setF: (x: any) => void; set: (k: string) => (e: any) => void; flag: (k: string) => (e: any) => void; settings: any; reloadSettings: () => void; toggleDay: (i: number) => void; setPrinting: (v: boolean) => void };
type SettingsSection = { id: string; group: GroupId; title: string; words?: string; min?: 'manager' | 'owner'; render: (c: SettingsCtx) => any };
type GroupId = 'business' | 'guests' | 'ordering' | 'payments' | 'kitchen' | 'team';
const GROUPS: { id: GroupId; label: string; icon: string; sub: string }[] = [
  { id: 'business', label: 'Business', icon: 'home', sub: 'Name, brand, hours, records and security' },
  { id: 'guests', label: 'Guests', icon: 'list', sub: 'Waitlist, bookings, loyalty and screens guests see' },
  { id: 'ordering', label: 'Ordering', icon: 'bag', sub: 'Online, kiosk, pickup, menu board and rush' },
  { id: 'payments', label: 'Payments', icon: 'cash', sub: 'Ways to get paid, card readers and deposits' },
  { id: 'kitchen', label: 'Kitchen and floor', icon: 'flame', sub: 'Courses, timers, tickets and the floor' },
  { id: 'team', label: 'Team', icon: 'staff', sub: 'Clocking in, tips, payroll and staffing' },
];
const SECTIONS: SettingsSection[] = [
  { id: 'business', group: 'business', title: 'Business', words: 'name type currency tax time zone brand color', render: ({ f, setF, set }) => (
        <section className="panel"><div className="panel-h"><h3>Business</h3></div><div className="panel-b stack">
          <label className="field"><span>Name guests see</span><input className="input" value={f.business_name} onChange={set('business_name')} maxLength={60} /></label>
          <div className="row">
            <label className="field grow"><span>Kind of business</span>
              <select className="input" value={f.business_type} onChange={(e) => setF({ ...f, business_type: e.target.value, ...PRESETS[e.target.value] })}>
                <option value="restaurant">Restaurant or bar</option><option value="cafe">Café or counter</option><option value="service">Salon, clinic, shop</option>
              </select>
            </label>
            <label className="field grow"><span>What you call a spot</span><input className="input" value={f.unit_label} onChange={set('unit_label')} maxLength={20} /></label>
          </div>
          <div className="row">
            <label className="field"><span>Brand color</span><input className="input" type="color" value={f.accent} onChange={set('accent')} style={{ width: 80, padding: 4 }} /></label>
            <label className="field grow"><span>Currency</span><input className="input" value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value.toUpperCase().slice(0, 3) })} /></label>
            <label className="field grow"><span>Sales tax %</span><input className="input" inputMode="decimal" value={f.tax_rate} onChange={set('tax_rate')} /></label>
          </div>
          <label className="field"><span>Time zone</span>
            <select className="input" value={f.timezone} onChange={set('timezone')}>{[...new Set<any>([f.timezone, ...ZONES])].map((z) => <option key={z} value={z}>{z.replace('_', ' ')}</option>)}</select>
          </label>
        </div></section>
      ) },
  { id: 'logo', group: 'business', title: 'Logo and door sign', words: 'qr print sign welcome self check-in', render: ({ f, set, flag, settings, reloadSettings, setPrinting }) => (
        <section className="panel"><div className="panel-h"><h3>Logo and door sign</h3></div><div className="panel-b stack">
          <LogoBox settings={settings} onChange={reloadSettings} />
          <label className="field"><span>Headline on the printed sign</span><input className="input" value={f.sign_headline} onChange={set('sign_headline')} maxLength={60} /></label>
          <label className="field"><span>Message on the guest's phone after they join</span><textarea className="input" rows={2} value={f.welcome_message} onChange={set('welcome_message')} maxLength={240} /></label>
          <label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={f.self_checkin === '1'} onChange={flag('self_checkin')} /> Guests can join the line by scanning the door sign</label>
          <button type="button" className="btn block" onClick={() => setPrinting(true)}><Icon name="print" size={17} />Preview and print the sign</button>
        </div></section>
      ) },
  { id: 'hours', group: 'business', title: 'Opening hours', words: 'open close week holidays closed', render: ({ f, setF }) => <HoursPanel f={f} setF={setF} /> },
  { id: 'office', group: 'business', title: 'Back office', words: 'permits licenses lost found renew keys check-in', render: ({ f, setF }) => <OfficePanel f={f} setF={setF} /> },
  { id: 'owner', group: 'business', title: 'Languages, member levels, reports and reorders', words: 'spanish tiers weekly report email reorder call server', render: ({ f, setF }) => <OwnerPanel f={f} setF={setF} /> },
  { id: 'security', group: 'business', title: 'Security and alerts', words: 'lock idle email notifications', render: ({ f, set, settings }) => (
        <section className="panel"><div className="panel-h"><h3>Security and alerts</h3></div><div className="panel-b stack">
          <label className="field"><span>Lock the terminal after this many idle minutes</span><input className="input" type="number" min={1} max={60} value={f.idle_lock_minutes} onChange={set('idle_lock_minutes')} /></label>
          <p className="muted" style={{ margin: 0, fontSize: 14 }}>Phone notifications are built in and free. Guests allow them once on their phone.</p>
          <p className="muted" style={{ margin: 0, fontSize: 14 }}>Email alerts are {settings.email_enabled ? 'on' : 'off'}. {settings.email_enabled ? '' : 'To turn them on for free, add your own mailbox (for example a Gmail app password) to the server settings.'}</p>
        </div></section>
      ) },
  { id: 'backup', group: 'business', title: 'Backup and restore', words: 'export import download file copy', render: () => <BackupPanel /> },
  { id: 'automations', group: 'business', title: 'Automations', min: 'owner', words: 'autopilot reminders alerts clean-ups jobs automatic on off', render: () => <AutomationsPanel /> },
  { id: 'license', group: 'business', title: 'Licence', words: 'license licence watchkeel read-only suspended updates subscription', render: () => <LicensePanel /> },
  { id: 'wait', group: 'guests', title: 'Waitlist and ordering ahead', words: 'wait times almost ready preorder', render: ({ f, set, flag }) => (
        <section className="panel"><div className="panel-h"><h3>Waitlist and ordering ahead</h3></div><div className="panel-b stack">
          <label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={f.smart_waits === '1'} onChange={flag('smart_waits')} /> Learn wait times from real seating data (uses the number below until there's enough history)</label>
          <label className="field"><span>Average minutes per party in line (for quoted waits)</span><input className="input" type="number" min={1} max={240} value={f.avg_turn_minutes} onChange={set('avg_turn_minutes')} /></label>
          <label className="field"><span>Send an "almost ready" alert when the wait is this many minutes or less</span><input className="input" type="number" min={0} max={240} value={f.heads_up_minutes} onChange={set('heads_up_minutes')} /><span className="dim" style={{ fontSize: 12.5 }}>0 turns it off. You can always send it by hand from the waitlist.</span></label>
          <label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={f.preorder_enabled === '1'} onChange={flag('preorder_enabled')} /> Let waiting guests order ahead from their phone</label>
          {f.preorder_enabled === '1' && (
            <label className="field"><span>Open ordering when the wait is this many minutes or less</span><input className="input" type="number" min={0} max={240} value={f.preorder_open_minutes} onChange={set('preorder_open_minutes')} /><span className="dim" style={{ fontSize: 12.5 }}>Orders wait until you call the party, then go to the bar or kitchen. Choose which items in Menu.</span></label>
          )}
        </div></section>
      ) },
  { id: 'booking', group: 'guests', title: 'Online booking', words: 'reservations slots days reminder', render: ({ f, setF, set, flag, toggleDay }) => (
        <section className="panel"><div className="panel-h"><h3>Online booking</h3></div><div className="panel-b stack">
          <label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={f.booking_enabled === '1'} onChange={flag('booking_enabled')} /> Customers can book a time from their account</label>
          {f.booking_enabled === '1' && (
            <>
              <div className="field"><span>Open days</span><div className="row wrap">{DAYS.map((d, i) => <button type="button" key={d} className={`btn sm ${f.booking_days[i] === '1' ? 'primary' : ''}`} onClick={() => toggleDay(i)} aria-pressed={f.booking_days[i] === '1'}>{d}</button>)}</div></div>
              <div className="row">
                <label className="field grow"><span>First booking</span><input className="input" type="time" value={f.booking_open} onChange={set('booking_open')} /></label>
                <label className="field grow"><span>Closing time</span><input className="input" type="time" value={f.booking_close} onChange={set('booking_close')} /></label>
              </div>
              <div className="row">
                <label className="field grow"><span>Minutes per booking</span><input className="input" type="number" min={5} max={480} value={f.booking_slot_minutes} onChange={set('booking_slot_minutes')} /></label>
                <label className="field grow"><span>Bookings at the same time</span><input className="input" type="number" min={1} max={50} value={f.booking_capacity} onChange={set('booking_capacity')} /></label>
                <label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={f.booking_preorder === '1'} onChange={(e) => setF({ ...f, booking_preorder: e.target.checked ? '1' : '0' })} />Let guests order food ahead with their booking (it fires when they're seated)</label>
                {f.booking_preorder === '1' && <div className="row wrap" style={{ gap: 8 }}><label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={f.preorder_reminder !== '0'} onChange={(e) => setF({ ...f, preorder_reminder: e.target.checked ? '1' : '0' })} />Remind guests the day before that they can order ahead, from</label><label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={f.booking_preorder_pay === '1'} onChange={(e) => setF({ ...f, booking_preorder_pay: e.target.checked ? '1' : '0' })} />Let them pay for it ahead online</label><select className="input" style={{ width: 110 }} value={f.preorder_reminder_hour} onChange={set('preorder_reminder_hour')} aria-label="Reminder hour">{Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{h === 0 ? '12 am' : h < 12 ? `${h} am` : h === 12 ? '12 pm' : `${h - 12} pm`}</option>)}</select></div>}
              </div>
              <div className="row">
                <label className="field grow"><span>Days ahead customers can book</span><input className="input" type="number" min={1} max={120} value={f.booking_days_ahead} onChange={set('booking_days_ahead')} /></label>
                <label className="field grow"><span>Remind them this many minutes before</span><input className="input" type="number" min={0} max={1440} value={f.booking_reminder_minutes} onChange={set('booking_reminder_minutes')} /></label>
              </div>
              <span className="dim" style={{ fontSize: 12.5 }}>"Bookings at the same time" is how many chairs, rooms or tables you can give out per time slot.</span>
            </>
          )}
        </div></section>
      ) },
  { id: 'loyalty', group: 'guests', title: 'Loyalty and feedback', words: 'visits reward review stars google yelp', render: ({ f, set, flag }) => (
        <section className="panel"><div className="panel-h"><h3>Loyalty and feedback</h3></div><div className="panel-b stack">
          <label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={f.loyalty_enabled === '1'} onChange={flag('loyalty_enabled')} /> Reward customers with accounts for repeat visits</label>
          {f.loyalty_enabled === '1' && (
            <div className="row">
              <label className="field" style={{ width: 120 }}><span>Every</span><input className="input" type="number" min={2} max={50} value={f.loyalty_visits} onChange={set('loyalty_visits')} /></label>
              <label className="field grow"><span>visits, they get</span><input className="input" value={f.loyalty_reward} onChange={set('loyalty_reward')} maxLength={60} /></label>
            </div>
          )}
          <label className="row" style={{ fontSize: 14 }}><input type="checkbox" checked={f.feedback_enabled === '1'} onChange={flag('feedback_enabled')} /> Ask guests how it went after their visit</label>
          {f.feedback_enabled === '1' && (
            <>
              <label className="field"><span>Send the question this many minutes after seating</span><input className="input" type="number" min={5} max={1440} value={f.feedback_delay_minutes} onChange={set('feedback_delay_minutes')} /></label>
              <label className="field"><span>Your Google or Yelp review link</span><input className="input" type="url" value={f.review_url} onChange={set('review_url')} placeholder="https://g.page/r/…/review" /></label>
              <label className="field"><span>Point guests to the review link when they rate at least</span>
                <select className="input" value={f.feedback_review_threshold} onChange={set('feedback_review_threshold')}><option value="5">5 stars</option><option value="4">4 stars</option><option value="3">3 stars</option></select>
              </label>
              <span className="dim" style={{ fontSize: 12.5 }}>Lower ratings stay private, and 1–2 stars send an alert to managers.</span>
            </>
          )}
        </div></section>
      ) },
  { id: 'grow', group: 'guests', title: 'Lobby screen, add-ons, referrals and recovery', words: 'upsell referral unhappy', render: ({ f, setF }) => <GrowPanel f={f} setF={setF} /> },
  { id: 'online', group: 'ordering', title: 'Online ordering', words: 'pickup delivery table qr', render: ({ f, setF }) => <OnlinePanel f={f} setF={setF} /> },
  { id: 'kiosk', group: 'ordering', title: 'Self-order kiosk', render: ({ f, setF }) => <KioskPanel f={f} setF={setF} /> },
  { id: 'line', group: 'ordering', title: 'Pickup times, rush and shift wrap-up', words: 'rush mode pulse', render: ({ f, setF }) => <LinePanel f={f} setF={setF} /> },
  { id: 'pass', group: 'ordering', title: 'Pass, pickup and schedules', words: 'shelves slots', render: ({ f, setF }) => <PassPanel f={f} setF={setF} /> },
  { id: 'board', group: 'ordering', title: 'Menu board TV', words: 'tv screen categories', render: ({ f, setF }) => <MenuBoardPanel f={f} setF={setF} /> },
  { id: 'pay', group: 'payments', title: 'Ways to get paid', words: 'square stripe cash app venmo zelle paypal cash discount', render: ({ f, setF }) => <PaymentsSetup f={f} setF={setF} /> },
  { id: 'cardphone', group: 'payments', title: 'Card payments by phone', words: 'stripe webhook', render: () => <PaymentsPanel /> },
  { id: 'readers', group: 'payments', title: 'Card readers', words: 'terminal', render: ({ f, setF }) => <ReadersPanel f={f} setF={setF} /> },
  { id: 'smart', group: 'payments', title: 'Bank payments, photos, catering and safe', words: 'ach catering safe', render: ({ f, setF }) => <SmartPanel f={f} setF={setF} /> },
  { id: 'counterpay', group: 'payments', title: 'Gratuity, surcharge and round-up', words: 'auto gratuity large party service charge card fee surcharge donation charity round up', render: ({ f, setF }) => <CounterPayPanel f={f} setF={setF} /> },
  { id: 'voidreasons', group: 'payments', title: 'Void reasons', words: 'void comp reason required loss theft audit', render: ({ f, setF }) => <VoidReasonPanel f={f} setF={setF} /> },
  { id: 'receiptfoot', group: 'payments', title: 'Receipt footer', words: 'return policy refund wifi thank you receipt bottom', render: ({ f, setF }) => <ReceiptFooterPanel f={f} setF={setF} /> },
  { id: 'floor', group: 'kitchen', title: 'Customer display, timers, labor and scheduling', words: 'display table timer', render: ({ f, setF }) => <FloorPanel f={f} setF={setF} /> },
  { id: 'run', group: 'kitchen', title: 'Courses, make-goods, deliveries and tabs', words: 'course fire bar tabs batching', render: ({ f, setF }) => <RunPanel f={f} setF={setF} /> },
  { id: 'table', group: 'kitchen', title: 'Plate photos', words: 'expo photo', render: ({ f, setF }) => <TablePanel f={f} setF={setF} /> },
  { id: 'team', group: 'team', title: 'Staffing and tips', words: 'tip pool forecast weather', render: ({ f, setF }) => <TeamPanel f={f} setF={setF} /> },
  { id: 'more', group: 'team', title: 'Deposits, payroll and owner alerts', words: 'overtime break chat food cost summary', render: ({ f, setF }) => <MorePanel f={f} setF={setF} /> },
  { id: 'desk', group: 'team', title: 'Time clock and follow-ups', render: ({ f, setF }) => <DeskPanel f={f} setF={setF} /> },
  { id: 'crew', group: 'team', title: 'Clocking in, payroll and events', words: 'geofence photo adp gusto', render: ({ f, setF }) => <CrewPanel f={f} setF={setF} /> },
  { id: 'pace', group: 'team', title: 'Curbside, breaks and tips', words: 'declare tips', render: ({ f, setF }) => <PacePanel f={f} setF={setF} /> },
  { id: 'upkeep', group: 'team', title: 'Temperature checks and team days', words: 'temperature fridge freezer missed check alert hours birthday anniversary lineup', render: ({ f, setF }) => <UpkeepPanel f={f} setF={setF} /> },
  { id: 'oil', group: 'kitchen', title: 'Fryer oil', words: 'fryer oil test strip polar tpm change', render: ({ f, setF }) => <OilPanel f={f} setF={setF} /> },
  { id: 'mileage', group: 'team', title: 'Driver mileage', words: 'delivery driver miles reimbursement rate gas car round trip', render: ({ f, setF }) => <MileagePanel f={f} setF={setF} /> },
  { id: 'minors', group: 'team', title: 'Staff under 18', words: 'minor teen child labor hours school curfew age 16 17 meal break', render: ({ f, setF }) => <MinorsPanel f={f} setF={setF} /> },
  { id: 'survey', group: 'team', title: 'Staff survey', words: 'pulse anonymous feedback morale engagement questions monthly', render: ({ f, setF }) => <SurveyPanel f={f} setF={setF} /> },
  { id: 'pto', group: 'team', title: 'Paid time off', words: 'pto sick leave vacation accrual hours earned cap balance', render: ({ f, setF }) => <PtoPanel f={f} setF={setF} /> },
  { id: 'complimit', group: 'payments', title: 'Comp allowance', words: 'comp limit monthly manager owner approve allowance free food', render: ({ f, setF }) => <CompLimitPanel f={f} setF={setF} /> },
  { id: 'checkadds', group: 'payments', title: 'Check fees and cash drops', words: 'corkage byo wine bottle cake cutting bag fee takeout deposit cash drop drawer limit safe', render: ({ f, setF }) => <CheckAddsPanel f={f} setF={setF} /> },
  { id: 'opsbook', group: 'payments', title: 'Drawer counts, tips and draft lines', words: 'blind count drawer expected cash tip adjust fix slip card hours beer draft line cleaning keg tap days', render: ({ f, setF }) => <OpsBookPanel f={f} setF={setF} /> },
  { id: 'crewpath', group: 'team', title: 'Pay advances and referral bonuses', words: 'advance loan payday draw deduction referral bonus hire refer friend recruit', render: ({ f, setF }) => <CrewPathPanel f={f} setF={setF} /> },
  { id: 'shiftrules', group: 'team', title: 'Fair schedule and pay reviews', words: 'fair workweek predictability pay premium notice post schedule law raise review wage rate', render: ({ f, setF }) => <ShiftRulesPanel f={f} setF={setF} /> },
  { id: 'backline', group: 'guests', title: 'No-shows and donations', words: 'no show noshow flag block booking online donation sponsorship charity giving budget raffle', render: ({ f, setF }) => <BackLinePanel f={f} setF={setF} /> },
  { id: 'googlereviews', group: 'guests', title: 'Google reviews', words: 'google review place id places api key reply rating stars alert push bad low', render: ({ f, setF }) => <GoogleReviewsPanel f={f} setF={setF} /> },
  { id: 'empdiscount', group: 'payments', title: 'Employee discount', words: 'employee staff discount off duty monthly limit cap family', render: ({ f, setF }) => <EmployeeDiscountPanel f={f} setF={setF} /> },
  { id: 'driverfloat', group: 'ordering', title: 'Driver cash', words: 'delivery driver float change cash check out bank', render: ({ f, setF }) => <DriverFloatPanel f={f} setF={setF} /> },
  { id: 'checkback', group: 'guests', title: 'Check-backs', words: 'check back table two minutes two bites server nudge', render: ({ f, setF }) => <CheckbackPanel f={f} setF={setF} /> },
  { id: 'budget', group: 'business', title: 'Purchase budget', words: 'food cost drinks supplies spend percent sales budget bills alert', render: ({ f, setF }) => <BudgetPanel f={f} setF={setF} /> },
  { id: 'timesheet', group: 'team', title: 'Timesheet sign-off', words: 'hours confirm dispute payroll timecard sign', render: ({ f, setF }) => <TimesheetPanel f={f} setF={setF} /> },
  { id: 'needs', group: 'guests', title: 'High chairs and boosters', words: 'kids children accessibility wheelchair booster high chair', render: ({ f, setF }) => <NeedsPanel f={f} setF={setF} /> },
  { id: 'rest', group: 'team', title: 'Rest between shifts', words: 'clopen close open rest hours schedule predictive scheduling', render: ({ f, setF }) => <RestPanel f={f} setF={setF} /> },
  { id: 'tipcredit', group: 'team', title: 'Tip credit check', words: 'minimum wage tipped tip credit top up flsa', render: ({ f, setF }) => <TipCreditPanel f={f} setF={setF} /> },
  { id: 'mod', group: 'team', title: 'Manager on duty', words: 'mod manager in charge open close shift lead', render: ({ f, setF }) => <ModPanel f={f} setF={setF} /> },
  { id: 'meals', group: 'team', title: 'Staff meals and ID checks', words: 'employee meal allowance discount comp alcohol age id 21', render: ({ f, setF }) => <StaffMealPanel f={f} setF={setF} /> },
];

export function SettingsAdmin() {
  const { settings, reloadSettings, can } = useCC();
  const toast = useToast();
  const [f, setF] = useState(settings);
  const [printing, setPrinting] = useState(false);
  const [group, setGroup] = useState<GroupId | 'all'>(() => { const h = window.location.hash.slice(1); return (GROUPS.some((g) => g.id === h) || h === 'all' ? h : 'business') as any; });
  const [q, setQ] = useState('');
  useEffect(() => setF(settings), [settings]);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const flag = (k) => (e) => setF({ ...f, [k]: e.target.checked ? '1' : '0' });
  const changed = Object.keys(f).filter((k) => f[k] !== settings[k]);
  const save = async (e?) => {
    e?.preventDefault();
    if (!changed.length) { toast('Nothing to save', 'ok'); return; }
    try { await api('/staff/settings', { method: 'PUT', body: Object.fromEntries(changed.map((k) => [k, f[k]])) }); toast('Settings saved', 'ok'); reloadSettings(); } catch (e2) { toast(e2.message, 'err'); }
  };
  const toggleDay = (i) => setF({ ...f, booking_days: f.booking_days.split('').map((c, j) => (j === i ? (c === '1' ? '0' : '1') : c)).join('') });
  const pick = (g) => { setGroup(g); setQ(''); window.history.replaceState(null, '', `#${g}`); };
  const ctx: SettingsCtx = { f, setF, set, flag, settings, reloadSettings, toggleDay, setPrinting };
  const allowed = SECTIONS.filter((s) => !s.min || can(s.min));
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = words.length ? allowed.filter((s) => words.every((w) => `${s.title} ${s.words || ''} ${s.group}`.toLowerCase().includes(w))) : allowed.filter((s) => group === 'all' || s.group === group);
  const g = GROUPS.find((x) => x.id === group);

  return (
    <>
      <PageHead title="Settings" sub={words.length ? `${shown.length} section${shown.length === 1 ? '' : 's'} match “${q.trim()}”` : g ? g.sub : 'Every setting, all on one page.'}>
        <button className="btn" onClick={() => setPrinting(true)}><Icon name="print" size={17} />Print door sign</button>
      </PageHead>
      <div className="settings-bar">
        <div className="settings-tabs" role="tablist" aria-label="Settings sections">
          {GROUPS.map((x) => { const n = allowed.filter((s) => s.group === x.id).length; return <button key={x.id} role="tab" aria-pressed={!words.length && group === x.id} onClick={() => pick(x.id)}><Icon name={x.icon} size={15} />{x.label}<small>{n}</small></button>; })}
          <button role="tab" aria-pressed={!words.length && group === 'all'} onClick={() => pick('all')}>All</button>
        </div>
        <input className="input settings-search" type="search" placeholder="Search settings" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search settings" />
        <div className="row" style={{ gap: 8 }}>
          {changed.length > 0 && <span className="chip amber">{changed.length} unsaved</span>}
          {changed.length > 0 && <button type="button" className="btn ghost sm" onClick={() => setF(settings)}>Undo</button>}
          <button className="btn primary" onClick={save} disabled={!changed.length}>Save</button>
        </div>
      </div>
      <form className="settings-grid" onSubmit={save}>
        {shown.map((s) => <div key={s.id} className="settings-item" data-section={s.id}>{s.render(ctx)}</div>)}
        {shown.length === 0 && <div className="panel empty"><b>No settings match</b><span>Try another word, or pick a section above.</span></div>}
      </form>
      {printing && <PrintSign settings={{ ...settings, sign_headline: f.sign_headline }} onClose={() => setPrinting(false)} />}
    </>
  );
}

/* ================= Audit / security log ================= */
export function AuditLog({ embedded }: { embedded?: any; }) {
  const [rows] = useLive(['guests', 'orders', 'tables', 'menu'], () => api('/staff/audit'));
  const [q, setQ] = useState('');
  const [onlySec, setOnlySec] = useState(false);
  const list = (rows || []).filter((r) => (!onlySec || /^(auth|user|settings|setup)/.test(r.action)) && (!q || `${r.user_name} ${r.action} ${r.detail} ${r.ip}`.toLowerCase().includes(q.toLowerCase())));
  const fails = (rows || []).filter((r) => r.action === 'auth.fail').length;
  return (
    <>
      <PageHead title={embedded ? 'Activity log' : 'Security log'} sub={`Every unlock, sale, buzz and change, with who did it and from where. ${fails} wrong PIN attempts recorded.`}>
        <div className="seg"><button aria-pressed={!onlySec} onClick={() => setOnlySec(false)}>Everything</button><button aria-pressed={onlySec} onClick={() => setOnlySec(true)}>Sign-ins and access</button></div>
        <input className="input" style={{ width: 220 }} placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search log" />
      </PageHead>
      <section className="panel"><table className="list">
        <thead><tr><th>When</th><th>Who</th><th>What</th><th>Details</th><th>Address</th></tr></thead>
        <tbody>{list.map((r) => (
          <tr key={r.id}>
            <td className="muted num" style={{ whiteSpace: 'nowrap' }}>{new Date(r.ts.replace(' ', 'T') + 'Z').toLocaleDateString([], { month: 'short', day: 'numeric' })} {timeOf(r.ts)}</td>
            <td>{r.user_name || <span className="dim">Guest or unknown</span>}</td>
            <td><span className={`chip ${r.action === 'auth.fail' ? 'rose' : r.action.startsWith('auth') ? 'blue' : ''}`}>{r.action}</span></td>
            <td className="muted">{r.detail}</td><td className="dim num">{r.ip}</td>
          </tr>
        ))}</tbody>
      </table></section>
    </>
  );
}
