// The Command Center from outside the store (/command): owners and managers sign in with their own email and
// password, then get a phone-friendly overview of today and what needs them, with links into the full back office.
import { useEffect, useState } from 'react';
import { api, money, setLoc } from '../lib';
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
    const link = document.querySelector('link[rel=manifest]') as HTMLLinkElement | null;
    const prev = link?.getAttribute('href');
    if (link) link.setAttribute('href', '/command.webmanifest');
    api('/public/business').then((b) => { setBusiness(b); if (b?.name) document.title = `${b.name} · Command Center`; }).catch(() => {});
    api('/auth/me').then((r) => setUser(r.user)).catch(() => setUser(null));
    return () => { if (link && prev) link.setAttribute('href', prev); };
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

const SOURCE: Record<string, string> = { staff: 'In store', table: 'Table QR', guest: 'Waitlist pre-order', online: 'Online', delivery: 'Delivery' };
const pct = (now: number, before: number) => (before ? Math.round(((now - before) * 100) / before) : null);

function Change({ now, before, label }: { now: number; before: number; label: string }) {
  const p = pct(now, before);
  if (p === null) return <small className="dim">{now ? `nothing ${label}` : ` `}</small>;
  return <small className={p >= 0 ? 'cmd-up' : 'cmd-down'}>{p >= 0 ? '▲' : '▼'} {Math.abs(p)}% vs {label}</small>;
}

function Switch({ on, label, sub, onClick, busy }: { on: boolean; label: string; sub: string; onClick: () => void; busy?: boolean }) {
  return (
    <button className={`cmd-switch ${on ? 'on' : ''}`} role="switch" aria-checked={on} onClick={onClick} disabled={busy}>
      <span className="sw"><i /></span><span><b>{label}</b><small>{sub}</small></span>
    </button>
  );
}

