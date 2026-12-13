// The Command Center from outside the store (/command): owners and managers sign in with their own email and
// password, then get a phone-friendly overview of today and what needs them, with links into the full back office.
import { useEffect, useState } from 'react';
import { api, money } from '../lib';
import { Icon } from '../ui';
import Aurora from '../bits/Aurora';

type User = { id: number; name: string; role: string };
const RANK: Record<string, number> = { staff: 1, manager: 2, owner: 3 };
const safe = (p: Promise<any>) => p.catch(() => null);

export default function CommandPortal() {
  const [business, setBusiness] = useState<any>(null);
  const [user, setUser] = useState<User | null | undefined>(undefined);
  useEffect(() => {
    document.title = 'Command Center';
    api('/public/business').then((b) => { setBusiness(b); if (b?.name) document.title = `${b.name} · Command Center`; }).catch(() => {});
    api('/auth/me').then((r) => setUser(r.user)).catch(() => setUser(null));
  }, []);
  if (user === undefined) return null;
  if (!user || RANK[user.role] < RANK.manager) return <SignIn business={business} staffOnly={Boolean(user)} onIn={setUser} />;
  return <Overview business={business} user={user} onOut={() => setUser(null)} />;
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
    <div className="lock">
      <div className="lock-bg"><Aurora colorStops={[business?.accent || '#ffb020', '#3a2a6b', business?.accent || '#ffb020']} amplitude={0.8} blend={0.6} speed={0.5} mouseInteraction={false} /></div>
      <form className="lock-card" onSubmit={submit} style={{ width: 'min(400px, 92vw)' }}>
        <div><h1 style={{ marginBottom: 4 }}>{business?.name || 'BuzzHub'}</h1><div className="muted">Command Center</div></div>
        {ticket ? (
          <div className="stack" style={{ width: '100%' }}>
            <span className="muted" style={{ fontSize: 14 }}>Enter the 6-digit code from your authenticator app, or a recovery code.</span>
            <input className="input" value={code} onChange={(e) => setCode(e.target.value.trim())} inputMode="numeric" autoComplete="one-time-code" autoFocus maxLength={12} aria-label="Two-step code" style={{ textAlign: 'center', fontSize: 20, letterSpacing: 3 }} />
            <button className="btn primary block" disabled={busy || code.length < 6}>Continue</button>
            <button type="button" className="btn ghost block" onClick={() => { setTicket(null); setCode(''); }}>Back</button>
          </div>
        ) : (
          <div className="stack" style={{ width: '100%', textAlign: 'left' }}>
            <label className="field"><span>Email</span><input className="input" type="email" autoComplete="username" autoFocus value={email} onChange={(e) => setEmail(e.target.value)} /></label>
            <label className="field"><span>Password</span><input className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} /></label>
            <button className="btn primary block" disabled={busy || !email.trim() || !password}>Sign in</button>
          </div>
        )}
        <div className="lock-msg" role="alert">{msg}</div>
        <p className="muted lock-hint">At the store, use your PIN on the terminal. To sign in here, set your email and password in the back office under Security.</p>
      </form>
    </div>
  );
}

type Need = { n: number; label: string; to: string; tone?: string };
const JUMPS: [string, string, string, string?][] = [
  ['/orders', 'Orders', 'list'], ['/shifts', 'Shifts', 'clock'], ['/reports', 'Reports', 'chart', 'manager'], ['/inventory', 'Inventory', 'box'],
  ['/purchasing', 'Purchasing', 'bag', 'manager'], ['/payroll', 'Payroll', 'cash', 'owner'], ['/fair-schedule', 'Fair schedule', 'calendar', 'manager'], ['/service-log', 'Service log', 'glass'],
  ['/supplier-contracts', 'Contracts', 'bag', 'manager'], ['/meters', 'Meters', 'chart', 'manager'], ['/donations', 'Donations', 'gift', 'manager'], ['/settings', 'Settings', 'gear', 'manager'],
];

