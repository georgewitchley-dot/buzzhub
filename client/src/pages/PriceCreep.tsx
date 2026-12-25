// Suppliers raising prices (Purchasing > Price watch): per supplier, the items that cost more on the last delivery than
// on the first one in the period, the average rise weighted by spend and what it adds a month (GET /suppliers/price-creep).
// Questions sent to suppliers about their prices are listed with "Record their answer": what they said and the prices they
// agreed to, which go on the supplier's contract so a delivery charged more is flagged (POST /suppliers/price-questions/:id/answer).
import { Fragment, useState } from 'react';
import { api, money } from '../lib';
import { Modal, useToast } from '../ui';
import { useCC, useLive } from './CommandCenter';

export function PriceCreep() {
  const { settings, reloadSettings } = useCC() as any; const cur = settings.currency; const toast = useToast();
  const [days, setDays] = useState(90);
  const [d, reload] = useLive(['menu'], () => api(`/staff/suppliers/price-creep?days=${days}`), [days]);
  const [open, setOpen] = useState<number | null>(null);
  const [pct, setPct] = useState<string | null>(null);
  // Ask a supplier about its price rises: preview the email, add a note, send (POST /suppliers/:id/price-question)
  const [ask, setAsk] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [qs, reloadQs] = useLive(['menu', 'purchasing'], () => api('/staff/suppliers/price-questions'), []);
  const [ans, setAns] = useState<any>(null);
  if (!d) return null;
  const openAnswer = (q: any) => {
    const sup = d.suppliers.find((s: any) => s.supplierId === q.supplierId);
    const items = (sup?.lines || []).map((l: any) => ({ ingredientId: l.ingredientId, name: l.name, unit: l.unit, on: Boolean(l.up), price: (l.lastCents / 100).toFixed(2), until: '' }));
    setAns({ q, text: '', items });
  };
  const saveAnswer = async () => {
    setBusy(true);
    try {
      const prices = ans.items.filter((i: any) => i.on).map((i: any) => ({ ingredientId: i.ingredientId, agreedCents: Math.round(Number(i.price) * 100), until: i.until || undefined }));
      const r = await api(`/staff/suppliers/price-questions/${ans.q.id}/answer`, { method: 'POST', body: { answer: ans.text, prices } });
      toast(r.text, 'ok'); setAns(null); reloadQs(); reload();
    } catch (e: any) { toast(e.message, 'err'); } finally { setBusy(false); }
  };
  const setItem = (k: number, patch: any) => setAns({ ...ans, items: ans.items.map((x: any, i: number) => (i === k ? { ...x, ...patch } : x)) });
  const preview = async (s: any, note = '') => {
    try {
      const p = await api(`/staff/suppliers/${s.supplierId}/price-question`, { method: 'POST', body: { preview: true, days, note: note || undefined } });
      setAsk({ s, note, ...p });
    } catch (e: any) { toast(e.message, 'err'); }
  };
  const sendAsk = async () => {
    setBusy(true);
    try {
      const r = await api(`/staff/suppliers/${ask.s.supplierId}/price-question`, { method: 'POST', body: { days, note: ask.note || undefined } });
      toast(`Sent to ${r.to}. Their answer comes to your email.`, 'ok'); setAsk(null); reload();
    } catch (e: any) { toast(e.message, 'err'); } finally { setBusy(false); }
  };
  const savePct = async () => {
    try {
      await api('/staff/settings', { method: 'PUT', body: { price_creep_pct: pct } });
      toast(Number(pct) > 0 ? `Suppliers up more than ${pct}% on average are flagged.` : 'Supplier price flags turned off.', 'ok');
      setPct(null); reloadSettings?.(); reload();
    } catch (e: any) { toast(e.message, 'err'); }
  };
  const c2 = (c: number) => money(Math.round(c), cur);
  const checkNow = async () => {
    try {
      const r = await api('/staff/suppliers/price-creep/check', { method: 'POST', body: {} });
      toast(r.sent ? `Alert sent for ${r.sent} supplier${r.sent === 1 ? '' : 's'}.` : r.flagged.length ? 'Owners and managers were already told about these this month.' : 'No supplier is flagged right now.', 'ok'); reload();
    } catch (e: any) { toast(e.message, 'err'); }
  };
  const shown = d.suppliers.filter((s: any) => s.compared > 0);
  const day = (on: string) => new Date(`${on}T12:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric' });
  const pctT = (p: number | null) => (p === null ? 'no price' : `${p}%`);
  const plates = (rows: any[], withSuppliers = false) => (
    <table className="list"><thead><tr><th>Menu item</th><th>Cost per plate before</th><th>Now</th><th>Extra per plate</th><th>Menu price</th><th>Margin before → now</th></tr></thead>
      <tbody>{rows.map((m: any) => (
        <tr key={m.itemId}><td>{m.name}{withSuppliers && m.suppliers?.length > 0 && <div className="dim" style={{ fontSize: 12 }}>From {m.suppliers.join(', ')}</div>}</td>
          <td className="num muted">{c2(m.beforeCents)}</td><td className="num">{c2(m.nowCents)}</td>
          <td className="num"><span className="chip rose">+{c2(m.extraCentsPerPlate)}</span></td>
          <td className="num">{m.priceCents > 0 ? c2(m.priceCents) : <span className="dim">No price</span>}</td>
          <td className="num">{pctT(m.marginBeforePct)} → <b>{pctT(m.marginNowPct)}</b></td></tr>
      ))}</tbody></table>
  );
  return (
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-h"><h3 className="grow">Suppliers raising prices</h3>
        <div className="seg">{[30, 90, 180].map((n) => <button key={n} aria-pressed={days === n} onClick={() => setDays(n)}>{n} days</button>)}</div></div>
      {d.flagged.length > 0 && <div className="panel-b stack" style={{ gap: 6 }}>{d.flagged.map((t: string) => <div key={t} className="chip rose" style={{ whiteSpace: 'normal', height: 'auto', padding: '6px 10px' }}>{t}</div>)}</div>}
      {(d.menuHit || []).length > 0 && <div className="panel-b" style={{ paddingTop: 4 }}>
        <div style={{ fontSize: 13.5, fontWeight: 600, marginBottom: 4 }}>Menu items hit hardest</div>
        <div className="dim" style={{ fontSize: 12.5, marginBottom: 6 }}>What these price rises add to one plate, from the recipe. Check whether the menu price still works.</div>
        {plates(d.menuHit, true)}</div>}
      {shown.length === 0 ? <div className="panel-b muted" style={{ fontSize: 13.5 }}>Nothing to compare yet. When you receive supplier orders, the price you paid for each item is compared from one delivery to the next, per supplier.</div> : (
        <table className="list"><thead><tr><th>Supplier</th><th>Items that cost more</th><th>Average change</th><th>A month at what you buy</th><th /></tr></thead>
          <tbody>{shown.map((s: any) => (<Fragment key={s.supplierId}>
            <tr><td><b>{s.name}</b>{s.flagged && <span className="chip rose" style={{ marginLeft: 6 }}>Up more than {d.thresholdPct}%</span>}<div className="dim" style={{ fontSize: 12 }}>{s.text}</div>
              {s.menuCount > 0 && <div className="dim" style={{ fontSize: 12 }}>Makes {s.menuCount} menu item{s.menuCount === 1 ? '' : 's'} cost more to make.</div>}
              {s.cheaperCount > 0 && <div className="dim" style={{ fontSize: 12 }}>{s.cheaperCount} item{s.cheaperCount === 1 ? ' was' : 's were'} cheaper from another supplier.</div>}
              {s.alertedAt && <div className="dim" style={{ fontSize: 11.5 }}>Owners and managers were told on {new Date(`${String(s.alertedAt).replace(' ', 'T')}Z`).toLocaleDateString([], { month: 'short', day: 'numeric' })}.</div>}
              {s.askedOn && <div className="dim" style={{ fontSize: 11.5 }}>You asked them about it on {day(s.askedOn)}.</div>}</td>
              <td className="num">{s.upCount} of {s.compared}</td>
              <td className="num"><span className={`chip ${s.avgPct > 0 ? 'rose' : 'teal'}`}>{s.avgPct > 0 ? '+' : ''}{s.avgPct}%</span></td>
              <td className="num">{s.extraCentsPerMonth > 0 ? `${c2(s.extraCentsPerMonth)} more` : s.extraCentsPerMonth < 0 ? `${c2(-s.extraCentsPerMonth)} less` : 'No change'}</td>
              <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>{s.upCount > 0 && <button className="btn sm ghost" onClick={() => preview(s)}>Ask them about it</button>}
                <button className="btn sm ghost" onClick={() => setOpen(open === s.supplierId ? null : s.supplierId)}>{open === s.supplierId ? 'Hide items' : 'See items'}</button></td></tr>
            {open === s.supplierId && <tr><td colSpan={5} style={{ padding: 0 }}>
              <table className="list"><thead><tr><th>Item</th><th>First delivery</th><th>Last delivery</th><th>Change</th><th>Times it went up</th><th>A month</th></tr></thead>
                <tbody>{s.lines.map((l: any) => (
                  <tr key={l.ingredientId}><td>{l.name}<div className="dim" style={{ fontSize: 12 }}>{l.deliveries} deliver{l.deliveries === 1 ? 'y' : 'ies'}, about {l.monthlyQty} {l.unit} a month</div>
                    {l.cheaper && <div style={{ fontSize: 12, color: 'var(--teal)' }}>{l.cheaper.name} charged {c2(l.cheaper.unitCents)} / {l.unit} on {day(l.cheaper.lastOn)}</div>}</td>
                    <td className="num muted">{c2(l.firstCents)} / {l.unit}</td><td className="num">{c2(l.lastCents)} / {l.unit}</td>
                    <td className="num">{l.pct === null ? <span className="dim">Only one delivery</span> : <span className={`chip ${l.pct > 0 ? 'rose' : l.pct < 0 ? 'teal' : ''}`}>{l.pct > 0 ? '+' : ''}{l.pct}%</span>}</td>
                    <td className="num">{l.rises}</td>
                    <td className="num">{l.extraCentsPerMonth > 0 ? `${c2(l.extraCentsPerMonth)} more` : l.extraCentsPerMonth < 0 ? `${c2(-l.extraCentsPerMonth)} less` : ''}</td></tr>
                ))}</tbody></table>
              {s.menuItems?.length > 0 && <div className="panel-b" style={{ paddingTop: 8 }}>
                <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 4 }}>Menu items that cost more to make{s.menuCount > s.menuItems.length ? ` (top ${s.menuItems.length} of ${s.menuCount})` : ''}</div>
                {plates(s.menuItems)}</div>}</td></tr>}
          </Fragment>))}</tbody></table>
      )}
      <div className="panel-b dim" style={{ fontSize: 12.5, paddingTop: 6 }}>Compares what you paid on the first and the last delivery of each item in the last {d.days} days. The average is weighted by what you spend on each item, and the monthly amount uses how much you bought.
        {' '}{d.thresholdPct > 0 ? `Suppliers up more than ${d.thresholdPct}% on average over 90 days are flagged, and owners and managers get a phone alert on Monday morning the first time (then at most once a month per supplier).` : 'Flags and alerts are off.'}
        {' '}{pct === null ? <button className="btn sm ghost" style={{ padding: '0 6px', height: 22 }} onClick={() => setPct(String(d.thresholdPct))}>Change</button>
          : <span className="row" style={{ display: 'inline-flex', gap: 6 }}>Flag above this % (0 = off):
            <input className="input" type="number" min={0} max={100} style={{ width: 70, height: 26 }} value={pct} onChange={(e) => setPct(e.target.value)} />
            <button className="btn sm primary" onClick={savePct}>Save</button><button className="btn sm ghost" onClick={() => setPct(null)}>Cancel</button></span>}
        {' '}{d.thresholdPct > 0 && <button className="btn sm ghost" style={{ padding: '0 6px', height: 22 }} onClick={checkNow}>Send alerts now</button>}</div>
      {qs?.questions?.length > 0 && <div className="panel-b" style={{ paddingTop: 4 }}>
        <div style={{ fontSize: 13.5, fontWeight: 600, marginBottom: 4 }}>Questions you sent about prices</div>
        <table className="list"><tbody>{qs.questions.slice(0, 10).map((q: any) => (
          <tr key={q.id}><td><b>{q.supplier}</b><div className="dim" style={{ fontSize: 12 }}>Asked {day(q.askedOn)} about {q.items} item{q.items === 1 ? '' : 's'}</div></td>
            <td style={{ fontSize: 13 }}>{q.answered ? <><div>{q.answer}</div>
              {q.prices.length > 0 && <div className="dim" style={{ fontSize: 12 }}>Agreed: {q.prices.map((p: any) => `${p.name} ${c2(p.agreedCents)}${p.unit ? ` / ${p.unit}` : ''} until ${day(p.until)}`).join(', ')}</div>}
              <div className="dim" style={{ fontSize: 11.5 }}>Recorded {day(q.answeredOn)}{q.answeredBy ? ` by ${q.answeredBy}` : ''}</div></> : <span className="dim">No answer recorded yet</span>}</td>
            <td style={{ textAlign: 'right' }}>{!q.answered && <button className="btn sm ghost" onClick={() => openAnswer(q)}>Record their answer</button>}</td></tr>
        ))}</tbody></table></div>}
      {ans && <Modal title={`What did ${ans.q.supplier} say?`} onClose={() => setAns(null)} width={600}>
        <div className="stack" style={{ gap: 10 }}>
          <label className="field"><span>Their answer</span>
            <textarea className="input" rows={3} maxLength={2000} value={ans.text} onChange={(e) => setAns({ ...ans, text: e.target.value })} placeholder="They will keep tomatoes at $2.10 until the end of March." /></label>
          {ans.items.length > 0 && <>
            <div style={{ fontSize: 13.5, fontWeight: 600 }}>Prices they agreed to (optional)</div>
            <div className="dim" style={{ fontSize: 12.5 }}>Tick each item they agreed a price for. It goes on their contract, and a delivery charged more than that is flagged. Leave the date empty for a year.</div>
            <table className="list"><thead><tr><th /><th>Item</th><th>Agreed price</th><th>Until</th></tr></thead><tbody>
              {ans.items.map((it: any, k: number) => (
                <tr key={it.ingredientId}><td><input type="checkbox" checked={it.on} onChange={(e) => setItem(k, { on: e.target.checked })} /></td><td>{it.name}</td>
                  <td><input className="input" type="number" min={0} step="0.01" style={{ width: 90 }} disabled={!it.on} value={it.price} onChange={(e) => setItem(k, { price: e.target.value })} /> {it.unit ? `/ ${it.unit}` : ''}</td>
                  <td><input className="input" type="date" disabled={!it.on} value={it.until} onChange={(e) => setItem(k, { until: e.target.value })} /></td></tr>
              ))}</tbody></table></>}
          <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
            <button className="btn ghost" onClick={() => setAns(null)}>Cancel</button>
            <button className="btn primary" disabled={!ans.text.trim() || busy} onClick={saveAnswer}>{busy ? 'Saving…' : 'Save'}</button></div>
        </div>
      </Modal>}
      {ask && <Modal title={`Ask ${ask.s.name} about their prices`} onClose={() => setAsk(null)} width={560}>
        <div className="stack" style={{ gap: 10 }}>
          <div style={{ fontSize: 13.5 }}>{ask.to ? <>To: <b>{ask.to}</b></> : <span style={{ color: 'var(--bad)' }}>This supplier has no email on file. Add one in Purchasing, Suppliers, or copy the message below and send it yourself.</span>}</div>
          <div style={{ fontSize: 13.5 }}>Subject: <b>{ask.subject}</b></div>
          <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'var(--font)', fontSize: 13.5, margin: 0, padding: 10, border: '1px solid var(--line)', borderRadius: 'var(--r-md)' }}>{ask.body}</pre>
          <label className="field"><span>Add a line of your own (optional)</span>
            <textarea className="input" rows={2} maxLength={500} value={ask.note} onChange={(e) => setAsk({ ...ask, note: e.target.value })} onBlur={() => preview(ask.s, ask.note)} /></label>
          {ask.s.askedOn && <div className="dim" style={{ fontSize: 12.5 }}>You last asked them on {day(ask.s.askedOn)}. You can ask once a week.</div>}
          <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
            <button className="btn ghost" onClick={() => setAsk(null)}>Cancel</button>
            <button className="btn primary" disabled={!ask.to || busy} onClick={sendAsk}>{busy ? 'Sending…' : 'Send'}</button></div>
        </div>
      </Modal>}
    </section>
  );
}
