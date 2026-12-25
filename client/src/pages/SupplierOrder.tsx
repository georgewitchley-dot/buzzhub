// Round 62: the supplier's order page (/supplier-order/:token, the "Confirm the order" link in the order email). Shows
// the business, the order number, what to send (no prices) and the expected delivery day. The supplier taps "Confirm"
// or changes the date (not in the past) with an optional note (POST /api/supplier-order/:token/confirm). Once the
// order is received or cancelled the link says so (410).
import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { api, applyAccent } from '../lib';

const longDay = (d: string) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString([], { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }) : '');

export default function SupplierOrder() {
  const { token } = useParams();
  const [v, setV] = useState<any>(null);
  const [err, setErr] = useState('');
  const [changing, setChanging] = useState(false);
  const [date, setDate] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [done, setDone] = useState('');
  useEffect(() => { api(`/supplier-order/${token}`).then((x) => { setV(x); applyAccent(x.business.accent); }).catch((e) => setErr(e.message)); }, [token]);
  if (!v) return <div className="guest"><main className="guest-in">{err && <h1>{err}</h1>}</main></div>;
  const send = async (withDate: boolean) => {
    setBusy(true); setMsg('');
    try {
      const r = await api(`/supplier-order/${token}/confirm`, { method: 'POST', body: { ...(withDate ? { date } : {}), note } });
      setV(r); setDone(r.text); setChanging(false); setNote('');
    } catch (e: any) { setMsg(e.message); }
    setBusy(false);
  };
  const c = v.confirmed;
  return (
    <div className="guest">
      <main className="guest-in" style={{ maxWidth: 560 }}>
        <span className="muted">{v.business.name}</span>
        <h1 style={{ marginBottom: 4 }}>Order {v.number}</h1>
        {v.supplier && <div className="muted" style={{ marginBottom: 12 }}>For {v.supplier}</div>}
        <div className="card stack" style={{ width: '100%', textAlign: 'left' }}>
          <table className="list" style={{ width: '100%' }}><thead><tr><th>Item</th><th className="num">Quantity</th></tr></thead><tbody>
            {v.lines.map((l: any, i: number) => <tr key={i}><td>{l.item}</td><td className="num">{l.qty} {l.unit}</td></tr>)}
          </tbody></table>
          {v.notes && <div style={{ fontSize: 14 }}><b>Notes:</b> {v.notes}</div>}
          <div style={{ fontSize: 15 }}>{v.expectedOn ? <>Please deliver by <b>{longDay(v.expectedOn)}</b>.</> : 'No delivery date was set. You can give one below.'}</div>
        </div>

        {done && <div className="card" style={{ width: '100%', marginTop: 12, textAlign: 'left', borderColor: 'var(--accent)' }}><b>{done}</b></div>}
        {c && !done && <div className="card" style={{ width: '100%', marginTop: 12, textAlign: 'left' }}>
          <b>You confirmed this order{c.date ? ` for ${longDay(c.date)}` : ''}.</b>
          {c.note && <div className="muted" style={{ fontSize: 14 }}>Your note: {c.note}</div>}
          <div className="muted" style={{ fontSize: 13.5 }}>Something changed? You can send a new date below.</div>
        </div>}

        <div className="card stack" style={{ width: '100%', marginTop: 12, textAlign: 'left' }}>
          {!changing ? <>
            <label className="field"><span>Note for {v.business.name} (optional)</span><textarea className="input" rows={2} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} /></label>
            {msg && <div className="lock-msg">{msg}</div>}
            <button className="btn primary lg block" disabled={busy} onClick={() => send(false)}>{busy ? 'Sending…' : v.expectedOn ? `Confirm for ${longDay(v.expectedOn)}` : 'Confirm the order'}</button>
            <button className="btn lg block" onClick={() => { setChanging(true); setDate(v.expectedOn && v.expectedOn >= v.today ? v.expectedOn : v.today); setMsg(''); }}>Change the date</button>
          </> : <>
            <label className="field"><span>When can you deliver?</span><input className="input" type="date" min={v.today} value={date} onChange={(e) => setDate(e.target.value)} /></label>
            <label className="field"><span>Note (optional)</span><textarea className="input" rows={2} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} placeholder="For example: the truck comes after 10am" /></label>
            {msg && <div className="lock-msg">{msg}</div>}
            <button className="btn primary lg block" disabled={busy || !date} onClick={() => send(true)}>{busy ? 'Sending…' : 'Confirm with this date'}</button>
            <button className="btn ghost block" onClick={() => setChanging(false)}>Back</button>
          </>}
        </div>
        <p className="muted" style={{ fontSize: 13, marginTop: 16 }}>Questions? Contact {v.business.name}.</p>
      </main>
    </div>
  );
}
