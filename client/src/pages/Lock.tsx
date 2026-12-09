import { useCallback, useEffect, useRef, useState } from 'react';
import { gsap } from 'gsap';
import Aurora from '../bits/Aurora';
import SplitText from '../bits/SplitText';
import ShinyText from '../bits/ShinyText';
import { api, setLoc, money } from '../lib';
import { Puck } from '../ui';

export function PinPad({ value, onChange, onSubmit, max = 8, disabled }: { value?: any; onChange?: any; onSubmit?: any; max?: any; disabled?: any; }) {
  const press = useCallback((k) => {
    if (disabled) return;
    if (k === 'del') onChange(value.slice(0, -1));
    else if (k === 'ok') onSubmit();
    else if (value.length < max) onChange(value + k);
  }, [value, onChange, onSubmit, max, disabled]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.target.tagName === 'INPUT') return;
      if (/^\d$/.test(e.key)) press(e.key);
      else if (e.key === 'Backspace') press('del');
      else if (e.key === 'Enter') press('ok');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [press]);

  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'del', '0', 'ok'];
  return (
    <div className="keypad" role="group" aria-label="PIN keypad">
      {keys.map((k) => (
        <button key={k} type="button" className={`key ${k.length > 1 ? 'fn' : ''}`} onClick={() => press(k)} disabled={disabled}
          aria-label={k === 'del' ? 'Delete' : k === 'ok' ? 'Unlock' : k}>
          {k === 'del' ? 'Delete' : k === 'ok' ? 'Unlock' : k}
        </button>
      ))}
    </div>
  );
}

/* ---------- PIN auto-submit ----------
   PINs can be 4 to 8 digits, so the pad can't know when one is finished. This device remembers the lengths
   that have worked here: at the longest one it submits right away; at a shorter one (or a new length) it
   waits a moment for more digits. The Unlock key still works. */
const LENS_KEY = 'bh_pin_lens';
export const pinLens = (): number[] => { try { const a = JSON.parse(localStorage.getItem(LENS_KEY) || '[]'); return Array.isArray(a) ? a.filter((n) => n >= 4 && n <= 8) : []; } catch { return []; } };
export const rememberPinLen = (n: number) => { try { const a = [...new Set([...pinLens(), n])].sort(); localStorage.setItem(LENS_KEY, JSON.stringify(a)); } catch { /* private mode */ } };
/** How long to wait before auto-submitting a PIN of this length: 0 = now, null = don't. */
export function autoDelay(len: number, lens = pinLens()): number | null {
  if (len < 4) return null;
  if (len >= 8) return 0;
  const top = lens.length ? Math.max(...lens) : 0;
  if (len === top) return 0;
  return lens.includes(len) || len > top ? 900 : 1600;
}
export function useAutoSubmit(value: string, submit: () => void, { enabled = true, exact = 0 }: { enabled?: boolean; exact?: number } = {}) {
  const fn = useRef(submit); fn.current = submit;
  useEffect(() => {
    if (!enabled) return undefined;
    const d = exact ? (value.length === exact ? 0 : null) : autoDelay(value.length);
    if (d === null) return undefined;
    const t = setTimeout(() => fn.current(), d);
    return () => clearTimeout(t);
  }, [value, enabled, exact]);
}

const hm = (h: number) => `${Math.floor(h)}h ${String(Math.round((h % 1) * 60)).padStart(2, '0')}m`;
const dayName = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const clockTime = (t: string) => { const [h, m] = t.split(':').map(Number); return new Date(2000, 0, 1, h, m).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); };
const ACTION_LABEL: Record<string, string> = { in: 'Clock in', out: 'Clock out', break_start: 'Start break', break_end: 'End break' };

