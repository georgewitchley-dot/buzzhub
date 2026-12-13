// Prices and reviews: plan a price change across the menu (see sales and food cost before you commit, apply it in one
// go, undo it later), and a Google reviews desk (read your Google reviews, get a suggested reply, mark it answered).
import { Fragment, useEffect, useState } from 'react';
import { api, money } from '../lib';
import { Modal, useToast } from '../ui';
import { PageHead, useCC, useLive } from './CommandCenter';

const run = (toast: any, p: Promise<any>, ok?: string) => p.then((r) => { if (ok) toast(ok, 'ok'); return r ?? true; }).catch((e) => { toast(e.message, 'err'); return null; });
const F = ({ label, children, grow = true }: { label: string; children: any; grow?: boolean }) => <label className={`field${grow ? ' grow' : ''}`}><span>{label}</span>{children}</label>;
const when = (ts: string) => (ts ? new Date(`${ts.replace(' ', 'T')}Z`).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
const pct = (v: number | null) => (v === null || v === undefined ? '-' : `${v}%`);
const signed = (c: number) => `${c > 0 ? '+' : c < 0 ? '-' : ''}${money(Math.abs(c))}`;
const stars = (n: number) => '★★★★★'.slice(0, Math.max(0, Math.min(5, n))) + '☆☆☆☆☆'.slice(0, 5 - Math.max(0, Math.min(5, n)));
const ROUNDS: [string, string][] = [['none', 'No rounding'], ['0.05', 'Nearest 5¢'], ['0.25', 'Nearest 25¢'], ['0.99', 'End in .99']];

export function PriceDesk() {
  const [tab, setTab] = useState<'prices' | 'reviews'>('prices');
  return (
    <>
      <PageHead title="Prices and reviews" sub="Try out a price change before it goes live, and keep up with your Google reviews.">
        <div className="seg">
          <button className={`btn sm${tab === 'prices' ? ' primary' : ''}`} onClick={() => setTab('prices')}>Price planner</button>
          <button className={`btn sm${tab === 'reviews' ? ' primary' : ''}`} onClick={() => setTab('reviews')}>Google reviews</button>
        </div>
      </PageHead>
      {tab === 'prices' ? <><PricePlanner /><PriceHistory /></> : <ReviewsDesk />}
    </>
  );
}

/* ================= price planner ================= */
function PricePlanner() {
  const toast = useToast();
  const { can } = useCC();
  const [menu] = useLive(['menu'], () => api('/staff/menu'), []);
  const [scope, setScope] = useState<'all' | 'category' | 'items'>('all');
  const [category, setCategory] = useState('');
  const [picked, setPicked] = useState<number[]>([]);
  const [mode, setMode] = useState<'pct' | 'cents'>('pct');
  const [amount, setAmount] = useState('3');
  const [round, setRound] = useState('none');
  const [plan, setPlan] = useState<any>(null);
  const [confirm, setConfirm] = useState(false);
  const active = (menu || []).filter((m: any) => m.active);
  const cats = [...new Set(active.map((m: any) => m.category || ''))].filter(Boolean).sort() as string[];
  const body = () => ({ scope, category, itemIds: picked, mode, amount: mode === 'pct' ? Number(amount) : Math.round(Number(amount) * 100), round });
  const ready = Number(amount) !== 0 && !Number.isNaN(Number(amount)) && (scope !== 'category' || category) && (scope !== 'items' || picked.length);
  useEffect(() => {
    if (!ready) { setPlan(null); return; }
    const t = setTimeout(() => api('/staff/price-plan/preview', { method: 'POST', body: body() }).then(setPlan).catch((e) => setPlan({ error: e.message })), 300);
    return () => clearTimeout(t);
  }, [scope, category, picked.join(','), mode, amount, round, menu]);
  const apply = async () => {
    const r = await run(toast, api('/staff/price-plan/apply', { method: 'POST', body: body() }));
    setConfirm(false);
    if (r) { toast(`${r.changed} prices updated`, 'ok'); setPlan(null); }
  };
  const t = plan?.totals;
  return (
    <section className="panel" style={{ marginBottom: 16 }}><div className="panel-h"><h3>Plan a price change</h3></div><div className="panel-b stack">
      <div className="row wrap">
        <F label="Which dishes" grow={false}><select className="input" value={scope} onChange={(e) => setScope(e.target.value as any)}><option value="all">The whole menu</option><option value="category">One category</option><option value="items">Dishes I pick</option></select></F>
        {scope === 'category' && <F label="Category" grow={false}><select className="input" value={category} onChange={(e) => setCategory(e.target.value)}><option value="">Pick one</option>{cats.map((c) => <option key={c} value={c}>{c}</option>)}</select></F>}
        <F label="Change by" grow={false}><select className="input" value={mode} onChange={(e) => { setMode(e.target.value as any); setAmount(e.target.value === 'pct' ? '3' : '0.50'); }}><option value="pct">Percent</option><option value="cents">Dollar amount</option></select></F>
        <F label={mode === 'pct' ? 'Percent (use - to lower)' : 'Dollars (use - to lower)'} grow={false}><input className="input" style={{ width: 120 }} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></F>
        <F label="Round new prices" grow={false}><select className="input" value={round} onChange={(e) => setRound(e.target.value)}>{ROUNDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></F>
      </div>
      {scope === 'items' && (
        <div className="row wrap" style={{ gap: 6 }}>{active.map((m: any) => {
          const on = picked.includes(m.id);
          return <button key={m.id} className={`chip${on ? ' blue' : ''}`} style={{ cursor: 'pointer', border: 0 }} onClick={() => setPicked(on ? picked.filter((x) => x !== m.id) : [...picked, m.id])}>{m.name}</button>;
        })}</div>
      )}
      {plan?.error && <div className="dim">{plan.error}</div>}
      {t && (
        <>
          <div className="tc-stats">
            <div><b>{t.changing}</b><span>of {t.dishes} prices change</span></div>
            <div><b>{money(t.revenueCents)}</b><span>sales in the last 30 days</span></div>
            <div className={t.liftCents < 0 ? 'warn' : ''}><b>{signed(t.liftCents)}</b><span>more over 30 days if you sell the same amount</span></div>
            <div><b>{pct(t.foodCostPct)} → {pct(t.newFoodCostPct)}</b><span>food cost {t.costedDishes ? `(${t.costedDishes} dishes with recipes)` : '(add recipes to see this)'}</span></div>
          </div>
          <table className="list"><thead><tr><th>Dish</th><th className="num">Now</th><th className="num">New</th><th className="num">Sold (30 days)</th><th className="num">Sales</th><th className="num">At the new price</th><th className="num">Food cost</th></tr></thead>
            <tbody>{plan.items.map((i: any) => (
              <tr key={i.id}><td><b>{i.name}</b>{i.category && <div className="dim" style={{ fontSize: 12 }}>{i.category}</div>}</td>
                <td className="num">{money(i.currentCents)}</td><td className="num"><b>{money(i.newCents)}</b>{i.changeCents !== 0 && <div className="dim" style={{ fontSize: 12 }}>{signed(i.changeCents)}</div>}</td>
                <td className="num">{i.units}</td><td className="num">{money(i.revenueCents)}</td><td className="num">{money(i.projectedCents)}</td>
                <td className="num">{i.costCents === null ? <span className="dim">No recipe</span> : <>{pct(i.foodCostPct)} → <b>{pct(i.newFoodCostPct)}</b></>}</td></tr>
            ))}</tbody></table>
          <div className="row"><span className="dim grow" style={{ fontSize: 12.5 }}>This assumes you sell the same amount. Raising prices can lower sales a little, so start small.</span>
            {can('owner') ? <button className="btn primary" disabled={!t.changing} onClick={() => setConfirm(true)}>Apply {t.changing} new prices</button> : <span className="dim" style={{ fontSize: 12.5 }}>Only the owner can apply prices.</span>}
          </div>
        </>
      )}
      {confirm && t && (
        <Modal title="Change these prices?" onClose={() => setConfirm(false)} width={460}>
          <p>{plan.summary}. {t.changing} prices change on the menu, the register and online ordering right away.</p>
          <p className="dim" style={{ fontSize: 13 }}>You can undo it below if you change your mind.</p>
          <div className="row"><span className="grow" /><button className="btn" onClick={() => setConfirm(false)}>Cancel</button><button className="btn primary" onClick={apply}>Change prices</button></div>
        </Modal>
      )}
    </div></section>
  );
}

function PriceHistory() {
  const toast = useToast();
  const { can } = useCC();
  const [d] = useLive(['menu'], () => api('/staff/price-plan/history'), []);
  const [open, setOpen] = useState<string | null>(null);
  if (!d) return null;
  const undo = async (b: any) => {
    if (!confirm(`Put back the old prices for the ${b.count} dishes changed ${when(b.at)}?`)) return;
    const r = await run(toast, api(`/staff/price-plan/undo/${b.batch}`, { method: 'POST', body: {} }));
    if (r) toast(`${r.restored} prices put back${r.skipped ? `. ${r.skipped} skipped because they were changed since` : ''}`, 'ok');
  };
  return (
    <section className="panel"><div className="panel-h"><h3>Price changes made here</h3></div>
      {!d.batches.length ? <div className="panel-b muted">No planned price changes yet. Every other price edit is in Office, under price history.</div> : (
        <table className="list"><tbody>{d.batches.map((b: any) => (
          <Fragment key={b.batch}>
            <tr><td><b>{when(b.at)}</b><div className="dim" style={{ fontSize: 12 }}>{b.by || 'Someone'} · {b.count} dishes · {signed(b.upCents)} in total</div></td>
              <td>{b.undone ? <span className="chip">Undone {when(b.undoneAt)}</span> : <span className="chip teal">Live</span>}</td>
              <td className="num"><button className="btn ghost sm" onClick={() => setOpen(open === b.batch ? null : b.batch)}>{open === b.batch ? 'Hide' : 'Show dishes'}</button>
                {can('owner') && !b.undone && <button className="btn sm" onClick={() => undo(b)}>Undo</button>}</td></tr>
            {open === b.batch && b.items.map((i: any) => (
              <tr key={`${b.batch}-${i.itemId}`}><td style={{ paddingLeft: 24 }}>{i.name}</td><td>{money(i.oldCents)} → {money(i.newCents)}</td>
                <td className="num dim" style={{ fontSize: 12.5 }}>{!b.undone && i.changedSince ? `Changed since (now ${i.nowCents === null ? 'removed' : money(i.nowCents)})` : ''}</td></tr>
            ))}
          </Fragment>
        ))}</tbody></table>
      )}
    </section>
  );
}

/* ================= Google reviews desk ================= */
function ReviewsDesk() {
  const toast = useToast();
  const [refresh, setRefresh] = useState(0);
  const [d] = useLive(['reviews', 'settings'], () => api(`/staff/reviews-desk${refresh ? '?refresh=1' : ''}`), [refresh]);
  const [draft, setDraft] = useState<any>(null);
  if (!d) return null;
  if (!d.configured) {
    return (
      <section className="panel"><div className="panel-h"><h3>Connect your Google reviews</h3></div><div className="panel-b stack">
        <p style={{ margin: 0 }}>BuzzHub can show your latest Google reviews and help you write replies. It needs two things, added in Settings under "Google reviews":</p>
        <ol style={{ margin: 0, paddingLeft: 20, lineHeight: 1.6 }}>
          <li><b>Your Google place ID</b> {d.placeIdSet ? <span className="chip teal">Added</span> : <span className="chip amber">Missing</span>}. Look up your business on Google's "Place ID Finder" page and copy the ID (it starts with ChIJ).</li>
          <li><b>A Google Places API key</b> {d.keySet ? <span className="chip teal">Added</span> : <span className="chip amber">Missing</span>}. Make one in Google Cloud with the Places API (New) turned on. Only the owner can add it, and it is never shown again after saving.</li>
        </ol>
        <p className="dim" style={{ fontSize: 12.5, margin: 0 }}>Google only shares your 5 most relevant reviews this way, and replies are posted from your Google Business Profile. BuzzHub writes the reply for you to copy.</p>
      </div></section>
    );
  }
  if (d.error) return <section className="panel"><div className="panel-b stack"><b>{d.error}</b><div><button className="btn sm" onClick={() => setRefresh(refresh + 1)}>Try again</button></div></div></section>;
  const getDraft = async (rv: any) => {
    const r = await run(toast, api('/staff/reviews-desk/draft', { method: 'POST', body: { author: rv.author, rating: Math.max(1, rv.rating || 1), text: (rv.text || '').slice(0, 4000) } }));
    if (r) setDraft({ review: rv, reply: rv.reply || r.reply });
  };
  const mark = async (rv: any, reply: string, replied = true) => {
    if (await run(toast, api('/staff/reviews-desk/replied', { method: 'POST', body: { reviewKey: rv.key, reply: reply.slice(0, 4000), replied } }), replied ? 'Marked as answered' : 'Marked as not answered')) setDraft(null);
  };
  const copy = (text: string) => navigator.clipboard?.writeText(text).then(() => toast('Reply copied', 'ok')).catch(() => toast('Could not copy. Select the text and copy it.', 'err'));
  return (
    <>
      <div className="grid-2" style={{ gridTemplateColumns: 'repeat(3, 1fr)', marginBottom: 16 }}>
        <section className="panel stat"><b>{d.rating ?? '-'}</b><span>Google rating</span></section>
        <section className="panel stat"><b>{d.count}</b><span>reviews on Google</span></section>
        <section className="panel stat"><b>{d.reviews.filter((r: any) => !r.replied).length}</b><span>shown here not answered yet</span></section>
      </div>
      <section className="panel"><div className="panel-h"><h3>Latest reviews</h3><span className="grow" /><button className="btn ghost sm" onClick={() => setRefresh(refresh + 1)}>Refresh</button></div>
        {!d.reviews.length ? <div className="panel-b muted">Google did not send any reviews yet.</div> : (
          <table className="list"><tbody>{d.reviews.map((rv: any) => (
            <tr key={rv.key}><td><b>{rv.author}</b> <span style={{ color: '#e0a400' }}>{stars(rv.rating)}</span><div className="dim" style={{ fontSize: 12 }}>{rv.ago}</div>
              {rv.text && <div style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>{rv.text}</div>}
              {rv.replied && <div className="dim" style={{ fontSize: 12, marginTop: 4 }}>Answered {when(rv.repliedAt)}{rv.repliedBy ? ` by ${rv.repliedBy}` : ''}</div>}</td>
              <td className="num" style={{ whiteSpace: 'nowrap' }}>{rv.replied ? <span className="chip teal">Answered</span> : <span className="chip amber">Needs a reply</span>}
                <div style={{ marginTop: 6 }}><button className="btn sm" onClick={() => getDraft(rv)}>{rv.replied ? 'See reply' : 'Write a reply'}</button></div></td></tr>
          ))}</tbody></table>
        )}
        <div className="panel-b dim" style={{ fontSize: 12.5 }}>Updated {new Date(d.fetchedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}. Google refreshes these about every 30 minutes.</div>
      </section>
      {draft && (
        <Modal title={`Reply to ${draft.review.author}`} onClose={() => setDraft(null)} width={560}>
          <div className="stack">
            {draft.review.text && <div className="dim" style={{ fontSize: 13, whiteSpace: 'pre-wrap' }}>"{draft.review.text}"</div>}
            <textarea className="input" rows={8} maxLength={4000} value={draft.reply} onChange={(e) => setDraft({ ...draft, reply: e.target.value })} />
            <span className="dim" style={{ fontSize: 12.5 }}>Make it personal: mention something from their review. Then copy it, open Google and paste it as your reply.</span>
            <div className="row wrap">
              <button className="btn" onClick={() => copy(draft.reply)}>Copy reply</button>
              <a className="btn" href="https://business.google.com/reviews" target="_blank" rel="noreferrer">Reply on Google</a>
              <span className="grow" />
              {draft.review.replied && <button className="btn ghost" onClick={() => mark(draft.review, '', false)}>Not answered</button>}
              <button className="btn primary" onClick={() => mark(draft.review, draft.reply)}>I replied</button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}

/* ================= settings panel ================= */
export function GoogleReviewsPanel({ f, setF }: { f: any; setF: any }) {
  const toast = useToast();
  const { can } = useCC();
  const [setup, setSetup] = useState<any>(null);
  const [key, setKey] = useState('');
  useEffect(() => { api('/staff/reviews-desk/setup').then(setSetup).catch(() => {}); }, []);
  const saveKey = async (k: string) => {
    const r = await run(toast, api('/staff/reviews-desk/key', { method: 'PUT', body: { key: k } }), k ? 'Key saved' : 'Key removed');
    if (r) { setSetup({ ...setup, keySet: r.keySet }); setKey(''); }
  };
  return (
    <section className="panel"><div className="panel-h"><h3>Google reviews</h3></div><div className="panel-b stack">
      <F label="Google place ID (starts with ChIJ)"><input className="input" value={f.google_place_id || ''} maxLength={300} onChange={(e) => setF({ ...f, google_place_id: e.target.value.trim() })} placeholder="ChIJ…" /></F>
      {can('owner') ? (
        <div className="row">
          <F label={setup?.keySet ? 'Places API key (saved, type a new one to replace it)' : 'Places API key'}><input className="input" type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} placeholder={setup?.keySet ? '••••••••' : 'AIza…'} /></F>
          <button className="btn" type="button" disabled={!key.trim()} onClick={() => saveKey(key.trim())}>Save key</button>
          {setup?.keySet && <button className="btn ghost" type="button" onClick={() => saveKey('')}>Remove</button>}
        </div>
      ) : <span className="dim" style={{ fontSize: 12.5 }}>Places API key: {setup?.keySet ? 'added by the owner' : 'not added yet (the owner adds it)'}.</span>}
      <span className="dim" style={{ fontSize: 12.5 }}>Used on Prices and reviews to show your latest Google reviews. The key is kept private and never shown again. Save the place ID with the Save button below.</span>
    </div></section>
  );
}
