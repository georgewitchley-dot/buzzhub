import type React from 'react';
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { gsap } from 'gsap';

/* ---------- icons (inline, stroke-based) ---------- */
const P = {
  home: 'M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z',
  list: 'M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01',
  floor: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
  register: 'M4 7h16v13H4zM8 7V4h8v3M8 12h2M14 12h2M8 16h2M14 16h2',
  ticket: 'M4 5h16v4a2 2 0 0 0 0 4v4H4v-4a2 2 0 0 0 0-4zM9 5v12',
  menu: 'M5 4h14v16H5zM9 8h6M9 12h6M9 16h4',
  staff: 'M16 19v-1a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v1M9.5 10a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM21 19v-1a4 4 0 0 0-3-3.9M16 4.1a3 3 0 0 1 0 5.8',
  shield: 'M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z',
  gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
  lock: 'M6 11h12v10H6zM8 11V7a4 4 0 0 1 8 0v4',
  plus: 'M12 5v14M5 12h14',
  bell: 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0',
  qr: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM18 18h2v2h-2zM14 18h2M18 14h2',
  x: 'M6 6l12 12M18 6L6 18',
  more: 'M4 6h16M4 12h16M4 18h10',
  check: 'M5 12l5 5L20 7',
  back: 'M15 18l-6-6 6-6',
  chevron: 'M9 6l6 6-6 6',
  calendar: 'M4 6h16v14H4zM4 10h16M9 3v4M15 3v4',
  chart: 'M4 20V10M10 20V4M16 20v-7M22 20H2',
  pin: 'M12 22s7-6.2 7-12a7 7 0 0 0-14 0c0 5.8 7 12 7 12zM12 12.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z',
  box: 'M3 7l9-4 9 4v10l-9 4-9-4zM3 7l9 4 9-4M12 11v10',
  bag: 'M5 8h14l-1 13H6zM9 8V6a3 3 0 0 1 6 0v2',
  star: 'M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1-5.4-2.9-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z',
  gift: 'M4 11h16v10H4zM2 7h20v4H2zM12 7v14M12 7c-2-3-6-3-6 0M12 7c2-3 6-3 6 0',
  clock: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 6v6l4 2',
  cash: 'M3 7h18v10H3zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 10v.01M18 14v.01',
  flame: 'M12 22c4 0 7-3 7-7 0-4-3-6-4-10-2 2-3 4-3 6-1-1-2-2-2-4-2 2-5 5-5 8 0 4 3 7 7 7z',
  expand: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
  phone: 'M8 2h8a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1zM11 18h2',
  print: 'M6 9V3h12v6M6 18H4v-7h16v7h-2M8 14h8v7H8z',
  glass: 'M7 3h10l-1 8a4 4 0 0 1-8 0zM12 15v6M8 21h8',
};
export function Icon({ name, size }: { name: string; size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={P[name]} />
    </svg>
  );
}

/* ---------- puck (pager LED) ---------- */
export const Puck = ({ state = 'idle', size }: { state?: any; size?: any; }) => <span className="puck" data-state={state} style={size ? { '--size': `${size}px` } : undefined} aria-hidden="true" />;

/* ---------- modal ---------- */
export function Modal({ title, onClose, children, width }: { title?: React.ReactNode; onClose: () => void; children?: React.ReactNode; width?: number }) {
  const ref = useRef<any>(null);
  // Keep the latest onClose without re-running the open animation: parents re-render often (live clocks, data refreshes),
  // and an inline onClose is a new function each time, which used to replay the animation and steal focus (flicker).
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const el = ref.current;
    gsap.fromTo(el, { y: 18, opacity: 0, scale: 0.98 }, { y: 0, opacity: 1, scale: 1, duration: 0.28, ease: 'power3.out' });
    const onKey = (e) => e.key === 'Escape' && closeRef.current?.();
    window.addEventListener('keydown', onKey);
    el.querySelector('input, select, button.primary')?.focus();
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && closeRef.current?.()}>
      <div className="modal" ref={ref} role="dialog" aria-modal="true" aria-label={typeof title === 'string' ? title : undefined} style={width ? { width: `min(${width}px, 100%)` } : undefined}>
        <header><h2>{title}</h2>{onClose && <button className="btn ghost sm" onClick={onClose} aria-label="Close"><Icon name="x" size={18} /></button>}</header>
        {children}
      </div>
    </div>
  );
}

/* ---------- toasts ---------- */
export type Toast = (text: string, kind?: 'ok' | 'err' | 'info' | '' | string) => void;
const ToastCtx = createContext<Toast>(() => {});
export const useToast = () => useContext(ToastCtx);
export function ToastProvider({ children }: { children?: React.ReactNode }) {
  const [items, setItems] = useState<any[]>([]);
  const push = useCallback((text, kind = '') => {
    const id = Math.random().toString(36).slice(2);
    setItems((l) => [...l.slice(-3), { id, text, kind }]);
    setTimeout(() => setItems((l) => l.filter((t) => t.id !== id)), 4200);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {items.map((t) => <div key={t.id} className={`toast ${t.kind}`}>{t.text}</div>)}
      </div>
    </ToastCtx.Provider>
  );
}

/* ---------- manager approval (PIN) for risky actions ---------- */
const ACTION_TEXT = { void: 'void this order', discount: 'give this discount', refund: 'refund this order', cash_close: 'close the cash drawer', comp_over: 'comp past the monthly allowance' };
export function ApprovalHost() {
  const [req, setReq] = useState(null); // { action, resolve }
  const [pin, setPin] = useState('');
  const [err, setErr] = useState('');
  useEffect(() => {
    window.__bhApprove = (action) => new Promise((resolve) => { setPin(''); setErr(''); setReq({ action, resolve }); });
    return () => { delete window.__bhApprove; };
  }, []);
  if (!req) return null;
  const done = (v) => { req.resolve(v); setReq(null); };
  const submit = async (e) => {
    e.preventDefault(); setErr('');
    const loc = (() => { try { return localStorage.getItem('bh_loc') || ''; } catch { return ''; } })();
    const r = await fetch('/api/staff/approve', { method: 'POST', credentials: 'same-origin', headers: { 'X-BuzzHub': '1', 'Content-Type': 'application/json', ...(loc ? { 'X-Location': loc } : {}) }, body: JSON.stringify({ pin, action: req.action }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { setErr(d.error || 'Not approved'); setPin(''); return; }
    done(d.token);
  };
  return (
    <Modal title={req.action === 'comp_over' ? 'Owner approval' : 'Manager approval'} onClose={() => done(null)}>
      <p className="muted" style={{ margin: 0 }}>{req.action === 'comp_over' ? 'The owner needs' : 'A manager or owner needs'} to enter their PIN to {ACTION_TEXT[req.action] || 'do this'}. It's recorded in the security log.</p>
      <form className="stack" onSubmit={submit}>
        <input className="input" type="password" inputMode="numeric" autoComplete="off" pattern="\d{4,8}" value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 8))} placeholder="Manager PIN" aria-label="Manager PIN" style={{ fontSize: 22, letterSpacing: 6, textAlign: 'center', height: 54 }} />
        {err && <div className="lock-msg">{err}</div>}
        <button className="btn primary lg block" disabled={pin.length < 4}>Approve</button>
      </form>
    </Modal>
  );
}