/** Lock screen: after a PIN in "Clock in or out" mode, this panel shows the person's own time card. */
export function TimeCardPanel({ pin, first, onClose }: { pin: string; first: any; onClose: () => void }) {
  const [d, setD] = useState<any>(first);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [done, setDone] = useState<any>(null);
  const [mgr, setMgr] = useState<{ message: string; pin: string } | null>(null);
  const idle = useRef<any>(null);
  const poke = useCallback((ms = 45000) => { clearTimeout(idle.current); idle.current = setTimeout(onClose, ms); }, [onClose]);
  useEffect(() => { poke(); return () => clearTimeout(idle.current); }, [poke]);
  useEffect(() => { const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); }; window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, [onClose]);

  const act = async (action: string, managerPin?: string) => {
    if (busy) return; setBusy(true); setMsg(''); poke();
    try {
      const r = await api('/auth/timecard', { method: 'POST', body: { pin, action, ...(managerPin ? { managerPin } : {}) } });
      setD(r); setMgr(null);
      const res = r.result || {};
      setDone({ action: res.action, text: res.action === 'in' ? `You're clocked in${res.lateMinutes ? `, ${res.lateMinutes} min after your start time` : ''}. Have a good shift.`
        : res.action === 'out' ? `You're clocked out after ${hm(res.hours || 0)}. See you next time.`
        : res.action === 'break_start' ? 'Break started. Enjoy it.' : `Welcome back${res.breakMinutes ? ` after ${res.breakMinutes} min` : ''}.` });
      poke(res.action === 'out' ? 10000 : 20000);
    } catch (e: any) {
      if (e.data?.needsManager && action === 'in') setMgr({ message: e.message, pin: '' });
      else setMsg(e.message);
    } finally { setBusy(false); }
  };

  const c = d.card || {}; const x = d.extra || {};
  const est = x.hourlyCents > 0 ? Math.round(c.weekHours * x.hourlyCents) : 0;
  return (
    <div className="tc-panel" onPointerDown={() => poke()} role="dialog" aria-label={`${d.firstName}'s time card`}>
      <div className="tc-head">
        <div>
          <h2>Hi, {d.firstName}</h2>
          <div className="muted">{c.clockedIn ? (c.onBreak ? 'On break' : `On the clock since ${new Date(`${c.since.replace(' ', 'T')}Z`).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`) : 'Not clocked in'}{c.breakMinutes ? `, ${c.breakMinutes} min of breaks` : ''}</div>
        </div>
        <button type="button" className="btn ghost sm" onClick={onClose}>Done</button>
      </div>

      {done && <div className="tc-done" role="status">{done.text}{done.action === 'in' && d.notes?.length > 0 && <div className="tc-notes">{d.notes.map((n: any, i: number) => <p key={i}><b>{n.name?.split(' ')[0]}:</b> {n.body}</p>)}</div>}</div>}
      {d.otWarn && !c.clockedIn && <div className="tc-warn">{d.otWarn}</div>}
      {mgr ? (
        <div className="tc-mgr">
          <p>{mgr.message}</p>
          <div className="dots">{Array.from({ length: Math.max(4, mgr.pin.length) }).map((_, i) => <i key={i} className={i < mgr.pin.length ? 'on' : ''} />)}</div>
          <PinPad value={mgr.pin} onChange={(v: string) => setMgr({ ...mgr, pin: v })} onSubmit={() => mgr.pin.length >= 4 && act('in', mgr.pin)} disabled={busy} />
          <button type="button" className="btn ghost sm" onClick={() => setMgr(null)}>Cancel</button>
        </div>
      ) : (
        <div className="tc-actions">
          {(d.choices || []).map((a: string) => <button key={a} type="button" className={`btn lg ${a === 'in' || a === 'out' ? 'primary' : ''}`} disabled={busy} onClick={() => act(a)}>{ACTION_LABEL[a] || a}</button>)}
        </div>
      )}
      {msg && <div className="lock-msg" role="alert">{msg}</div>}

      <div className="tc-grid">
        <section className="tc-box">
          <h3>Hours</h3>
          <div className="tc-stats">
            <div><b>{hm(c.todayHours || 0)}</b><span>today</span></div>
            <div><b>{hm(c.weekHours || 0)}</b><span>this week</span></div>
            {c.overtimeHours > 0 ? <div className="warn"><b>{hm(c.overtimeHours)}</b><span>overtime</span></div> : <div><b>{hm(Math.max(0, (c.overtimeAt || 40) - (c.weekHours || 0)))}</b><span>to overtime</span></div>}
            {est > 0 && <div><b>{money(est)}</b><span>est. pay this week</span></div>}
          </div>
          {c.recent?.length > 0 && <table className="list tc-table"><tbody>{c.recent.map((s: any, i: number) => (
            <tr key={i}><td>{dayName(s.in.slice(0, 10))}</td><td>{new Date(`${s.in.replace(' ', 'T')}Z`).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} to {new Date(`${s.out.replace(' ', 'T')}Z`).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</td><td className="num">{hm(s.hours)}</td></tr>
          ))}</tbody></table>}
        </section>
        <section className="tc-box">
          <h3>My schedule</h3>
          {x.upcoming?.length ? <table className="list tc-table"><tbody>{x.upcoming.map((s: any, i: number) => (
            <tr key={i}><td>{dayName(s.day)}</td><td>{clockTime(s.start)} to {clockTime(s.end)}</td><td className="muted">{s.position}</td></tr>
          ))}</tbody></table> : <p className="muted">No shifts scheduled in the next two weeks.</p>}
        </section>
        {(x.timeOff?.length > 0 || x.gear?.length > 0 || x.quizzes?.length > 0) && (
          <section className="tc-box">
            <h3>For you</h3>
            {x.timeOff?.map((t: any) => <p key={`t${t.id}`}>Time off {dayName(t.start_date)}{t.end_date !== t.start_date ? ` to ${dayName(t.end_date)}` : ''}: <b>{t.status === 'approved' ? 'approved' : 'waiting for a manager'}</b></p>)}
            {x.gear?.length > 0 && <p>You have: {x.gear.map((g: any) => g.name).join(', ')}. Return it before you leave.</p>}
            {x.quizzes?.length > 0 && <p>Quizzes to take: {x.quizzes.map((q: any) => q.title).join(', ')}. Open the command center, then Back office.</p>}
          </section>
        )}
      </div>
      <p className="muted tc-foot">This closes by itself after a minute. Nobody stays signed in.</p>
    </div>
  );
}

