// Recipe scaling for catering: pick dishes and portions, see the amounts to make, one combined shopping list,
// food cost and cost per portion, then print a clean prep sheet.
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { api, money } from '../lib';
import { Icon, Modal, useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';
import { CateringInvoice, ClientForm } from './CateringInvoice';
import { acceptedText } from './cateringAccept';
import { CateringFeed, CateringPrepSection } from './CateringPrep';
import { CancelPolicy, cancelEvent } from './cateringCancel';
import { AllergyWarnings, DietFields, DietLine, allergyPreview, dietBody, dietForm, dietPreview } from './cateringDiet';

type Row = { itemId: string; portions: string };
const num = (v: number) => (v ?? 0).toLocaleString(undefined, { maximumFractionDigits: 3 });
const amt = (x: any) => `${num(x.amount)} ${x.amountUnit}`;
const mins = (m: number) => (m >= 90 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}` : `${m} min`);
const plural = (n: number, w: string) => `${num(n)} ${w}${n === 1 ? '' : 's'}`;
/** "Mar 3" */
const monDay = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric' });

function Sheet({ d, cur, forPrint, diet, allergy }: { d: any; cur: string; forPrint?: boolean; diet?: any; allergy?: any }) {
  const c = (x: number | null) => (x === null || x === undefined ? '' : money(Math.round(x), cur));
  const anyOnOrder = d.shopping.some((s: any) => s.onOrder > 0);
  return (
    <div className="scale-sheet">
      {forPrint && <h1 style={{ margin: '0 0 4px' }}>{d.name || 'Catering prep sheet'}</h1>}
      {diet?.dietaryText && <div style={{ marginBottom: 12 }}><h3 style={{ margin: '0 0 4px' }}>Dietary</h3><DietLine x={diet} red /><AllergyWarnings x={allergy} style={{ marginTop: 6 }} /></div>}
      {forPrint && <p style={{ margin: '0 0 12px' }}>{plural(d.portions, 'portion')} in all. Food cost {c(d.costCents)}{d.costPerPortionCents !== null ? `, ${c(d.costPerPortionCents)} a portion` : ''}.</p>}
      {d.missing.length > 0 && (
        <div className="claim" style={{ marginBottom: 14 }}>No recipe yet for {d.missing.join(', ')}. Add its ingredients in Purchasing to see amounts and cost. The totals below leave {d.missing.length === 1 ? 'it' : 'them'} out.</div>
      )}
      <section className="panel" style={{ marginBottom: 14 }}>
        <div className="panel-h"><h3>Shopping list</h3></div>
        {d.shopping.length === 0 ? <div className="panel-b muted">Nothing to buy yet: none of these dishes has a recipe.</div> : (
          <table className="list"><thead><tr><th>Ingredient</th><th className="num">Amount</th>{anyOnOrder && <th className="num">Already on order</th>}<th>For</th><th className="num">Cost</th></tr></thead>
            <tbody>{d.shopping.map((s: any) => (
              <tr key={s.ingredientId}><td><b>{s.name}</b></td><td className="num"><b>{amt(s)}</b>{s.amountUnit !== s.unit && <div className="dim" style={{ fontSize: 12 }}>{num(s.qty)} {s.unit}</div>}</td>
                {anyOnOrder && <td className="num">{s.onOrder > 0 ? `${num(s.onOrder)} ${s.unit}` : <span className="dim">-</span>}</td>}
                <td className="muted">{s.usedIn.join(', ')}</td><td className="num">{c(s.costCents)}</td></tr>
            ))}<tr><td><b>Food cost</b></td><td />{anyOnOrder && <td />}<td /><td className="num"><b>{c(d.costCents)}</b></td></tr></tbody></table>
        )}
      </section>
      {d.items.map((it: any, i: number) => (
        <section key={i} className="panel scale-dish" style={{ marginBottom: 14 }}>
          <div className="panel-h"><h3 className="grow">{it.name} <span className="muted" style={{ fontWeight: 500 }}>for {plural(it.portions, 'portion')}</span></h3>
            {it.hasRecipe ? <span className="muted">{c(it.costCents)} ({c(it.costPerPortionCents)} a portion)</span> : <span className="chip amber">{it.flag}</span>}</div>
          <div className="panel-b">
            <p className="dim" style={{ marginTop: 0, fontSize: 13 }}>
              {it.batches === 1 ? 'Make the recipe once' : `Make ${num(it.batches)} times the recipe`} (one recipe makes {num(it.yieldQty)} {it.yieldUnit}{it.yieldQty === 1 ? '' : 's'}).
              {it.prepMinutes !== null && ` About ${mins(it.prepMinutes)} a batch, ${mins(it.totalPrepMinutes)} if made one batch at a time.`}
            </p>
            {it.hasRecipe ? (
              <table className="list"><tbody>{it.ingredients.map((g: any) => (
                <tr key={g.ingredientId}><td>{g.name}</td><td className="num"><b>{amt(g)}</b></td><td className="num dim">{c(g.costCents)}</td></tr>
              ))}</tbody></table>
            ) : <p className="muted" style={{ margin: 0 }}>No recipe yet. Add its ingredients in Purchasing and it will scale here.</p>}
            {it.steps.length > 0 && <><h4 style={{ margin: '14px 0 6px' }}>Steps</h4><ol style={{ margin: 0, paddingLeft: 20 }}>{it.steps.map((s: string, n: number) => <li key={n} style={{ marginBottom: 4 }}>{s}</li>)}</ol></>}
            {it.notes && <p style={{ whiteSpace: 'pre-wrap', marginBottom: 0 }}><b>Notes:</b> {it.notes}</p>}
          </div>
        </section>
      ))}
    </div>
  );
}

function Made({ r, cur }: { r: any; cur: string }) {
  const list = (xs: any[]) => xs.map((x) => `${num(x.qty)} ${x.unit} ${x.name}`).join(', ');
  return (
    <div style={{ display: 'grid', gap: 10 }}>
      {r.orders.length === 0 ? <div className="claim">No supplier orders were needed{r.covered.length ? `: what you have ${r.subtractOnHand && r.subtractOnOrder ? 'on hand and on order' : r.subtractOnOrder ? 'on order' : 'on hand'} covers it` : ''}.</div> : (
        <table className="list"><thead><tr><th>Order</th><th>Supplier</th><th>Items</th><th className="num">Cost</th><th /></tr></thead>
          <tbody>{r.orders.map((o: any) => (
            <tr key={o.poId}><td className="num">#{o.poId} <span className="chip blue">Draft</span></td><td><b>{o.supplier}</b></td>
              <td className="muted" style={{ fontSize: 13.5 }}>{list(o.lines)}</td><td className="num">{money(o.totalCents, cur)}</td>
              <td><Link className="btn sm" to="/purchasing?tab=orders">Open in Purchasing</Link></td></tr>
          ))}{r.orders.length > 1 && <tr><td><b>All orders</b></td><td /><td /><td className="num"><b>{money(r.totalCents, cur)}</b></td><td /></tr>}</tbody></table>
      )}
      {r.noSupplier.length > 0 && (
        <div className="claim">No supplier set for {list(r.noSupplier)} (about {money(r.noSupplierCents, cur)}). Buy {r.noSupplier.length === 1 ? 'it' : 'them'} yourself, or pick a supplier for {r.noSupplier.length === 1 ? 'that ingredient' : 'those ingredients'} in Purchasing.</div>
      )}
      {r.covered.length > 0 && <p className="dim" style={{ margin: 0, fontSize: 13 }}>Already {r.subtractOnHand && r.subtractOnOrder ? 'on hand or on order' : r.subtractOnOrder ? 'on order' : 'on hand'}, so not ordered: {r.covered.map((x: any) => x.name).join(', ')}.</p>}
      {r.subtractOnOrder && (r.countedOrders.length > 0
        ? <p className="dim" style={{ margin: 0, fontSize: 13 }}>Counted what is still to come in on {r.countedOrders.length === 1 ? 'this sent order' : 'these sent orders'}: {r.countedOrders.map((o: any) => `#${o.poId} from ${o.supplier}`).join(', ')}.</p>
        : <p className="dim" style={{ margin: 0, fontSize: 13 }}>None of these ingredients is on an order that was sent and not received yet.</p>)}
      {r.orders.length > 0 && <p className="dim" style={{ margin: 0, fontSize: 13 }}>Amounts are rounded up, so you never order less than you need.</p>}
    </div>
  );
}

const dayName = (d: string) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }) : '');

const cents = (v: string) => Math.round(Number(String(v).replace(/[^\d.]/g, '') || 0) * 100);
const todayLocal = () => { const t = new Date(); t.setMinutes(t.getMinutes() - t.getTimezoneOffset()); return t.toISOString().slice(0, 10); };

/** "Deposit $200 of $1,000 · $800 owed" for one event. */
function moneyLine(h: any, cur: string) {
  if (h.priceCents === null) return h.paidCents > 0 ? `${money(h.paidCents, cur)} paid, no price set` : 'No price set';
  const parts: string[] = [];
  const total = h.totalCents ?? h.priceCents;
  const extras = [h.serviceCents > 0 && 'service charge', h.taxCents > 0 && 'tax'].filter(Boolean).join(' and ');
  const of = `${money(total, cur)}${extras ? ` with ${extras}` : ''}`;
  if (!h.payments.length) parts.push(`${of}, nothing paid yet`);
  else if (h.payments.length === 1) parts.push(`Deposit ${money(h.depositCents, cur)} of ${of}`);
  else parts.push(`Deposit ${money(h.depositCents, cur)} + ${money(h.paidCents - h.depositCents, cur)} more of ${of}`);
  if (h.refundedCents > 0) parts.push(`${money(h.refundedCents, cur)} refunded`);
  parts.push(h.owedCents > 0 ? `${money(h.owedCents, cur)} owed` : 'Paid in full');
  return parts.join(' · ');
}