function Overview({ business, user, onOut }: { business: any; user: User; onOut: () => void }) {
  const [d, setD] = useState<any>(null);
  const [at, setAt] = useState<Date | null>(null);
  const isOwner = user.role === 'owner';
  const load = async () => {
    const [dash, shifts, slog, fair, contracts, meters, dons, rates, noshows, subs, hours] = await Promise.all([
      safe(api('/staff/dashboard')), safe(api('/staff/shifts')), safe(api('/staff/service-log')), safe(api('/staff/fair-schedule')), safe(api('/staff/supplier-contracts')),
      safe(api('/staff/meters')), safe(api('/staff/donations')), isOwner ? safe(api('/staff/pay-rates')) : null, safe(api('/staff/no-shows')), safe(api('/staff/substitutions')), safe(api('/staff/hours-wanted')),
    ]);
    setD({ dash, shifts, slog, fair, contracts, meters, dons, rates, noshows, subs, hours }); setAt(new Date());
  };
  useEffect(() => { load(); const t = setInterval(load, 60_000); return () => clearInterval(t); }, []);
  const out = () => api('/auth/logout', { method: 'POST' }).finally(onOut);
  if (!d) return <div className="cmd"><div className="muted" style={{ padding: 40, textAlign: 'center' }}>Loading…</div></div>;
  const cur = business?.currency || 'USD';
  const m = (c: number) => money(c, cur);
  const sales = d.dash?.salesCents ?? d.shifts?.salesTodayCents ?? 0;
  const labor = d.shifts?.laborTodayCents;
  const needs: Need[] = [
    { n: d.slog?.unsigned || 0, label: 'alcohol service entries to sign', to: '/service-log', tone: 'amber' },
    { n: d.fair?.totals?.owedCents ? 1 : 0, label: `predictability pay owed this week (${m(d.fair?.totals?.owedCents || 0)})`, to: '/fair-schedule', tone: 'amber' },
    { n: d.contracts?.expiring || 0, label: 'supplier contracts ending soon', to: '/supplier-contracts', tone: 'amber' },
    { n: d.contracts?.overCents ? 1 : 0, label: `billed over agreed prices (${m(d.contracts?.overCents || 0)})`, to: '/supplier-contracts', tone: 'rose' },
    { n: d.meters?.spikes || 0, label: 'utility meters jumping', to: '/meters', tone: 'rose' },
    { n: d.dons?.counts?.new || 0, label: 'donation requests to answer', to: '/donations' },
    { n: d.rates?.due || 0, label: 'pay reviews due', to: '/pay-rates' },
    { n: d.noshows?.upcoming?.length || 0, label: 'bookings from repeat no-shows', to: '/no-shows' },
    { n: (d.subs?.active || []).filter((x: any) => x.warn).length, label: 'ingredient swaps that add an allergen', to: '/substitutions', tone: 'rose' },
    { n: (d.hours?.totals?.over || 0) + (d.hours?.totals?.under || 0), label: 'people scheduled outside the hours they want', to: '/hours-wanted' },
  ].filter((x) => x.n > 0);
  const tiles: [string, string][] = [
    [m(sales), 'sales today'], [String(d.dash?.ordersPaid ?? '-'), 'checks paid'], [String(d.dash?.openOrders ?? '-'), 'open orders'],
    [labor !== null && labor !== undefined && sales ? `${Math.round((labor * 1000) / sales) / 10}%` : '-', 'labor today'],
    [String(d.shifts?.onNow?.length ?? '-'), 'on the clock'], [d.dash?.tipsCents !== undefined ? m(d.dash.tipsCents) : '-', 'tips today'],
    [String(d.dash?.coversToday ?? '-'), 'guests seated'], [d.dash?.rating7 ? `${d.dash.rating7}★` : '-', 'rating, 7 days'],
  ];
  return (
    <div className="cmd">
      <header className="cmd-head">
        <div><b>{business?.name || 'BuzzHub'}</b><span className="muted">Command Center</span></div>
        <div className="row" style={{ gap: 8 }}>
          <span className="muted cmd-who">{user.name}</span>
          <a className="btn sm" href="/">Back office</a>
          <button className="btn sm ghost" onClick={out}>Sign out</button>
        </div>
      </header>
      <main className="cmd-main">
        <div className="cmd-tiles">{tiles.map(([v, l]) => <section key={l} className="panel stat"><b>{v}</b><span>{l}</span></section>)}</div>
        <section className="panel">
          <div className="panel-h"><h3>Needs you</h3><span className="dim" style={{ fontSize: 12.5 }}>{at ? `Updated ${at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : ''}</span></div>
          {!needs.length ? <div className="panel-b muted">Nothing is waiting on you.</div> : (
            <div className="cmd-needs">{needs.map((x) => (
              <a key={x.label} href={x.to} className="cmd-need"><span className={`chip ${x.tone || ''}`}>{x.n}</span><span className="grow">{x.label}</span><Icon name="chevron" size={16} /></a>
            ))}</div>
          )}
        </section>
        <section className="panel">
          <div className="panel-h"><h3>Go to</h3></div>
          <div className="cmd-jumps">{JUMPS.filter(([, , , min]) => !min || RANK[user.role] >= RANK[min]).map(([to, label, icon]) => (
            <a key={to} href={to} className="cmd-jump"><Icon name={icon} size={20} /><span>{label}</span></a>
          ))}</div>
        </section>
        <p className="dim" style={{ fontSize: 12.5, textAlign: 'center' }}>Refreshes every minute. The back office locks after a while without use; sign in here again, or use your PIN.</p>
      </main>
    </div>
  );
}