export default function Lock({ business, onUnlocked }: { business?: any; onUnlocked?: any; }) {
  const [pin, setPin] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [lockedFor, setLockedFor] = useState(0);
  const [mode, setMode] = useState('unlock');
  const [ticket, setTicket] = useState(null); // two-step: { ticket, name }
  const [recovery, setRecovery] = useState('');
  const [useRecovery, setUseRecovery] = useState(false);
  const [ok, setOk] = useState('');
  const [locs, setLocs] = useState(null);
  const [card, setCard] = useState<{ pin: string; data: any } | null>(null);
  useEffect(() => { api('/public/locations').then(setLocs).catch(() => {}); }, []);
  const dotsRef = useRef<any>(null);

  useEffect(() => {
    if (!lockedFor) return;
    const t = setInterval(() => setLockedFor((s) => Math.max(0, s - 1)), 1000);
    return () => clearInterval(t);
  }, [lockedFor]);

  const submit = async () => {
    if (busy || lockedFor) return;
    if (ticket ? (useRecovery ? recovery.length < 10 : pin.length !== 6) : pin.length < 4) return;
    setBusy(true); setMsg(''); setOk('');
    try {
      if (mode === 'clock') {
        const r = await api('/auth/timecard', { method: 'POST', body: { pin } });
        rememberPinLen(pin.length);
        setCard({ pin, data: r }); setPin('');
        return;
      }
      if (ticket) {
        const { user } = await api('/auth/2fa', { method: 'POST', body: { ticket: ticket.ticket, code: useRecovery ? recovery : pin } });
        onUnlocked(user); return;
      }
      const r = await api('/auth/login', { method: 'POST', body: { pin } });
      rememberPinLen(pin.length);
      if (r.needs2fa) { setTicket({ ticket: r.ticket, name: r.name }); setPin(''); return; }
      onUnlocked(r.user);
    } catch (e) {
      setPin(''); setRecovery('');
      if (e.data?.deviceApproval) { setMsg(`This device needs the owner's approval. Ask them to approve code ${e.data.code} in Security.`); return; }
      if (ticket && !e.data?.needs2fa) setTicket(null);
      setMsg(e.data?.remaining > 0 ? `Wrong PIN. ${e.data.remaining} tries left before this terminal locks.` : e.message);
      if (e.data?.lockedFor) setLockedFor(e.data.lockedFor);
      gsap.fromTo(dotsRef.current, { x: 0 }, { keyframes: { x: [-14, 12, -9, 6, -3, 0] }, duration: 0.45, ease: 'power2.out' });
    } finally { setBusy(false); }
  };

  useAutoSubmit(pin, submit, { enabled: !busy && !lockedFor && !card && !(ticket && useRecovery), exact: ticket ? 6 : 0 });

  return (
    <div className="lock">
      <div className="lock-bg"><Aurora colorStops={[business?.accent || '#ffb020', '#3a2a6b', business?.accent || '#ffb020']} amplitude={0.8} blend={0.6} speed={0.5} mouseInteraction={false} /></div>
      {card ? <TimeCardPanel pin={card.pin} first={card.data} onClose={() => { setCard(null); setMode('unlock'); }} /> : (
      <div className="lock-card">
        <Puck state="buzzed" size={46} />
        <SplitText text={business?.name || 'BuzzHub'} tag="h1" splitType="chars" delay={28} duration={0.9} trigger="load" />
        <ShinyText text={lockedFor ? `Terminal locked for ${lockedFor}s` : ticket ? `${ticket.name}, enter the 6-digit code from your authenticator app` : mode === 'clock' ? 'Enter your PIN to clock in or out' : 'Enter your PIN to open the command center'} color="#8c8fa0" shineColor="#ece8df" speed={3} />
        <div className="dots" ref={dotsRef} aria-live="polite" aria-label={`${pin.length} digits entered`}>
          {Array.from({ length: Math.max(ticket ? 6 : 4, pin.length) }).map((_, i) => <i key={i} className={i < pin.length ? 'on' : ''} />)}
        </div>
        {ticket && useRecovery ? (
          <form className="stack" style={{ width: '100%' }} onSubmit={(e) => { e.preventDefault(); submit(); }}>
            <input className="input" value={recovery} onChange={(e) => setRecovery(e.target.value.trim().toLowerCase())} placeholder="Recovery code" maxLength={12} autoFocus aria-label="Recovery code" style={{ textAlign: 'center', fontSize: 18, letterSpacing: 2 }} />
            <button className="btn primary block" disabled={recovery.length < 10}>Unlock</button>
          </form>
        ) : <PinPad value={pin} onChange={(v) => { setPin(v); setMsg(''); }} onSubmit={submit} disabled={busy || lockedFor > 0} max={ticket ? 6 : 8} />}
        <div className="lock-msg" role="alert" style={ok ? { color: 'var(--seated)' } : undefined}>{ok || msg}</div>
        {locs?.locations.length > 0 && !ticket && (
          <select className="input" style={{ maxWidth: 300 }} value={locs.current} onChange={(e) => { setLoc(e.target.value); window.location.reload(); }} aria-label="Which location is this terminal at?">
            {locs.locations.map((l) => <option key={l.slug} value={l.slug}>This terminal is at {l.name}</option>)}
          </select>
        )}
        {ticket ? (
          <div className="row">
            <button type="button" className="btn ghost sm" onClick={() => setUseRecovery(!useRecovery)}>{useRecovery ? 'Use the app code' : 'Lost your phone? Use a recovery code'}</button>
            <button type="button" className="btn ghost sm" onClick={() => { setTicket(null); setPin(''); setUseRecovery(false); }}>Start over</button>
          </div>
        ) : (
        <div className="seg" role="group" aria-label="What the PIN does">
          <button type="button" aria-pressed={mode === 'unlock'} onClick={() => setMode('unlock')}>Open command center</button>
          <button type="button" aria-pressed={mode === 'clock'} onClick={() => setMode('clock')}>Clock in or out</button>
        </div>
        )}
        <p className="muted lock-hint">{mode === 'clock' ? 'Your time card opens as soon as your PIN is in.' : 'No need to press Unlock: it opens when your PIN is in.'}</p>
      </div>
      )}
    </div>
  );
}
