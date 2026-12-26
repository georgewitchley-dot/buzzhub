// BuzzHub Command Center (/command/): the owner's console, separate from the store app and the guest pages.
// Owners and managers sign in with their own email and password. Six areas, Today first. Today, the Autopilot
// switches and the "Handled for you" feed use the same data the Watchkeel link sends (/api/staff/command/autopilot).
import { Fragment, StrictMode, useCallback, useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './cc.css';

/* ---------- api ---------- */
class ApiError extends Error { status?: number; data: any; constructor(m: string, s?: number, d?: any) { super(m); this.status = s; this.data = d; } }
const currentLoc = () => { try { return localStorage.getItem('bh_loc'); } catch { return null; } };
const setLoc = (slug: string) => { try { if (slug && slug !== 'main') localStorage.setItem('bh_loc', slug); else localStorage.removeItem('bh_loc'); } catch { /* private mode */ } };
async function api<T = any>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const loc = currentLoc();
  const res = await fetch(`/api${path}`, {
    method: opts.method || 'GET', credentials: 'same-origin',
    headers: { 'X-BuzzHub': '1', ...(loc ? { 'X-Location': loc } : {}), ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(data.error || `Request failed (${res.status})`, res.status, data);
  return data;
}
const safe = <T,>(p: Promise<T>) => p.catch(() => null as T | null);

/* ---------- formatting ---------- */
let CUR = 'USD';
const money = (c: number | null | undefined) => new Intl.NumberFormat(undefined, { style: 'currency', currency: CUR }).format((c || 0) / 100);
const moneyShort = (c: number) => (Math.abs(c) >= 1_000_000 ? new Intl.NumberFormat(undefined, { style: 'currency', currency: CUR, maximumFractionDigits: 0 }).format(c / 100) : money(c));
const sqlDate = (s: string | null) => (s ? new Date(`${s.replace(' ', 'T')}${/Z|[+-]\d\d:?\d\d$/.test(s) ? '' : 'Z'}`) : null);
function ago(at: string | Date | null | undefined, now = Date.now()) {
  const d = at instanceof Date ? at : at ? new Date(at) : null;
  if (!d || Number.isNaN(+d)) return '';
  const m = Math.round((now - +d) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}
const clockOf = (d: Date) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const EVERY: Record<string, string> = { '15s': 'every 15 seconds', '20s': 'every 20 seconds', '30s': 'every 30 seconds', '1m': 'every minute', '2m': 'every 2 minutes', '5m': 'every 5 minutes', '10m': 'every 10 minutes', '15m': 'every 15 minutes', '30m': 'every 30 minutes', '1h': 'every hour', '6h': 'every 6 hours' };
const pct = (now: number, before: number) => (before ? Math.round(((now - before) * 100) / before) : null);
function Change({ now, before, label }: { now: number; before: number; label: string }) {
  const p = pct(now, before);
  if (p === null) return <small>{now ? `nothing ${label}` : 'no sales yet'}</small>;
  return <small><span className={p >= 0 ? 'up' : 'down'}>{p >= 0 ? '▲' : '▼'} {Math.abs(p)}%</span> vs {label}</small>;
}

/* ---------- areas ---------- */
type User = { id: number; name: string; role: string };
const RANK: Record<string, number> = { staff: 1, manager: 2, owner: 3 };
const ICON: Record<string, string> = {
  today: 'M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z',
  sales: 'M3 17l6-6 4 4 8-8M15 7h6v6',
  menu: 'M5 6h14M5 12h14M5 18h9',
  store: 'M3 9l1.6-5h14.8L21 9M4 9v11h16V9M9.5 20v-6h5v6M3 9h18',
  autopilot: 'M20 12a8 8 0 1 1-2.34-5.66M20 4v5h-5',
  setup: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 5v4M9 15v4',
};
type Area = { id: string; label: string; sections: [string, string][] };
const areasFor = (multi: boolean, owner: boolean): Area[] => [
  { id: 'today', label: 'Today', sections: [['', 'Today']] },
  { id: 'sales', label: 'Sales', sections: [['', 'Overview'], ['when', 'When you sell'], ['year', 'Vs last year'], ['best', 'Best sellers'], ['promos', 'Promo codes'], ['tax', 'Sales tax filing'], ['invoices', 'Invoices'], ['books', 'Books'], ...(multi ? [['locations', 'Locations'] as [string, string]] : [])] },
  { id: 'menu', label: 'Menu', sections: [['', 'Products'], ['online', 'Online ordering'], ['prices', 'Price rules'], ['changes', 'Price changes'], ['costs', 'Cost changes'], ['creep', 'Suppliers raising prices'], ['reprice', 'Keep the margin'], ['waste', 'Waste'], ['mix', 'Menu mix']] },
  { id: 'store', label: 'Store', sections: [['', 'Live now'], ['close', 'Last close'], ['tips', 'Tips per hour'], ['overtime', 'Overtime'], ['otweeks', 'Overtime by week'], ['vsworked', 'Scheduled vs worked'], ['breaks', 'Missed breaks'], ['certs', 'Certificates'], ['watch', 'Voids and refunds'], ['stuckref', 'Stuck refunds'], ['orders', 'Supplier orders'], ['suppliers', 'Suppliers'], ['prices', 'Price watch'], ['emails', 'Emails'], ['equipment', 'Equipment'], ['catering', 'Catering']] },
  { id: 'autopilot', label: 'Autopilot', sections: [['', 'Jobs'], ['feed', 'Handled for you']] },
  { id: 'setup', label: 'Setup', sections: [['', 'Watchkeel link'], ...(owner ? [['signins', 'Sign-ins'] as [string, string]] : []), ['backoffice', 'Back office']] },
];
function useHash() {
  const read = () => { const h = decodeURIComponent(location.hash.replace(/^#\/?/, '')); const [a, s = ''] = h.split('/'); return { area: a || 'today', section: s }; };
  const [r, setR] = useState(read);
  useEffect(() => { const on = () => { setR(read()); window.scrollTo(0, 0); }; window.addEventListener('hashchange', on); return () => window.removeEventListener('hashchange', on); }, []);
  return r;
}
const href = (area: string, section = '') => `#${area}${section ? `/${section}` : ''}`;

function Mark({ size = 30 }: { size?: number }) {
  return <svg className="mark" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true"><path d="M5 11l4.5 11L16 13l6.5 9L27 11" /><circle cx="16" cy="6.5" r="2.2" /></svg>;
}
const Ico = ({ id }: { id: string }) => <svg viewBox="0 0 24 24" aria-hidden="true"><path d={ICON[id]} /></svg>;
function Sw({ on, label, onChange, disabled }: { on: boolean; label: string; onChange: (v: boolean) => void; disabled?: boolean }) {
  return <span className="sw"><input type="checkbox" role="switch" checked={on} aria-label={label} disabled={disabled} onChange={(e) => onChange(e.target.checked)} /><span /></span>;
}

/* ---------- app ---------- */
function App() {
  const [business, setBusiness] = useState<any>(null);
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const signOut = useCallback(() => setUser(null), []);
  useEffect(() => {
    api('/public/business').then((b) => { setBusiness(b); if (b?.currency) CUR = b.currency; if (b?.name) document.title = `Command Center · ${b.name}`; }).catch(() => {});
    api('/auth/me').then((r) => setUser(r.user)).catch(() => setUser(null));
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('/command/sw.js', { scope: '/command/' }).catch(() => {});
  }, []);
  if (user === undefined) return <div className="login"><div className="load"><Mark />Loading</div></div>;
  if (!user || RANK[user.role] < RANK.manager) return <SignIn business={business} staffOnly={Boolean(user)} onIn={setUser} />;
  return <Console business={business} user={user} onOut={signOut} />;
}

function SignIn({ business, staffOnly, onIn }: { business: any; staffOnly: boolean; onIn: (u: User) => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [ticket, setTicket] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [msg, setMsg] = useState(staffOnly ? 'The Command Center is for owners and managers.' : '');
  const [busy, setBusy] = useState(false);
  const done = (r: any) => {
    if (r.needs2fa) { setTicket(r.ticket); setMsg(''); return; }
    if (RANK[r.user?.role] >= RANK.manager) onIn(r.user); else setMsg('The Command Center is for owners and managers.');
  };
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setMsg('');
    try {
      done(ticket ? await api('/auth/2fa', { method: 'POST', body: { ticket, code } }) : await api('/auth/password', { method: 'POST', body: { email, password } }));
    } catch (x: any) {
      setMsg(x.data?.deviceApproval ? `This phone or computer needs the owner's approval first (code ${x.data.code}).` : x.message);
      if (ticket && /PIN again|too long/i.test(x.message)) { setTicket(null); setCode(''); setMsg('That took too long. Sign in again.'); }
    } finally { setBusy(false); }
  };
  return (
    <main className="login">
      <form className="login-box" onSubmit={submit}>
        <Mark size={44} />
        <p className="lead">{business?.name ? `${business.name} Command Center` : 'BuzzHub Command Center'}</p>
        <h1>{ticket ? 'One more step.' : 'Check on the business.'}</h1>
        {ticket ? (
          <>
            <label>Code from your authenticator app, or a recovery code
              <input className="code-in" value={code} onChange={(e) => setCode(e.target.value.trim())} inputMode="numeric" autoComplete="one-time-code" autoFocus maxLength={12} />
            </label>
            <button className="btn" disabled={busy || code.length < 6}>Continue</button>
            <button type="button" className="ghost" style={{ justifyContent: 'center' }} onClick={() => { setTicket(null); setCode(''); }}>Back</button>
          </>
        ) : (
          <>
            <label>Email<input type="email" autoComplete="username" autoFocus value={email} onChange={(e) => setEmail(e.target.value)} /></label>
            <label>Password<input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} /></label>
            <button className="btn" disabled={busy || !email.trim() || !password}>{busy ? 'Signing in' : 'Sign in'}</button>
          </>
        )}
        <p className="err" role="alert">{msg}</p>
        <p className="hint">At the store, use your PIN on the terminal. To sign in here, set your email and password in the back office under Security.</p>
      </form>
    </main>
  );
}

type Need = { id: string; severity: 'urgent' | 'soon' | 'info'; title: string; detail?: string; at?: string | null; path?: string; href?: string; action?: { label: string; run: () => Promise<any>; done: string } };

function Console({ business, user, onOut }: { business: any; user: User; onOut: () => void }) {
  const { area, section } = useHash();
  const [d, setD] = useState<any>(null);
  const [at, setAt] = useState<Date | null>(null);
  const [now, setNow] = useState(new Date());
  const [toast, setToast] = useState<{ text: string; err?: boolean } | null>(null);
  const [busy, setBusy] = useState('');
  const [offline, setOffline] = useState(false);
  const isOwner = user.role === 'owner';
  const load = useCallback(async () => {
    try {
      const ap = await api('/staff/command/autopilot');
      const [ov, locs, dash, shifts, slog, fair, contracts, meters, dons, rates, noshows, subs, hours, login, logins, lic, hc, layout, binder] = await Promise.all([
        safe(api('/staff/command/overview')), safe(api('/staff/locations')), safe(api('/staff/dashboard')), safe(api('/staff/shifts')), safe(api('/staff/service-log')),
        safe(api('/staff/fair-schedule')), safe(api('/staff/supplier-contracts')), safe(api('/staff/meters')), safe(api('/staff/donations')),
        isOwner ? safe(api('/staff/pay-rates')) : null, safe(api('/staff/no-shows')), safe(api('/staff/substitutions')), safe(api('/staff/hours-wanted')),
        safe(api('/staff/me/login')), isOwner ? safe(api('/staff/command-logins')) : null,
        safe(api('/staff/license')), safe(api('/staff/command/hours')), safe(api('/staff/command/layout')),
        safe(api('/staff/inspector-binder?days=30')),
      ]);
      setD({ ap, ov, locs, dash, shifts, slog, fair, contracts, meters, dons, rates, noshows, subs, hours, login, logins, lic, hc, layout, binder }); setAt(new Date()); setOffline(false);
    } catch (e: any) {
      if (e?.status === 401 || e?.status === 403) onOut(); else setOffline(true);
    }
  }, [isOwner, onOut]);
  useEffect(() => { load(); const t = setInterval(load, 60_000); const c = setInterval(() => setNow(new Date()), 30_000); return () => { clearInterval(t); clearInterval(c); }; }, [load]);
  useEffect(() => { if (!toast) return undefined; const t = setTimeout(() => setToast(null), 3200); return () => clearTimeout(t); }, [toast]);
  const act = async (key: string, fn: () => Promise<any>, done: string) => {
    setBusy(key);
    try { await fn(); setToast({ text: done }); await load(); } catch (e: any) { setToast({ text: e?.message || 'That did not work', err: true }); } finally { setBusy(''); }
  };
  const out = () => api('/auth/logout', { method: 'POST' }).catch(() => {}).finally(onOut);

  const multi = (d?.locs?.locations?.length || 0) > 1;
  const areas = useMemo(() => areasFor(multi, isOwner), [multi, isOwner]);
  const here = areas.find((a) => a.id === area) || areas[0];
  const sec = here.sections.find(([k]) => k === section) || here.sections[0];
  const needs = useMemo(() => (d ? buildNeeds(d, isOwner) : []), [d, isOwner]);
  const urgent = needs.filter((n) => n.severity === 'urgent').length;
  const ctx = { d, setD, user, isOwner, busy, act, now, at, needs, load, setToast, multi };
  const title = here.id === 'today' ? 'Today' : sec[1];

  return (
    <div className="app">
      <aside className="side">
        <div className="brand"><Mark size={34} /><span><b>{business?.name || 'BuzzHub'}</b><small>Command Center</small></span></div>
        <nav className="areas" aria-label="Areas">
          {areas.map((a) => (
            <a key={a.id} href={href(a.id)} className={a.id === here.id ? 'on' : ''} aria-current={a.id === here.id ? 'page' : undefined}>
              <Ico id={a.id} />{a.label}{a.id === 'today' && urgent > 0 && <span className="count" aria-label={`${urgent} urgent`}>{urgent}</span>}
            </a>
          ))}
        </nav>
        <div className="side-foot">
          <p className={`watch ${offline ? 'off' : ''}`}><span className="watch-dot" aria-hidden="true" />{offline ? 'Reconnecting' : at ? `Updated ${clockOf(at)}` : 'Connecting'}</p>
          <a className="side-link" href="/" target="_blank" rel="noopener">Open back office ↗</a>
          <span className="side-link" style={{ cursor: 'default' }}>{user.name}, {user.role}</span>
          <button className="side-link" type="button" onClick={out}>Sign out</button>
        </div>
      </aside>
      <main className="main">
        <header className="top">
          <div className="top-row">
            <div className="top-left">
              <a className="m-mark" href={href('today')} aria-label="Today"><Mark size={28} /></a>
              {here.id !== 'today' && <p className="crumb">{here.label}</p>}
              <h1>{title}</h1>
            </div>
            <div className="top-right">
              {offline && <span className="tag warn">Offline</span>}
              <span className="clock">{clockOf(now)}</span>
            </div>
          </div>
          {here.sections.length > 1 && (
            <nav className="subtabs" aria-label="Sections">
              {here.sections.map(([k, label]) => <a key={k || 'main'} href={href(here.id, k)} className={k === sec[0] ? 'on' : ''} aria-current={k === sec[0] ? 'page' : undefined}>{label}</a>)}
            </nav>
          )}
        </header>
        {d?.lic?.configured && d.lic.banner && (
          <p className={`lic-banner ${d.lic.mode !== 'full' ? 'off' : ''}`} role="status">
            {d.lic.mode === 'readonly' ? <b>Read-only. </b> : d.lic.mode === 'suspended' ? <b>Suspended. </b> : null}{d.lic.banner}
          </p>
        )}
        {!d ? <div className="load"><Mark />{offline ? 'Waiting for a connection' : 'Loading'}</div> : (
          <div className="view">
            {here.id === 'today' && <Today {...ctx} />}
            {here.id === 'sales' && <Sales {...ctx} section={sec[0]} />}
            {here.id === 'menu' && <Menu {...ctx} section={sec[0]} />}
            {here.id === 'store' && <Store {...ctx} section={sec[0]} />}
            {here.id === 'autopilot' && <Autopilot {...ctx} section={sec[0]} />}
            {here.id === 'setup' && <Setup {...ctx} section={sec[0]} out={out} />}
          </div>
        )}
      </main>
      <nav className="tabbar" aria-label="Areas">
        {areas.map((a) => (
          <a key={a.id} href={href(a.id)} className={a.id === here.id ? 'on' : ''} aria-current={a.id === here.id ? 'page' : undefined}>
            <Ico id={a.id} /><span>{a.label}</span>{a.id === 'today' && urgent > 0 && <b className="count">{urgent}</b>}
          </a>
        ))}
      </nav>
      {toast && <div className={`toast ${toast.err ? 'err' : ''}`} role="status">{toast.text}</div>}
    </div>
  );
}

/* What needs the owner: the server's list (the same one Watchkeel gets) plus the back-office counts the
   Command Center always showed. */
function buildNeeds(d: any, isOwner: boolean): Need[] {
  const server: Need[] = (d.ap?.needs || []).map((n: any) => ({ ...n }));
  for (const n of server) {
    if (n.id.endsWith(':online-paused')) n.action = { label: 'Resume', run: () => api('/staff/rush/pause', { method: 'POST', body: { minutes: 0 } }), done: 'Online orders resumed' };
    if (n.id.startsWith('job:') && isOwner && (d.ap?.jobs || []).some((j: any) => j.key === n.id.slice(4) && j.scope === 'platform')) { const key = n.id.slice(4); n.action = { label: 'Run now', run: () => api(`/staff/command/jobs/${key}`, { method: 'POST', body: { run: true } }), done: 'Ran it' }; }
  }
  const m = (c: number) => money(c);
  const extra: [number, Need['severity'], string, string, string][] = [
    [d.slog?.unsigned || 0, 'soon', 'alcohol service entries to sign', 'Sign them in the service log.', '/service-log'],
    [d.fair?.totals?.owedCents ? 1 : 0, 'soon', `Predictability pay owed this week (${m(d.fair?.totals?.owedCents || 0)})`, 'From late schedule changes.', '/fair-schedule'],
    [d.contracts?.expiring || 0, 'soon', 'supplier contracts ending soon', 'Renew or replace them.', '/supplier-contracts'],
    [d.contracts?.overCents ? 1 : 0, 'soon', `Billed over agreed prices (${m(d.contracts?.overCents || 0)})`, 'Check the supplier invoices.', '/supplier-contracts'],
    [d.meters?.spikes || 0, 'soon', 'utility meters jumping', 'Readings well above normal.', '/meters'],
    [(d.subs?.active || []).filter((x: any) => x.warn).length, 'soon', 'ingredient swaps that add an allergen', 'Tell the team and update allergen info.', '/substitutions'],
    [d.dons?.counts?.new || 0, 'info', 'donation requests to answer', 'Waiting for a yes or no.', '/donations'],
    [isOwner ? d.rates?.due || 0 : 0, 'info', 'pay reviews due', 'Review pay rates.', '/pay-rates'],
    [d.noshows?.upcoming?.length || 0, 'info', 'bookings from repeat no-shows', 'Consider a deposit or a call.', '/no-shows'],
    [(d.hours?.totals?.over || 0) + (d.hours?.totals?.under || 0), 'info', 'people scheduled outside the hours they want', 'Adjust the schedule.', '/hours-wanted'],
  ];
  const fromBack: Need[] = extra.filter(([n]) => n > 0).map(([n, severity, label, detail, to]) => ({
    id: `back:${to}:${label}`, severity, title: /^[A-Z]/.test(label) ? label : `${n} ${label}`, detail, href: to,
  }));
  const rank = { urgent: 0, soon: 1, info: 2 };
  return [...server, ...fromBack].sort((a, b) => rank[a.severity] - rank[b.severity]);
}

const SEV_LABEL = { urgent: 'Urgent', soon: 'Soon', info: 'For you to know' };
function NeedsBox({ needs, at, now, busy, act }: any) {
  const urgent = needs.filter((n: Need) => n.severity === 'urgent').length;
  return (
    <section className="needs-box" aria-labelledby="needs-h">
      <div className="needs-head">
        <h2 id="needs-h">Needs you</h2>
        <p className="needs-sum">
          <span>{needs.length} {needs.length === 1 ? 'item' : 'items'}</span>
          {urgent > 0 && <span className="n-urgent">{urgent} urgent</span>}
          {at && <span className="faint">Checked {clockOf(at)}</span>}
        </p>
      </div>
      {!needs.length ? (
        <div className="allclear"><span className="allclear-mark" aria-hidden="true" /><div><h3>All clear</h3><p>Nothing is waiting on you. Autopilot keeps watch and this list fills in if something comes up.</p></div></div>
      ) : (
        <ul className="needs">
          {needs.map((n: Need) => {
            const age = n.at && Math.abs(+now - +new Date(n.at)) > 120_000 ? ago(n.at, +now) : '';
            return (
              <li key={n.id} className={`need sev-${n.severity}`}>
                <span className="need-sev"><i aria-hidden="true" />{SEV_LABEL[n.severity]}</span>
                <div className="need-main"><h3 className="need-title">{n.title}</h3>{n.detail && <p>{n.detail}</p>}</div>
                <span className="need-age">{age}</span>
                <div className="need-act">
                  {n.action && <button className="btn sm" disabled={busy === n.id} onClick={() => act(n.id, n.action!.run, n.action!.done)}>{n.action.label}</button>}
                  {n.href ? <a className="ghost sm" href={n.href} target="_blank" rel="noopener">Open</a> : <a className="ghost sm" href={(n.path || '#today').replace(/^\/command\//, '')}>Open</a>}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function KpiStrip({ d }: any) {
  const S = d.ov?.sales; const k = Object.fromEntries((d.ap?.kpis || []).map((x: any) => [x.key, x]));
  const one = !(d.locs?.locations?.length > 1);
  return (
    <div className="strip" role="list" aria-label="Key numbers">
      <div className="kpi" role="listitem"><span>Sales today</span><b>{moneyShort(k.sales_today?.value || 0)}</b>{one && S ? <Change now={S.today.cents} before={S.yesterday.cents} label="yesterday" /> : <small>all locations</small>}</div>
      <div className="kpi" role="listitem"><span>Last 7 days</span><b>{moneyShort(k.sales_7d?.value || 0)}</b>{one && S ? <Change now={S.week.cents} before={S.weekBefore.cents} label="the 7 before" /> : <small>all locations</small>}</div>
      <div className="kpi" role="listitem"><span>Average check, 30 days</span><b>{money(k.avg_check_30d?.value || 0)}</b><small>{S ? `${S.month.checks} checks paid` : ' '}</small></div>
      <div className="kpi" role="listitem"><span>Open orders</span><b>{k.open_orders?.value ?? 0}</b><small>{d.shifts?.onNow ? `${d.shifts.onNow.length} on the clock` : ' '}</small></div>
      <div className={`kpi ${k.sold_out?.value ? 'bad' : ''}`} role="listitem"><span>Sold out</span><b>{k.sold_out?.value ?? 0}</b><small>{d.ov ? `${d.ov.products.active} on the menu` : ' '}</small></div>
    </div>
  );
}

function jobState(j: any): [string, string] {
  if (!j.enabled) return ['Off', ''];
  if (j.streak >= 3) return ['Failing', 'bad'];
  if (j.lastErr) return ['Error', 'warn'];
  if (!j.lastRun) return ['Waiting', ''];
  return ['OK', 'ok'];
}
/* Account jobs (reminders, alerts, clean-ups for each location's own guests and team) are switched by each location's
   owner in Settings > Automations, so here they show health only. Platform jobs keep their switch and Run now. */
const isPlatform = (j: any) => j.scope === 'platform';
const offIn = (n: number) => (n ? `Off in ${n} location${n === 1 ? '' : 's'}` : 'Set in each location');
function JobRow({ j, isOwner, busy, act, now, full }: any) {
  const [state, tone] = jobState(j);
  const toggle = (on: boolean) => act(`j${j.key}`, () => api(`/staff/command/jobs/${j.key}`, { method: 'POST', body: { enabled: on } }), `${j.name} is ${on ? 'on' : 'off'}`);
  return (
    <div className="row">
      <div className="grow">
        <div className="row-t">{j.name}<span className={`tag ${tone}`}>{state}</span></div>
        {full && <p className="row-d">{j.desc}</p>}
        <p className={`row-m ${j.lastErr ? 'bad' : ''}`}>{EVERY[j.every] || j.every}{j.lastRun ? `, last ran ${ago(j.lastRun, +now)}` : ', has not run yet'}{j.lastErr ? `. ${j.lastErr}` : ''}</p>
      </div>
      {!isPlatform(j) ? <div className="row-acts"><span className="dim" style={{ fontSize: 12.5 }}>{offIn(j.accountsOff || 0)}</span></div> : <div className="row-acts">
        {full && isOwner && <button className="ghost sm d-only" disabled={busy === `r${j.key}`} onClick={() => act(`r${j.key}`, () => api(`/staff/command/jobs/${j.key}`, { method: 'POST', body: { run: true } }), `${j.name} ran`)}>{busy === `r${j.key}` ? 'Running' : 'Run now'}</button>}
        <Sw on={j.enabled} label={`${j.name} ${j.enabled ? 'on' : 'off'}`} disabled={!isOwner || busy === `j${j.key}`} onChange={toggle} />
      </div>}
    </div>
  );
}
function Feed({ feed, now, limit }: any) {
  const list = limit ? feed.slice(0, limit) : feed;
  if (!list.length) return <p className="empty">Nothing yet. When a job changes something, such as sending a reminder or closing a paid tab, it shows here.</p>;
  return <ul className="feedlog">{list.map((f: any, i: number) => <li key={`${f.at}${i}`}><time dateTime={f.at}>{ago(f.at, +now)}</time><span>{f.text}</span></li>)}</ul>;
}
function apCounts(jobs: any[], now: Date) {
  return {
    on: jobs.filter((j) => j.enabled).length, off: jobs.filter((j) => isPlatform(j) && !j.enabled).length,
    failing: jobs.filter((j) => j.enabled && j.streak >= 3).length,
    hour: jobs.filter((j) => j.lastRun && +now - +new Date(j.lastRun) < 3_600_000).length,
  };
}

function Today(p: any) {
  const { d, setD, needs, at, now, busy, act, isOwner, multi } = p;
  const [arranging, setArranging] = useState(false);
  const jobs = d.ap?.jobs || []; const c = apCounts(jobs, now);
  const watch = jobs.filter((j: any) => (isPlatform(j) && !j.enabled) || j.streak > 0 || j.lastErr).slice(0, 6);
  const W = (id: string, title: string, link: [string, string] | null, body: React.ReactNode) => (
    <section className="sec" aria-labelledby={`w-${id}`}>
      <div className="sec-head"><h2 id={`w-${id}`}>{title}</h2><span className="grow" />{link && <a className="ghost sm" href={link[1]}>{link[0]}</a>}</div>
      {body}
    </section>
  );
  const widgets: Record<string, () => React.ReactNode> = {
    needs: () => <NeedsBox needs={needs} at={at} now={now} busy={busy} act={act} />,
    kpi: () => W('kpi', 'Key numbers', ['Sales', href('sales')], <KpiStrip d={d} />),
    inspect: () => (d.binder ? W('inspect', 'Ready for an inspection?', ['Inspector binder', '/inspector-binder'], <InspectReady b={d.binder} />) : null),
    hours: () => (d.hc ? W('hours', 'Sales by the hour', ['Sales', href('sales')], <HourCurve hc={d.hc} />) : null),
    autopilot: () => (
      <section className="sec auto" aria-labelledby="ap-h">
        <div className="sec-head"><h2 id="ap-h">Autopilot</h2><span className="dim grow" style={{ fontSize: 13 }}>{jobs.length} jobs run on their own, day and night</span><a className="ghost sm" href={href('autopilot')}>All jobs</a></div>
        <div>
          <dl className="ap-counts">
            <div><dt>On</dt><dd>{c.on}</dd></div>
            <div className={c.off ? 'c-warn' : ''}><dt>Off</dt><dd>{c.off}</dd></div>
            <div className={c.failing ? 'c-bad' : ''}><dt>Failing</dt><dd>{c.failing}</dd></div>
            <div><dt>Ran this hour</dt><dd>{c.hour}</dd></div>
          </dl>
          {watch.length ? <div className="rows">{watch.map((j: any) => <JobRow key={j.key} j={j} isOwner={isOwner} busy={busy} act={act} now={now} />)}</div>
            : <p className="dim" style={{ fontSize: 13 }}>Every job is on and its last run went fine.</p>}
        </div>
        <div className="ap-feed"><h3 className="sec-sub" style={{ marginTop: 8 }}>Handled for you</h3><Feed feed={d.ap?.feed || []} now={now} limit={8} /></div>
      </section>
    ),
    chart: () => (d.ov ? W('chart', 'Sales, last 14 days', ['Sales', href('sales')], <DaysChart ov={d.ov} />) : null),
    best: () => W('best', 'Best sellers and customers', ['More', href('sales', 'best')], <Sales d={d} section="best" busy={busy} act={act} />),
    products: () => W('products', 'Products', ['Menu', href('menu')], <Menu d={d} section="" busy={busy} act={act} />),
    close: () => W('close', 'Last close', null, <Store d={d} section="close" />),
    rules: () => W('rules', 'Price rules', null, <Menu d={d} section="prices" busy={busy} act={act} />),
    live: () => W('live', 'Live now', ['Store', href('store')], <Store d={d} section="" />),
    locations: () => (multi ? W('locations', 'Your locations', null, <Sales d={d} section="locations" busy={busy} act={act} />) : null),
  };
  const order: { id: string; hidden: boolean }[] = d.layout?.sections || DEFAULT_WIDGETS;
  return (
    <>
      <div className="w-bar"><span className="dim">{arranging ? 'Choose what Today shows and in what order. Saved just for you.' : ''}</span>
        <button className="ghost sm" onClick={() => setArranging(!arranging)} aria-pressed={arranging}>{arranging ? 'Close' : 'Customize'}</button></div>
      {arranging && <Arrange layout={order} multi={multi} isOwner={isOwner} teamStandard={Boolean(d.layout?.teamStandard)} onDone={(l: any) => { if (l) setD({ ...d, layout: l }); setArranging(false); }} />}
      {order.filter((x) => !x.hidden && widgets[x.id]).map((x) => <div key={x.id} className="w-slot">{widgets[x.id]()}</div>)}
    </>
  );
}

const WIDGET_NAMES: Record<string, [string, string]> = {
  needs: ['Needs you', 'What is waiting on you'], kpi: ['Key numbers', 'Sales, checks and labor today'], hours: ['Sales by the hour', 'Today against a normal day'],
  autopilot: ['Autopilot', 'Jobs that run on their own'], chart: ['Sales, last 14 days', 'Day by day'], best: ['Best sellers', 'Top dishes and customers, 30 days'],
  products: ['Products', 'Sold out, running low and turned off'], close: ['Last close', 'Checklists, drawer and temperatures'], rules: ['Price rules', 'Happy hour and timed prices'],
  inspect: ['Ready for an inspection?', 'Services, permits, safety gear, temperatures and certificates'],
  live: ['Live now', 'Open orders, staff on the clock, tips'], locations: ['Your locations', 'Every location today'],
};
const DEFAULT_WIDGETS = ['needs', 'kpi', 'hours', 'autopilot', 'inspect', 'chart', 'best', 'products', 'close', 'rules', 'live', 'locations']
  .map((id, i) => ({ id, hidden: i > 4 }));

/** At a glance: what an inspector would find from the inspector binder, last 30 days. */
function InspectReady({ b }: { b: any }) {
  const s = b.summary || {};
  const items: [number, string, string][] = [
    [s.servicesDue || 0, 'required service visits overdue or never done', 'Hood, grease trap and fire system'],
    [s.permitsExpired || 0, 'permits expired', 'Licenses and permits'],
    [s.safetyProblems || 0, 'safety items need a check', 'Extinguishers, exit lights and more'],
    [s.tempsOutNoAction || 0, 'temperatures out of range with nothing written down', `${s.tempsOut || 0} out of range in ${s.tempReadings || 0} readings`],
    [s.certsExpired || 0, 'staff certificates expired', 'Food handler and alcohol server'],
  ];
  const bad = items.filter((x) => x[0] > 0);
  return (
    <div className="rows">
      {!bad.length ? <p className="empty">Nothing an inspector would flag in the last 30 days.</p> : bad.map(([n, t, sub]) => (
        <div key={t} className="row">
          <div className="grow"><div className="row-t">{n} {t}</div><p className="row-m">{sub}</p></div>
          <a className="ghost sm" href="/inspector-binder">Open</a>
        </div>
      ))}
    </div>
  );
}

/** Choose which widgets Today shows and their order; saved per person on the server. */
function Arrange({ layout, multi, isOwner, teamStandard, onDone }: { layout: any[]; multi: boolean; isOwner: boolean; teamStandard: boolean; onDone: (l: any) => void }) {
  const [list, setList] = useState<any[]>(layout.map((x) => ({ ...x })));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const move = (i: number, by: number) => { const n = [...list]; const j = i + by; if (j < 0 || j >= n.length) return; [n[i], n[j]] = [n[j], n[i]]; setList(n); };
  const [note, setNote] = useState('');
  const [teamOn, setTeamOn] = useState(teamStandard);
  const save = async (reset?: boolean) => {
    setBusy(true); setMsg('');
    try { onDone(await api('/staff/command/layout', reset ? { method: 'DELETE' } : { method: 'PUT', body: { sections: list } })); } catch (e: any) { setMsg(e?.message || 'That did not work'); } finally { setBusy(false); }
  };
  const team = async (clear?: boolean) => {
    setBusy(true); setMsg(''); setNote('');
    try {
      const r = await api('/staff/command/layout/standard', clear ? { method: 'DELETE' } : { method: 'PUT', body: { sections: list } });
      setTeamOn(Boolean(r?.teamStandard));
      setNote(clear ? 'Managers without their own layout now see the built-in standard.' : 'Saved as the standard. Managers who have not customized Today see this layout.');
    } catch (e: any) { setMsg(e?.message || 'That did not work'); } finally { setBusy(false); }
  };
  return (
    <section className="card"><h2>Customize Today</h2>
      <div className="rows">{list.map((x, i) => (
        <div key={x.id} className="row">
          <div className="grow"><div className="row-t">{WIDGET_NAMES[x.id]?.[0] || x.id}</div><p className="row-m">{WIDGET_NAMES[x.id]?.[1]}{x.id === 'locations' && !multi ? ' (shows when you have more than one)' : ''}</p></div>
          <div className="row-acts">
            <button className="ghost sm" aria-label={`Move ${WIDGET_NAMES[x.id]?.[0]} up`} disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
            <button className="ghost sm" aria-label={`Move ${WIDGET_NAMES[x.id]?.[0]} down`} disabled={i === list.length - 1} onClick={() => move(i, 1)}>↓</button>
            <Sw on={!x.hidden} label={`Show ${WIDGET_NAMES[x.id]?.[0]}`} onChange={(v) => setList(list.map((y) => (y.id === x.id ? { ...y, hidden: !v } : y)))} />
          </div>
        </div>
      ))}</div>
      {msg && <p className="err" role="alert">{msg}</p>}
      {isOwner && (
        <div className="w-bar" style={{ marginTop: 16 }}>
          <p className="row-m">For your team: {teamOn ? 'managers who have not customized Today start from your standard layout.' : 'managers start from the built-in layout.'}</p>
          <span>
            {teamOn && <button className="ghost sm" disabled={busy} onClick={() => team(true)}>Use the built-in standard</button>}{' '}
            <button className="ghost sm" disabled={busy} onClick={() => team()}>Make this the standard for managers</button>
          </span>
        </div>
      )}
      {note && <p className="row-m" role="status">{note}</p>}
      <div className="w-bar" style={{ marginTop: 16 }}>
        <button className="ghost sm" disabled={busy} onClick={() => save(true)}>Back to the standard layout</button>
        <span><button className="ghost sm" disabled={busy} onClick={() => onDone(null)}>Cancel</button> <button className="btn sm" disabled={busy} onClick={() => save()}>Save</button></span>
      </div>
    </section>
  );
}

const hourShort = (h: number) => (h === 0 ? '12a' : h < 12 ? `${h}a` : h === 12 ? '12p' : `${h - 12}p`);
const hourLong = (h: number) => (h === 0 ? '12 am' : h < 12 ? `${h} am` : h === 12 ? '12 pm' : `${h - 12} pm`);
/** Today's sales hour by hour, with a dashed marker for a normal day (same weekday, last four weeks) and how many
 *  people were on the clock. Tap an hour to see its checks and who was working. */
function HourCurve({ hc }: { hc: any }) {
  const [pick, setPick] = useState<number | null>(null);
  const [hr, setHr] = useState<any>(null);
  const [msg, setMsg] = useState('');
  const used = hc.hours.filter((x: any) => x.cents > 0 || x.usual > 0 || x.staff > 0).map((x: any) => x.h);
  const from = used.length ? Math.min(...used, hc.hourNow) : Math.max(0, hc.hourNow - 6);
  const to = used.length ? Math.max(...used, hc.hourNow) : Math.min(23, hc.hourNow + 6);
  const rows = hc.hours.filter((x: any) => x.h >= from && x.h <= to);
  const top = Math.max(1, ...rows.map((x: any) => Math.max(x.cents, x.usual, x.goal || 0)));
  const goalPc = hc.soFar.goal ? Math.round(((hc.soFar.cents - hc.soFar.goal) * 100) / hc.soFar.goal) : null;
  const pc = hc.soFar.usual ? Math.round(((hc.soFar.cents - hc.soFar.usual) * 100) / hc.soFar.usual) : null;
  const anyStaff = rows.some((x: any) => x.staff > 0);
  const open = async (h: number) => {
    if (pick === h) { setPick(null); setHr(null); return; }
    setPick(h); setHr(null); setMsg('');
    try { setHr(await api(`/staff/command/hours/${h}`)); } catch (e: any) { setMsg(e?.message || 'Could not load that hour'); }
  };
  const per = (cents: number, n: number) => (n ? money(Math.round(cents / n)) : '—');
  return (
    <div>
      <div className="chart hours" style={{ gridTemplateColumns: `repeat(${rows.length}, minmax(0, 1fr))` }} role="group" aria-label="Sales by the hour today against a normal day. Tap an hour for its checks.">
        {rows.map((x: any) => (
          <button type="button" key={x.h} className={`${x.h === hc.hourNow ? 'today' : ''} ${pick === x.h ? 'picked' : ''}`} aria-pressed={pick === x.h}
            title={`${hourLong(x.h)}: ${money(x.cents)} today${hc.weeks ? `, usually ${money(x.usual)}` : ''}${x.goal ? `, goal ${money(x.goal)}` : ''}${x.staff ? `; ${x.staff} on the clock, ${per(x.cents, x.staff)} a person` : ''}`}
            onClick={() => open(x.h)}>
            <span className="col">
              <span className="bar" style={{ height: `${x.h > hc.hourNow ? 0 : Math.max(x.cents ? 3 : 0, (x.cents / top) * 100)}%` }} />
              {hc.weeks > 0 && x.usual > 0 && <i className="usual" style={{ bottom: `${(x.usual / top) * 100}%` }} />}
              {x.goal > 0 && <i className="goal" style={{ bottom: `${(x.goal / top) * 100}%` }} />}
            </span>
            <small>{hourShort(x.h)}</small>
            {anyStaff && <small className="staff-n" aria-label={`${x.staff} on the clock`}>{x.h > hc.hourNow ? '' : x.staff}</small>}
          </button>
        ))}
      </div>
      {(anyStaff || hc.goalDay > 0) && <p className="row-m hours-key">{hc.goalDay > 0 ? <><i className="key-goal" /> goal{hc.weeks > 0 ? <>, <i className="key-usual" /> normal day</> : ''}. </> : ''}{anyStaff ? 'Bottom row: people on the clock in each hour.' : ''}</p>}
      {hc.lastYear && <p className="row-m">Same day last year ({new Date(`${hc.lastYear.day}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })}): {money(hc.lastYear.soFar)} by now and {money(hc.lastYear.cents)} for the day{hc.lastYear.soFar ? ` (this year ${hc.soFar.cents >= hc.lastYear.soFar ? '▲' : '▼'} ${Math.abs(Math.round(((hc.soFar.cents - hc.lastYear.soFar) * 100) / hc.lastYear.soFar))}% so far)` : ''}.</p>}
      {hc.goalDay > 0 && <p className="row-m">Today's goal is {money(hc.goalDay)}. By now the goal is {money(hc.soFar.goal)}: {goalPc === null ? '' : goalPc >= 0 ? `ahead by ${money(hc.soFar.cents - hc.soFar.goal)}` : `behind by ${money(hc.soFar.goal - hc.soFar.cents)} (▼ ${Math.abs(goalPc)}%)`}.</p>}
      <p className="row-m" style={{ marginTop: 10 }}>
        So far {money(hc.soFar.cents)}{hc.weeks > 0 ? `; a normal ${hc.weekday} has ${money(hc.soFar.usual)} by now${pc !== null ? ` (${pc >= 0 ? '▲' : '▼'} ${Math.abs(pc)}%)` : ''} and ${money(hc.usualDay)} for the day` : '. A normal day shows here once there are past weeks to compare'}{hc.peakHour !== null ? `. Busiest around ${hourLong(hc.peakHour)}.` : '.'}
      </p>
      {pick !== null && (
        <div className="hour-detail">
          <div className="w-bar"><strong>{hourLong(pick)} to {hourLong((pick + 1) % 24)}</strong><button className="ghost sm" onClick={() => { setPick(null); setHr(null); }}>Close</button></div>
          {msg && <p className="err" role="alert">{msg}</p>}
          {!hr && !msg && <p className="row-m">Loading…</p>}
          {hr && (
            <>
              <p className="row-m">{money(hr.cents)} from {hr.checks} {hr.checks === 1 ? 'check' : 'checks'}{hr.staff.length ? ` · ${hr.staff.length} on the clock (${hr.staff.join(', ')}) · ${per(hr.cents, hr.staff.length)} a person` : ' · nobody on the clock'}</p>
              {hr.lastWeek && <p className="row-m">Same hour last week: {money(hr.lastWeek.cents)} from {hr.lastWeek.checks} {hr.lastWeek.checks === 1 ? 'check' : 'checks'}{hr.lastWeek.staff.length ? ` · ${hr.lastWeek.staff.length} on the clock · ${per(hr.lastWeek.cents, hr.lastWeek.staff.length)} a person` : ''}{hr.lastWeek.cents ? (Math.abs(hr.cents - hr.lastWeek.cents) * 100 < hr.lastWeek.cents ? ' (about the same)' : ` (this week ${hr.cents >= hr.lastWeek.cents ? '▲' : '▼'} ${Math.abs(Math.round(((hr.cents - hr.lastWeek.cents) * 100) / hr.lastWeek.cents))}%)`) : ''}</p>}
              {!hr.orders.length ? <p className="empty">No checks paid in this hour.</p> : (
                <div className="rows">{hr.orders.map((o: any) => (
                  <div key={o.id} className="row">
                    <div className="grow"><div className="row-t">#{o.number} · {SOURCE[o.source] || o.source}{o.customer ? ` · ${o.customer}` : ''}</div>
                      <p className="row-m">{o.clock ? clock12(o.clock) : fmtClock(o.paidAt)} · {o.items} {o.items === 1 ? 'item' : 'items'}{o.takenBy ? ` · ${o.takenBy}` : ''}{o.tipCents ? ` · tip ${money(o.tipCents)}` : ''}</p></div>
                    <strong>{money(o.cents)}</strong>
                  </div>
                ))}</div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
const clock12 = (hm: string) => { const [h, m] = hm.split(':').map(Number); return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
const fmtDay = (ts: string) => new Date(`${String(ts).replace(' ', 'T').slice(0, 19)}Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
const fmtClock = (ts: string) => new Date(`${String(ts).replace(' ', 'T')}Z`).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

function DaysChart({ ov }: { ov: any }) {
  const max = Math.max(1, ...ov.days.map((x: any) => x.cents));
  return (
    <div className="chart" role="img" aria-label="Sales by day for the last 14 days">
      {ov.days.map((x: any) => (
        <div key={x.d} className={x.d === ov.today ? 'today' : ''} title={`${x.d}: ${money(x.cents)}, ${x.checks} checks`}>
          <span className="bar" style={{ height: `${Math.max(x.cents ? 3 : 0, (x.cents / max) * 100)}%` }} /><small>{Number(x.d.slice(8))}</small>
        </div>
      ))}
    </div>
  );
}

const SOURCE: Record<string, string> = { staff: 'In store', table: 'Table QR', guest: 'Waitlist pre-order', online: 'Online', delivery: 'Delivery', kiosk: 'Kiosk' };
const WD_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
// Average sales by weekday and hour, with people on the clock, and the owner's goal for each weekday.
function WhenYouSell({ isOwner, busy, act }: any) {
  const [weeks, setWeeks] = useState(8);
  const [hm, setHm] = useState<any>(null);
  const [goals, setGoals] = useState<any[] | null>(null);
  const [draft, setDraft] = useState<string[]>([]);
  const [msg, setMsg] = useState('');
  const [pick, setPick] = useState<any>(null);
  useEffect(() => {
    let live = true; setHm(null); setMsg('');
    api(`/staff/command/heatmap?weeks=${weeks}`).then((r) => { if (live) setHm(r); }).catch((e: any) => { if (live) setMsg(e?.message || 'Could not load sales by hour'); });
    return () => { live = false; };
  }, [weeks]);
  const [gr, setGr] = useState<any>(null);
  const [sw, setSw] = useState(8); const [sp, setSp] = useState(5); const [sug, setSug] = useState<any>(null); const [sf, setSf] = useState('recent');
  useEffect(() => { api('/staff/command/goals/results?days=7').then(setGr).catch(() => setGr(null)); }, [goals]);
  useEffect(() => { api('/staff/command/goals').then((r: any) => { setGoals(r.goals); setDraft(r.goals.map((g: any) => (g.cents ? String(g.cents / 100) : ''))); }).catch(() => setGoals([])); }, []);
  const cells = new Map<string, any>((hm?.cells || []).map((c: any) => [`${c.wd}-${c.h}`, c]));
  const used = (hm?.cells || []).filter((c: any) => c.cents > 0).map((c: any) => c.h);
  const from = used.length ? Math.min(...used) : 6; const to = used.length ? Math.max(...used) : 22;
  const hrs = Array.from({ length: to - from + 1 }, (_, i) => from + i);
  const order = [1, 2, 3, 4, 5, 6, 0];
  const save = () => act('goals', async () => {
    const list = draft.map((v, wd) => ({ wd, cents: Math.max(0, Math.round(Number(v || 0) * 100)) }));
    if (list.some((g) => !Number.isFinite(g.cents))) throw new Error('Goals must be numbers');
    const r: any = await api('/staff/command/goals', { method: 'PUT', body: { goals: list } });
    setGoals(r.goals);
  }, 'Goals saved');
  return (
    <>
      <section className="card">
        <div className="w-bar"><h2>When you sell <small>average per day, {hm ? `${hm.from} to ${hm.to}` : `last ${weeks} weeks`}</small></h2>
          <select value={weeks} onChange={(e) => setWeeks(Number(e.target.value))} aria-label="How many weeks">
            {[4, 8, 13, 26].map((n) => <option key={n} value={n}>Last {n} weeks</option>)}
          </select>
        </div>
        {msg && <p className="err" role="alert">{msg}</p>}
        {!hm && !msg && <p className="row-m">Loading…</p>}
        {hm && (!hm.cells.length ? <p className="empty">No sales in these weeks yet.</p> : (
          <>
            <div className="heat" style={{ gridTemplateColumns: `3.2em repeat(${hrs.length}, minmax(0, 1fr))` }} role="table" aria-label="Average sales by weekday and hour">
              <span />
              {hrs.map((h) => <small key={h} className="heat-h">{hourShort(h)}</small>)}
              {order.map((wd) => (
                <Fragment key={wd}>
                  <small className="heat-d">{WD_SHORT[wd]}</small>
                  {hrs.map((h) => {
                    const c = cells.get(`${wd}-${h}`); const v = c ? c.cents / Math.max(1, hm.max) : 0;
                    return <button type="button" key={h} className={`heat-c ${pick && pick.wd === wd && pick.h === h ? 'picked' : ''}`} style={{ ['--v' as any]: v.toFixed(3) }}
                      aria-label={`${WD_SHORT[wd]} ${hourLong(h)}: ${money(c?.cents || 0)}${c?.staff ? `, ${c.staff} on the clock` : ''}`}
                      title={`${WD_SHORT[wd]} ${hourLong(h)}: ${money(c?.cents || 0)}${c?.staff ? `, ${c.staff} on the clock, ${money(c.perPerson)} a person` : ''}`}
                      onClick={() => setPick(c ? { ...c } : { wd, h, cents: 0, staff: 0, perPerson: null })} />;
                  })}
                </Fragment>
              ))}
            </div>
            <p className="row-m hours-key">Darker means more sales. Tap a square for the numbers.</p>
            {pick && <p className="row-m"><strong>{['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'][pick.wd]}, {hourLong(pick.h)} to {hourLong((pick.h + 1) % 24)}:</strong> {money(pick.cents)} on average{pick.staff ? ` · ${pick.staff} on the clock · ${money(pick.perPerson)} a person` : ' · nobody on the clock'}.</p>}
          </>
        ))}
      </section>
      {gr && gr.days.some((x: any) => x.goalCents > 0) && (
        <section className="card"><h2>Last 7 days against the goal <small>{gr.goalDays ? `hit ${gr.hitDays} of ${gr.goalDays}` : ''}{gr.streak > 1 ? ` · ${gr.streak} days in a row` : ''}</small></h2>
          <div className="goal-days">{gr.days.map((x: any) => {
            const pc = x.goalCents ? Math.min(100, Math.round((x.salesCents * 100) / x.goalCents)) : 0;
            return (
              <div key={x.day} className={`goal-day ${x.goalCents ? (x.hit ? 'hit' : x.today ? 'now' : 'miss') : 'none'}`}>
                <span>{x.weekday.slice(0, 3)}{x.today ? ' (today)' : ''}</span>
                {x.note && <small className="goal-note">{x.note}</small>}
                <b>{money(x.salesCents)}</b>
                <small>{x.goalCents ? `goal ${money(x.goalCents)}` : 'no goal'}</small>
                {x.lastYearCents > 0 && <small>last year {money(x.lastYearCents)}</small>}
                {x.goalCents > 0 && <i style={{ ['--w' as any]: `${pc}%` }} aria-label={`${pc}% of the goal`} />}
              </div>
            );
          })}</div>
          {gr.lastPush && <p className="row-m" style={{ marginTop: 8 }}>Last morning push: {gr.lastPush.text}</p>}
        </section>
      )}
      <section className="card"><h2>Daily sales goal <small>shows as a line on Sales by the hour</small></h2>
        {!goals ? <p className="row-m">Loading…</p> : (
          <>
            <div className="goal-grid">{order.map((wd) => (
              <label key={wd}><span>{WD_SHORT[wd]}</span>
                {isOwner ? <input inputMode="decimal" value={draft[wd] ?? ''} placeholder="None" onChange={(e) => setDraft((x) => x.map((v, i) => (i === wd ? e.target.value.replace(/[^0-9.]/g, '') : v)))} />
                  : <b>{goals[wd]?.cents ? money(goals[wd].cents) : 'None'}</b>}
              </label>
            ))}</div>
            {isOwner && (
              <div className="suggest-bar">
                <span className="row-m">Suggest from</span>
                <select value={sf} onChange={(e) => setSf(e.target.value)} aria-label="Which weeks"><option value="recent">the last</option><option value="lastyear">last year, the same</option></select>
                <select value={sw} onChange={(e) => setSw(Number(e.target.value))} aria-label="Weeks to average">{[4, 8, 13, 26].map((n) => <option key={n} value={n}>{n} weeks</option>)}</select>
                <span className="row-m">plus</span>
                <select value={sp} onChange={(e) => setSp(Number(e.target.value))} aria-label="Percent to add">{[0, 3, 5, 10, 15, 20].map((n) => <option key={n} value={n}>{n}%</option>)}</select>
                <button className="ghost sm" disabled={busy === 'suggest'} onClick={async () => {
                  try { const r: any = await api(`/staff/command/goals/suggest?weeks=${sw}&pct=${sp}&from=${sf}`); setSug(r); setDraft(r.goals.map((g: any) => (g.cents ? String(g.cents / 100) : ''))); } catch (e: any) { setSug({ err: e?.message || 'Could not suggest goals' }); }
                }}>Suggest</button>
              </div>
            )}
            {sug?.err && <p className="err" role="alert">{sug.err}</p>}
            {sug && !sug.err && <p className="row-m">Filled in from each day's average {sug.from === 'lastyear' ? `over the same ${sug.weeks} weeks last year (${longDay(sug.firstDay)} to ${longDay(sug.lastDay)}, days with sales only)` : `over the last ${sug.weeks} weeks`} plus {sug.pct}%, rounded to whole dollars.{sug.from === 'lastyear' && sug.goals.every((g: any) => !g.days) ? ' There were no sales then, so nothing was filled in.' : ''} Check them, then save.</p>}
            {isOwner ? <div className="w-bar" style={{ marginTop: 10 }}><p className="row-m">Leave a day empty for no goal. The goal is spread over the hours the way a normal day sells.</p><button disabled={busy === 'goals'} onClick={save}>Save goals</button></div>
              : <p className="row-m">Only the owner can change the goals.</p>}
          </>
        )}
      </section>
      <SpecialDays isOwner={isOwner} busy={busy} act={act} onChange={() => setGoals((g) => (g ? [...g] : g))} />
    </>
  );
}
const shiftDay = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const longDay = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
function SpecialDays({ isOwner, busy, act, onChange }: any) {
  const [days, setDays] = useState<any[] | null>(null);
  const [day, setDay] = useState(''); const [amt, setAmt] = useState(''); const [note, setNote] = useState('');
  useEffect(() => { api('/staff/command/goals').then((r: any) => setDays(r.days || [])).catch(() => setDays([])); }, []);
  const add = () => act('gday', async () => {
    if (!day) throw new Error('Pick a date');
    const cents = Math.round(Number(amt || 0) * 100);
    if (!Number.isFinite(cents) || cents < 0) throw new Error('The goal must be a number');
    const r: any = await api('/staff/command/goals/day', { method: 'PUT', body: { day, cents, note: note.trim() || undefined } });
    setDays(r.days); setDay(''); setAmt(''); setNote(''); onChange();
  }, 'Goal saved for that day');
  const del = (d: string) => act(`gdel${d}`, async () => { const r: any = await api(`/staff/command/goals/day/${d}`, { method: 'DELETE' }); setDays(r.days); onChange(); }, 'Back to the weekday goal');
  return (
    <section className="card"><h2>Goals for special days <small>a holiday, a game day, a private event</small></h2>
      {!days ? <p className="row-m">Loading…</p> : !days.length ? <p className="empty">No special days set. The weekday goal applies every day.</p> : (
        <ul className="plain-list">{days.map((x: any) => (
          <li key={x.day} className="row"><div><b>{longDay(x.day)}</b>{x.note && <span className="row-m"> · {x.note}</span>}
            <div className="row-m">{x.cents ? `Goal ${money(x.cents)}` : 'No goal that day'}{x.usualCents ? ` (usual ${WD_SHORT[new Date(`${x.day}T12:00:00Z`).getUTCDay()]} goal ${money(x.usualCents)})` : ''}</div></div>
            {isOwner && <button className="ghost sm" disabled={busy === `gdel${x.day}`} onClick={() => del(x.day)}>Remove</button>}
          </li>
        ))}</ul>
      )}
      {isOwner && (
        <div className="suggest-bar">
          <input type="date" value={day} onChange={(e) => setDay(e.target.value)} aria-label="Date" />
          <input inputMode="decimal" placeholder="Goal ($, 0 for none)" value={amt} onChange={(e) => setAmt(e.target.value.replace(/[^0-9.]/g, ''))} aria-label="Goal in dollars" />
          <input placeholder="Note (optional)" maxLength={80} value={note} onChange={(e) => setNote(e.target.value)} aria-label="Note" />
          <button disabled={busy === 'gday'} onClick={add}>Set goal</button>
        </div>
      )}
    </section>
  );
}
function VsLastYear() {
  const [ago, setAgo] = useState(0); const [w, setW] = useState<any>(null); const [msg, setMsg] = useState('');
  useEffect(() => {
    let live = true; setW(null); setMsg('');
    api(`/staff/command/week-vs-last-year?ago=${ago}`).then((r) => { if (live) setW(r); }).catch((e: any) => { if (live) setMsg(e?.message || 'Could not load the week'); });
    return () => { live = false; };
  }, [ago]);
  const max = w ? Math.max(1, ...w.days.map((x: any) => Math.max(x.cents, x.lastYearCents))) : 1;
  const t = w?.totals;
  return (
    <section className="card">
      <div className="w-bar"><h2>This week against last year <small>same weekdays, 52 weeks back</small></h2>
        <select value={ago} onChange={(e) => setAgo(Number(e.target.value))} aria-label="Which week">
          {[0, 1, 2, 3, 4, 8, 12].map((n) => <option key={n} value={n}>{n === 0 ? 'This week' : n === 1 ? 'Last week' : `${n} weeks ago`}</option>)}
        </select>
      </div>
      {msg && <p className="err" role="alert">{msg}</p>}
      {!w && !msg && <p className="row-m">Loading…</p>}
      {w && (
        <>
          <p className="row-m">Week of {longDay(w.weekStart)}: <b>{money(t.cents)}</b> from {t.checks} checks{ago === 0 ? ' so far' : ''}, against {money(t.lastYearCents)} last year{t.changePct !== null ? <> (<b className={t.changePct >= 0 ? 'ok-t' : 'warn-t'}>{t.changePct >= 0 ? '▲' : '▼'} {Math.abs(t.changePct)}%</b>)</> : ' (no sales a year ago to compare)'}.</p>
          <div className="yoy">{w.days.map((x: any) => (
            <div key={x.day} className={`yoy-d ${x.today ? 'now' : ''} ${x.future ? 'future' : ''}`}>
              <span>{x.weekday.slice(0, 3)}</span>
              <i className="yoy-this" style={{ ['--w' as any]: `${(x.cents * 100) / max}%` }} aria-label={`This year ${money(x.cents)}`} />
              <i className="yoy-last" style={{ ['--w' as any]: `${(x.lastYearCents * 100) / max}%` }} aria-label={`Last year ${money(x.lastYearCents)}`} />
              <small>{x.future ? 'to come' : money(x.cents)} · {money(x.lastYearCents)}</small>
            </div>
          ))}</div>
          <p className="row-m hours-key"><i className="key-this" /> this year <i className="key-last" /> last year</p>
        </>
      )}
    </section>
  );
}
function useLoad(path: string, what: string) {
  const [d, setD] = useState<any>(null); const [msg, setMsg] = useState('');
  useEffect(() => {
    let live = true; setD(null); setMsg('');
    api(path).then((r) => { if (live) setD(r); }).catch((e: any) => { if (live) setMsg(e?.message || `Could not load ${what}`); });
    return () => { live = false; };
  }, [path]);
  return { d, msg };
}
function Catering() {
  const { d, msg } = useLoad('/staff/catering-holds', 'catering');
  const { d: fb } = useLoad('/staff/catering-holds/feedback', 'catering ratings');
  const rated = fb ? fb.items.filter((x: any) => x.status === 'rated') : [];
  const soon = d ? d.holds.filter((x: any) => x.eventDate >= d.today && x.eventDate <= shiftDay(d.today, 30)) : [];
  const owed = d ? [...d.holds, ...d.done].filter((x: any) => x.eventDate < d.today && x.owedCents > 0) : [];
  const total = (xs: any[], k: string) => xs.reduce((a, x) => a + (x[k] || 0), 0);
  const prep = d ? d.holds.filter((x: any) => x.prepOn >= d.today && x.prepOn <= shiftDay(d.today, 3)) : [];
  // payments with no staff member on them came in through the online pay link
  const online = d ? [...d.holds, ...d.done].flatMap((x: any) => (x.payments || []).filter((pm: any) => (pm.online ?? !pm.by) && pm.paidOn >= shiftDay(d.today, -30)).map((pm: any) => ({ ...pm, name: x.name, id: x.id }))) : [];
  return (
    <div className="cols">
      <section className="card"><h2>Catering, next 30 days <small>{soon.length ? `${soon.length} event${soon.length === 1 ? '' : 's'}` : ''}</small></h2>
        {msg && <p className="err" role="alert">{msg}</p>}
        {!d && !msg && <p className="row-m">Loading…</p>}
        {d && (!soon.length ? <p className="empty">No catering events in the next 30 days.</p> : (
          <>
            <div className="strip">
              <div className="kpi"><span>Quoted</span><b>{money(total(soon, 'priceCents'))}</b></div>
              {total(soon, 'serviceCents') > 0 && <div className="kpi"><span>Service charges</span><b>{money(total(soon, 'serviceCents'))}</b></div>}
              <div className="kpi"><span>Paid</span><b>{money(total(soon, 'paidCents'))}</b></div>
              {total(soon, 'refundedCents') > 0 && <div className="kpi"><span>Refunded</span><b>{money(total(soon, 'refundedCents'))}</b></div>}
              <div className="kpi"><span>Still owed</span><b>{money(total(soon, 'owedCents'))}</b></div>
            </div>
            <ul className="plain-list">{soon.map((x: any) => (
              <li key={x.id} className="row"><div><b>{x.name || 'Catering event'}</b> <span className="row-m">· {longDay(x.eventDate)}</span>
                <div className="row-m">{x.priceCents === null ? 'No price set' : `${money(x.priceCents)} quoted${x.serviceCents ? ` + ${x.servicePct}% service ${money(x.serviceCents)}` : ''} · ${x.paidCents ? `${money(x.paidCents)} paid` : 'nothing paid'} · ${money(x.owedCents)} owed`}</div>
                {x.tipCents > 0 && <div className="row-m">Suggested gratuity {x.tipPct}%: {money(x.tipCents)} (not owed)</div>}</div>
                {x.noDeposit && <b className="warn-t">No deposit yet</b>}
              </li>
            ))}</ul>
          </>
        ))}
      </section>
      {d && (prep.length > 0 || online.length > 0) && (
        <section className="card"><h2>Prep and online payments <small>next 3 days · last 30 days</small></h2>
          {prep.length > 0 && <ul className="plain-list">{prep.map((x: any) => (
            <li key={x.id} className="row"><div><b>Prep {x.prepOn === d.today ? 'today' : longDay(x.prepOn)}</b> <span className="row-m">· {x.name || 'Catering event'} on {longDay(x.eventDate)} · {x.lines.length} ingredient{x.lines.length === 1 ? '' : 's'}</span></div></li>
          ))}</ul>}
          {online.length > 0 && <p className="row-m">Paid online: <b>{money(total(online, 'amountCents'))}</b> from {online.length} payment{online.length === 1 ? '' : 's'} ({online.map((x: any) => `${x.name} ${money(x.amountCents)}`).join(', ')}).</p>}
        </section>
      )}
      {fb && (fb.ratedCount > 0 || fb.items.length > 0) && (
        <section className="card"><h2>How clients rated their events <small>{fb.average !== null ? `${fb.average} of 5 from ${fb.ratedCount} rating${fb.ratedCount === 1 ? '' : 's'}` : 'no ratings yet'}</small></h2>
          {rated.length > 0 ? <ul className="plain-list">{rated.slice(0, 8).map((x: any) => (
            <li key={x.holdId} className="row"><div><b>{x.name || 'Catering event'}</b> <span className="row-m">· {longDay(x.eventDate)}{x.clientName ? ` · ${x.clientName}` : ''}</span>
              {x.comment && <div className="row-m">“{x.comment}”</div>}</div>
              <b className={x.low ? 'warn-t' : 'ok-t'}>{'★'.repeat(x.rating)}{'☆'.repeat(5 - x.rating)}</b></li>
          ))}</ul> : <p className="row-m">{fb.items.length} rating link{fb.items.length === 1 ? '' : 's'} sent or waiting; no answers yet.</p>}
          {fb.days === 0 && <p className="row-m">Rating links are off (Scale for catering page).</p>}
        </section>
      )}
      {owed.length > 0 && (
        <section className="card"><h2>Past events still owing <small>{money(total(owed, 'owedCents'))} to collect</small></h2>
          <ul className="plain-list">{owed.map((x: any) => <li key={x.id} className="row"><div><b>{x.name || 'Catering event'}</b> <span className="row-m">· {longDay(x.eventDate)}</span></div><b className="warn-t">{money(x.owedCents)}</b></li>)}</ul>
        </section>
      )}
      <p className="row-m">Prices and payments are recorded on the Scale for catering page in the staff app.</p>
    </div>
  );
}
function CostChanges() {
  const { d, msg } = useLoad('/staff/price-watch?days=30', 'cost changes');
  const ups = d ? d.changes.filter((x: any) => x.newCents > x.oldCents) : [];
  const fmt = (c: number) => `$${(c / 100).toFixed(2)}`;
  return (
    <section className="card"><h2>Ingredient costs that went up <small>last 30 days</small></h2>
      {msg && <p className="err" role="alert">{msg}</p>}
      {!d && !msg && <p className="row-m">Loading…</p>}
      {d && (!ups.length ? <p className="empty">No ingredient costs went up in the last 30 days.</p> : (
        <ul className="plain-list">{ups.map((x: any) => (
          <li key={x.id} className="row"><div><b>{x.name}</b> <span className="warn-t">▲ {x.pct}%</span> <span className="row-m">· {fmt(x.oldCents)} → {fmt(x.newCents)}{x.unit ? ` per ${x.unit}` : ''}{x.supplier ? ` · ${x.supplier}` : ''}</span>
            <div className="row-m">{x.dishes.length ? x.dishes.map((m: any) => `${m.name}: plate cost ${fmt(m.costNow)}, margin ${m.marginPctBefore}% → ${m.marginPctNow}%`).join(' · ') : 'No dishes use it.'}</div></div>
          </li>
        ))}</ul>
      ))}
      <p className="row-m">You're alerted when a cost goes up by {d ? d.thresholdPct : 5}% or more. Full history: Price watch in Purchasing.</p>
    </section>
  );
}
function PromoCodes() {
  const [days, setDays] = useState(30);
  const { d, msg } = useLoad(`/staff/promos/results?days=${days}`, 'promo results');
  const best = d && d.codes.length ? [...d.codes].sort((a: any, b: any) => b.newGuests - a.newGuests || b.salesCents - a.salesCents)[0] : null;
  return (
    <section className="card">
      <div className="w-bar"><h2>Promo codes <small>what each code brought in</small></h2>
        <select value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="Period">{[7, 30, 90, 365].map((n) => <option key={n} value={n}>Last {n} days</option>)}</select>
      </div>
      {msg && <p className="err" role="alert">{msg}</p>}
      {!d && !msg && <p className="row-m">Loading…</p>}
      {d && (!d.codes.length ? <p className="empty">No orders used a promo code in this period.</p> : (
        <>
          <div className="strip">
            <div className="kpi"><span>Orders</span><b>{d.totals.orders}</b></div>
            <div className="kpi"><span>Sales</span><b>{money(d.totals.salesCents)}</b></div>
            <div className="kpi"><span>Discounts given</span><b>{money(d.totals.discountCents)}</b></div>
            <div className="kpi"><span>New guests</span><b>{d.totals.newGuests}</b></div>
          </div>
          {best && best.newGuests > 0 && <p className="row-m">Best for new guests: <b>{best.code}</b>, {best.newGuests} new guest{best.newGuests === 1 ? '' : 's'}, {best.repeatGuests} came back within {d.repeatDays} days.</p>}
          <ul className="plain-list">{d.codes.map((c: any) => (
            <li key={c.code} className="row"><div><b>{c.code}</b>{!c.active && <span className="row-m"> · off</span>}
              <div className="row-m">{c.orders} order{c.orders === 1 ? '' : 's'} · {money(c.salesCents)} sales · {money(c.discountCents)} off · average {money(c.avgCheckCents)} · {c.newGuests} new, {c.repeatGuests} back</div></div>
            </li>
          ))}</ul>
        </>
      ))}
    </section>
  );
}
function Overtime() {
  const { d, msg } = useLoad('/staff/overtime-heads-up', 'overtime');
  return (
    <section className="card"><h2>Overtime coming up <small>{d ? `overtime starts at ${d.overtimeAt} hours a week` : ''}</small></h2>
      {msg && <p className="err" role="alert">{msg}</p>}
      {!d && !msg && <p className="row-m">Loading…</p>}
      {d && (!d.people.length ? <p className="empty">Nobody on the clock is close to overtime.</p> : (
        <ul className="plain-list">{d.people.map((p: any) => (
          <li key={p.userId} className="row"><div><b>{p.name}</b> <span className="row-m">· {p.weekHours} hours this week</span>
            <div className="row-m">{p.text}</div></div>
            {p.covered ? <b className="ok-t">Approved ahead</b> : p.already ? <b className="warn-t">In overtime</b> : <b className="warn-t">At {p.crossLabel}</b>}
          </li>
        ))}</ul>
      ))}
      {d && !d.alertsOn && <p className="row-m">Overtime alerts are switched off in the staff app's settings, so nobody gets a push about this.</p>}
    </section>
  );
}
function MenuMix() {
  const [period, setPeriod] = useState('month');
  const { d, msg } = useLoad(`/staff/menu-mix?period=${period}`, 'the menu mix');
  const list = (xs: any[]) => <ul className="plain-list">{xs.map((x: any) => <li key={x.name} className="row"><span>{x.text}</span></li>)}</ul>;
  return (
    <section className="card">
      <div className="w-bar"><h2>What people order more and less of <small>{d ? `${d.current.label} against ${d.previous.label.toLowerCase()}` : ''}</small></h2>
        <select value={period} onChange={(e) => setPeriod(e.target.value)} aria-label="Compare"><option value="month">This month vs last month</option><option value="4w">Last 4 weeks vs the 4 before</option></select>
      </div>
      {msg && <p className="err" role="alert">{msg}</p>}
      {!d && !msg && <p className="row-m">Loading…</p>}
      {d && (!d.totals.cents && !d.totals.prevCents ? <p className="empty">No sales in either period yet.</p> : (
        <div className="cols">
          <div><h3>Growing</h3>{d.gainers.length ? list(d.gainers) : <p className="empty">Nothing grew its share.</p>}</div>
          <div><h3>Slipping</h3>{d.losers.length ? list(d.losers) : <p className="empty">Nothing lost share.</p>}</div>
        </div>
      ))}
      {d && d.newDishes.length > 0 && <p className="row-m">New: {d.newDishes.map((x: any) => x.name).join(', ')}.</p>}
      {d && d.notSold.length > 0 && <p className="row-m">Did not sell this period: {d.notSold.slice(0, 8).map((x: any) => x.name).join(', ')}{d.notSold.length > 8 ? ` and ${d.notSold.length - 8} more` : ''}.</p>}
      <p className="row-m">Full table by dish and category: Menu engineering in the staff app.</p>
    </section>
  );
}
function VoidsWatch() {
  const { d, msg } = useLoad('/staff/watch-reports/weeks?weeks=4', 'voids and refunds');
  const flagged = d ? d.period.people.filter((p: any) => p.flags > 0) : [];
  const words: Record<string, string> = { void: 'voids', refund: 'refunds', comp: 'comps' };
  const line = (p: any) => ['void', 'refund', 'comp'].filter((k) => p[k]?.count).map((k) => `${p[k].count} ${words[k]} (${money(p[k].cents)}, ${p[k].pct}% of their sales)${p[k].flag ? ' ⚑' : ''}`).join(' · ');
  return (
    <section className="card"><h2>Voids, refunds and comps <small>last 4 weeks</small></h2>
      {msg && <p className="err" role="alert">{msg}</p>}
      {!d && !msg && <p className="row-m">Loading…</p>}
      {d && (!d.period.people.length ? <p className="empty">No voids, refunds or comps in the last 4 weeks.</p> : (
        <>
          <p className="row-m">{flagged.length ? `${flagged.length} ${flagged.length === 1 ? 'person stands' : 'people stand'} out: more than twice the team's rate, at least ${d.minEvents} times.` : 'Nobody stands out against the team.'}</p>
          <ul className="plain-list">{(flagged.length ? flagged : d.period.people.slice(0, 5)).map((p: any) => (
            <li key={p.userId} className="row"><div><b>{p.name}</b>{p.flaggedWeeks > 0 && <span className="warn-t"> · stood out {p.flaggedWeeks} of {d.weeks} weeks</span>}
              <div className="row-m">{line(p) || 'None'}</div></div>
            </li>
          ))}</ul>
        </>
      ))}
      <p className="row-m">Week by week with reasons: Staff and guest watch in the staff app.</p>
    </section>
  );
}
function LocLabor() {
  const { d, msg } = useLoad('/staff/locations/labor', 'labor by location');
  const cell = (p: any) => (p.pct === null ? <span className="row-m">–</span> : <b className={p.over ? 'warn-t' : 'ok-t'}>{p.pct}%</b>);
  return (
    <section className="card"><h2>Labor by location <small>against each location's own target</small></h2>
      {msg && <p className="err" role="alert">{msg}</p>}
      {!d && !msg && <p className="row-m">Loading…</p>}
      {d && (
        <>
          <p className="row-m">{d.summary}</p>
          <div className="tbl-wrap"><table className="tbl">
            <thead><tr><th>Location</th><th>Target</th><th>Today</th><th>This week</th><th>Last week</th><th>Rest of week</th><th>Suggested target</th></tr></thead>
            <tbody>{d.locations.map((l: any) => (
              <tr key={l.slug}><td>{l.name}</td><td>{l.targetPct}%</td><td>{cell(l.today)}</td><td>{cell(l.week)}</td><td>{cell(l.lastWeek)}</td><td>{l.rest && l.rest.pct !== null ? `${l.rest.pct}%` : '–'}</td>
                <td>{l.suggest && l.suggest.suggestedPct !== null && l.suggest.suggestedPct !== undefined ? <>{l.suggest.suggestedPct}%{l.suggest.stretchPct !== null && l.suggest.stretchPct !== undefined ? <span className="row-m"> (stretch {l.suggest.stretchPct}%)</span> : null}</> : <span className="row-m">–</span>}</td></tr>
            ))}</tbody>
          </table></div>
          <ul className="plain-list">{d.locations.map((l: any) => <li key={l.slug} className="row-m">{l.line}{l.forecast ? ` ${l.forecast}` : ''}{l.suggest && l.suggest.text ? <><br />{d.locations.length > 1 ? `${l.name}: ` : ''}{l.suggest.text}</> : null}</li>)}</ul>
          <p className="row-m">Suggested targets come from each location's last 12 pay weeks. Change a target in that location's Settings.</p>
        </>
      )}
    </section>
  );
}
function Reprice({ isOwner }: any) {
  const { d, msg } = useLoad('/staff/price-watch?days=30', 'prices to keep the margin');
  const [done, setDone] = useState<Record<number, string>>({});
  const [busyId, setBusyId] = useState(0);
  const fmt = (c: number) => `$${(c / 100).toFixed(2)}`;
  const seen = new Set<number>();
  const dishes: any[] = [];
  if (d) for (const x of d.changes) if (x.newCents > x.oldCents) for (const m of x.dishes) if (m.suggestCents !== null && !seen.has(m.id)) { seen.add(m.id); dishes.push({ ...m, why: x.name }); }
  const tomorrow = shiftDay(new Date().toISOString().slice(0, 10), 1);
  const schedule = async (m: any) => {
    setBusyId(m.id);
    try {
      await api('/staff/price-schedule', { method: 'POST', body: { itemId: m.id, newCents: m.suggestCents, date: tomorrow, time: '06:00' } });
      setDone((s) => ({ ...s, [m.id]: `Scheduled: ${fmt(m.suggestCents)} from tomorrow 6 am` }));
    } catch (e: any) { setDone((s) => ({ ...s, [m.id]: e?.message || 'Could not schedule it' })); }
    setBusyId(0);
  };
  return (
    <section className="card"><h2>Prices to keep your margin <small>dishes whose cost went up in the last 30 days</small></h2>
      {msg && <p className="err" role="alert">{msg}</p>}
      {!d && !msg && <p className="row-m">Loading…</p>}
      {d && (!dishes.length ? <p className="empty">No dish needs a new price: no costs went up, or the prices already cover it.</p> : (
        <ul className="plain-list">{dishes.map((m: any) => (
          <li key={m.id} className="row"><div><b>{m.name}</b> <span className="row-m">· {m.why} went up · margin {m.marginPctBefore}% → {m.marginPctNow}%</span>
            <div className="row-m">Now {fmt(m.priceCents)}. To keep a {m.marginPctBefore}% margin: <b>{fmt(m.suggestCents)}</b>, up {fmt(m.suggestUpCents)}.{done[m.id] ? ` ${done[m.id]}.` : ''}</div></div>
            {isOwner && !done[m.id] && <button className="ghost sm" disabled={busyId === m.id} onClick={() => schedule(m)}>Schedule for tomorrow</button>}
          </li>
        ))}</ul>
      ))}
      <p className="row-m">{isOwner ? 'Scheduling sets the new price from 6 am tomorrow; you can cancel it under Price changes.' : 'Only the owner can schedule a price change.'} Prices are rounded up to the next 25 cents.</p>
    </section>
  );
}
function Waste() {
  const [days, setDays] = useState(7);
  const { d, msg } = useLoad(`/staff/waste?days=${days}`, 'waste');
  const { d: w } = useLoad('/staff/waste/watch', 'the waste alert');
  const { d: pp } = useLoad(`/staff/waste/people?days=${days}`, 'waste by person');
  return (
    <section className="card">
      <div className="w-bar"><h2>Waste <small>{d && d.pctOfSales !== null ? `${d.pctOfSales}% of sales` : 'what was thrown away'}</small></h2>
        <select value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="Period">{[7, 30, 90].map((n) => <option key={n} value={n}>Last {n} days</option>)}</select>
      </div>
      {msg && <p className="err" role="alert">{msg}</p>}
      {!d && !msg && <p className="row-m">Loading…</p>}
      {d && (!d.totalCents ? <p className="empty">Nothing was logged as waste in this period.</p> : (
        <>
          <p className="row-m"><b>{money(d.totalCents)}</b> thrown away{d.pctOfSales !== null ? `, ${d.pctOfSales}% of sales` : ''}.</p>
          <div className="cols">
            <div><h3>Why</h3><ul className="plain-list">{d.byReason.map((r: any) => <li key={r.key} className="row"><span>{r.key}</span><span className="row-m">{money(r.cents)} · {r.n} time{r.n === 1 ? '' : 's'}</span></li>)}</ul></div>
            <div><h3>Most wasted</h3><ul className="plain-list">{d.top.map((r: any) => <li key={r.key} className="row"><span>{r.key}</span><span className="row-m">{money(r.cents)}</span></li>)}</ul></div>
          </div>
        </>
      ))}
      {pp && pp.people && pp.people.length > 0 && (
        <>
          <h3>By person</h3>
          <div className="tbl-wrap"><table className="tbl">
            <thead><tr><th>Person</th><th>Waste</th><th>Entries</th><th>Share</th><th>Per hour worked</th><th>Most on</th><th></th></tr></thead>
            <tbody>{pp.people.map((x: any) => (
              <tr key={x.userId}><td>{x.name}</td><td>{money(x.totalCents)}</td><td>{x.count}</td><td>{x.sharePct}%</td>
                <td>{x.centsPerHour === null || x.centsPerHour === undefined ? '–' : money(x.centsPerHour)}</td>
                <td>{x.shifts && x.shifts.length ? x.shifts[0].label : '–'}</td>
                <td>{x.flag ? <b className="warn-t" title={x.flagText || ''}>Check in</b> : null}</td></tr>
            ))}</tbody>
          </table></div>
          {pp.team && pp.team.centsPerHour !== null && pp.team.centsPerHour !== undefined && <p className="row-m">Team: {money(pp.team.centsPerHour)} of waste per hour worked.</p>}
          <p className="row-m">{pp.note}</p>
        </>
      )}
      {w && (w.on
        ? <p className="row-m">Alert line: <b>{w.alertPct}% of sales</b>. Last 7 days: {w.pct === null ? 'no sales yet' : <b className={w.over ? 'warn-t' : 'ok-t'}>{w.pct}%</b>}{w.over ? (w.alertedThisWeek ? ' · alert sent this week' : ' · over the line') : ''}.</p>
        : <p className="row-m">The waste alert is off. The owner can set a line on the Waste log page.</p>)}
      <p className="row-m">Staff log waste in the staff app (Waste log).</p>
    </section>
  );
}
function PriceCreep() {
  const [days, setDays] = useState(90);
  const { d, msg } = useLoad(`/staff/suppliers/price-creep?days=${days}`, 'supplier prices');
  const pct = (v: any) => (v === null || v === undefined ? '–' : `${v > 0 ? '+' : ''}${v}%`);
  return (
    <section className="card">
      <div className="w-bar"><h2>Suppliers raising prices <small>{d ? (d.thresholdPct > 0 ? `flagged above ${d.thresholdPct}%` : 'flagging is off') : ''}</small></h2>
        <select value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="Period">{[30, 90, 180].map((n) => <option key={n} value={n}>Last {n} days</option>)}</select>
      </div>
      {msg && <p className="err" role="alert">{msg}</p>}
      {!d && !msg && <p className="row-m">Loading…</p>}
      {d && (!d.suppliers.length ? <p className="empty">No received supplier orders to compare in this period.</p> : (
        <>
          {d.flagged.length > 0 && <ul className="plain-list">{d.flagged.map((t: string, i: number) => <li key={i} className="warn-t">{t}</li>)}</ul>}
          <div className="tbl-wrap"><table className="tbl">
            <thead><tr><th>Supplier</th><th>Items up</th><th>Average change</th><th>Extra a month</th></tr></thead>
            <tbody>{d.suppliers.map((x: any) => (
              <tr key={x.supplierId}><td>{x.name}</td><td>{x.upCount} of {x.compared}</td>
                <td>{x.flagged ? <b className="warn-t">{pct(x.avgPct)}</b> : pct(x.avgPct)}</td>
                <td>{x.extraCentsPerMonth > 0 ? money(x.extraCentsPerMonth) : '–'}</td></tr>
            ))}</tbody>
          </table></div>
        </>
      ))}
      <p className="row-m">Compares what you paid on received supplier orders at the start and end of the period. Details are on Purchasing → Price watch in the staff app.</p>
    </section>
  );
}
function SalesTaxFiling() {
  const [n, setN] = useState(0); const [busy, setBusy] = useState(false); const [note, setNote] = useState('');
  const { d, msg } = useLoad(`/staff/reports/sales-tax/periods?r=${n}`, 'sales tax filing');
  const filed = async (x: any) => {
    if (!window.confirm(`Mark sales tax for ${x.label} (${money(x.taxCents)}) as filed?`)) return;
    setBusy(true); setNote('');
    try { await api('/staff/reports/sales-tax/filed', { method: 'POST', body: { period: x.period } }); setNote(`Marked ${x.label} as filed.`); setN(n + 1); }
    catch (e: any) { setNote(e?.message || 'Could not save that.'); }
    finally { setBusy(false); }
  };
  const label: Record<string, string> = { open: 'In progress', ready: 'Ready to file', due: 'Due soon', late: 'Late', filed: 'Filed' };
  return (
    <section className="card"><h2>Sales tax filing <small>{d && d.filing !== 'off' ? `${d.filing}, due day ${d.dueDay} of the month after` : ''}</small></h2>
      {msg && <p className="err" role="alert">{msg}</p>}
      {note && <p className="row-m" role="status">{note}</p>}
      {!d && !msg && <p className="row-m">Loading…</p>}
      {d && <p className={d.next && (d.next.status === 'due' || d.next.status === 'late') ? 'warn-t' : 'row-m'}>{d.text}</p>}
      {d && d.periods.length > 0 && <div className="tbl-wrap"><table className="tbl">
        <thead><tr><th>Period</th><th>Tax collected</th><th>Due</th><th>Status</th><th></th></tr></thead>
        <tbody>{d.periods.map((x: any) => (
          <tr key={x.period}><td>{x.label}</td><td>{money(x.taxCents)}</td><td>{x.dueLabel}</td>
            <td className={x.status === 'late' || x.status === 'due' ? 'warn-t' : ''}>{label[x.status] || x.status}{x.filedBy ? ` by ${x.filedBy}` : ''}</td>
            <td>{x.ended && !x.filed && <button className="btn sm" disabled={busy} onClick={() => filed(x)}>Mark as filed</button>}</td></tr>
        ))}</tbody>
      </table></div>}
      <p className="row-m">Choose how often you file in the staff app: Sales tax page, Filing. Reminders go to owners 5 days before and on the due date. Only the owner can mark a period as filed.</p>
    </section>
  );
}
function SuppliersCard() {
  const { d, msg } = useLoad('/staff/suppliers/scorecard?days=90', 'supplier scorecard');
  const { d: qs } = useLoad('/staff/suppliers/price-questions', 'price questions');
  const { d: cs } = useLoad('/staff/supplier-contracts', 'supplier contracts');
  const open = qs ? qs.questions.filter((q: any) => !q.answered) : [];
  const over = cs ? cs.contracts.flatMap((c: any) => c.overcharges.map((o: any) => ({ ...o, supplier: c.supplier }))) : [];
  const overCents = over.reduce((a: number, o: any) => a + o.overCents, 0);
  return (
    <section className="card"><h2>Suppliers <small>last 90 days</small></h2>
      {msg && <p className="err" role="alert">{msg}</p>}
      {!d && !msg && <p className="row-m">Loading…</p>}
      {d && (d.suppliers.length === 0
        ? <p className="empty">No received supplier orders in the last 90 days.</p>
        : <div className="tbl-wrap"><table className="tbl">
          <thead><tr><th>Supplier</th><th>Score</th><th>Orders</th><th>Why</th></tr></thead>
          <tbody>{d.suppliers.map((x: any) => (
            <tr key={x.supplierId}><td>{x.name}</td><td className={x.score < 60 ? 'warn-t' : ''}>{x.score}</td><td>{x.orders}</td><td className="row-m">{x.reasons.join(', ')}</td></tr>
          ))}</tbody>
        </table></div>)}
      {d && !d.lateCounted && <p className="row-m">{d.note}</p>}
      <h3>Charged more than agreed</h3>
      {cs && (over.length === 0
        ? <p className="empty">No deliveries over the agreed price.</p>
        : <><p className="warn-t">{over.length} line{over.length === 1 ? '' : 's'}, {money(overCents)} over in all.</p>
          <ul className="list">{over.slice(0, 5).map((o: any, i: number) => (
            <li key={i}>{o.supplier}: {o.ingredient} on order #{o.poId} ({o.day}), paid {money(o.paidCents)} vs {money(o.agreedCents)} agreed, {money(o.overCents)} over</li>
          ))}</ul></>)}
      <h3>Price questions waiting</h3>
      {qs && (open.length === 0
        ? <p className="empty">No price questions waiting for an answer.</p>
        : <ul className="list">{open.slice(0, 5).map((q: any) => <li key={q.id}>{q.supplier}: asked {q.askedOn}</li>)}</ul>)}
      <p className="row-m">Record supplier answers and contracts in the staff app: Purchasing.</p>
    </section>
  );
}
function EmailsCard() {
  const [n, setN] = useState(0); const [busy, setBusy] = useState(0); const [note, setNote] = useState('');
  const { d, msg } = useLoad(`/staff/emails?status=failed&days=7&r=${n}`, 'sent emails');
  const [pack, setPack] = useState<any>(undefined);
  useEffect(() => { api('/staff/accountant-pack').then(setPack).catch(() => setPack(null)); }, []);
  const retry = async (x: any) => {
    setBusy(x.id); setNote('');
    try { const r: any = await api(`/staff/emails/${x.id}/retry`, { method: 'POST' }); setNote(r?.text || 'Done.'); setN(n + 1); }
    catch (e: any) { setNote(e?.message || 'Could not retry that.'); }
    finally { setBusy(0); }
  };
  const list = d ? d.emails.filter((x: any) => x.canRetry) : [];
  return (
    <section className="card"><h2>Emails <small>{d ? `${d.failed24h} failed in 24 hours` : ''}</small></h2>
      {msg && <p className="err" role="alert">{msg}</p>}
      {note && <p className="row-m" role="status">{note}</p>}
      {!d && !msg && <p className="row-m">Loading…</p>}
      {d && !d.emailEnabled && <p className="warn-t">Email is not set up, so nothing can be sent.</p>}
      {d && (list.length === 0
        ? <p className="empty">No failed emails waiting in the last 7 days.</p>
        : <div className="tbl-wrap"><table className="tbl">
          <thead><tr><th>When</th><th>To</th><th>What</th><th></th></tr></thead>
          <tbody>{list.slice(0, 10).map((x: any) => (
            <tr key={x.id}><td>{new Date(x.at).toLocaleString()}</td><td>{x.to}</td><td className="row-m">{x.subject}</td>
              <td><button className="btn sm" disabled={!!busy} onClick={() => retry(x)}>Retry</button></td></tr>
          ))}</tbody>
        </table></div>)}
      <h3>Accountant summary</h3>
      {pack === undefined && <p className="row-m">Loading…</p>}
      {pack === null && <p className="row-m">Only the owner can see the accountant summary.</p>}
      {pack && (!pack.on
        ? <p className="row-m">Off. Turn it on in the staff app: Sales tax page.</p>
        : pack.sent && pack.sent.status === 'sent'
          ? <p className="row-m">{pack.label || pack.month}: sent to {pack.sent.to} on {new Date(pack.sent.at).toLocaleDateString()}.</p>
          : <p className="warn-t">{pack.label || pack.month}: not sent yet{pack.sent?.error ? ` (last try failed: ${pack.sent.error})` : ''}.</p>)}
      <p className="row-m">Every email BuzzHub sends is on the Sent emails page in the staff app.</p>
    </section>
  );
}
function EquipmentCard() {
  const yr = new Date().getFullYear();
  const [year, setYear] = useState(yr);
  const { d: down } = useLoad('/staff/equipment-down', 'machines down');
  const { d: cl, msg } = useLoad('/staff/equipment/claims?status=active', 'warranty claims');
  const { d: plan, msg: pmsg } = useLoad(`/staff/equipment/replace-plan?year=${year}`, 'replacement plan');
  const ago = (m: number) => (m < 60 ? `${m} min` : m < 1440 ? `${Math.floor(m / 60)} h` : `${Math.floor(m / 1440)} d`);
  return (
    <section className="card"><h2>Equipment</h2>
      <h3>Down now</h3>
      {!down && <p className="row-m">Loading…</p>}
      {down && (down.length === 0
        ? <p className="empty">Nothing is marked down.</p>
        : <ul className="list">{down.map((x: any) => <li key={x.id} className="warn-t">{x.name}: down {ago(x.minutes)}{x.items && x.items.length ? `, ${x.items.length} menu item${x.items.length === 1 ? '' : 's'} off` : ''}</li>)}</ul>)}
      <h3>Warranty claims {cl ? <small>{cl.openCount} open{cl.staleCount ? `, ${cl.staleCount} with no answer for 14 days` : ''}</small> : null}</h3>
      {msg && <p className="err" role="alert">{msg}</p>}
      {cl && (cl.claims.length === 0
        ? <p className="empty">No open warranty claims.</p>
        : <div className="tbl-wrap"><table className="tbl">
          <thead><tr><th>Machine</th><th>Issue</th><th>Opened</th><th>Status</th><th>Reminders</th></tr></thead>
          <tbody>{cl.claims.map((c: any) => (
            <tr key={c.id}><td>{c.equipment || '—'}</td><td className="row-m">{c.issue}{c.claimNumber ? ` (claim ${c.claimNumber})` : ''}</td><td>{c.openedOn}</td>
              <td className={c.stale ? 'warn-t' : ''}>{c.status === 'waiting' ? 'Waiting' : 'Open'}{c.stale ? `, quiet ${c.quietDays} days` : ''}</td>
              <td className="row-m">{c.reminderText || (c.nextReminderOn ? `First reminder ${c.nextReminderOn}` : c.vendorEmail ? 'Off' : 'No vendor email')}</td></tr>
          ))}</tbody>
        </table></div>)}
      <h3>Replacement plan <select aria-label="Year" value={year} onChange={(e) => setYear(Number(e.target.value))}>{[0, 1, 2, 3].map((k) => <option key={k} value={yr + k}>{yr + k}</option>)}</select></h3>
      {pmsg && <p className="err" role="alert">{pmsg}</p>}
      {plan && (plan.items.length === 0
        ? <p className="empty">Nothing is due for replacement in {year}.</p>
        : <><p className={plan.count ? 'warn-t' : 'row-m'}>{plan.text}</p>
          <div className="tbl-wrap"><table className="tbl">
            <thead><tr><th>Machine</th><th>When</th><th>Cost new</th><th>Why</th></tr></thead>
            <tbody>{plan.items.map((x: any) => (
              <tr key={x.id}><td>{x.name}</td><td>{x.monthName}</td><td>{x.needsPrice ? 'Set the price' : money(x.purchaseCents)}</td><td className="row-m">{x.why}</td></tr>
            ))}</tbody>
          </table></div></>)}
      <p className="row-m">Machines, claims and prices are on the Equipment page in the staff app.</p>
    </section>
  );
}
function InvoicesCard() {
  const { d, msg } = useLoad('/staff/invoices', 'invoices');
  const ag = useLoad('/staff/invoices/aging', 'invoice aging');
  const today = new Date().toLocaleDateString('en-CA');
  const open = d ? d.invoices.filter((i: any) => ['sent', 'accepted', 'deposit_paid'].includes(i.status) && i.dueCents > 0) : [];
  const late = open.filter((i: any) => i.due_date && i.due_date < today);
  const owed = open.reduce((a: number, i: any) => a + i.dueCents, 0);
  const lateOwed = late.reduce((a: number, i: any) => a + i.dueCents, 0);
  const credited = d ? d.invoices.reduce((a: number, i: any) => a + (i.creditedCents || 0), 0) : 0;
  const steps = (i: any) => { try { const x = JSON.parse(i.reminders_sent || '[]'); return x.length ? `day ${x.join(', day ')}` : ''; } catch { return ''; } };
  return (
    <section className="card"><h2>Invoices <small>{d ? `${open.length} open` : ''}</small></h2>
      {msg && <p className="err" role="alert">{msg}</p>}
      {!d && !msg && <p className="row-m">Loading…</p>}
      {d && <p className={late.length ? 'warn-t' : 'row-m'}>{open.length === 0 ? 'Nothing owed on invoices.' : `${money(owed)} owed on ${open.length} invoice${open.length === 1 ? '' : 's'}${late.length ? `, ${money(lateOwed)} of it past due on ${late.length}` : ', none past due'}.`}</p>}
      {open.length > 0 && <div className="tbl-wrap"><table className="tbl">
        <thead><tr><th>Client</th><th>Invoice</th><th>Due</th><th>Owed</th><th>Reminders</th></tr></thead>
        <tbody>{[...late, ...open.filter((i: any) => !late.includes(i))].slice(0, 12).map((i: any) => (
          <tr key={i.id}><td>{i.customer_name}</td><td>{i.title}</td><td className={late.includes(i) ? 'warn-t' : ''}>{i.due_date || '—'}</td><td>{money(i.dueCents)}</td>
            <td className="row-m">{i.remind === 0 ? 'Off' : steps(i) || '—'}</td></tr>
        ))}</tbody>
      </table></div>}
      {ag.d && ag.d.owedCents > 0 && <><h3>By age</h3><div className="tbl-wrap"><table className="tbl">
        <thead><tr>{ag.d.buckets.map((b: any) => <th key={b.key}>{b.label}</th>)}</tr></thead>
        <tbody><tr>{ag.d.buckets.map((b: any) => <td key={b.key} className={b.key !== 'current' && b.cents > 0 ? 'warn-t' : ''}>{money(b.cents)}</td>)}</tr></tbody>
      </table></div>
        {ag.d.clients.length > 0 && <p className="row-m">Most overdue: {ag.d.clients.slice(0, 3).map((c: any) => `${c.name} (${money(c.owedCents)}${c.daysLate > 0 ? `, ${c.daysLate} days late` : ''})`).join('; ')}.</p>}</>}
      {d && credited > 0 && <p className="row-m">Credit notes on the last 200 invoices: {money(credited)}.</p>}
      <p className="row-m">Payments, credits and reminders are on the Invoices page in the staff app.</p>
    </section>
  );
}
function BooksCard() {
  const { d, msg } = useLoad('/staff/books/closed', 'closed months');
  const acc = useLoad('/staff/accountant-access?days=30', 'accountant access');
  const chk = useLoad('/staff/books/close-check', 'close checklist');
  const dep = useLoad('/staff/deposits/month', 'bank deposits');
  const bud = useLoad('/staff/budgets/monthly', 'monthly budgets');
  const lastMonth = (() => { const t = new Date(); t.setDate(1); t.setMonth(t.getMonth() - 1); return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}`; })();
  const pl = useLoad(`/staff/books/pnl?month=${lastMonth}`, 'profit and loss');
  const plRow = (k: string) => (pl.d ? pl.d.lines.find((l: any) => l.key === k) : null);
  const budRows = bud.d ? bud.d.categories.filter((c: any) => c.budgetCents !== null) : [];
  const day = (ts: string | null) => (ts ? new Date(ts.replace(' ', 'T') + (ts.includes('Z') ? '' : 'Z')).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—');
  return (
    <section className="card"><h2>Books <small>{d ? `${d.months.length} closed` : ''}</small></h2>
      {msg && <p className="err" role="alert">{msg}</p>}
      {!d && !msg && <p className="row-m">Loading…</p>}
      {d && <p className={d.lastMonthClosed ? 'row-m' : 'warn-t'}>{d.lastMonthClosed ? `${d.lastMonthLabel} is closed.` : `${d.lastMonthLabel} is over and not closed yet. Close it on the Close a month page once its tabs and bills are settled.`}</p>}
      {d && d.months.length > 0 && <div className="tbl-wrap"><table className="tbl">
        <thead><tr><th>Month</th><th>Closed</th><th>By</th></tr></thead>
        <tbody>{d.months.slice(0, 6).map((m: any) => <tr key={m.month}><td>{m.label}</td><td>{day(m.closedAt)}</td><td>{m.closedBy || '—'}</td></tr>)}</tbody>
      </table></div>}
      {d && d.reopened.length > 0 && <p className="row-m">Last reopened: {d.reopened[0].label}, {day(d.reopened[0].reopenedAt)}{d.reopened[0].reopenedBy ? ` by ${d.reopened[0].reopenedBy}` : ''}{d.reopened[0].reason ? ` (“${d.reopened[0].reason}”)` : ''}.</p>}
      {chk.d && !chk.d.closed && chk.d.count > 0 && <>
        <h3>Still open in {chk.d.label}</h3>
        <p className={chk.d.blocking ? 'warn-t' : 'row-m'}>{chk.d.text}</p>
        <ul>{chk.d.items.slice(0, 8).map((x: any) => <li key={`${x.kind}-${x.id}`} className={x.blocking ? 'warn-t' : 'row-m'}>{x.text}{x.blocking ? ' (finish first)' : ''}</li>)}</ul>
        {chk.d.items.length > 8 && <p className="row-m">{chk.d.items.length - 8} more on the Close a month page.</p>}
      </>}
      {dep.d && <><h3>Bank deposits, {dep.d.label || dep.d.month}</h3><p className={dep.d.status === 'matched' || dep.d.status === 'reconciled' ? 'row-m' : 'warn-t'}>{dep.d.statusText}</p>
        {dep.d.uncovered?.length > 0 && <p className="row-m">Days with sales and no deposit: {dep.d.uncovered.slice(0, 6).map((u: any) => `${u.date} (${u.source}, ${money(u.cents)})`).join(', ')}{dep.d.uncovered.length > 6 ? ` and ${dep.d.uncovered.length - 6} more` : ''}.</p>}</>}
      {pl.d && <><h3>Profit and loss, {pl.d.label}</h3><div className="tbl-wrap"><table className="tbl">
        <thead><tr><th></th><th>{pl.d.label}</th><th>{pl.d.prevLabel}</th><th>% of sales</th></tr></thead>
        <tbody>{['sales', 'cogs', 'labor', 'otherTotal', 'net'].map((k) => plRow(k)).filter(Boolean).map((l: any) => (
          <tr key={l.key}><td>{l.label}</td><td className={l.key === 'net' && l.cents < 0 ? 'warn-t' : ''}>{money(l.cents)}</td><td>{money(l.prevCents)}</td><td>{l.key === 'sales' ? '' : l.pctOfSales === null ? '—' : `${l.pctOfSales}%`}</td></tr>
        ))}</tbody>
      </table></div>
        {pl.d.primeCostPct !== null && <p className={pl.d.primeCostPct > 65 ? 'warn-t' : 'row-m'}>Prime cost (food, drinks, supplies and labor) was {pl.d.primeCostPct}% of sales.</p>}</>}
      {bud.d && <><h3>Spending budgets, {bud.d.monthName}</h3>
        {budRows.length === 0 ? <p className="row-m">No monthly budgets set. The owner sets them on the Supplier bills page.</p> : <div className="tbl-wrap"><table className="tbl">
          <thead><tr><th>Type</th><th>Budget</th><th>Spent</th><th>Month-end pace</th></tr></thead>
          <tbody>{budRows.map((c: any) => <tr key={c.key}><td>{c.label}</td><td>{money(c.budgetCents)}</td>
            <td className={c.status === 'over' ? 'warn-t' : ''}>{money(c.spentCents)} ({c.pct}%)</td><td className={c.projectedOver ? 'warn-t' : 'row-m'}>{money(c.projectedCents)}</td></tr>)}</tbody>
        </table></div>}</>}
      <h3>Accountant</h3>
      {acc.msg && <p className="row-m">Only the owner sees accountant access.</p>}
      {acc.d && acc.d.accountants.length === 0 && <p className="row-m">No accountant login yet. Add one on the Staff page.</p>}
      {acc.d && acc.d.accountants.length > 0 && <div className="tbl-wrap"><table className="tbl">
        <thead><tr><th>Accountant</th><th>Last seen</th><th>Last sign-in</th><th>Requests, 30 days</th></tr></thead>
        <tbody>{acc.d.accountants.map((u: any) => <tr key={u.id}><td>{u.name}{u.active ? '' : ' (off)'}</td><td>{day(u.lastSeen)}</td><td>{day(u.lastSignIn)}</td><td>{u.requests}</td></tr>)}</tbody>
      </table></div>}
      <p className="row-m">Closing, reopening and the full access log are in the staff app: Close a month, and Staff → Accountant access.</p>
    </section>
  );
}
function PriceWatchCard() {
  const { d, msg } = useLoad('/staff/price-watch?days=90', 'price watch');
  const ups = d ? d.changes.filter((c: any) => c.newCents > c.oldCents) : [];
  const downs = d ? d.changes.filter((c: any) => c.newCents < c.oldCents) : [];
  const big = ups.filter((c: any) => c.pct !== null && c.pct >= d.thresholdPct);
  const hit = ups.flatMap((c: any) => c.dishes.map((x: any) => ({ ...x, ing: c.name })));
  const worst = new Map<number, any>(); for (const x of hit) { const w = worst.get(x.id); if (!w || x.lostCents > w.lostCents) worst.set(x.id, x); }
  const dishes = [...worst.values()].sort((a, b) => b.lostCents - a.lostCents).slice(0, 8);
  return (
    <section className="card"><h2>Price watch <small>{d ? `last 90 days` : ''}</small></h2>
      {msg && <p className="err" role="alert">{msg}</p>}
      {!d && !msg && <p className="row-m">Loading…</p>}
      {d && <p className={big.length ? 'warn-t' : 'row-m'}>{ups.length === 0 ? 'No ingredient went up in the last 90 days.' : `${ups.length} price rise${ups.length === 1 ? '' : 's'}, ${big.length} of ${big.length === 1 ? 'it' : 'them'} ${d.thresholdPct}% or more.${downs.length ? ` ${downs.length} went down.` : ''}`}</p>}
      {ups.length > 0 && <div className="tbl-wrap"><table className="tbl">
        <thead><tr><th>Ingredient</th><th>Supplier</th><th>Was</th><th>Now</th><th>Change</th><th>When</th></tr></thead>
        <tbody>{[...ups].sort((a: any, b: any) => (b.pct ?? 0) - (a.pct ?? 0)).slice(0, 10).map((c: any) => (
          <tr key={c.id}><td>{c.name}</td><td>{c.supplier || '—'}</td><td>{money(c.oldCents)}/{c.unit}</td><td>{money(c.newCents)}/{c.unit}</td>
            <td className={c.pct !== null && c.pct >= d.thresholdPct ? 'warn-t' : ''}>{c.pct === null ? '—' : `+${c.pct}%`}</td><td>{String(c.at).slice(0, 10)}</td></tr>
        ))}</tbody>
      </table></div>}
      {dishes.length > 0 && <><h3>Dishes that cost more to make</h3><div className="tbl-wrap"><table className="tbl">
        <thead><tr><th>Dish</th><th>Because of</th><th>Cost per plate</th><th>Margin</th><th>Price to keep the margin</th></tr></thead>
        <tbody>{dishes.map((x: any) => (
          <tr key={x.id}><td>{x.name}</td><td>{x.ing}</td><td>{money(x.costBefore)} → {money(x.costNow)}</td><td>{x.marginPctBefore}% → {x.marginPctNow}%</td>
            <td>{x.suggestCents === null ? '—' : `${money(x.suggestCents)} (${x.suggestUpCents > 0 ? '+' : ''}${money(x.suggestUpCents)})`}</td></tr>
        ))}</tbody>
      </table></div></>}
      <p className="row-m">Managers get a phone alert when an ingredient goes up {d ? d.thresholdPct : 5}% or more. Prices are changed on the menu page.</p>
    </section>
  );
}
function StuckRefunds() {
  const [n, setN] = useState(0); const [busy, setBusy] = useState(0); const [note, setNote] = useState('');
  const { d, msg } = useLoad(`/staff/refunds/stuck?r=${n}`, 'stuck refunds');
  const resolve = async (x: any, outcome: 'refunded' | 'not_refunded') => {
    const q = outcome === 'refunded'
      ? `Mark the ${money(x.amountCents)} refund for ${x.what} as refunded? Only do this after you saw it in the card company's dashboard.`
      : `Mark the ${money(x.amountCents)} refund for ${x.what} as not refunded? Then it can be tried again.`;
    if (!window.confirm(q)) return;
    setBusy(x.id); setNote('');
    try { await api(`/staff/refunds/stuck/${x.id}/resolve`, { method: 'POST', body: { outcome } }); setNote(outcome === 'refunded' ? 'Marked as refunded.' : 'Marked as not refunded. It can be tried again.'); setN(n + 1); }
    catch (e: any) { setNote(e?.message || 'Could not save that.'); }
    finally { setBusy(0); }
  };
  const ago = (m: number) => (m < 60 ? `${m} min` : m < 1440 ? `${Math.floor(m / 60)} h` : `${Math.floor(m / 1440)} d`);
  return (
    <section className="card"><h2>Stuck refunds <small>{d ? `${d.count}` : ''}</small></h2>
      {msg && <p className="err" role="alert">{msg}</p>}
      {note && <p className="row-m" role="status">{note}</p>}
      {!d && !msg && <p className="row-m">Loading…</p>}
      {d && <p className={d.count ? 'warn-t' : 'empty'}>{d.text}</p>}
      {d && d.count > 0 && <div className="tbl-wrap"><table className="tbl">
        <thead><tr><th>Refund</th><th>Amount</th><th>Card company</th><th>Waiting</th><th>Problem</th><th></th></tr></thead>
        <tbody>{d.stuck.map((x: any) => (
          <tr key={x.id}><td>{x.what}</td><td>{money(x.amountCents)}</td><td>{x.provider ? x.provider[0].toUpperCase() + x.provider.slice(1) : '—'}</td>
            <td>{ago(x.minutes)}</td><td className="row-m">{x.unsure ? 'No clear answer' : 'Still waiting'}{x.error ? ` · ${x.error}` : ''}</td>
            <td><button className="btn sm" disabled={!!busy} onClick={() => resolve(x, 'refunded')}>It went through</button>{' '}
              <button className="ghost sm" disabled={!!busy} onClick={() => resolve(x, 'not_refunded')}>It did not</button></td></tr>
        ))}</tbody>
      </table></div>}
      <p className="row-m">A refund is stuck when the card company did not answer clearly. Look it up in their dashboard first, then mark what happened. Only the owner can mark it.</p>
    </section>
  );
}
function Certificates() {
  const { d, msg } = useLoad('/staff/certificates', 'certificates');
  const soon = d ? d.certificates.filter((c: any) => c.daysLeft !== null && c.daysLeft <= 30) : [];
  const when = (n: number) => (n < 0 ? `expired ${-n} day${n === -1 ? '' : 's'} ago` : n === 0 ? 'expires today' : `expires in ${n} day${n === 1 ? '' : 's'}`);
  return (
    <section className="card"><h2>Certificates <small>{d ? `${d.certificates.length} on file` : ''}</small></h2>
      {msg && <p className="err" role="alert">{msg}</p>}
      {!d && !msg && <p className="row-m">Loading…</p>}
      {d && (
        <>
          {!soon.length && !d.missing.length && <p className="empty">Nothing expired, nothing expiring in the next 30 days, nothing missing.</p>}
          {soon.length > 0 && <><h3>Expired or expiring soon</h3><ul className="plain-list">{soon.map((c: any) => (
            <li key={c.id} className="row"><div><b>{c.name}</b> <span className="row-m">· {c.kind}{c.expires ? ` · ${longDay(c.expires)}` : ''}</span></div>
              <b className={c.daysLeft < 0 ? 'warn-t' : c.daysLeft <= 7 ? 'warn-t' : ''}>{when(c.daysLeft)}</b></li>
          ))}</ul></>}
          {d.missing.length > 0 && <><h3>Missing <small>required: {d.required.join(', ')}</small></h3><ul className="plain-list">{d.missing.map((m: any, i: number) => (
            <li key={i} className="row"><span>{m.name}</span><span className="warn-t">no {m.kind}</span></li>
          ))}</ul></>}
        </>
      )}
      <p className="row-m">Staff add their certificates in the staff app (Certificates). Reminders go out 30 and 7 days before, and on the day.</p>
    </section>
  );
}
function MissedBreaks() {
  const [weeks, setWeeks] = useState(2);
  const { d, msg } = useLoad(`/staff/breaks/compliance?weeks=${weeks}`, 'missed breaks');
  const minors = d ? d.missed.filter((x: any) => x.minor) : [];
  const adults = d ? d.missed.filter((x: any) => !x.minor) : [];
  const row = (x: any) => (
    <tr key={x.shiftId}><td>{x.name}</td><td>{longDay(x.date)}</td><td>{x.start}–{x.end}</td><td>{x.hours} h</td><td>{x.breakMinutes ? `${x.breakMinutes} min` : 'none'}</td><td className="row-m">{x.reason}</td></tr>
  );
  const table = (xs: any[]) => (
    <div className="tbl-wrap"><table className="tbl">
      <thead><tr><th>Person</th><th>Day</th><th>Shift</th><th>Hours</th><th>Break</th><th>Rule</th></tr></thead>
      <tbody>{xs.map(row)}</tbody>
    </table></div>
  );
  return (
    <section className="card">
      <div className="w-bar"><h2>Missed meal breaks <small>{d ? `${d.missed.length} of ${d.longShifts} long shift${d.longShifts === 1 ? '' : 's'}` : ''}</small></h2>
        <select value={weeks} onChange={(e) => setWeeks(Number(e.target.value))} aria-label="Period">{[1, 2, 4, 8].map((n) => <option key={n} value={n}>Last {n} week{n === 1 ? '' : 's'}</option>)}</select>
      </div>
      {msg && <p className="err" role="alert">{msg}</p>}
      {!d && !msg && <p className="row-m">Loading…</p>}
      {d && (!d.missed.length ? <p className="empty">No missed breaks in this period.</p> : (
        <>
          {minors.length > 0 && <><h3 className="warn-t">Under 18 <small>({minors.length})</small></h3>{table(minors)}</>}
          {adults.length > 0 && <><h3>Everyone else <small>({adults.length})</small></h3>{table(adults)}</>}
          {d.byPerson.length > 0 && <p className="row-m">Most missed: {d.byPerson.slice(0, 3).map((x: any) => `${x.name} (${x.missed} of ${x.shifts})`).join(', ')}.</p>}
        </>
      ))}
      {d && <p className="row-m">Rule: a {d.minMinutes}-minute break after {d.afterHours} hours{d.minorAfterHours > 0 ? `; under 18, ${d.minorMinMinutes} minutes after ${d.minorAfterHours} hours` : ''}. Change it in the staff app Settings.</p>}
    </section>
  );
}
function SupplierOrders() {
  const { d, msg } = useLoad('/staff/purchase-orders', 'supplier orders');
  const drafts = d ? d.orders.filter((o: any) => o.status === 'draft') : [];
  const check = drafts.filter((o: any) => o.unusual && o.unusual.length);
  return (
    <section className="card"><h2>Supplier orders <small>{d ? `${drafts.length} draft${drafts.length === 1 ? '' : 's'}${check.length ? ` · ${check.length} to check` : ''}` : ''}</small></h2>
      {msg && <p className="err" role="alert">{msg}</p>}
      {!d && !msg && <p className="row-m">Loading…</p>}
      {d && (!drafts.length ? <p className="empty">No draft orders waiting to be sent.</p> : (
        <ul className="plain-list">{drafts.map((o: any) => (
          <li key={o.id} className="row"><div><b>{o.supplier ? o.supplier.name : 'Supplier'}</b> <span className="row-m">· {money(o.totalCents)} · {o.lines.length} line{o.lines.length === 1 ? '' : 's'}</span>
            {o.unusual && o.unusual.length > 0 && <ul className="plain-list">{o.unusual.map((u: any, i: number) => <li key={i} className="warn-t">{u.text}</li>)}</ul>}</div>
            {o.unusual && o.unusual.length > 0 ? <b className="warn-t">Check amounts</b> : <span className="ok-t">Looks usual</span>}</li>
        ))}</ul>
      ))}
      <p className="row-m">Orders are sent from Back office in the staff app; anything marked here asks “Send anyway?” first.</p>
    </section>
  );
}
function SchedWorked() {
  const [week, setWeek] = useState('');
  const { d, msg } = useLoad(`/staff/schedule-vs-worked${week ? `?week=${week}` : ''}`, 'scheduled vs worked');
  const signed = (c: number) => `${c > 0 ? '+' : c < 0 ? '−' : ''}${money(Math.abs(c))}`;
  return (
    <section className="card">
      <div className="w-bar"><h2>Scheduled vs worked <small>{d ? `week of ${longDay(d.weekStart)}` : ''}</small></h2>
        <span>
          <button className="ghost sm" disabled={!d} onClick={() => setWeek(d.prevWeek)}>‹ Week before</button>{' '}
          <button className="ghost sm" disabled={!d || !d.nextWeek} onClick={() => setWeek(d.nextWeek)}>Week after ›</button>
        </span>
      </div>
      {msg && <p className="err" role="alert">{msg}</p>}
      {!d && !msg && <p className="row-m">Loading…</p>}
      {d && (!d.people.length ? <p className="empty">Nothing was scheduled or worked that week.</p> : (
        <>
          <p className="row-m">{d.totals.line} {d.totals.missed ? `${d.totals.missed} missed shift${d.totals.missed === 1 ? '' : 's'}. ` : ''}{d.totals.late ? `${d.totals.late} late clock-in${d.totals.late === 1 ? '' : 's'}.` : ''}</p>
          <div className="tbl-wrap"><table className="tbl">
            <thead><tr><th>Who</th><th>Scheduled</th><th>Worked</th><th>Cost difference</th><th>Missed</th><th>Late</th><th>Off schedule</th></tr></thead>
            <tbody>{d.people.map((p: any) => (
              <tr key={p.userId}><td>{p.name}</td><td>{p.scheduledHours} h</td><td>{p.workedHours} h</td>
                <td><b className={p.diffCents > 0 ? 'warn-t' : p.diffCents < 0 ? 'ok-t' : ''}>{signed(p.diffCents)}</b></td>
                <td>{p.missed || '–'}</td><td>{p.late || '–'}</td><td>{p.unscheduled || '–'}</td></tr>
            ))}</tbody>
          </table></div>
        </>
      ))}
      <p className="row-m">Late means more than {d ? d.lateAfterMinutes : 5} minutes after the shift started. Details: Shifts in the staff app.</p>
    </section>
  );
}
function OvertimeWeeks() {
  const [weeks, setWeeks] = useState(4);
  const { d, msg } = useLoad(`/staff/overtime/weeks?weeks=${weeks}`, 'overtime by week');
  const cov: Record<string, string> = { fully: 'approved ahead', partly: 'partly approved', not: 'not approved' };
  return (
    <section className="card">
      <div className="w-bar"><h2>Overtime worked <small>{d ? `after ${d.overtimeAfter} hours a week` : ''}</small></h2>
        <select value={weeks} onChange={(e) => setWeeks(Number(e.target.value))} aria-label="Weeks">{[1, 4, 8, 12].map((n) => <option key={n} value={n}>Last {n} week{n === 1 ? '' : 's'}</option>)}</select>
      </div>
      {msg && <p className="err" role="alert">{msg}</p>}
      {!d && !msg && <p className="row-m">Loading…</p>}
      {d && (!d.period.people.length ? <p className="empty">Nobody worked overtime in this period.</p> : (
        <>
          <p className="row-m"><b>{d.period.team.overtime} overtime hours</b>, {money(d.period.team.overtimeCostCents)} at time and a half{d.period.team.overtimePct !== null ? ` (${d.period.team.overtimePct}% of labor cost)` : ''}{d.period.team.not ? `. ${d.period.team.not} ${d.period.team.not === 1 ? 'person was' : 'people were'} not approved ahead.` : '.'}</p>
          <ul className="plain-list">{d.period.people.map((p: any) => (
            <li key={p.userId} className="row"><div><b>{p.name}</b> <span className="row-m">· {p.overtime} h, {money(p.overtimeCostCents)}</span>
              <div className="row-m">{p.byWeek.filter((w: any) => w.overtime > 0).map((w: any) => `${longDay(w.start)}: ${w.overtime} h`).join(' · ')}</div></div>
              <b className={p.covered === 'fully' ? 'ok-t' : 'warn-t'}>{cov[p.covered] || ''}</b>
            </li>
          ))}</ul>
        </>
      ))}
      <p className="row-m">Approvals come from Overtime requests in the staff app.</p>
    </section>
  );
}
function TipsPerHour() {
  const [now, setNow] = useState<any>(null); const [base, setBase] = useState<any>(null); const [msg, setMsg] = useState('');
  useEffect(() => {
    Promise.all([api('/staff/tips/per-hour?weeks=1'), api('/staff/tips/per-hour?weeks=4')]).then(([a, b]: any) => { setNow(a); setBase(b); }).catch((e: any) => setMsg(e?.message || 'Could not load tips'));
  }, []);
  const ph = (c: number | null) => (c === null || c === undefined ? '–' : `${money(c)}/h`);
  const diff = now && base && now.totals.perHourCents !== null && base.totals.perHourCents ? Math.round(((now.totals.perHourCents - base.totals.perHourCents) * 100) / base.totals.perHourCents) : null;
  return (
    <section className="card"><h2>Tips per hour worked <small>last 7 days against the last 4 weeks</small></h2>
      {msg && <p className="err" role="alert">{msg}</p>}
      {!now && !msg && <p className="row-m">Loading…</p>}
      {now && base && (
        <>
          <div className="strip">
            <div className="kpi"><span>Last 7 days</span><b>{ph(now.totals.perHourCents)}</b></div>
            <div className="kpi"><span>Last 4 weeks</span><b>{ph(base.totals.perHourCents)}</b></div>
            <div className="kpi"><span>Change</span><b className={diff === null ? '' : diff >= 0 ? 'ok-t' : 'warn-t'}>{diff === null ? '–' : `${diff >= 0 ? '▲' : '▼'} ${Math.abs(diff)}%`}</b></div>
          </div>
          <p className="row-m">{now.pooled ? 'Tips are pooled, so each person gets their share of the pool.' : 'Tips count for whoever took the order.'} {money(now.totals.tipsCents)} in tips over {now.totals.hours} hours worked.</p>
          {now.people.length > 0 && <ol className="rank">{now.people.slice(0, 8).map((p: any, i: number) => <li key={p.userId}><span>{i + 1}</span><span>{p.name}</span><b>{ph(p.perHourCents)}</b></li>)}</ol>}
          <p className="row-m">Full report by person and weekday: Tips page in the staff app.</p>
        </>
      )}
    </section>
  );
}
function Sales({ d, section, busy, act, isOwner }: any) {
  const ov = d.ov; const S = ov?.sales;
  if (!ov) return <p className="empty">Sales aren't available right now.</p>;
  if (section === 'best') {
    return (
      <div className="cols">
        <section className="card"><h2>Best sellers <small>last 30 days</small></h2>
          {!ov.top.length ? <p className="empty">No sales yet.</p> : <ol className="rank">{ov.top.map((t: any, i: number) => <li key={t.name}><span>{i + 1}</span><span>{t.name}</span><b>{t.qty} sold</b></li>)}</ol>}
        </section>
        <section className="card"><h2>Customers</h2>
          <div className="strip"><div className="kpi"><span>Customers</span><b>{ov.customers.total}</b></div><div className="kpi"><span>New, 30 days</span><b>{ov.customers.new30}</b></div></div>
        </section>
      </div>
    );
  }
  if (section === 'when') return <WhenYouSell isOwner={isOwner} busy={busy} act={act} />;
  if (section === 'year') return <VsLastYear />;
  if (section === 'promos') return <PromoCodes />;
  if (section === 'locations') {
    return (<>
      <section className="card"><h2>Your locations <small>today</small></h2>
        <div className="rows">{(d.locs?.locations || []).map((l: any) => (
          <div key={l.slug} className="row">
            <div className="grow"><div className="row-t">{l.name}{l.slug === d.locs.current && <span className="tag info">Showing</span>}</div><p className="row-m">{l.orders} checks, {l.openOrders} open, {l.onClock} on the clock{l.rating7 ? `, ${l.rating7}★` : ''}</p></div>
            <div className="row-acts"><span className="v">{money(l.salesCents)}</span>
              {l.slug !== d.locs.current && <button className="ghost sm" disabled={busy === `l${l.slug}`} onClick={() => act(`l${l.slug}`, async () => { await api('/staff/locations/switch', { method: 'POST', body: { slug: l.slug } }); setLoc(l.slug); window.location.reload(); }, `Showing ${l.name}`)}>Show</button>}
            </div>
          </div>
        ))}</div>
      </section>
      {isOwner && <LocLabor />}
    </>);
  }
  const chanTotal = ov.channels.reduce((a: number, x: any) => a + x.cents, 0) || 1;
  return (
    <>
      <div className="strip">
        <div className="kpi"><span>Today</span><b>{moneyShort(S.today.cents)}</b><Change now={S.today.cents} before={S.yesterday.cents} label="yesterday" /></div>
        <div className="kpi"><span>Last 7 days</span><b>{moneyShort(S.week.cents)}</b><Change now={S.week.cents} before={S.weekBefore.cents} label="the 7 before" /></div>
        <div className="kpi"><span>Last 30 days</span><b>{moneyShort(S.month.cents)}</b><Change now={S.month.cents} before={S.monthBefore.cents} label="the 30 before" /></div>
        <div className="kpi"><span>Average check</span><b>{money(S.avgCheckCents)}</b><small>{S.month.checks} checks, 30 days</small></div>
      </div>
      <div className="cols">
        <section className="card"><h2>Sales, last 14 days <small>{S.today.checks} checks today</small></h2>
          <DaysChart ov={ov} />
        </section>
        {d.hc && <section className="card"><h2>Sales by the hour <small>today</small></h2><HourCurve hc={d.hc} /></section>}
        <section className="card"><h2>Where sales come from <small>30 days</small></h2>
          {!ov.channels.length ? <p className="empty">No sales yet.</p> : (
            <div className="meters">{ov.channels.map((c: any) => (
              <div key={c.source} className="meter" style={{ ['--w' as any]: `${Math.round((c.cents * 100) / chanTotal)}%` }}>
                <span>{SOURCE[c.source] || c.source}</span><b>{money(c.cents)}</b><i />
              </div>
            ))}</div>
          )}
        </section>
      </div>
    </>
  );
}

// Planned price changes still to come, and recent ones with how they did (from the Price Desk).
function PriceChanges() {
  const [sch, setSch] = useState<any>(null);
  const [res, setRes] = useState<any>(null);
  const [msg, setMsg] = useState('');
  useEffect(() => {
    let live = true;
    Promise.all([api('/staff/price-schedule'), api('/staff/price-desk/results?days=14')])
      .then(([a, b]) => { if (live) { setSch(a); setRes(b); } }).catch((e: any) => { if (live) setMsg(e?.message || 'Could not load price changes'); });
    return () => { live = false; };
  }, []);
  const when = (local: string) => { const [day, t] = local.split(' '); const dt = new Date(`${day}T12:00:00Z`); return `${dt.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })}${t ? `, ${clock12(t)}` : ''}`; };
  const pctTxt = (v: number | null) => (v === null || v === undefined ? '—' : `${v >= 0 ? '▲' : '▼'} ${Math.abs(Math.round(v))}%`);
  if (msg) return <p className="err" role="alert">{msg}</p>;
  if (!sch || !res) return <p className="row-m">Loading…</p>;
  const changes = (res.changes || []).slice(0, 30);
  return (
    <div className="cols">
      <section className="card"><h2>Coming up <small>planned on the Price Desk</small></h2>
        {!sch.pending.length ? <p className="empty">No price changes planned.</p> : (
          <div className="rows">{sch.pending.map((p: any) => (
            <div key={p.id} className="row">
              <div className="grow"><div className="row-t">{when(p.startLocal)}</div>
                <p className="row-m">{p.summary}{p.items.length > 1 ? ` · ${p.items.length} dishes` : ''}{p.by ? ` · by ${p.by}` : ''}</p>
                {p.items.some((i: any) => i.note) && <p className="row-m warn-t">{p.items.filter((i: any) => i.note).map((i: any) => `${i.name}: ${i.note}`).join(' · ')}</p>}
              </div>
            </div>
          ))}</div>
        )}
        {sch.done.some((p: any) => p.status === 'skipped' || p.note) && <p className="row-m" style={{ marginTop: 8 }}>Some planned changes were left out; see the Price Desk.</p>}
        <p className="row-m" style={{ marginTop: 8 }}><a href="/price-desk">Plan or cancel on the Price Desk</a></p>
      </section>
      <section className="card"><h2>Recent changes <small>sales per day for {res.days} days before and after</small></h2>
        {!changes.length ? <p className="empty">No price changes in the last {res.lookbackDays} days.</p> : (
          <div className="rows">{changes.map((c: any) => (
            <div key={c.id} className="row">
              <div className="grow"><div className="row-t">{c.name}: {money(c.oldCents)} → {money(c.newCents)}{c.worse ? <span className="tag bad">Doing worse</span> : c.complete ? <span className="tag ok">Result in</span> : null}</div>
                <p className="row-m">{fmtDay(c.at)} · {c.daysAfter ? `${c.daysAfter} of ${res.days} days so far · sold ${pctTxt(c.unitsPct)}, sales ${pctTxt(c.salesPct)}` : 'too soon to tell'}{c.putBackAt ? ' · old price put back' : ''}</p>
              </div>
            </div>
          ))}</div>
        )}
      </section>
    </div>
  );
}
function Menu({ d, section, busy, act, isOwner }: any) {
  if (section === 'changes') return <PriceChanges />;
  if (section === 'costs') return <CostChanges />;
  if (section === 'creep') return <PriceCreep />;
  if (section === 'reprice') return <Reprice isOwner={isOwner} />;
  if (section === 'waste') return <Waste />;
  if (section === 'mix') return <MenuMix />;
  const ov = d.ov;
  if (!ov) return <p className="empty">The menu isn't available right now.</p>;
  if (section === 'online') {
    const on = ov.online; const paused = on.level === 'paused';
    const until = on.manual && on.until ? sqlDate(on.until) : null;
    return (
      <section className="card"><h2>Online ordering</h2>
        <div className="rows">
          <div className="row"><div className="grow"><div className="row-t">Take orders online</div><p className="row-d">{on.enabled ? 'Guests can order from your website and QR codes.' : 'Off. Guests cannot order online.'}</p></div>
            <Sw on={on.enabled} label="Online ordering" disabled={busy === 'online'} onChange={(v) => act('online', () => api('/staff/settings', { method: 'PUT', body: { online_enabled: v ? '1' : '0' } }), v ? 'Online ordering is on' : 'Online ordering is off')} /></div>
          <div className="row"><div className="grow"><div className="row-t">Kitchen open to online orders</div>
            <p className="row-d">{!on.enabled ? 'Turn on online ordering first.' : paused ? (until ? `Paused until ${clockOf(until)}.` : on.reason || 'Paused: the kitchen is behind.') : on.level === 'busy' ? 'Busy: pickup times are pushed back.' : 'Switch off to pause online orders for 30 minutes.'}</p></div>
            <Sw on={on.enabled && !paused} label="Kitchen open to online orders" disabled={!on.enabled || busy === 'pause'} onChange={(v) => act('pause', () => api('/staff/rush/pause', { method: 'POST', body: { minutes: v ? 0 : 30 } }), v ? 'Online orders resumed' : 'Online orders paused for 30 minutes')} /></div>
        </div>
      </section>
    );
  }
  if (section === 'prices') {
    return (
      <section className="card"><h2>Price rules <a className="ghost sm" href="/deals" target="_blank" rel="noopener">Edit in back office</a></h2>
        <p className="lede">Happy hour and other timed prices. Switch one off and it stops at once, everywhere orders are priced.</p>
        {!ov.priceRules.length ? <p className="empty">No happy hour or other price rules yet.</p> : (
          <div className="rows">{ov.priceRules.map((r: any) => (
            <div key={r.id} className="row"><div className="grow"><div className="row-t">{r.name}{r.live && <span className="tag ok">Running now</span>}</div>
              <p className="row-m">{r.start} to {r.end}, {r.kind === 'pct' ? `${r.value}% off` : r.kind === 'amount' ? `${money(r.value)} off` : `${money(r.value)} each`}</p></div>
              <Sw on={r.on} label={r.name} disabled={busy === `r${r.id}`} onChange={(v) => act(`r${r.id}`, () => api(`/staff/command/price-rules/${r.id}/active`, { method: 'POST', body: { on: v } }), `${r.name} is ${v ? 'on' : 'off'}`)} /></div>
          ))}</div>
        )}
      </section>
    );
  }
  const P = ov.products;
  const item = (x: any, kind: 'off' | 'sold' | 'low') => (
    <div key={`${kind}${x.id}`} className="row">
      <div className="grow"><div className="row-t">{x.name}</div><p className="row-m">{x.category}, {money(x.priceCents)}{kind !== 'off' && x.stock !== null ? `, ${x.stock} left` : ''}</p></div>
      {kind === 'off'
        ? <button className="ghost sm" disabled={busy === `i${x.id}`} onClick={() => act(`i${x.id}`, () => api(`/staff/menu/${x.id}`, { method: 'PUT', body: { active: true } }), `${x.name} is back on the menu`)}>Put back on</button>
        : <button className="ghost sm" disabled={busy === `i${x.id}`} onClick={() => act(`i${x.id}`, () => api(`/staff/menu/${x.id}`, { method: 'PUT', body: { active: false } }), `${x.name} is off the menu`)}>Take off</button>}
    </div>
  );
  return (
    <>
      <div className="strip">
        <div className="kpi"><span>On the menu</span><b>{P.active}</b></div>
        <div className={`kpi ${P.soldOut ? 'bad' : ''}`}><span>Sold out</span><b>{P.soldOut}</b></div>
        <div className={`kpi ${P.low ? 'warn' : ''}`}><span>Running low</span><b>{P.low}</b></div>
        <div className="kpi"><span>Turned off</span><b>{P.off}</b></div>
      </div>
      {P.soldOutItems.length + P.lowItems.length + P.offItems.length === 0 ? <p className="empty">Every product is on and in stock.</p> : (
        <div className="cols">
          {(P.soldOutItems.length > 0 || P.lowItems.length > 0) && (
            <section className="card"><h2>Sold out and running low</h2>
              <div className="rows">{P.soldOutItems.map((x: any) => item(x, 'sold'))}{P.lowItems.map((x: any) => item(x, 'low'))}</div>
            </section>
          )}
          {P.offItems.length > 0 && <section className="card"><h2>Turned off <small>{P.offItems.length}</small></h2><div className="rows">{P.offItems.map((x: any) => item(x, 'off'))}</div></section>}
        </div>
      )}
    </>
  );
}

function Store({ d, section }: any) {
  const ov = d.ov;
  if (section === 'tips') return <TipsPerHour />;
  if (section === 'catering') return <Catering />;
  if (section === 'overtime') return <Overtime />;
  if (section === 'otweeks') return <OvertimeWeeks />;
  if (section === 'vsworked') return <SchedWorked />;
  if (section === 'breaks') return <MissedBreaks />;
  if (section === 'certs') return <Certificates />;
  if (section === 'stuckref') return <StuckRefunds />;
  if (section === 'suppliers') return <SuppliersCard />;
  if (section === 'prices') return <PriceWatchCard />;
  if (section === 'emails') return <EmailsCard />;
  if (section === 'equipment') return <EquipmentCard />;
  if (section === 'tax') return <SalesTaxFiling />;
  if (section === 'invoices') return <InvoicesCard />;
  if (section === 'books') return <BooksCard />;
  if (section === 'orders') return <SupplierOrders />;
  if (section === 'watch') return <VoidsWatch />;
  if (section === 'close') {
    if (!ov) return <p className="empty">The last close isn't available right now.</p>;
    const cl = ov.close; const dr = cl.drawer;
    return (
      <section className="card"><h2>Last close {cl.day && <small>{new Date(`${cl.day}T12:00:00`).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' })}</small>}</h2>
        <div className="rows">
          {!cl.day ? <div className="row"><p className="dim">No closing checklist has been started yet.</p></div> : cl.checklists.map((c: any) => (
            <div key={c.name} className="row"><div className="grow"><div className="row-t">{c.name}</div><p className="row-m">{c.done} of {c.total} done</p></div>
              {c.completedAt ? <span className="tag ok">Done{c.by ? ` by ${c.by.split(' ')[0]}` : ''}</span> : <span className="tag warn">Not finished</span>}</div>
          ))}
          <div className="row"><div className="grow"><div className="row-t">Cash drawer</div><p className="row-m">{dr ? `Closed ${sqlDate(dr.closedAt)?.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}${dr.by ? ` by ${dr.by.split(' ')[0]}` : ''}` : 'Not closed yet'}</p></div>
            {dr && (dr.diffCents === 0 ? <span className="tag ok">Even</span> : <span className={`tag ${Math.abs(dr.diffCents) >= 500 ? 'bad' : 'warn'}`}>{dr.diffCents > 0 ? 'Over' : 'Short'} {money(Math.abs(dr.diffCents))}</span>)}</div>
          <div className="row"><div className="grow"><div className="row-t">Temperatures</div><p className="row-m">Last 24 hours</p></div>{cl.tempsOut24h ? <span className="tag bad">{cl.tempsOut24h} out of range</span> : <span className="tag ok">All in range</span>}</div>
        </div>
      </section>
    );
  }
  const S = ov?.sales; const labor = d.shifts?.laborTodayCents; const salesToday = S?.today.cents ?? d.dash?.salesCents ?? 0;
  const live: [string, string, string?][] = [
    [String(ov?.openOrders ?? d.dash?.openOrders ?? '-'), 'Open orders'],
    [String(d.shifts?.onNow?.length ?? '-'), 'On the clock'],
    [labor !== null && labor !== undefined && salesToday ? `${Math.round((labor * 1000) / salesToday) / 10}%` : '-', 'Labor today', 'of sales'],
    [d.dash?.tipsCents !== undefined ? money(d.dash.tipsCents) : '-', 'Tips today'],
    [String(d.dash?.coversToday ?? '-'), 'Guests seated'],
    [d.dash?.rating7 ? `${d.dash.rating7}★` : '-', 'Rating', 'last 7 days'],
  ];
  return (
    <>
      <div className="strip">{live.map(([v, l, s]) => <div key={l} className="kpi"><span>{l}</span><b>{v}</b>{s && <small>{s}</small>}</div>)}</div>
      {(d.shifts?.onNow?.length || 0) > 0 && (
        <section className="card"><h2>On the clock <small>{d.shifts.onNow.length}</small></h2>
          <div className="rows">{d.shifts.onNow.map((s: any) => <div key={s.id} className="row"><div className="grow"><div className="row-t">{s.name}</div><p className="row-m">{s.role}</p></div><span className="dim" style={{ fontSize: 13 }}>since {sqlDate(s.clock_in) ? clockOf(sqlDate(s.clock_in)!) : ''}</span></div>)}</div>
        </section>
      )}
    </>
  );
}

function Autopilot({ d, section, isOwner, busy, act, now }: any) {
  const jobs = d.ap?.jobs || []; const c = apCounts(jobs, now);
  if (section === 'feed') {
    return (
      <section className="card"><h2>Handled for you <small>last 72 hours</small></h2>
        <p className="lede">Automatic work that changed something. Each job shows at most once an hour, with how many runs did something.</p>
        <Feed feed={d.ap?.feed || []} now={now} />
      </section>
    );
  }
  const platform = jobs.filter(isPlatform); const account = jobs.filter((j: any) => !isPlatform(j));
  const groups: string[] = [...new Set<string>(account.map((j: any) => j.group))];
  return (
    <>
      <div className="strip">
        <div className="kpi"><span>Jobs on</span><b>{c.on}</b><small>of {jobs.length}</small></div>
        <div className={`kpi ${c.off ? 'warn' : ''}`}><span>Switched off</span><b>{c.off}</b></div>
        <div className={`kpi ${c.failing ? 'bad' : ''}`}><span>Failing</span><b>{c.failing}</b><small>3 or more runs in a row</small></div>
        <div className="kpi"><span>Ran this hour</span><b>{c.hour}</b></div>
      </div>
      {!isOwner && <p className="msg">Only the owner can switch platform jobs on and off.</p>}
      <section className="card"><h2>Platform jobs <small>{platform.length} jobs</small></h2>
        <p className="lede">What keeps BuzzHub itself running. A job that is switched off skips its runs until you switch it back on; Run now runs it once. Watchkeel sees and can change the same switches. If a run fails, the next one tries again.</p>
        <div className="rows">{platform.map((j: any) => <JobRow key={j.key} j={j} isOwner={isOwner} busy={busy} act={act} now={now} full />)}</div>
      </section>
      <p className="dim" style={{ fontSize: 13, maxWidth: '75ch' }}>App automations: reminders, alerts and clean-ups that work on each location's own guests, team and records. Each location's owner turns them on or off for that location in Settings, under Business, Automations. Here you see whether they are healthy and how many locations turned each one off.</p>
      {groups.map((g) => (
        <section key={g} className="card"><h2>{g} <small>{account.filter((j: any) => j.group === g).length} automations</small></h2>
          <div className="rows">{account.filter((j: any) => j.group === g).map((j: any) => <JobRow key={j.key} j={j} isOwner={isOwner} busy={busy} act={act} now={now} full />)}</div>
        </section>
      ))}
    </>
  );
}

const JUMPS: [string, string, string?][] = [
  ['/orders', 'Orders'], ['/shifts', 'Shifts'], ['/reports', 'Reports', 'manager'], ['/inventory', 'Inventory'], ['/purchasing', 'Purchasing', 'manager'],
  ['/payroll', 'Payroll', 'owner'], ['/fair-schedule', 'Fair schedule', 'manager'], ['/service-log', 'Service log'], ['/supplier-contracts', 'Contracts', 'manager'],
  ['/meters', 'Meters', 'manager'], ['/donations', 'Donations', 'manager'], ['/watch-alerts', 'Watch alerts', 'manager'], ['/menu', 'Menu'], ['/settings', 'Settings', 'manager'],
];
function Setup({ d, section, isOwner, user, busy, act, out }: any) {
  if (section === 'signins' && isOwner) {
    const enabled = d.login?.enabled !== false;
    return (
      <section className="card"><h2>Command Center sign-ins</h2>
        <p className="lede">Owners and managers sign in here with their own email and password. Each person sets theirs in the back office under Security.</p>
        <div className="rows">
          <div className="row"><div className="grow"><div className="row-t">Allow signing in from outside the store</div><p className="row-d">{enabled ? 'On. Anyone listed below with a password can sign in.' : 'Off. Only the PIN at the store works.'}</p></div>
            <Sw on={enabled} label="Allow signing in from outside the store" disabled={busy === 'cl'} onChange={(v) => act('cl', () => api('/staff/command-logins/enabled', { method: 'POST', body: { on: v } }), v ? 'Sign-in from anywhere is on' : 'Sign-in from anywhere is off')} /></div>
          {(d.logins || []).map((u: any) => (
            <div key={u.userId} className="row"><div className="grow"><div className="row-t">{u.name}<span className="tag">{u.role}</span></div><p className="row-m">{u.hasPassword ? `${u.email}${u.lastLoginAt ? `, last signed in ${ago(sqlDate(u.lastLoginAt))}` : ''}` : 'No password set'}</p></div>
              {u.hasPassword ? <span className="tag ok">Can sign in</span> : <span className="tag">Not set up</span>}</div>
          ))}
        </div>
      </section>
    );
  }
  if (section === 'backoffice') {
    return (
      <section className="card"><h2>Back office <a className="ghost sm" href="/" target="_blank" rel="noopener">Open</a></h2>
        <p className="lede">The full back office opens in a new tab. At the store it asks for your PIN.</p>
        <nav className="links" aria-label="Back office pages">{JUMPS.filter(([, , min]) => !min || RANK[user.role] >= RANK[min]).map(([to, label]) => <a key={to} href={to} target="_blank" rel="noopener">{label}<span>↗</span></a>)}</nav>
        <div style={{ marginTop: 24 }}><button className="ghost" onClick={out}>Sign out of the Command Center</button></div>
      </section>
    );
  }
  const linkOn = Boolean(d.ap?.link?.configured); const linkSeen = linkOn && d.ap?.link?.lastSeen ? d.ap.link.lastSeen : null;
  return (
    <div className="cols">
      <section className="card"><h2>Watchkeel link <span className={`tag ${linkSeen ? 'ok' : linkOn ? 'info' : ''}`}>{linkSeen ? 'Connected' : linkOn ? 'Waiting for Watchkeel' : 'Not set up'}</span></h2>
        <p className="lede">Watchkeel checks this Command Center every 5 minutes: health, key numbers, what needs you, the platform job switches and how the app automations are doing.</p>
        <div className="rows">
          <div className="row"><div className="grow"><div className="row-t">Link key</div><p className="row-d">{linkOn ? 'Set on the server. Paste the same key into the BuzzHub card in Watchkeel.' : 'Set WATCHKEEL_LINK_KEY on the server (Railway variables), then paste the same key into Watchkeel.'}</p></div></div>
          {linkOn && <div className="row"><div className="grow"><div className="row-t">Last check from Watchkeel</div><p className="row-d">{linkSeen ? ago(linkSeen) : 'Not since the server last started'}</p></div></div>}
          <div className="row"><div className="grow"><div className="row-t">Command Center address</div><p className="row-d">{d.ap?.command || `${location.origin}/command/`}</p></div></div>
          <div className="row"><div className="grow"><div className="row-t">Health</div><p className="row-d">{(d.ap?.health?.checks || []).map((c: any) => `${c.name} ${c.ok ? 'OK' : 'not OK'}`).join(', ')}</p></div>
            <span className={`tag ${d.ap?.health?.status === 'up' ? 'ok' : d.ap?.health?.status === 'degraded' ? 'warn' : 'bad'}`}>{d.ap?.health?.status === 'up' ? 'Up' : d.ap?.health?.status === 'degraded' ? 'Degraded' : 'Down'}</span></div>
        </div>
      </section>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