function Overview({ business, user, onOut }: { business: any; user: User; onOut: () => void }) {
  const [d, setD] = useState<any>(null);
  const [at, setAt] = useState<Date | null>(null);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const isOwner = user.role === 'owner';
  const load = async () => {
    const [ov, locs, dash, shifts, slog, fair, contracts, meters, dons, rates, noshows, subs, hours, pace] = await Promise.all([
      safe(api('/staff/command/overview')), safe(api('/staff/locations')), safe(api('/staff/dashboard')), safe(api('/staff/shifts')), safe(api('/staff/service-log')), safe(api('/staff/fair-schedule')), safe(api('/staff/supplier-contracts')),
      safe(api('/staff/meters')), safe(api('/staff/donations')), isOwner ? safe(api('/staff/pay-rates')) : null, safe(api('/staff/no-shows')), safe(api('/staff/substitutions')), safe(api('/staff/hours-wanted')), safe(api('/staff/watch-alerts/pace')),
    ]);
    setD({ ov, locs, dash, shifts, slog, fair, contracts, meters, dons, rates, noshows, subs, hours, pace }); setAt(new Date());
  };
  useEffect(() => { load(); const t = setInterval(load, 60_000); return () => clearInterval(t); }, []);
  const act = async (key: string, fn: () => Promise<any>, done: string) => {
    setBusy(key); setMsg('');
    try { await fn(); setMsg(done); await load(); } catch (e: any) { setMsg(e?.message || 'That did not work'); } finally { setBusy(''); }
  };
  const out = () => api('/auth/logout', { method: 'POST' }).finally(onOut);
  if (!d) return <div className="cmd"><div className="muted" style={{ padding: 40, textAlign: 'center' }}>Loading…</div></div>;
  const cur = business?.currency || 'USD';
  const m = (c: number) => money(c, cur);
  const ov = d.ov;
  const S = ov?.sales;
  const labor = d.shifts?.laborTodayCents;
  const salesToday = S?.today.cents ?? d.dash?.salesCents ?? 0;
  const needs: Need[] = [
    { n: ov?.products.soldOut || 0, label: 'menu items sold out but still on the menu', to: '/inventory', tone: 'rose' },
    { n: ov?.products.low || 0, label: 'menu items running low', to: '/inventory', tone: 'amber' },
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
  const live: [string, string][] = [
    [String(ov?.openOrders ?? d.dash?.openOrders ?? '-'), 'open orders'], [String(d.shifts?.onNow?.length ?? '-'), 'on the clock'],
    [labor !== null && labor !== undefined && salesToday ? `${Math.round((labor * 1000) / salesToday) / 10}%` : '-', 'labor today'],
    [d.dash?.tipsCents !== undefined ? m(d.dash.tipsCents) : '-', 'tips today'], [String(d.dash?.coversToday ?? '-'), 'guests seated'],
    [d.dash?.rating7 ? `${d.dash.rating7}★` : '-', 'rating, 7 days'],
  ];
  const max = Math.max(1, ...(ov?.days || []).map((x: any) => x.cents));
  const chanTotal = (ov?.channels || []).reduce((a: number, x: any) => a + x.cents, 0) || 1;
  const on = ov?.online;
  const paused = on?.level === 'paused';
  const P = ov?.products;
  const itemRow = (x: any, kind: 'off' | 'sold' | 'low') => (
    <div key={`${kind}${x.id}`} className="cmd-item">
      <span className="grow"><b>{x.name}</b><small className="dim"> · {x.category} · {m(x.priceCents)}{kind !== 'off' && x.stock !== null ? ` · ${x.stock} left` : ''}</small></span>
      {kind === 'off'
        ? <button className="btn sm" disabled={busy === `i${x.id}`} onClick={() => act(`i${x.id}`, () => api(`/staff/menu/${x.id}`, { method: 'PUT', body: { active: true } }), `${x.name} is back on the menu`)}>Turn on</button>
        : <button className="btn sm ghost" disabled={busy === `i${x.id}`} onClick={() => act(`i${x.id}`, () => api(`/staff/menu/${x.id}`, { method: 'PUT', body: { active: false } }), `${x.name} is off the menu`)}>Take off</button>}
    </div>
  );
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
        <div className="cmd-date"><span className="dim">{new Date().toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })}</span><h1>Overview</h1></div>
        {ov && (
          <div className="cmd-switches">
            <Switch on={on.enabled} busy={busy === 'online'} label="Online ordering" sub={on.enabled ? 'Taking orders online' : 'Off: guests cannot order online'}
              onClick={() => act('online', () => api('/staff/settings', { method: 'PUT', body: { online_enabled: on.enabled ? '0' : '1' } }), on.enabled ? 'Online ordering is off' : 'Online ordering is on')} />
            <Switch on={on.enabled && !paused} busy={busy === 'pause'} label={paused ? 'Paused' : 'Kitchen open to online'}
              sub={!on.enabled ? 'Online ordering is off' : paused ? (on.manual && on.until ? `Until ${new Date(`${on.until.replace(' ', 'T')}Z`).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : on.reason || 'Kitchen is behind') : on.level === 'busy' ? 'Busy: pickup times pushed back' : 'Tap to pause for 30 minutes'}
              onClick={() => act('pause', () => api('/staff/rush/pause', { method: 'POST', body: { minutes: paused ? 0 : 30 } }), paused ? 'Online orders resumed' : 'Online orders paused for 30 minutes')} />
          </div>
        )}
        {msg && <div className="cmd-msg">{msg}</div>}
        {S && (
          <div className="cmd-tiles">
            <section className="panel stat"><span>Sales today</span><b>{m(S.today.cents)}</b><Change now={S.today.cents} before={S.yesterday.cents} label="yesterday" /></section>
            <section className="panel stat"><span>Last 7 days</span><b>{m(S.week.cents)}</b><Change now={S.week.cents} before={S.weekBefore.cents} label="the 7 before" /></section>
            <section className="panel stat"><span>Last 30 days</span><b>{m(S.month.cents)}</b><Change now={S.month.cents} before={S.monthBefore.cents} label="the 30 before" /></section>
            <section className="panel stat"><span>Average check, 30 days</span><b>{m(S.avgCheckCents)}</b><small className="dim">{S.month.checks} checks paid</small></section>
          </div>
        )}
        {d.pace?.behind && <a href="/watch-alerts" className="cmd-need"><span className="chip rose">{d.pace.ratio}%</span><span className="grow">Sales are running at {d.pace.ratio}% of a normal {d.pace.weekday} so far</span><Icon name="chevron" size={16} /></a>}
        <div className="cmd-grid">
          {ov && (
            <section className="panel">
              <div className="panel-h"><h3>Sales, last 14 days</h3><span className="dim" style={{ fontSize: 12.5 }}>{S.today.checks} checks today</span></div>
              <div className="cmd-bars">{ov.days.map((x: any) => (
                <div key={x.d} className={`cmd-bar ${x.d === ov.today ? 'today' : ''}`} title={`${x.d}: ${m(x.cents)}, ${x.checks} checks`}>
                  <span style={{ height: `${Math.max(x.cents ? 3 : 0, (x.cents / max) * 100)}%` }} /><small>{x.d.slice(8)}</small>
                </div>
              ))}</div>
              {ov.channels.length > 0 && (
                <div className="cmd-chan">{ov.channels.map((c: any) => (
                  <span key={c.source} className="chip">{SOURCE[c.source] || c.source}: {m(c.cents)} · {Math.round((c.cents * 100) / chanTotal)}%</span>
                ))}</div>
              )}
            </section>
          )}
          {ov && (
            <section className="panel">
              <div className="panel-h"><h3>Best sellers, 30 days</h3><span className="dim" style={{ fontSize: 12.5 }}>{ov.customers.total} customers · {ov.customers.new30} new</span></div>
              {!ov.top.length ? <div className="panel-b muted">No sales yet.</div> : (
                <div className="cmd-top">{ov.top.map((t: any, i: number) => <div key={t.name}><span className="dim">{i + 1}</span><span className="grow">{t.name}</span><b>{t.qty}</b><small className="dim">sold</small></div>)}</div>
              )}
            </section>
          )}
        </div>
        {P && (
          <section className="panel">
            <div className="panel-h"><h3>Products</h3><a className="dim" style={{ fontSize: 12.5 }} href="/menu">Edit menu</a></div>
            <div className="cmd-pcounts">
              <div><b>{P.active}</b><span>on the menu</span></div>
              <div className={P.off ? 'warn' : ''}><b>{P.off}</b><span>turned off</span></div>
              <div className={P.soldOut ? 'bad' : ''}><b>{P.soldOut}</b><span>sold out</span></div>
              <div className={P.low ? 'warn' : ''}><b>{P.low}</b><span>running low</span></div>
            </div>
            {P.soldOutItems.length + P.lowItems.length + P.offItems.length === 0
              ? <div className="panel-b muted">Every product is on and in stock.</div>
              : (
                <div className="cmd-items">
                  {P.soldOutItems.length > 0 && <h4>Sold out</h4>}{P.soldOutItems.map((x: any) => itemRow(x, 'sold'))}
                  {P.lowItems.length > 0 && <h4>Running low</h4>}{P.lowItems.map((x: any) => itemRow(x, 'low'))}
                  {P.offItems.length > 0 && <h4>Turned off</h4>}{P.offItems.map((x: any) => itemRow(x, 'off'))}
                </div>
              )}
          </section>
        )}
        {d.locs?.locations?.length > 1 && (
          <section className="panel">
            <div className="panel-h"><h3>Your locations</h3><a className="dim" style={{ fontSize: 12.5 }} href="/locations">All locations</a></div>
            <div className="cmd-locs">{d.locs.locations.map((l: any) => (
              <div key={l.slug} className={`cmd-loc ${l.slug === d.locs.current ? 'on' : ''}`}>
                <div className="grow"><b>{l.name}</b><small className="dim">{l.orders} checks · {l.openOrders} open · {l.onClock} on the clock{l.rating7 ? ` · ${l.rating7}★` : ''}</small></div>
                <b>{money(l.salesCents, l.currency || cur)}</b>
                {l.slug === d.locs.current ? <span className="chip teal">Showing</span> : <button className="btn sm" disabled={busy === `l${l.slug}`} onClick={() => act(`l${l.slug}`, async () => { await api('/staff/locations/switch', { method: 'POST', body: { slug: l.slug } }); setLoc(l.slug); window.location.reload(); }, `Switched to ${l.name}`)}>Show</button>}
              </div>
            ))}</div>
          </section>
        )}
        {ov && (
          <div className="cmd-grid two">
            <section className="panel">
              <div className="panel-h"><h3>Last close</h3><a className="dim" style={{ fontSize: 12.5 }} href="/checklists">Checklists</a></div>
              <div className="cmd-close">
                {!ov.close.day ? <p className="muted">No closing checklist has been started yet.</p> : ov.close.checklists.map((c: any) => (
                  <div key={c.name} className="cmd-item"><span className="grow"><b>{c.name}</b><small className="dim"> · {new Date(`${ov.close.day}T12:00:00`).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}</small></span>
                    {c.completedAt ? <span className="chip teal">Done{c.by ? ` by ${c.by.split(' ')[0]}` : ''}</span> : <span className="chip amber">{c.done}/{c.total} done</span>}</div>
                ))}
                <div className="cmd-item"><span className="grow"><b>Cash drawer</b>{ov.close.drawer && <small className="dim"> · {new Date(`${ov.close.drawer.closedAt.replace(' ', 'T')}Z`).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}{ov.close.drawer.by ? ` · ${ov.close.drawer.by.split(' ')[0]}` : ''}</small>}</span>
                  {!ov.close.drawer ? <span className="dim">Not closed yet</span> : ov.close.drawer.diffCents === 0 ? <span className="chip teal">Even</span> : <span className={`chip ${Math.abs(ov.close.drawer.diffCents) >= 500 ? 'rose' : 'amber'}`}>{ov.close.drawer.diffCents > 0 ? 'Over' : 'Short'} {m(Math.abs(ov.close.drawer.diffCents))}</span>}</div>
                <div className="cmd-item"><span className="grow"><b>Temperatures</b><small className="dim"> · last 24 hours</small></span>{ov.close.tempsOut24h ? <span className="chip rose">{ov.close.tempsOut24h} out of range</span> : <span className="chip teal">All in range</span>}</div>
              </div>
            </section>
            <section className="panel">
              <div className="panel-h"><h3>Price rules</h3><a className="dim" style={{ fontSize: 12.5 }} href="/deals">Edit</a></div>
              <div className="cmd-close">
                {!ov.priceRules.length ? <p className="muted">No happy hour or other price rules yet.</p> : ov.priceRules.map((r: any) => (
                  <div key={r.id} className="cmd-item"><span className="grow"><b>{r.name}</b><small className="dim"> · {r.start}–{r.end} · {r.kind === 'pct' ? `${r.value}% off` : r.kind === 'amount' ? `${m(r.value)} off` : `${m(r.value)} each`}</small>{r.live && <span className="chip teal" style={{ marginLeft: 6 }}>Running now</span>}</span>
                    <button className={`btn sm ${r.on ? 'ghost' : ''}`} disabled={busy === `r${r.id}`} onClick={() => act(`r${r.id}`, () => api(`/staff/command/price-rules/${r.id}/active`, { method: 'POST', body: { on: !r.on } }), `${r.name} is ${r.on ? 'off' : 'on'}`)}>{r.on ? 'Turn off' : 'Turn on'}</button></div>
                ))}
              </div>
            </section>
          </div>
        )}
        <div className="cmd-tiles six">{live.map(([v, l]) => <section key={l} className="panel stat"><span>{l}</span><b>{v}</b></section>)}</div>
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
        <p className="dim" style={{ fontSize: 12.5, textAlign: 'center' }}>Refreshes every minute. Add this page to your home screen to use it like an app.</p>
      </main>
    </div>
  );
}