/** Price, deposit and payments for one event. Only a record: no card is charged here. */
function EventMoney({ h, cur, onClose, onSaved }: { h: any; cur: string; onClose: () => void; onSaved: (v: any) => void }) {
  const toast = useToast();
  const { user } = useCC() as any;
  const owner = user?.role === 'owner';
  const [refund, setRefund] = useState<any>(null);
  // One refund at a time: the buttons stay off until the card processor has answered (a ref, so a fast double click can't send two).
  const refunding = useRef(false);
  const sendRefund = async () => {
    if (refunding.current) return;
    const left = refund.p.amountCents - (refund.p.refundedCents || 0);
    const amount = refund.amount.trim() ? cents(refund.amount) : left;
    if (!window.confirm(`Give back ${money(amount, cur)} to ${h.clientName || 'the client'}?${refund.p.online ? ' If it was paid by card online, the card is refunded now.' : ''}`)) return;
    refunding.current = true;
    setRefund({ ...refund, busy: true });
    try {
      const v = await api(`/staff/catering-holds/${h.id}/payments/${refund.p.id}/refund`, { method: 'POST', body: { amountCents: amount, reason: refund.reason } });
      onSaved(v); toast(v.refund.message, 'ok'); setRefund(null);
    } catch (e: any) { toast(e.message, 'err'); setRefund({ ...refund, busy: false }); }
    refunding.current = false;
  };
  const busy = !!refund?.busy;
  const [price, setPrice] = useState(h.priceCents === null ? '' : (h.priceCents / 100).toFixed(2));
  const [pay, setPay] = useState({ amount: '', paidOn: todayLocal(), method: '' });
  const run = async (p: Promise<any>, ok: string) => { try { const v = await p; onSaved(v); toast(ok, 'ok'); return true; } catch (e: any) { toast(e.message, 'err'); return false; } };
  const savePrice = () => run(api(`/staff/catering-holds/${h.id}/price`, { method: 'PUT', body: { priceCents: price.trim() ? cents(price) : null } }), price.trim() ? 'Price saved' : 'Price cleared');
  const addPay = async () => {
    if (await run(api(`/staff/catering-holds/${h.id}/payments`, { method: 'POST', body: { amountCents: cents(pay.amount), paidOn: pay.paidOn, method: pay.method } }), h.payments.length ? 'Payment recorded' : 'Deposit recorded')) setPay({ amount: '', paidOn: todayLocal(), method: '' });
  };
  const del = (p: any) => { if (window.confirm(`Remove the ${money(p.amountCents, cur)} payment from ${dayName(p.paidOn)}?`)) run(api(`/staff/catering-holds/${h.id}/payments/${p.id}`, { method: 'DELETE' }), 'Payment removed'); };
  return (
    <Modal title={`Money for ${h.name}`} onClose={onClose} width={480}>
      <p className="dim" style={{ marginTop: 0, fontSize: 13 }}>This is a record of what the customer agreed to pay and what they paid. No card is charged here. The first payment counts as the deposit.</p>
      <div className="row" style={{ gap: 8, alignItems: 'flex-end' }}>
        <label className="field grow"><span>Price quoted for the event</span><input className="input" inputMode="decimal" placeholder="1000.00" value={price} onChange={(e) => setPrice(e.target.value)} /></label>
        <button className="btn" onClick={savePrice}>Save price</button>
      </div>
      <div style={{ margin: '12px 0', fontWeight: 600 }}>{moneyLine(h, cur)}</div>
      {h.payments.length > 0 && <table className="list"><tbody>{h.payments.map((p: any) => (
        <tr key={p.id}><td>{p.deposit ? 'Deposit' : 'Payment'}</td><td>{dayName(p.paidOn)}</td><td className="muted">{p.method || ''}{p.online ? ' (online)' : ''}</td>
          <td className="num"><b>{money(p.amountCents, cur)}</b>{p.refundedCents > 0 && <div className="dim" style={{ fontSize: 12 }}>{money(p.refundedCents, cur)} refunded</div>}</td>
          <td className="num" style={{ whiteSpace: 'nowrap' }}>
            {owner && p.amountCents - (p.refundedCents || 0) > 0 && <button className="btn sm ghost" disabled={busy} title={busy ? 'A refund is on its way. Wait for it to finish.' : undefined} onClick={() => setRefund({ p, amount: '', reason: '' })}>Refund</button>}
            {!(p.refundedCents > 0) && <button className="btn sm ghost" disabled={busy} onClick={() => del(p)} aria-label="Remove payment" title="Remove a payment entered by mistake">Remove</button>}</td></tr>))}</tbody></table>}
      {(h.refunds || []).length > 0 && <div className="dim" style={{ fontSize: 12.5, marginTop: 6 }}>Refunds: {h.refunds.map((r: any) => `${money(r.amountCents, cur)} on ${dayName(r.refundedOn)} (${r.how === 'manual' ? 'by hand' : r.how === 'paypal' ? 'PayPal' : 'to the card'}): ${r.reason}`).join('; ')}</div>}
      {refund && (
        <div className="card" style={{ marginTop: 10, display: 'grid', gap: 8 }}>
          <b>Refund the {refund.p.deposit ? 'deposit' : 'payment'} of {money(refund.p.amountCents, cur)} from {dayName(refund.p.paidOn)}</b>
          <span className="dim" style={{ fontSize: 13 }}>{refund.p.online ? 'This was paid online. If it was paid by card, the money goes back to that card.' : 'This was not paid online, so give the money back by hand. This only records it.'}</span>
          <div className="row" style={{ gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}>
            <label className="field" style={{ width: 120 }}><span>Amount</span><input className="input" inputMode="decimal" placeholder={((refund.p.amountCents - (refund.p.refundedCents || 0)) / 100).toFixed(2)} value={refund.amount} onChange={(e) => setRefund({ ...refund, amount: e.target.value })} /></label>
            <label className="field grow"><span>Why</span><input className="input" maxLength={200} placeholder="Event cancelled" value={refund.reason} onChange={(e) => setRefund({ ...refund, reason: e.target.value })} /></label>
          </div>
          <div className="row" style={{ gap: 8 }}><button className="btn primary" disabled={refund.busy || !refund.reason.trim()} onClick={sendRefund}>{refund.busy ? 'Refunding…' : 'Refund'}</button>
            <button className="btn ghost" disabled={refund.busy} onClick={() => setRefund(null)}>Cancel</button></div>
        </div>)}
      {h.priceCents !== null && h.owedCents > 0 && <>
        <h4 style={{ margin: '14px 0 6px' }}>{h.payments.length ? 'Record a payment' : 'Record the deposit'}</h4>
        <div className="row" style={{ gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}>
          <label className="field" style={{ width: 110 }}><span>Amount</span><input className="input" inputMode="decimal" placeholder={(h.owedCents / 100).toFixed(2)} value={pay.amount} onChange={(e) => setPay({ ...pay, amount: e.target.value })} /></label>
          <label className="field" style={{ width: 150 }}><span>Paid on</span><input className="input" type="date" value={pay.paidOn} onChange={(e) => setPay({ ...pay, paidOn: e.target.value })} /></label>
          <label className="field grow"><span>How (cash, card, check...)</span><input className="input" maxLength={40} value={pay.method} onChange={(e) => setPay({ ...pay, method: e.target.value })} /></label>
          <button className="btn primary" disabled={!(cents(pay.amount) > 0)} onClick={addPay}>Save</button>
        </div></>}
      {h.priceCents === null && <p className="dim" style={{ fontSize: 13 }}>Save the price first, then record the deposit.</p>}
    </Modal>
  );
}

/** Ingredients set aside for catering events: release them, or mark them used on or after the event. */
/* How many days before an event to warn that no deposit is in yet (0 = off). */
function DepositDays({ days, onSaved }: { days: number; onSaved: () => void }) {
  const toast = useToast();
  const { reloadSettings } = useCC() as any;
  const [v, setV] = useState<string | null>(null);
  if (v === null) return <button className="btn sm ghost" style={{ padding: '0 6px', height: 22 }} onClick={() => setV(String(days))}>Change</button>;
  const save = async () => {
    try {
      await api('/staff/settings', { method: 'PUT', body: { catering_deposit_days: v } });
      toast(Number(v) > 0 ? `You'll get an alert ${v} day${v === '1' ? '' : 's'} ahead when there's no deposit.` : 'No-deposit alert turned off.', 'ok');
      setV(null); reloadSettings?.(); onSaved();
    } catch (e: any) { toast(e.message, 'err'); }
  };
  return <span className="row" style={{ display: 'inline-flex', gap: 6 }}>Warn this many days ahead (0 = off):
    <input className="input" type="number" min={0} max={30} style={{ width: 70, height: 26 }} value={v} onChange={(e) => setV(e.target.value)} />
    <button className="btn sm primary" onClick={save}>Save</button><button className="btn sm ghost" onClick={() => setV(null)}>Cancel</button></span>;
}

/* The service charge new catering events start with (percent of the price, 0 = none). */
function ServiceDefault() {
  const toast = useToast();
  const { settings, reloadSettings } = useCC() as any;
  const cur = Number(settings.catering_service_pct) || 0;
  const [v, setV] = useState<string | null>(null);
  if (v === null) return <>{cur > 0 ? `New events start with a ${cur}% service charge.` : 'New events start with no service charge.'}{' '}
    <button className="btn sm ghost" style={{ padding: '0 6px', height: 22 }} onClick={() => setV(String(cur))}>Change</button></>;
  const save = async () => {
    try {
      await api('/staff/settings', { method: 'PUT', body: { catering_service_pct: v.trim() || '0' } });
      toast(Number(v) > 0 ? `New events will start with a ${Number(v)}% service charge.` : 'New events will start with no service charge.', 'ok');
      setV(null); reloadSettings?.();
    } catch (e: any) { toast(e.message, 'err'); }
  };
  return <span className="row" style={{ display: 'inline-flex', gap: 6 }}>Service charge for new events, % (0 = none):
    <input className="input" type="number" min={0} max={30} step={0.5} style={{ width: 70, height: 26 }} value={v} onChange={(e) => setV(e.target.value)} />
    <button className="btn sm primary" onClick={save}>Save</button><button className="btn sm ghost" onClick={() => setV(null)}>Cancel</button></span>;
}

/* How long quotes stay valid, and when a client who hasn't accepted gets one friendly reminder (round 57). */
function QuoteTerms({ onSaved }: { onSaved: () => void }) {
  const toast = useToast();
  const { settings, reloadSettings } = useCC() as any;
  const valid = Number(settings.catering_quote_valid_days ?? 14);
  const follow = Number(settings.catering_quote_followup_days ?? 3);
  const [v, setV] = useState<{ valid: string; follow: string } | null>(null);
  const check = async () => {
    try {
      const r = await api('/staff/catering-holds/quote-followup-check', { method: 'POST', body: {} });
      toast(r.count ? r.reminded.map((x: any) => x.text).join(' ') : 'No quotes need a reminder right now.', 'ok');
      onSaved();
    } catch (e: any) { toast(e.message, 'err'); }
  };
  if (v === null) {
    return <span>{valid > 0 ? `Quotes are valid for ${valid} day${valid === 1 ? '' : 's'} after they are sent.` : 'Quotes never expire.'}
      {' '}{follow > 0 ? `Clients who haven't accepted get one friendly reminder email ${follow} day${follow === 1 ? '' : 's'} after.` : 'No reminder emails for quotes.'}
      {' '}<button className="btn sm ghost" style={{ padding: '0 6px', height: 22 }} onClick={() => setV({ valid: String(valid), follow: String(follow) })}>Change</button>
      {follow > 0 && <button className="btn sm ghost" style={{ padding: '0 6px', height: 22 }} title="Send the reminders that are due now" onClick={check}>Check now</button>}</span>;
  }
  const save = async () => {
    try {
      await api('/staff/settings', { method: 'PUT', body: { catering_quote_valid_days: v.valid.trim() || '0', catering_quote_followup_days: v.follow.trim() || '0' } });
      toast('Saved.', 'ok'); setV(null); reloadSettings?.(); onSaved();
    } catch (e: any) { toast(e.message, 'err'); }
  };
  return <span className="row" style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap' }}>Quotes valid for, days (0 = never expire):
    <input className="input" type="number" min={0} max={365} style={{ width: 70, height: 26 }} value={v.valid} onChange={(e) => setV({ ...v, valid: e.target.value })} />
    Reminder after, days (0 = off):
    <input className="input" type="number" min={0} max={60} style={{ width: 70, height: 26 }} value={v.follow} onChange={(e) => setV({ ...v, follow: e.target.value })} />
    <button className="btn sm primary" onClick={save}>Save</button><button className="btn sm ghost" onClick={() => setV(null)}>Cancel</button></span>;
}

/* Round 61: the one "your quote ends soon" email, 3 days before a quote the client hasn't accepted ends. */
function QuoteExpiry({ onSaved }: { onSaved: () => void }) {
  const toast = useToast();
  const { settings, reloadSettings } = useCC() as any;
  const on = (settings.catering_quote_expiry_reminder ?? '1') !== '0';
  const flip = async (v: boolean) => {
    try {
      await api('/staff/settings', { method: 'PUT', body: { catering_quote_expiry_reminder: v ? '1' : '0' } });
      toast(v ? 'Clients get one email 3 days before their quote ends.' : 'No email when a quote is about to end.', 'ok');
      reloadSettings?.();
    } catch (e: any) { toast(e.message, 'err'); }
  };
  const check = async () => {
    try {
      const r = await api('/staff/catering-holds/quote-expiry-check', { method: 'POST', body: {} });
      toast(r.count ? r.reminded.map((x: any) => x.text).join(' ') : r.emailEnabled ? 'No quotes end in the next 3 days that need a reminder.' : "Email isn't set up, so no reminders can be sent.", 'ok');
      onSaved();
    } catch (e: any) { toast(e.message, 'err'); }
  };
  return <span><label className="row" style={{ display: 'inline-flex', gap: 4 }} title="One email to the client, from 9 in the morning, 3 days before a quote they haven't accepted ends. Only when they have an email address.">
    <input type="checkbox" checked={on} onChange={(e) => flip(e.target.checked)} />Email clients 3 days before their quote ends</label>
    {on && <button className="btn sm ghost" style={{ padding: '0 6px', height: 22 }} title="Send the reminders that are due now" onClick={check}>Check now</button>}</span>;
}

/* Whether the client's pay link asks them to accept the quote first. */
function RequireAccept() {
  const toast = useToast();
  const { settings, reloadSettings } = useCC() as any;
  const on = settings.catering_require_accept === '1';
  const flip = async (v: boolean) => {
    try {
      await api('/staff/settings', { method: 'PUT', body: { catering_require_accept: v ? '1' : '0' } });
      toast(v ? 'Clients now accept the quote before they can pay online.' : 'Clients can pay online without accepting the quote first.', 'ok');
      reloadSettings?.();
    } catch (e: any) { toast(e.message, 'err'); }
  };
  return <label className="row" style={{ display: 'inline-flex', gap: 4 }} title="The client types their name and ticks that they agree on the quote page before the pay link lets them pay.">
    <input type="checkbox" checked={on} onChange={(e) => flip(e.target.checked)} />Clients accept the quote before paying online</label>;
}

/* Whether sales tax also goes on the service charge (for every catering event with sales tax added). */
function ServiceTaxed() {
  const toast = useToast();
  const { settings, reloadSettings } = useCC() as any;
  const on = settings.catering_service_taxed === '1';
  const flip = async (v: boolean) => {
    try {
      await api('/staff/settings', { method: 'PUT', body: { catering_service_taxed: v ? '1' : '0' } });
      toast(v ? 'Sales tax now goes on the service charge too.' : 'Sales tax now goes on the food only, not the service charge.', 'ok');
      reloadSettings?.();
    } catch (e: any) { toast(e.message, 'err'); }
  };
  return <label className="row" style={{ display: 'inline-flex', gap: 4 }} title="Some states tax a mandatory service charge. When on, the sales tax on events with tax added is worked out on the food and the service charge.">
    <input type="checkbox" checked={on} onChange={(e) => flip(e.target.checked)} />Charge sales tax on the service charge too</label>;
}

/* How many days after an event to email the client a "How did we do?" link (0 = off). */
function FeedbackDays({ days, onSaved }: { days: number; onSaved: () => void }) {
  const toast = useToast();
  const { reloadSettings } = useCC() as any;
  const [v, setV] = useState<string | null>(null);
  if (v === null) return <button className="btn sm ghost" style={{ padding: '0 6px', height: 22 }} onClick={() => setV(String(days))}>Change</button>;
  const save = async () => {
    try {
      await api('/staff/settings', { method: 'PUT', body: { catering_feedback_days: v } });
      toast(Number(v) > 0 ? `Clients get a "How did we do?" link ${v} day${v === '1' ? '' : 's'} after their event.` : 'Rating requests after catering events turned off.', 'ok');
      setV(null); reloadSettings?.(); onSaved();
    } catch (e: any) { toast(e.message, 'err'); }
  };
  return <span className="row" style={{ display: 'inline-flex', gap: 6 }}>Days after the event (0 = off):
    <input className="input" type="number" min={0} max={30} style={{ width: 70, height: 26 }} value={v} onChange={(e) => setV(e.target.value)} />
    <button className="btn sm primary" onClick={save}>Save</button><button className="btn sm ghost" onClick={() => setV(null)}>Cancel</button></span>;
}

/* How many days after a 4-5 star rating to ask the client for a review (0 = off). */
function ReviewAskDays({ days, onSaved }: { days: number; onSaved: () => void }) {
  const toast = useToast();
  const { reloadSettings } = useCC() as any;
  const [v, setV] = useState<string | null>(null);
  if (v === null) return <button className="btn sm ghost" style={{ padding: '0 6px', height: 22 }} onClick={() => setV(String(days))}>Change</button>;
  const save = async () => {
    try {
      await api('/staff/settings', { method: 'PUT', body: { catering_review_ask_days: v } });
      toast(Number(v) > 0 ? `Happy clients get a thank-you asking for a review ${v} day${v === '1' ? '' : 's'} after they rate.` : 'Review requests after good ratings turned off.', 'ok');
      setV(null); reloadSettings?.(); onSaved();
    } catch (e: any) { toast(e.message, 'err'); }
  };
  return <span className="row" style={{ display: 'inline-flex', gap: 6 }}>Days after a good rating (0 = off):
    <input className="input" type="number" min={0} max={30} style={{ width: 70, height: 26 }} value={v} onChange={(e) => setV(e.target.value)} />
    <button className="btn sm primary" onClick={save}>Save</button><button className="btn sm ghost" onClick={() => setV(null)}>Cancel</button></span>;
}

/** How clients rated their catering events, and the "How did we do?" links waiting to go out. */
function EventRatings() {
  const toast = useToast();
  const { settings } = useCC() as any;
  const askDays = Number(settings?.catering_review_ask_days ?? 2);
  const reviewUrl = settings?.review_url || '';
  const [d, reload] = useLive(['menu'], () => api('/staff/catering-holds/feedback'), []);
  if (!d) return null;
  const check = async () => {
    try { const r = await api('/staff/catering-holds/feedback-check', { method: 'POST', body: {} }); reload();
      const asks = (r.asked || 0) + (r.reviewSent || 0);
      toast(r.made || r.sent || asks ? `${r.made} new link${r.made === 1 ? '' : 's'}, ${r.sent} emailed${asks ? `, ${r.reviewSent || 0} review request${r.reviewSent === 1 ? '' : 's'} sent` : ''}.` : 'Nothing new to send.', 'ok'); } catch (e: any) { toast(e.message, 'err'); }
  };
  const copyAsk = (x: any) => { const t = `${x.reviewAskMessage}\n\n${reviewUrl}`; navigator.clipboard?.writeText(t).then(() => toast(`Message copied. Send it to ${x.clientName || 'the client'}.`, 'ok')).catch(() => toast(t, 'ok')); };
  const copy = (x: any) => navigator.clipboard?.writeText(x.link).then(() => toast(`Link copied. Send it to ${x.clientName || 'the client'}.`, 'ok')).catch(() => toast(x.link, 'ok'));
  const stars = (n: number) => '★'.repeat(n) + '☆'.repeat(5 - n);
  return (
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-h"><h3 className="grow">How clients rated their events</h3>
        {d.average !== null && <span className="chip teal">{d.average} average from {d.ratedCount}</span>}
        <button className="btn sm ghost" onClick={check}>Check now</button></div>
      {d.items.length === 0 ? <div className="panel-b muted" style={{ fontSize: 13.5 }}>{d.days > 0 ? `No ratings yet. Clients with an email get a short "How did we do?" link ${d.days} day${d.days === 1 ? '' : 's'} after their event.` : 'Rating requests after catering events are off.'}</div> : (
        <table className="list"><tbody>{d.items.map((x: any) => (
          <tr key={x.holdId}><td style={{ width: 190 }}><b>{x.name}</b><div className="dim" style={{ fontSize: 12 }}>{dayName(x.eventDate)}{x.clientName ? ` · ${x.clientName}` : ''}</div></td>
            <td>{x.status === 'rated' ? <><span className={`chip ${x.low ? 'rose' : 'teal'}`} title={`${x.rating} out of 5`}>{stars(x.rating)}</span>{x.comment && <div className="muted" style={{ fontSize: 13.5, marginTop: 4 }}>"{x.comment}"</div>}
                {x.reviewAsk === 'asked' && <div><span className="chip teal" style={{ marginTop: 4 }} title="They were sent a thank-you with your review link">Review asked</span></div>}
                {x.reviewAsk === 'waiting' && <div><span className="chip amber" style={{ marginTop: 4 }} title={"Email isn't set up, so the thank-you with your review link waits. Copy it and send it yourself."}>Review ask waiting</span></div>}
                {x.reviewAsk === 'soon' && <div><span className="chip" style={{ marginTop: 4 }} title={`They get a thank-you with your review link ${askDays} day${askDays === 1 ? '' : 's'} after rating`}>Review ask coming</span></div>}</>
              : x.status === 'sent' ? <span className="chip blue">Asked, no answer yet</span>
              : <span className="chip amber" title={d.emailEnabled ? 'It goes out with the next check.' : "Email isn't set up, so it waits. Copy the link and send it yourself."}>Waiting to be sent</span>}</td>
            <td className="num">{x.status !== 'rated' && <button className="btn sm ghost" onClick={() => copy(x)}>Copy link</button>}
              {x.reviewAsk === 'waiting' && x.reviewAskMessage && reviewUrl && <button className="btn sm ghost" onClick={() => copyAsk(x)}>Copy review ask</button>}</td></tr>
        ))}</tbody></table>
      )}
      <div className="panel-b dim" style={{ fontSize: 12.5, paddingTop: 6 }}>{d.days > 0 ? `Clients with an email get a "How did we do?" link ${d.days} day${d.days === 1 ? '' : 's'} after their event, once. Owners get an alert for 2 stars or less.${d.emailEnabled ? '' : " Email isn't set up, so links wait here for you to copy."}` : 'Rating requests are off.'}
        {' '}<FeedbackDays days={d.days} onSaved={reload} /></div>
      <div className="panel-b dim" style={{ fontSize: 12.5, paddingTop: 0 }}>{askDays > 0
        ? (reviewUrl ? `Clients who rate 4 or 5 stars get a short thank-you asking for a Google review ${askDays} day${askDays === 1 ? '' : 's'} later, once.` : 'Add your review link in Settings to ask happy clients for a Google review.')
        : 'Asking happy clients for a review is off.'}
        {' '}<ReviewAskDays days={askDays} onSaved={reload} /></div>
    </section>
  );
}

/* How many days before a past event's one-year mark to suggest booking again (0 = off). */
function RepeatDays({ days, onSaved }: { days: number; onSaved: () => void }) {
  const toast = useToast();
  const { reloadSettings } = useCC() as any;
  const [v, setV] = useState<string | null>(null);
  if (v === null) return <button className="btn sm ghost" style={{ padding: '0 6px', height: 22 }} onClick={() => setV(String(days))}>Change</button>;
  const save = async () => {
    try {
      await api('/staff/settings', { method: 'PUT', body: { catering_repeat_days: v } });
      toast(Number(v) > 0 ? `You'll get a reminder ${v} day${v === '1' ? '' : 's'} before an event's one-year mark.` : 'Book-again reminders turned off.', 'ok');
      setV(null); reloadSettings?.(); onSaved();
    } catch (e: any) { toast(e.message, 'err'); }
  };
  return <span className="row" style={{ display: 'inline-flex', gap: 6 }}>Remind this many days ahead (0 = off):
    <input className="input" type="number" min={0} max={90} style={{ width: 70, height: 26 }} value={v} onChange={(e) => setV(e.target.value)} />
    <button className="btn sm primary" onClick={save}>Save</button><button className="btn sm ghost" onClick={() => setV(null)}>Cancel</button></span>;
}

/** Past events coming up on a year that nobody booked again: a nudge to ask the client. */
function Repeats({ d, cur, onBook, reload }: { d: any; cur: string; onBook: (x: any) => void; reload: () => void }) {
  return (
    <>
      <div className="panel-h" style={{ borderTop: '1px solid var(--line)' }}><h3 className="grow">Coming up a year since</h3></div>
      {d.repeats.length === 0 ? <div className="panel-b muted" style={{ fontSize: 13.5 }}>{d.repeatDays > 0 ? `No past event reaches its one-year mark in the next ${d.repeatDays} days.` : 'Book-again reminders are off.'}</div> : (
        <table className="list"><tbody>{d.repeats.map((x: any) => (
          <tr key={x.id}><td><b>{x.name}</b><div className="dim" style={{ fontSize: 12 }}>Was on {dayName(x.eventDate)}, a year on {dayName(x.yearOn)}</div></td>
            <td className="muted" style={{ fontSize: 13.5 }}>{x.clientName || 'No client name'}{x.clientEmail && <> · <a href={`mailto:${x.clientEmail}`}>{x.clientEmail}</a></>}{x.clientPhone && <> · <a href={`tel:${x.clientPhone}`}>{x.clientPhone}</a></>}
              {x.priceCents !== null && <div className="dim" style={{ fontSize: 12 }}>Last time {money(x.priceCents, cur)}</div>}</td>
            <td>{x.remindedAt && <span className="chip" title="Owners and managers were sent a reminder.">Reminder sent</span>}</td>
            <td className="num"><button className="btn sm" onClick={() => onBook(x)}>Book again</button></td></tr>
        ))}</tbody></table>
      )}
      <div className="panel-b dim" style={{ fontSize: 12.5, paddingTop: 6 }}>{d.repeatDays > 0 ? `Owners and managers get a reminder ${d.repeatDays} day${d.repeatDays === 1 ? '' : 's'} before a past event's one-year mark, unless it was already booked again.` : 'The book-again reminder is off.'}
        {' '}<RepeatDays days={d.repeatDays} onSaved={reload} /></div>
    </>
  );
}

/** Round 60: what the client asked to change from the quote page, with a Reply box for each one not answered yet. */
function ChangeRequests({ h, onClose, onSaved }: { h: any; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [d, setD] = useState<any>(null);
  const [text, setText] = useState<Record<number, string>>({});
  const [mail, setMail] = useState<Record<number, boolean>>({});
  const [busy, setBusy] = useState<number | null>(null);
  const load = () => api(`/staff/catering-holds/${h.id}/requests`).then(setD).catch((e: any) => toast(e.message, 'err'));
  useEffect(() => { load(); }, [h.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const canMail = !!d?.emailEnabled && !!d?.clientEmail;
  const reply = async (x: any) => {
    setBusy(x.id);
    const emailClient = canMail && mail[x.id] !== false;
    try {
      const r = await api(`/staff/catering-holds/requests/${x.id}/reply`, { method: 'POST', body: { message: text[x.id] || '', emailClient } });
      toast(r.emailed ? `Answer saved and emailed to ${d.clientEmail}.` : 'Answer saved. Let the client know yourself.', 'ok');
      setText({ ...text, [x.id]: '' }); load(); onSaved();
    } catch (e: any) { toast(e.message, 'err'); }
    setBusy(null);
  };
  const when = (ts: string) => new Date(`${String(ts).replace(' ', 'T')}Z`).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return (
    <Modal title={`Client requests for ${h.name}`} onClose={onClose} width={520}>
      {!d ? <p className="muted">Loading…</p> : d.requests.length === 0 ? <p className="muted" style={{ marginTop: 0 }}>The client hasn't asked for any changes from the quote page.</p> : (
        <div style={{ display: 'grid', gap: 12 }}>
          {d.requests.map((x: any) => (
            <div key={x.id} className="card" style={{ display: 'grid', gap: 6 }}>
              <div className="dim" style={{ fontSize: 12.5 }}>{x.who} asked {when(x.at)}</div>
              <div style={{ whiteSpace: 'pre-wrap' }}>{x.message}</div>
              {x.answered ? <div style={{ paddingLeft: 10, borderLeft: '3px solid var(--accent)' }}>
                <div className="dim" style={{ fontSize: 12.5 }}>{x.repliedBy || 'You'} answered {when(x.repliedAt)}{x.replyEmailed ? ', emailed to the client' : ''}</div>
                <div style={{ whiteSpace: 'pre-wrap' }}>{x.reply}</div></div> : <>
                <textarea className="input" rows={3} maxLength={2000} value={text[x.id] || ''} onChange={(e) => setText({ ...text, [x.id]: e.target.value })} placeholder="Your answer" aria-label="Your answer" />
                <div className="row" style={{ gap: 8 }}>
                  {canMail ? <label className="row dim" style={{ gap: 4, fontSize: 13 }}><input type="checkbox" checked={mail[x.id] !== false} onChange={(e) => setMail({ ...mail, [x.id]: e.target.checked })} />Email the client ({d.clientEmail})</label>
                    : <span className="dim" style={{ fontSize: 12.5 }}>{d.emailEnabled ? 'No client email on this event, so' : "Email isn't set up, so"} tell the client yourself. They also see your answer on the quote page.</span>}
                  <span className="grow" />
                  <button className="btn primary sm" disabled={busy === x.id || !(text[x.id] || '').trim()} onClick={() => reply(x)}>{busy === x.id ? 'Saving…' : 'Reply'}</button>
                </div></>}
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}

/** The dishes a catering event serves (for the allergy check against its dietary needs). */
function DishesForm({ h, onClose, onSaved }: { h: any; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [menu] = useLive(['menu'], () => api('/staff/huddle/recipes'), []);
  const [rows, setRows] = useState<Row[]>((h.dishes || []).map((x: any) => ({ itemId: String(x.itemId), portions: x.portions === null ? '' : String(x.portions) })));
  const [busy, setBusy] = useState(false);
  const save = async () => {
    const list = rows.filter((r) => r.itemId).map((r) => ({ itemId: Number(r.itemId), portions: r.portions.trim() ? Number(r.portions) : null }));
    if (list.some((x) => x.portions !== null && !(x.portions > 0))) { toast('Enter portions as a number, like 40, or leave it empty.', 'err'); return; }
    setBusy(true);
    try {
      const r = await api(`/staff/catering-holds/${h.id}/dishes`, { method: 'PUT', body: { dishes: list } });
      toast(r.dietaryWarnings.length ? `Saved. ${r.dietaryWarnings.length} allergy warning${r.dietaryWarnings.length === 1 ? '' : 's'} to check.` : 'Saved.', 'ok');
      onSaved(); onClose();
    } catch (e: any) { toast(e.message, 'err'); }
    setBusy(false);
  };
  const cats = menu ? [...new Set(menu.map((r: any) => r.category || 'Other'))] as string[] : [];
  return (
    <Modal title={`Dishes for ${h.name}`} onClose={onClose} width={520}>
      <p className="muted" style={{ marginTop: 0 }}>The dishes this event serves. Their allergens from your menu are checked against the guests' dietary needs.</p>
      {!menu ? <p className="muted">Loading…</p> : <div style={{ display: 'grid', gap: 8 }}>
        {rows.map((r, i) => (
          <div key={i} className="row" style={{ gap: 8 }}>
            <select className="input grow" value={r.itemId} onChange={(e) => setRows(rows.map((x, n) => (n === i ? { ...x, itemId: e.target.value } : x)))} aria-label="Dish">
              <option value="">Pick a dish…</option>
              {cats.map((c) => <optgroup key={c} label={c}>{menu.filter((x: any) => (x.category || 'Other') === c).map((x: any) => <option key={x.itemId} value={x.itemId}>{x.name}</option>)}</optgroup>)}
            </select>
            <input className="input" inputMode="decimal" style={{ width: 90 }} value={r.portions} placeholder="Portions" aria-label="Portions" onChange={(e) => setRows(rows.map((x, n) => (n === i ? { ...x, portions: e.target.value } : x)))} />
            <button className="btn sm ghost danger" onClick={() => setRows(rows.filter((_, n) => n !== i))}>Remove</button>
          </div>
        ))}
        {rows.length < 60 && <button className="btn ghost" style={{ justifySelf: 'start' }} onClick={() => setRows([...rows, { itemId: '', portions: '' }])}>Add a dish</button>}
        <button className="btn primary lg block" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save dishes'}</button>
      </div>}
    </Modal>
  );
}

function Holds({ d, reload }: { d: any; reload: () => void }) {
  const toast = useToast();
  const { settings } = useCC();
  const cur = settings.currency;
  const [showDone, setShowDone] = useState(false);
  const [moneyFor, setMoneyFor] = useState<any>(null);
  const [again, setAgain] = useState<any>(null);
  const [invoiceFor, setInvoiceFor] = useState<number | null>(null);
  const [clientFor, setClientFor] = useState<number | null>(null);
  const [requestsFor, setRequestsFor] = useState<number | null>(null);
  const [dishesFor, setDishesFor] = useState<number | null>(null);
  const taxRate = Number(settings.tax_rate) || 0;
  const all = [...d.holds, ...d.done];
  const bookAgain = async () => {
    try {
      const g = again.guests.trim() ? Number(again.guests.trim()) : null;
      if (g !== null && !(Number.isInteger(g) && g >= 1 && g <= 10000)) { toast('Enter the number of guests as a whole number, like 60.', 'err'); return; }
      const r = await api(`/staff/catering-holds/${again.h.id}/copy`, { method: 'POST', body: { eventDate: again.date, name: again.name.trim(), guests: again.guests.trim() === (again.h.guests ? String(again.h.guests) : '') ? undefined : g } });
      toast(`${r.name} is booked for ${dayName(r.eventDate)} with the same ingredients${r.priceCents !== null ? ' and price' : ''}.${r.leftOut.length ? ` Left out (no longer on your ingredient list): ${r.leftOut.join(', ')}.` : ''}`, 'ok');
      setAgain(null); reload();
    } catch (e: any) { toast(e.message, 'err'); }
  };
  const act = async (h: any, what: 'release' | 'used') => {
    const ask = what === 'used' ? `Take what was set aside for ${h.name} off your stock?` : `Release what was set aside for ${h.name}? It counts as available again.`;
    if (!window.confirm(ask)) return;
    try {
      const r = await api(`/staff/catering-holds/${h.id}/${what}`, { method: 'POST', body: {} });
      toast(what === 'used' ? `Taken off stock${r.untracked.length ? `. Not counted in stock, so left alone: ${r.untracked.join(', ')}` : ''}.` : 'Released.', 'ok');
      reload();
    } catch (e: any) { toast(e.message, 'err'); }
  };
  const checked = async (h: any) => {
    try {
      await api(`/staff/catering-holds/${h.id}/allergy-checked`, { method: 'POST', body: {} });
      toast(`Allergies checked for ${h.name}.`, 'ok'); reload();
    } catch (e: any) { toast(e.message, 'err'); }
  };
  const prepDay = async (h: any, dayBefore: boolean) => {
    try {
      const r = await api(`/staff/catering-holds/${h.id}/prep-day`, { method: 'POST', body: { dayBefore } });
      toast(`On the prep list ${r.prepDayBefore ? 'the day before' : 'on the day'} (${dayName(r.prepOn)}).`, 'ok');
      reload();
    } catch (e: any) { toast(e.message, 'err'); }
  };
  const renew = async (h: any) => {
    try {
      const r = await api(`/staff/catering-holds/${h.id}/quote-renew`, { method: 'POST', body: {} });
      toast(`The quote is valid until ${dayName(r.quoteValidUntil)}.`, 'ok'); reload();
    } catch (e: any) { toast(e.message, 'err'); }
  };
  const validTo = async (h: any) => {
    const v = window.prompt('Last day the client can accept the quote (YYYY-MM-DD). Leave empty to go back to the usual number of days.', h.quoteValidSet ? h.quoteValidUntil : '');
    if (v === null) return;
    try {
      const r = await api(`/staff/catering-holds/${h.id}/quote-valid`, { method: 'PUT', body: { validUntil: v.trim() || null } });
      toast(r.quoteValidUntil ? `The quote is valid until ${dayName(r.quoteValidUntil)}.` : 'The quote does not expire.', 'ok'); reload();
    } catch (e: any) { toast(e.message, 'err'); }
  };
  const state = (h: any) => {
    if (h.status === 'used') return <span className="chip teal">Used</span>;
    if (h.cancelled) return <span className="chip rose" title={h.cancelled.reason || undefined}>Cancelled</span>;
    if (h.status === 'released') return <span className="chip">Released</span>;
    if (h.status === 'expired') return <span className="chip amber">Let go on its own</span>;
    if (h.eventDate > d.today) return <span className="chip blue">Held</span>;
    if (h.eventDate === d.today) return <span className="chip blue">Today</span>;
    return <span className="chip amber" title={`If nobody marks it used or releases it, it lets go on its own on ${dayName(h.releaseOn)}.`}>Mark used or release</span>;
  };
  const Row = ({ h, done }: { h: any; done?: boolean }) => (
    <tr><td style={{ width: 170 }}><b>{h.name}</b><div className="dim" style={{ fontSize: 12 }}>{dayName(h.eventDate)}</div>
      {h.clientName && <div className="dim" style={{ fontSize: 12 }}>For {h.clientName}</div>}
      {h.guests > 0 && <div className="dim" style={{ fontSize: 12 }}>{h.guests} guest{h.guests === 1 ? '' : 's'}{h.perGuestCents !== null ? ` · about ${money(h.perGuestCents, cur)} a guest` : ''}</div>}
      <DietLine x={h} style={{ fontSize: 12, ...(h.dietaryAllergy ? { color: '#b91c1c' } : {}) }} />
      {h.dishes?.length > 0 && <div className="dim" style={{ fontSize: 12 }}>Dishes: {h.dishes.map((x: any) => x.name).join(', ')}</div>}
      <AllergyWarnings x={h} style={{ fontSize: 12, marginTop: 4 }} />
      {h.dietaryWarnings?.length > 0 && (h.allergyChecked
        ? <div className="dim" style={{ fontSize: 12 }}>Allergies checked by {h.allergyChecked.by || 'someone'}</div>
        : !done && <button className="btn sm" style={{ marginTop: 4 }} title="Press once the kitchen knows about these allergies. A change to the dishes or dietary needs asks again." onClick={() => checked(h)}>Checked</button>)}
      {!done && <button className="btn sm ghost" style={{ padding: '0 4px', height: 20, fontSize: 12 }} title="The dishes this event serves, for the allergy check" onClick={() => setDishesFor(h.id)}>{h.dishes?.length ? 'Change dishes' : 'Add dishes'}</button>}
      {h.requestsOpen > 0 && <button className="chip amber" style={{ fontSize: 11.5, cursor: 'pointer', border: 0 }} onClick={() => setRequestsFor(h.id)}>Client asked for a change{h.requestsOpen > 1 ? ` (${h.requestsOpen})` : ''}</button>}
      {h.accepted && <div style={{ fontSize: 12 }} title={h.accepted.times > 1 ? `Accepted ${h.accepted.times} times. This is the latest.` : undefined}>{acceptedText(h.accepted, cur)}
        {h.accepted.changed && <span className="chip amber" style={{ fontSize: 11.5, marginLeft: 4 }} title={`The total is now ${h.totalCents === null ? 'not set' : money(h.totalCents, cur)}. The client can accept the new total from the quote link.`}>Changed since accepted</span>}</div>}
      {!h.accepted && h.priceCents !== null && h.quoteValidUntil && !['released', 'expired'].includes(h.status) && <div style={{ fontSize: 12 }}>
        {h.quoteExpired ? <span className="chip rose" style={{ fontSize: 11.5 }}>Quote expired {dayName(h.quoteValidUntil)}</span>
          : <span className="dim">Quote valid until {dayName(h.quoteValidUntil)}</span>}
        {!done && <><button className="btn sm ghost" style={{ padding: '0 4px', height: 20 }} title="Give the client more time from today" onClick={() => renew(h)}>Renew</button>
          <button className="btn sm ghost" style={{ padding: '0 4px', height: 20 }} title="Pick the last day the client can accept" onClick={() => validTo(h)}>Change date</button></>}
        {h.quoteFollowupAt && <div className="dim">{h.quoteFollowupEmailed ? 'Reminder emailed to the client' : 'Not accepted yet; owners were told'}</div>}
        {h.quoteExpiryRemindedOn && <div className="dim" title="The client was emailed that the quote ends soon">Reminder sent {monDay(h.quoteExpiryRemindedOn)}</div>}</div>}
      {h.priceCents !== null && !['released', 'expired'].includes(h.status) && (h.quoteViewedOn
        ? <div className="dim" style={{ fontSize: 12 }}>Client last looked at the quote {dayName(h.quoteViewedOn)}{h.quoteViews > 1 ? ` (${h.quoteViews} times)` : ''}</div>
        : h.quoteSentOn ? <div className="dim" style={{ fontSize: 12 }}>Client has not opened the quote link yet</div> : null)}
      {h.timesBooked > 1 && <span className="chip" style={{ fontSize: 11.5 }} title="Counts this event and the times it was booked again">Booked {h.timesBooked} times</span>}
      {!done && <label className="row dim" style={{ fontSize: 12, gap: 4 }} title="When it shows on the kitchen's prep list"><input type="checkbox" checked={h.prepDayBefore} onChange={(e) => prepDay(h, e.target.checked)} />Prep the day before</label>}</td>
      <td className="muted" style={{ fontSize: 13.5 }}>{h.lines.map((l: any) => `${num(l.qty)} ${l.unit} ${l.name}`).join(', ')}
        <div style={{ fontSize: 12.5, marginTop: 4 }}>{h.owedCents > 0 && h.eventDate < d.today && <span className="chip amber">Balance owed</span>}
          {h.noDeposit && <span className="chip rose" title={h.depositWarnedAt ? 'Owners and managers were sent an alert.' : undefined}>No deposit yet</span>}
          <button className="btn sm ghost" style={{ padding: '0 6px', height: 24 }} onClick={() => setMoneyFor(h.id)}>{moneyLine(h, cur)}</button></div>
        {h.cancelled && <div style={{ fontSize: 12.5, marginTop: 2 }}><b>{h.cancelled.text}</b>{h.cancelled.refundLeftCents > 0 ? '. Give it back with Refund on each payment.' : ''}</div>}</td>
      <td>{state(h)}</td>
      <td className="num" style={{ whiteSpace: 'nowrap' }}>{!done && <>
        {h.canUse && <button className="btn sm" onClick={() => act(h, 'used')}>Used</button>}
        <button className="btn sm ghost" onClick={() => act(h, 'release')}>Release</button>
        <button className="btn sm ghost" title="The client cancelled: works out what to keep and refund under your cancellation policy" onClick={() => cancelEvent(h, toast, reload)}>Cancel event</button></>}
        <button className="btn sm ghost" title="A printable quote or invoice for the client" onClick={() => setInvoiceFor(h.id)}>Quote / invoice</button>
        {h.quoteSentOn && <button className="btn sm ghost" title="What the client asked to change from the quote page, and your answers" onClick={() => setRequestsFor(h.id)}>Requests</button>}
        <button className="btn sm ghost" title="A new event on another day with the same ingredients and price" onClick={() => setAgain({ h, date: '', guests: h.guests ? String(h.guests) : '', name: h.name.endsWith(' (again)') ? h.name : `${h.name} (again)` })}>Book again</button></td></tr>
  );
  return (
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-h"><h3 className="grow">Set aside for catering</h3>
        {d.done.length > 0 && <button className="btn ghost sm" onClick={() => setShowDone(!showDone)}>{showDone ? 'Hide past events' : 'Show past events'}</button>}</div>
      {d.holds.length === 0 ? <div className="panel-b muted">Nothing set aside right now. Work out an event below and press "Set aside" so its ingredients are not used or counted for reorders.</div> : (
        <table className="list"><tbody>{d.holds.map((h: any) => <Row key={h.id} h={h} />)}</tbody></table>
      )}
      {d.holds.length > 0 && <div className="panel-b dim" style={{ fontSize: 12.5, paddingTop: 6 }}>Held amounts don't count as available for low stock alerts or automatic orders until the event. Press Used on or after the day to take them off stock. Anything not marked {d.releaseDays} days after the event is let go and managers are told.
        {' '}{d.depositDays > 0 ? `Owners and managers get an alert when an event in the next ${d.depositDays} day${d.depositDays === 1 ? '' : 's'} has a price but no deposit yet.` : 'The no-deposit alert is off.'}
        {' '}<DepositDays days={d.depositDays} onSaved={reload} /></div>}
      <div className="panel-b dim" style={{ fontSize: 12.5, paddingTop: 0 }}><ServiceDefault /> Change it for one event with "Client details" on its quote. <ServiceTaxed /> <RequireAccept /> <QuoteTerms onSaved={reload} /> <QuoteExpiry onSaved={reload} /> <CancelPolicy /></div>
      {showDone && d.done.length > 0 && <table className="list"><tbody>{d.done.map((h: any) => <Row key={h.id} h={h} done />)}</tbody></table>}
      {!showDone && d.done.some((h: any) => h.owedCents > 0) && <><div className="panel-b dim" style={{ fontSize: 12.5, paddingBottom: 0 }}>Past events with money still owed:</div>
        <table className="list"><tbody>{d.done.filter((h: any) => h.owedCents > 0).map((h: any) => <Row key={h.id} h={h} done />)}</tbody></table></>}
      <Repeats d={d} cur={cur} reload={reload} onBook={(x) => setAgain({ h: x, date: '', guests: '', name: x.name.endsWith(' (again)') ? x.name : `${x.name} (again)` })} />
      {invoiceFor !== null && <CateringInvoice key={`${invoiceFor}-${clientFor === null}`} id={invoiceFor} cur={cur} onClose={() => setInvoiceFor(null)} onEditClient={() => setClientFor(invoiceFor)} />}
      {clientFor !== null && all.some((h: any) => h.id === clientFor) && (
        <ClientForm h={all.find((h: any) => h.id === clientFor)} taxRate={taxRate} serviceTaxed={settings.catering_service_taxed === '1'} onClose={() => setClientFor(null)} onSaved={() => reload()} />)}
      {again && (
        <Modal title={`Book ${again.h.name} again`} onClose={() => setAgain(null)} width={440}>
          <p className="muted" style={{ marginTop: 0 }}>A new event with the same ingredients set aside{again.h.priceCents !== null ? `, the same price (${money(again.h.priceCents, cur)}, no payments yet)` : ''}{again.h.servicePct > 0 ? `, the same ${again.h.servicePct}% service charge` : ''} and the same prep day.</p>
          <label className="field"><span>Event name</span><input className="input" value={again.name} maxLength={80} onChange={(e) => setAgain({ ...again, name: e.target.value })} /></label>
          <label className="field"><span>Event date</span><input className="input" type="date" min={d.today} value={again.date} onChange={(e) => setAgain({ ...again, date: e.target.value })} /></label>
          <label className="field"><span>Guests (optional)</span><input className="input" type="number" min={1} max={10000} step={1} style={{ width: 120 }} value={again.guests} onChange={(e) => setAgain({ ...again, guests: e.target.value })} /></label>
          {again.h.dietaryText && <p className="dim" style={{ fontSize: 13 }}>Dietary needs carry over: {again.h.dietaryText}. Change them later with "Client details".</p>}
          <button className="btn primary lg block" disabled={!again.date} onClick={bookAgain}>Book it</button>
        </Modal>
      )}
      {dishesFor !== null && all.some((h: any) => h.id === dishesFor) && (
        <DishesForm h={all.find((h: any) => h.id === dishesFor)} onClose={() => setDishesFor(null)} onSaved={() => reload()} />)}
      {requestsFor !== null && all.some((h: any) => h.id === requestsFor) && (
        <ChangeRequests h={all.find((h: any) => h.id === requestsFor)} onClose={() => setRequestsFor(null)} onSaved={() => reload()} />)}
      {moneyFor !== null && [...d.holds, ...d.done].some((h: any) => h.id === moneyFor) && (
        <EventMoney h={[...d.holds, ...d.done].find((h: any) => h.id === moneyFor)} cur={cur} onClose={() => setMoneyFor(null)} onSaved={() => reload()} />)}
    </section>
  );
}

export function CateringScale() {
  const { settings } = useCC();
  const cur = settings.currency;
  const toast = useToast();
  const [dishes] = useLive(['menu'], () => api('/staff/huddle/recipes'), []);
  const [quotes] = useLive(['invoices'], () => api('/staff/invoices'), []);
  const [name, setName] = useState('');
  const [rows, setRows] = useState<Row[]>([{ itemId: '', portions: '' }]);
  const [guests, setGuests] = useState('');
  const [sheet, setSheet] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [useStock, setUseStock] = useState(true);
  const [useOnOrder, setUseOnOrder] = useState(true);
  const [made, setMade] = useState<any>(null);
  const [ordering, setOrdering] = useState(false);
  const [holds, reloadHolds] = useLive(['menu'], () => api('/staff/catering-holds'), []);
  const [holdDate, setHoldDate] = useState('');
  const [prepDayBefore, setPrepDayBefore] = useState(false);
  const [holdQty, setHoldQty] = useState<Record<number, string>>({});
  const [holdId, setHoldId] = useState<number | null>(null);
  const [holding, setHolding] = useState(false);
  const [client, setClient] = useState({ clientName: '', clientEmail: '', clientPhone: '' });
  const [svc, setSvc] = useState<string | null>(null);
  const [tip, setTip] = useState('');
  const [holdGuests, setHoldGuests] = useState<string | null>(null);
  const [diet, setDiet] = useState(dietForm(null));
  useEffect(() => {
    if (!printing) return;
    document.body.classList.add('printing-prep');
    const done = () => { document.body.classList.remove('printing-prep'); setPrinting(false); };
    window.addEventListener('afterprint', done, { once: true });
    const t = setTimeout(() => window.print(), 50);
    return () => { clearTimeout(t); window.removeEventListener('afterprint', done); document.body.classList.remove('printing-prep'); };
  }, [printing]);
  if (!dishes) return null;
  const set = (i: number, k: keyof Row, v: string) => { setRows(rows.map((r, n) => (n === i ? { ...r, [k]: v } : r))); setSheet(null); setMade(null); };
  const cats = [...new Set(dishes.map((r: any) => r.category || 'Other'))] as string[];
  const fromQuote = (id: string) => {
    const q = quotes?.invoices?.find((x: any) => String(x.id) === id); if (!q) return;
    const lines = typeof q.lines === 'string' ? JSON.parse(q.lines) : q.lines || [];
    const found: Row[] = []; let skipped = 0;
    for (const l of lines) {
      const m = dishes.find((x: any) => x.name.trim().toLowerCase() === String(l.name).trim().toLowerCase());
      if (m) found.push({ itemId: String(m.itemId), portions: String(l.qty) }); else skipped += 1;
    }
    if (!found.length) { toast('None of the lines on that quote match a dish on your menu.', 'err'); return; }
    setName(q.title); setRows(found); setSheet(null);
    if (skipped) toast(`${skipped} line${skipped === 1 ? '' : 's'} on the quote did not match a dish and were left out.`, 'ok');
  };
  const work = async () => {
    const lines = rows.filter((r) => r.itemId).map((r) => ({ itemId: Number(r.itemId), portions: Number(r.portions) }));
    if (!lines.length) { toast('Pick at least one dish.', 'err'); return; }
    if (lines.some((l) => !(l.portions > 0))) { toast('Enter how many portions for each dish.', 'err'); return; }
    setBusy(true);
    try {
      const s = await api('/staff/recipes/scale', { method: 'POST', body: { lines, name: name.trim() || undefined } });
      setSheet(s); setMade(null); setHoldId(null);
      setHoldQty(Object.fromEntries(s.shopping.map((x: any) => [x.ingredientId, String(x.qty)])));
    } catch (e: any) { toast(e.message, 'err'); }
    setBusy(false);
  };
  const order = async () => {
    const lines = rows.filter((r) => r.itemId && Number(r.portions) > 0).map((r) => ({ itemId: Number(r.itemId), portions: Number(r.portions) }));
    if (!lines.length) return;
    setOrdering(true);
    try {
      const r = await api('/staff/recipes/scale/order', { method: 'POST', body: { lines, name: name.trim() || undefined, subtractOnHand: useStock, subtractOnOrder: useOnOrder, holdId: holdId ?? undefined } });
      setMade(r);
      toast(r.orders.length ? `${r.orders.length} draft supplier order${r.orders.length === 1 ? '' : 's'} made. Check and send ${r.orders.length === 1 ? 'it' : 'them'} in Purchasing.` : 'No supplier orders needed.', 'ok');
    } catch (e: any) { toast(e.message, 'err'); }
    setOrdering(false);
  };
  const setAside = async () => {
    if (!name.trim()) { toast('Give the event a name first (at the top).', 'err'); return; }
    if (!holdDate) { toast('Pick the event date.', 'err'); return; }
    const hl = sheet.shopping.map((x: any) => ({ ingredientId: x.ingredientId, qty: Number(holdQty[x.ingredientId] || 0) })).filter((l: any) => l.qty > 0);
    if (hl.some((l: any) => Number.isNaN(l.qty))) { toast('Enter amounts as numbers.', 'err'); return; }
    const pct = (v: string) => Number(v.trim() || 0);
    if ((svc !== null && Number.isNaN(pct(svc))) || Number.isNaN(pct(tip))) { toast('Enter the service charge and gratuity as numbers, like 18.', 'err'); return; }
    const gs = (holdGuests ?? guests).trim(); const g = gs ? Number(gs) : null;
    if (g !== null && !(Number.isInteger(g) && g >= 1 && g <= 10000)) { toast('Enter the number of guests as a whole number, like 60.', 'err'); return; }
    const dd = dietBody(diet);
    if (dd.error) { toast(dd.error, 'err'); return; }
    // the dishes for the allergy check, once each (portions added up when a dish is picked twice)
    const byItem = new Map<number, any>();
    for (const it of sheet.items) { const x = byItem.get(it.itemId); byItem.set(it.itemId, { itemId: it.itemId, portions: (x?.portions || 0) + it.portions }); }
    const dishes = [...byItem.values()];
    setHolding(true);
    try {
      const h = await api('/staff/catering-holds', { method: 'POST', body: { name: name.trim(), eventDate: holdDate, lines: hl, prepDayBefore, ...client,
        ...(svc !== null ? { servicePct: pct(svc) } : {}), ...(tip.trim() ? { tipPct: pct(tip) } : {}), ...(g !== null ? { guests: g } : {}), ...(dd.value ? { dietary: dd.value } : {}),
        dishes } });
      setHoldId(h.id); reloadHolds();
      toast(`Set aside for ${h.name}. These amounts won't be counted as available until the event.`, 'ok');
    } catch (e: any) { toast(e.message, 'err'); }
    setHolding(false);
  };
  const open = (quotes?.invoices || []).filter((q: any) => !['paid', 'cancelled'].includes(q.status));
  // the allergy warnings on the sheet: the saved event's own once it is set aside, else worked out from the form
  const savedHold = holdId ? (holds?.holds || []).find((h: any) => h.id === holdId) : null;
  const sheetAllergy = !sheet ? null : savedHold || allergyPreview(sheet.items, diet);
  return (
    <>
      <PageHead title="Scale for catering" sub="Pick the dishes and how many portions or guests. See how much of each ingredient to make, one shopping list, and the food cost. Print it as a prep sheet.">
        {sheet && <button className="btn" onClick={() => setPrinting(true)}><Icon name="print" size={16} />Print prep sheet</button>}
      </PageHead>
      <section className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-h"><h3 className="grow">What are you making?</h3>
          {open.length > 0 && <select className="input" style={{ width: 240 }} value="" onChange={(e) => fromQuote(e.target.value)} aria-label="Start from a catering quote">
            <option value="">Start from a catering quote…</option>{open.map((q: any) => <option key={q.id} value={q.id}>{q.title}{q.event_date ? ` (${q.event_date})` : ''}</option>)}
          </select>}
        </div>
        <div className="panel-b" style={{ display: 'grid', gap: 10 }}>
          <div className="row wrap" style={{ gap: 10 }}>
            <label className="field grow"><span>Event or order name (optional)</span><input className="input" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder="Smith wedding, Saturday" /></label>
            <label className="field"><span>Guests</span><div className="row" style={{ gap: 6 }}><input className="input" inputMode="decimal" style={{ width: 90 }} value={guests} onChange={(e) => setGuests(e.target.value)} placeholder="50" />
              <button className="btn sm ghost" disabled={!(Number(guests) > 0)} onClick={() => { setRows(rows.map((r) => ({ ...r, portions: guests }))); setSheet(null); }}>Use for every dish</button></div></label>
          </div>
          {rows.map((r, i) => {
            const d = dishes.find((x: any) => String(x.itemId) === r.itemId);
            return (
              <div key={i} className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
                <select className="input grow" style={{ minWidth: 220 }} value={r.itemId} onChange={(e) => set(i, 'itemId', e.target.value)} aria-label="Dish">
                  <option value="">Pick a dish…</option>
                  {cats.map((c) => <optgroup key={c} label={c}>{dishes.filter((x: any) => (x.category || 'Other') === c).map((x: any) => <option key={x.itemId} value={x.itemId}>{x.name}{x.hasIngredients ? '' : ' (no recipe yet)'}</option>)}</optgroup>)}
                </select>
                <input className="input" inputMode="decimal" style={{ width: 100 }} value={r.portions} onChange={(e) => set(i, 'portions', e.target.value)} placeholder="Portions" aria-label="Portions" />
                <span className="dim" style={{ fontSize: 13, minWidth: 110 }}>{d && !d.hasIngredients ? 'No recipe yet' : 'portions'}</span>
                {rows.length > 1 && <button className="btn sm ghost danger" onClick={() => { setRows(rows.filter((_, n) => n !== i)); setSheet(null); }}>Remove</button>}
              </div>
            );
          })}
          <div className="row" style={{ gap: 8 }}>
            {rows.length < 40 && <button className="btn ghost" onClick={() => setRows([...rows, { itemId: '', portions: guests }])}>Add a dish</button>}
            <span className="grow" />
            <button className="btn primary" disabled={busy} onClick={work}>{busy ? 'Working it out…' : 'Work it out'}</button>
          </div>
        </div>
      </section>
      {holds && (holds.holds.length > 0 || holds.done.length > 0 || holds.repeats?.length > 0) && <Holds d={holds} reload={reloadHolds} />}
      {holds && holds.holds.length > 0 && <CateringPrepSection today={holds.today} />}
      {holds && (holds.holds.length > 0 || holds.done.length > 0) && <EventRatings />}
      {holds && <CateringFeed />}
      {sheet && (
        <>
          <div className="grid-2" style={{ gridTemplateColumns: 'repeat(3, 1fr)', marginBottom: 16 }}>
            <section className="panel stat"><b>{num(sheet.portions)}</b><span>portions in all</span></section>
            <section className="panel stat"><b>{money(sheet.costCents, cur)}</b><span>food cost</span></section>
            <section className="panel stat"><b>{sheet.costPerPortionCents === null ? 'n/a' : money(sheet.costPerPortionCents, cur)}</b><span>food cost a portion</span></section>
          </div>
          {sheet.shopping.length > 0 && (
            <section className="panel" style={{ marginBottom: 14 }}>
              <div className="panel-h"><h3 className="grow">Order from your suppliers</h3></div>
              <div className="panel-b" style={{ display: 'grid', gap: 10 }}>
                <p className="muted" style={{ margin: 0 }}>Make one draft order for each supplier from this shopping list. Nothing is sent until you check it and press Send in Purchasing.</p>
                <div className="row wrap" style={{ gap: 12, alignItems: 'center' }}>
                  <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={useStock} onChange={(e) => { setUseStock(e.target.checked); setMade(null); }} />Use what's on hand first</label>
                  <label className="row" style={{ gap: 6 }} title="Orders you sent to a supplier that have not come in yet"><input type="checkbox" checked={useOnOrder} onChange={(e) => { setUseOnOrder(e.target.checked); setMade(null); }} />Count what's already on order</label>
                  <span className="grow" />
                  <button className="btn primary" disabled={ordering} onClick={order}><Icon name="bag" size={16} />{ordering ? 'Making orders…' : 'Make supplier orders'}</button>
                </div>
                {made && <Made r={made} cur={cur} />}
              </div>
            </section>
          )}
          {sheet.shopping.length > 0 && (
            <section className="panel" style={{ marginBottom: 14 }}>
              <div className="panel-h"><h3 className="grow">Set aside for this event</h3>{holdId && <span className="chip teal">Set aside</span>}</div>
              <div className="panel-b" style={{ display: 'grid', gap: 10 }}>
                <p className="muted" style={{ margin: 0 }}>Keep these amounts for {name.trim() || 'this event'} so they aren't used up or counted as available for reorders. Change any amount you won't need from stock.</p>
                <table className="list"><tbody>{sheet.shopping.map((x: any) => (
                  <tr key={x.ingredientId}><td>{x.name}</td>
                    <td className="num"><input className="input" inputMode="decimal" style={{ width: 110, height: 32 }} value={holdQty[x.ingredientId] ?? ''} disabled={!!holdId}
                      onChange={(e) => setHoldQty({ ...holdQty, [x.ingredientId]: e.target.value })} aria-label={`Amount of ${x.name} to set aside`} /> <span className="dim">{x.unit}</span></td></tr>
                ))}</tbody></table>
                <div className="row wrap" style={{ gap: 10, alignItems: 'flex-end' }}>
                  <label className="field"><span>Event date</span><input className="input" type="date" value={holdDate} onChange={(e) => setHoldDate(e.target.value)} disabled={!!holdId} /></label>
                  <label className="row" style={{ fontSize: 14, gap: 6, paddingBottom: 8 }} title="It shows on the kitchen's prep list the day before the event instead of on the day."><input type="checkbox" checked={prepDayBefore} onChange={(e) => setPrepDayBefore(e.target.checked)} disabled={!!holdId} />Prep the day before</label>
                  <label className="field" title="How many people the event is for. It shows on the quote with what it comes to a guest."><span>Guests</span><input className="input" type="number" min={1} max={10000} step={1} style={{ width: 80 }} value={holdGuests ?? guests} onChange={(e) => setHoldGuests(e.target.value)} placeholder="60" disabled={!!holdId} /></label>
                  <label className="field"><span>Client (optional)</span><input className="input" style={{ width: 150 }} maxLength={80} value={client.clientName} onChange={(e) => setClient({ ...client, clientName: e.target.value })} placeholder="Name" disabled={!!holdId} /></label>
                  <label className="field"><span>Client email</span><input className="input" type="email" style={{ width: 180 }} maxLength={120} value={client.clientEmail} onChange={(e) => setClient({ ...client, clientEmail: e.target.value })} disabled={!!holdId} /></label>
                  <label className="field"><span>Client phone</span><input className="input" type="tel" style={{ width: 130 }} maxLength={30} value={client.clientPhone} onChange={(e) => setClient({ ...client, clientPhone: e.target.value })} disabled={!!holdId} /></label>
                  <label className="field" title={`Added to what the client owes, on top of the price. ${settings.catering_service_taxed === '1' ? 'Sales tax goes on it too when sales tax is added.' : 'No sales tax is added on it.'}`}><span>Service charge %</span><input className="input" type="number" min={0} max={30} step={0.5} style={{ width: 90 }} value={svc ?? String(Number(settings.catering_service_pct) || 0)} onChange={(e) => setSvc(e.target.value)} disabled={!!holdId} /></label>
                  <label className="field" title="Shown on the quote as a suggestion only. It is not added to what the client owes."><span>Suggested tip %</span><input className="input" type="number" min={0} max={30} step={0.5} style={{ width: 90 }} value={tip} onChange={(e) => setTip(e.target.value)} placeholder="None" disabled={!!holdId} /></label>
                  <div style={{ flexBasis: '100%' }}>{holdId ? <DietLine x={dietPreview(diet)} style={{ fontSize: 13 }} />
                    : <DietFields f={diet} onChange={setDiet} total={Number((holdGuests ?? guests).trim()) || null} />}</div>
                  <span className="grow" />
                  {holdId ? <span className="dim" style={{ fontSize: 13 }}>Set aside. Supplier orders above still count it as on hand for this event.</span>
                    : <button className="btn primary" disabled={holding} onClick={setAside}>{holding ? 'Setting aside…' : 'Set aside'}</button>}
                </div>
              </div>
            </section>
          )}
          <Sheet d={sheet} cur={cur} diet={dietPreview(diet)} allergy={sheetAllergy} />
        </>
      )}
      {sheet && printing && createPortal(<div className="prep-print"><Sheet d={sheet} cur={cur} forPrint diet={dietPreview(diet)} allergy={sheetAllergy} /></div>, document.body)}
    </>
  );
}
