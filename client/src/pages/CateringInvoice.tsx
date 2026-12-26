// Quote or invoice for one catering event (Scale for catering page): a clean page the owner prints or saves as a PDF
// from the browser, or emails to the client. Also the small "Client" form (name, email, phone, note, sales tax, service
// charge, suggested gratuity, guests). The guest count shows on the quote with what it comes to a guest (round 60).
// Round 61: dietary needs in the form and on the quote / invoice.
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, money } from '../lib';
import { Modal, useToast } from '../ui';
import { acceptedText } from './cateringAccept';
import { DietFields, DietLine, dietBody, dietChanged, dietForm } from './cateringDiet';

const longDay = (d: string) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString([], { year: 'numeric', month: 'long', day: 'numeric' }) : '');
const TITLE: Record<string, string> = { quote: 'Quote', invoice: 'Invoice', paid: 'Invoice: paid' };

/** The client for an event, whether sales tax goes on top of the price, the service charge and the suggested gratuity. */
export function ClientForm({ h, taxRate, serviceTaxed = false, onClose, onSaved }: { h: any; taxRate: number; serviceTaxed?: boolean; onClose: () => void; onSaved: (v: any) => void }) {
  const toast = useToast();
  const [f, setF] = useState({ clientName: h.clientName || '', clientEmail: h.clientEmail || '', clientPhone: h.clientPhone || '', clientNote: h.clientNote || '', addTax: !!h.addTax,
    servicePct: String(h.servicePct || 0), tipPct: h.tipPct ? String(h.tipPct) : '', guests: h.guests ? String(h.guests) : '' });
  const [diet, setDiet] = useState(dietForm(h.dietary));
  const [busy, setBusy] = useState(false);
  const save = async () => {
    const svc = Number(f.servicePct.trim() || 0); const tip = Number(f.tipPct.trim() || 0);
    if (Number.isNaN(svc) || Number.isNaN(tip)) { toast('Enter the service charge and gratuity as numbers, like 18.', 'err'); return; }
    const g = f.guests.trim() ? Number(f.guests.trim()) : null;
    if (g !== null && !(Number.isInteger(g) && g >= 1 && g <= 10000)) { toast('Enter the number of guests as a whole number, like 60.', 'err'); return; }
    const dd = dietBody(diet);
    if (dd.error) { toast(dd.error, 'err'); return; }
    const { guests: _g, ...rest } = f;
    setBusy(true);
    try {
      const v = await api(`/staff/catering-holds/${h.id}/client`, { method: 'PUT', body: { ...rest, servicePct: svc !== (h.servicePct || 0) ? svc : undefined, tipPct: tip !== (h.tipPct || 0) ? tip : undefined,
        guests: g !== (h.guests ?? null) ? g : undefined, dietary: dietChanged(diet, h.dietary) ? dd.value : undefined } });
      toast('Client details saved', 'ok'); onSaved(v); onClose();
    } catch (e: any) { toast(e.message, 'err'); }
    setBusy(false);
  };
  return (
    <Modal title={`Client for ${h.name}`} onClose={onClose} width={460}>
      <p className="dim" style={{ marginTop: 0, fontSize: 13 }}>All of these are optional. They go on the quote and invoice, and on the reminder to ask about booking again next year.</p>
      <div style={{ display: 'grid', gap: 10 }}>
        <label className="field"><span>Client name</span><input className="input" maxLength={80} value={f.clientName} onChange={(e) => setF({ ...f, clientName: e.target.value })} placeholder="Ann Sample" /></label>
        <div className="row" style={{ gap: 8 }}>
          <label className="field grow"><span>Email</span><input className="input" type="email" maxLength={120} value={f.clientEmail} onChange={(e) => setF({ ...f, clientEmail: e.target.value })} /></label>
          <label className="field" style={{ width: 160 }}><span>Phone</span><input className="input" type="tel" maxLength={30} value={f.clientPhone} onChange={(e) => setF({ ...f, clientPhone: e.target.value })} /></label>
        </div>
        <label className="field"><span>Guests (optional)</span><input className="input" type="number" min={1} max={10000} step={1} style={{ width: 120 }} value={f.guests} onChange={(e) => setF({ ...f, guests: e.target.value })} placeholder="60" /></label>
        <DietFields f={diet} onChange={setDiet} total={f.guests.trim() ? Number(f.guests) : null} />
        <label className="field"><span>Note on the quote (optional)</span><textarea className="input" rows={3} maxLength={500} value={f.clientNote} onChange={(e) => setF({ ...f, clientNote: e.target.value })} placeholder="Buffet for 60, set up by 11:30" /></label>
        {taxRate > 0 && <label className="row" style={{ gap: 6, fontSize: 14 }}><input type="checkbox" checked={f.addTax} onChange={(e) => setF({ ...f, addTax: e.target.checked })} />Add sales tax ({taxRate}%) on top of the price{serviceTaxed ? ' and service charge' : ''}</label>}
        <div className="row" style={{ gap: 8 }}>
          <label className="field grow"><span>Service charge % (0 = none)</span><input className="input" type="number" min={0} max={30} step={0.5} value={f.servicePct} onChange={(e) => setF({ ...f, servicePct: e.target.value })} /></label>
          <label className="field grow"><span>Suggested gratuity % (optional)</span><input className="input" type="number" min={0} max={30} step={0.5} value={f.tipPct} onChange={(e) => setF({ ...f, tipPct: e.target.value })} placeholder="None" /></label>
        </div>
        <p className="dim" style={{ margin: 0, fontSize: 12.5 }}>The service charge is added to what the client owes ({serviceTaxed ? 'sales tax goes on it too, when sales tax is added' : 'no sales tax on it'}). The suggested gratuity only shows on the quote as a suggestion; it is not added to the total.</p>
        <button className="btn primary lg block" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save'}</button>
      </div>
    </Modal>
  );
}

