// The catering client's quote page (/quote/:token, the "See and accept the quote" link): the quote, and "Accept this
// quote" with their typed full name and a tick for "I agree to the quote and its terms". Once accepted it says so; if the
// total changes later the client can accept the new total. When the business asks for acceptance before payment, the
// pay button only shows once the quote is accepted. A quote not yet accepted shows "Valid until <day>"; after that day
// it says the quote has expired and to contact the business, and it can't be accepted.
// When something on the quote changed since the client last looked (or since they accepted), a "What changed since you
// last looked" box lists it above Accept (changes from GET /api/catering-quote/:token).
// Round 61: the dietary needs under the guest count.
// Round 60: the guest count and what it comes to a guest ("For 60 guests · about $18.50 a guest"), and an "Ask for a
// change" box (POST /api/catering-quote/:token/request) with the client's earlier requests and the business's answers.
import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { api, applyAccent, money } from '../lib';
import { DietLine } from './cateringDiet';

const longDay = (d: string) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString([], { year: 'numeric', month: 'long', day: 'numeric' }) : '');
const whenDay = (ts: string) => new Date(`${String(ts).replace(' ', 'T')}Z`).toLocaleDateString([], { month: 'long', day: 'numeric', year: 'numeric' });

export default function CateringQuote() {
  const { token } = useParams();
  const [v, setV] = useState<any>(null);
  const [err, setErr] = useState('');
  const [name, setName] = useState('');
  const [agree, setAgree] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [ask, setAsk] = useState({ message: '', name: '' });
  const [asking, setAsking] = useState(false);
  const [askMsg, setAskMsg] = useState('');
  useEffect(() => { api(`/catering-quote/${token}`).then((x) => { setV(x); applyAccent(x.business.accent); }).catch((e) => setErr(e.message)); }, [token]);
  if (!v) return <div className="guest"><main className="guest-in">{err && <h1>{err}</h1>}</main></div>;
  const m = (c: number) => money(c, v.currency || 'USD');
  const accept = async () => {
    setBusy(true); setMsg('');
    try { setV(await api(`/catering-quote/${token}/accept`, { method: 'POST', body: { name, agree } })); setName(''); setAgree(false); } catch (e: any) { setMsg(e.message); }
    setBusy(false);
  };
  const sendAsk = async () => {
    setAsking(true); setAskMsg('');
    try {
      const r = await api(`/catering-quote/${token}/request`, { method: 'POST', body: { message: ask.message, name: ask.name } });
      setV({ ...v, requests: r.requests }); setAsk({ message: '', name: ask.name }); setAskMsg(r.text);
    } catch (e: any) { setAskMsg(e.message); }
    setAsking(false);
  };
  const acc = v.accepted;
  const current = acc && !acc.changed;
  const canPay = v.payLink && (!v.requireAccept || current);
  return (
    <div className="guest">
      <main className="guest-in" style={{ maxWidth: 560 }}>
        <span className="muted">{v.business.name}</span>
        <h1 style={{ marginBottom: 4 }}>{v.kind === 'quote' ? 'Your quote' : 'Your invoice'}</h1>
        <div className="muted" style={{ marginBottom: 12 }}>{v.event.name} · {longDay(v.event.eventDate)} · No. {v.number}</div>
        <div className="card stack" style={{ width: '100%', textAlign: 'left' }}>
          {v.client.note && <p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{v.client.note}</p>}
          {v.guests > 0 && <div style={{ fontSize: 14 }}>For <b>{v.guests} guest{v.guests === 1 ? '' : 's'}</b>{v.perGuestCents !== null && v.perGuestCents !== undefined ? <> · about {m(v.perGuestCents)} a guest</> : null}</div>}
          <DietLine x={v} style={{ fontSize: 14 }} />
          <table className="list" style={{ width: '100%' }}><tbody>
            {v.lines.map((l: any, i: number) => <tr key={i}><td>{l.label}</td><td className="num">{m(l.amountCents)}</td></tr>)}
            {v.serviceCents > 0 && <tr><td>Service charge ({v.servicePct}%)</td><td className="num">{m(v.serviceCents)}</td></tr>}
            {v.taxCents > 0 && <tr><td>{v.taxLabel}</td><td className="num">{m(v.taxCents)}</td></tr>}
            <tr><td><b>Total</b></td><td className="num"><b>{m(v.totalCents)}</b></td></tr>
            {v.paidCents > 0 && <tr><td>Paid so far</td><td className="num">-{m(v.paidCents)}</td></tr>}
            {v.paidCents > 0 && <tr><td><b>{v.balanceCents > 0 ? 'Balance due' : 'Balance'}</b></td><td className="num"><b>{m(Math.max(0, v.balanceCents))}</b></td></tr>}
          </tbody></table>
          {v.tipText && <div className="muted" style={{ fontSize: 13.5 }}>{v.tipText} (not included in the total, up to you)</div>}
          {v.cancelPolicyText && <div className="muted" style={{ fontSize: 13.5 }}><b>Cancellation policy:</b> {v.cancelPolicyText}</div>}
          {v.deposit.dueCents > 0 && <div style={{ fontSize: 14 }}>Deposit to confirm the booking: <b>{m(v.deposit.dueCents)}</b> ({v.deposit.pct}%), due by {longDay(v.deposit.dueOn)}.</div>}
          {v.validUntil && !v.expired && !acc && <div style={{ fontSize: 14 }}>This quote is valid until <b>{longDay(v.validUntil)}</b>.</div>}
        </div>

        {v.changes?.length > 0 && <div className="card" style={{ width: '100%', marginTop: 12, textAlign: 'left', borderColor: 'var(--accent)' }}>
          <b>What changed since you last looked</b>
          <table className="list" style={{ width: '100%', marginTop: 6 }}><thead><tr><th /><th>Was</th><th>Now</th></tr></thead><tbody>
            {v.changes.map((c: any) => <tr key={c.what}><td>{c.what}</td><td className="num muted">{c.was}</td><td className="num"><b>{c.now}</b></td></tr>)}
          </tbody></table>
        </div>}

        {v.expired && <div className="card" style={{ width: '100%', marginTop: 12, textAlign: 'left' }}>
          <b>This quote has expired</b>
          <div className="muted" style={{ fontSize: 14 }}>It was valid until {longDay(v.validUntil)}. Contact {v.business.name}{v.business.phone ? ` at ${v.business.phone}` : ''} and they will send you a new one.</div>
        </div>}

        {acc && <div className="card" style={{ width: '100%', marginTop: 12, textAlign: 'left' }}>
          {current ? <><b>Accepted. Thank you!</b><div className="muted" style={{ fontSize: 14 }}>Accepted by {acc.name} on {whenDay(acc.at)} for {m(acc.totalCents)}.</div></>
            : <><b>This quote changed since you accepted it.</b><div className="muted" style={{ fontSize: 14 }}>You accepted {m(acc.totalCents)} on {whenDay(acc.at)}. The total is now {m(v.totalCents)}. Please look it over and accept it again below.</div></>}
        </div>}

        {v.canAccept && <div className="card stack" style={{ width: '100%', marginTop: 12, textAlign: 'left' }}>
          <b>Accept this quote</b>
          <label className="field"><span>Your full name</span><input className="input" maxLength={80} autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Ann Sample" /></label>
          <label className="row" style={{ gap: 6, fontSize: 14 }}><input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} />I agree to the quote and its terms</label>
          {msg && <div className="lock-msg">{msg}</div>}
          <button className="btn primary lg block" disabled={busy || name.trim().length < 2 || !agree} onClick={accept}>{busy ? 'Accepting…' : `Accept the quote for ${m(v.totalCents)}`}</button>
        </div>}
        {v.cancelledText && <p style={{ fontWeight: 600 }}>{v.cancelledText}</p>}
        {!v.event.booked && <p className="muted">This event is no longer booked. Questions? Contact {v.business.name}{v.business.phone ? ` at ${v.business.phone}` : ''}.</p>}

        {(v.requests?.length > 0 || v.canRequest) && <div className="card stack" style={{ width: '100%', marginTop: 12, textAlign: 'left' }}>
          <b>Ask for a change</b>
          {(v.requests || []).map((x: any) => <div key={x.id} style={{ fontSize: 14 }}>
            <div className="muted" style={{ fontSize: 12.5 }}>You asked on {whenDay(x.at)}{x.name ? ` (${x.name})` : ''}:</div>
            <div style={{ whiteSpace: 'pre-wrap' }}>{x.message}</div>
            {x.reply ? <div style={{ marginTop: 4, paddingLeft: 10, borderLeft: '3px solid var(--accent)' }}><span className="muted" style={{ fontSize: 12.5 }}>{v.business.name} answered on {whenDay(x.repliedAt)}:</span><div style={{ whiteSpace: 'pre-wrap' }}>{x.reply}</div></div>
              : <div className="muted" style={{ fontSize: 12.5 }}>Waiting for an answer.</div>}
          </div>)}
          {v.canRequest && <>
            <span className="muted" style={{ fontSize: 13.5 }}>Want something different on the menu, the number of guests or the time? Tell us here and we will get back to you.</span>
            <label className="field"><span>What would you like to change?</span><textarea className="input" rows={3} maxLength={1000} value={ask.message} onChange={(e) => setAsk({ ...ask, message: e.target.value })} /></label>
            <label className="field"><span>Your name (optional)</span><input className="input" maxLength={80} autoComplete="name" value={ask.name} onChange={(e) => setAsk({ ...ask, name: e.target.value })} placeholder="Ann Sample" /></label>
            {askMsg && <div className="muted" style={{ fontSize: 14 }}>{askMsg}</div>}
            <button className="btn lg block" disabled={asking || !ask.message.trim()} onClick={sendAsk}>{asking ? 'Sending…' : 'Send my request'}</button>
          </>}
        </div>}

        {canPay && <a className="btn primary lg block" style={{ marginTop: 12 }} href={v.payLink}>Pay the {v.payPart} of {m(v.payCents)} online</a>}
        {v.payLink && !canPay && <p className="muted" style={{ fontSize: 13.5 }}>Accept the quote above, then you can pay the {v.payPart} online here.</p>}
        <p className="muted" style={{ fontSize: 13, marginTop: 16 }}>Questions? {v.business.phone ? `Call ${v.business.name} at ${v.business.phone}.` : `Contact ${v.business.name}.`}</p>
      </main>
    </div>
  );
}