/** The printable quote or invoice, shown over the page. */
export function CateringInvoice({ id, cur, onClose, onEditClient }: { id: number; cur: string; onClose: () => void; onEditClient: () => void }) {
  const toast = useToast();
  const [v, setV] = useState<any>(null);
  const [sending, setSending] = useState(false);
  useEffect(() => { api(`/staff/catering-holds/${id}/invoice`).then(setV).catch((e: any) => { toast(e.message, 'err'); onClose(); }); }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { document.body.classList.add('invoice-open'); return () => document.body.classList.remove('invoice-open'); }, []);
  if (!v) return null;
  const m = (c: number) => money(c, cur);
  const email = async () => {
    if (!window.confirm(`Email this ${v.kind === 'quote' ? 'quote' : 'invoice'} to ${v.client.email}?`)) return;
    setSending(true);
    try { await api(`/staff/catering-holds/${id}/invoice/email`, { method: 'POST', body: {} }); toast(`Sent to ${v.client.email}.`, 'ok'); } catch (e: any) { toast(e.message, 'err'); }
    setSending(false);
  };
  const c = v.client;
  return createPortal(
    <div className="invoice-page">
      <div className="invoice-bar no-print">
        <button className="btn primary" onClick={() => window.print()}>Print or save as PDF</button>
        {v.emailEnabled && <button className="btn" disabled={sending || !c.email || !v.hasPrice} title={!c.email ? "Add the client's email first" : undefined} onClick={email}>{sending ? 'Sending…' : 'Email to client'}</button>}
        {v.quoteLink && <button className="btn" title="A link where the client sees this quote and accepts it online" onClick={() => navigator.clipboard?.writeText(v.quoteLink).then(() => toast('Quote link copied. Send it to the client to see and accept the quote.', 'ok')).catch(() => toast(v.quoteLink, 'ok'))}>Copy quote link</button>}
        {v.payLink && <button className="btn" title="A link the client opens to pay by card" onClick={() => navigator.clipboard?.writeText(v.payLink).then(() => toast(`Pay link copied. Send it to the client to pay the ${v.payPart} online.`, 'ok')).catch(() => toast(v.payLink, 'ok'))}>Copy pay link</button>}
        <button className="btn ghost" onClick={onEditClient}>Client details</button>
        <span className="grow" />
        <button className="btn ghost" onClick={onClose}>Close</button>
      </div>
      {v.accepted && <div className="claim no-print" style={{ marginBottom: 12 }}>{acceptedText(v.accepted, cur)}.{v.accepted.changed ? ' The total changed since then, so the client can accept the new total from the quote link.' : ''}</div>}
      {!v.hasPrice && <div className="claim no-print" style={{ marginBottom: 12 }}>No price is set for this event yet. Set it with the money line on the Scale for catering page.</div>}
      {!c.name && !c.email && <div className="claim no-print" style={{ marginBottom: 12 }}>No client details yet. Press "Client details" to add who it's for.</div>}
      <div className="invoice-doc">
        <div className="invoice-head">
          <div>
            <h2 style={{ margin: 0 }}>{v.business.name}</h2>
            {v.business.address && <div style={{ whiteSpace: 'pre-line' }}>{v.business.address}</div>}
            {v.business.phone && <div>{v.business.phone}</div>}
          </div>
          <div style={{ textAlign: 'right' }}>
            <h1 style={{ margin: 0 }}>{TITLE[v.kind]}</h1>
            <div>No. {v.number}</div>
            <div>Date: {longDay(v.issuedOn)}</div>
          </div>
        </div>
        <div className="invoice-two">
          <div><div className="invoice-label">For</div>
            {c.name ? <b>{c.name}</b> : <span className="dim">Client</span>}
            {c.email && <div>{c.email}</div>}{c.phone && <div>{c.phone}</div>}</div>
          <div><div className="invoice-label">Event</div><b>{v.event.name}</b><div>{longDay(v.event.eventDate)}</div></div>
        </div>
        {v.guests > 0 && <p style={{ margin: '0 0 8px' }}>For <b>{v.guests} guest{v.guests === 1 ? '' : 's'}</b>{v.perGuestCents !== null && v.perGuestCents !== undefined ? ` · about ${m(v.perGuestCents)} a guest` : ''}</p>}
        <DietLine x={v} style={{ margin: '0 0 8px' }} />
        {c.note && <p style={{ whiteSpace: 'pre-wrap' }}>{c.note}</p>}
        <table className="invoice-table">
          <thead><tr><th>Description</th><th className="num">Amount</th></tr></thead>
          <tbody>
            {v.lines.map((l: any, i: number) => <tr key={i}><td>{l.label}</td><td className="num">{m(l.amountCents)}</td></tr>)}
            {(v.taxCents > 0 || v.serviceCents > 0) && <tr><td className="num">Subtotal</td><td className="num">{m(v.subtotalCents)}</td></tr>}
            {v.serviceCents > 0 && <tr><td className="num">Service charge ({v.servicePct}%)</td><td className="num">{m(v.serviceCents)}</td></tr>}
            {v.taxCents > 0 && <tr><td className="num">{v.taxLabel || `Sales tax (${v.taxRate}%)`}</td><td className="num">{m(v.taxCents)}</td></tr>}
            <tr className="invoice-total"><td className="num">Total</td><td className="num">{m(v.totalCents)}</td></tr>
            {v.payments.map((p: any, i: number) => <tr key={`p${i}`}><td className="num">{p.deposit ? 'Deposit' : 'Payment'} received {longDay(p.paidOn)}{p.method ? ` (${p.method})` : ''}</td><td className="num">-{m(p.amountCents)}</td></tr>)}
            {(v.refunds || []).map((r: any, i: number) => <tr key={`r${i}`}><td className="num">Refunded {longDay(r.refundedOn)}{r.reason ? ` (${r.reason})` : ''}</td><td className="num">+{m(r.amountCents)}</td></tr>)}
            <tr className="invoice-total"><td className="num">{v.balanceCents > 0 ? 'Balance due' : 'Balance'}</td><td className="num">{m(Math.max(0, v.balanceCents))}</td></tr>
          </tbody>
        </table>
        {v.tipText && <p>{v.tipText} <span className="dim">(not included in the total, up to you)</span></p>}
        {v.deposit.dueCents > 0 && <p><b>Deposit to confirm the booking: {m(v.deposit.dueCents)}</b> ({v.deposit.pct}%), due by {longDay(v.deposit.dueOn)}.</p>}
        {v.cancelled && <p><b>{v.cancelled.text}</b>{v.cancelled.reason ? ` (${v.cancelled.reason})` : ''}</p>}
        {v.kind === 'paid' && <p><b>Paid in full. Thank you!</b></p>}
        {v.payLink && <p className="invoice-pay">Pay the {v.payPart} of <b>{m(v.payCents)}</b> online: <a href={v.payLink}>{v.payLink}</a></p>}
        {v.kind === 'quote' && <p className="dim">This quote is for the event above. Pay the deposit to confirm the date.</p>}
        {v.kind === 'quote' && v.quoteValidUntil && !v.accepted && <p className="dim">{v.quoteExpired ? `This quote expired on ${longDay(v.quoteValidUntil)}.` : `This quote is valid until ${longDay(v.quoteValidUntil)}.`}</p>}
        {v.cancelPolicyText && <p className="dim">Cancellation policy: {v.cancelPolicyText}</p>}
        <p className="dim" style={{ marginTop: 24 }}>Thank you for choosing {v.business.name}.{v.business.phone ? ` Questions? Call us at ${v.business.phone}.` : ''}</p>
      </div>
    </div>,
    document.body,
  );
}
