// The accountant's view (round 60): an accountant signs in with their PIN and sees only the money reports, read-only.
// The servers allow an accountant only the requests in accountant-routes.json; everything else answers
// "Accountants can only look at reports." This file has the accountant's home page and a read-only invoice list
// (round 61: with the credit notes on each invoice, which they can print).
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, money } from '../lib';
import { InvoiceCredits } from './InvoiceCredits';
import { PageHead, useCC, useLive } from './CommandCenter';

/** The pages an accountant sees (the left menu and the home page). */
export const ACCOUNTANT_PAGES = [
  { to: '/reports', icon: 'chart', label: 'Daily sales', help: 'Sales, payments, refunds and voids for any day, with a spreadsheet download.' },
  { to: '/sales-tax', icon: 'cash', label: 'Sales tax', help: 'Taxable sales and tax collected, month by month, the filing periods and the monthly summary.' },
  { to: '/payroll', icon: 'clock', label: 'Payroll', help: 'Hours, overtime, wages and tips by person for any dates.' },
  { to: '/voids-comps', icon: 'chart', label: 'Voids and comps', help: 'Every void and comp, who did it and why.' },
  { to: '/invoices', icon: 'ticket', label: 'Invoices', help: 'Catering and event invoices: totals, paid and still owed.' },
  { to: '/supplier-bills', icon: 'box', label: 'Supplier bills', help: 'Bills from suppliers, paid and unpaid.' },
  { to: '/recurring-bills', icon: 'calendar', label: 'Recurring bills', help: 'Rent, utilities and other bills that come every month.' },
  { to: '/paid-outs', icon: 'cash', label: 'Paid-outs', help: 'Cash paid out of the drawer, with receipts.' },
  { to: '/petty-cash', icon: 'cash', label: 'Petty cash', help: 'The petty cash box: money in, what was spent with receipts, and counts.' },
  { to: '/deposits', icon: 'cash', label: 'Bank deposits', help: 'Deposits matched against the sales they cover.' },
  { to: '/cash-flow', icon: 'chart', label: 'Cash flow', help: 'Money in and out over the coming weeks.' },
  { to: '/profit-loss', icon: 'chart', label: 'Profit and loss', help: 'Sales, cost of goods, labor and other costs by month, next to the month before.' },
  { to: '/report', icon: 'chart', label: 'Weekly report', help: "The owner's weekly summary." },
  { to: '/sent-emails', icon: 'bell', label: 'Sent emails', help: 'The emails BuzzHub sent (the list only).' },
  { to: '/close-months', icon: 'lock', label: 'Closed months', help: 'The months the owner has closed, and when.' },
];

export function AccountantHome() {
  const { user, settings } = useCC() as any;
  return (
    <div>
      <PageHead title={`Hello, ${String(user?.name || '').split(' ')[0]}`} sub={`You can look at the money reports for ${settings?.business_name || 'the business'}. Nothing here can be changed from your sign-in.`} />
      <div className="grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: 12 }}>
        {ACCOUNTANT_PAGES.map((p) => <Link key={p.to} to={p.to} className="panel" style={{ padding: 14, textDecoration: 'none', color: 'inherit' }}>
          <b>{p.label}</b><div className="dim" style={{ fontSize: 13, marginTop: 4 }}>{p.help}</div></Link>)}
      </div>
    </div>
  );
}

const LABEL: Record<string, string> = { draft: 'Draft', sent: 'Sent', accepted: 'Accepted', deposit_paid: 'Deposit paid', paid: 'Paid', cancelled: 'Cancelled' };
/** Invoices, read-only: GET /staff/invoices. */
export function AccountantInvoices() {
  const { settings } = useCC() as any; const cur = settings?.currency;
  const [d] = useLive(['invoices'], () => api('/staff/invoices'));
  const [credits, setCredits] = useState<any>(null);
  if (!d) return null;
  const open = d.invoices.filter((i: any) => !['paid', 'cancelled'].includes(i.status));
  return (
    <div>
      <PageHead title="Invoices" sub={`${open.length} open, ${money(open.reduce((a: number, i: any) => a + i.dueCents, 0), cur)} still owed.`} />
      <section className="panel">
        {d.invoices.length === 0 ? <div className="panel-b muted">No invoices yet.</div> : (
          <table className="list"><thead><tr><th>Invoice</th><th>Customer</th><th>Event</th><th>Total</th><th>Paid</th><th>Still owed</th><th>Status</th><th /></tr></thead>
            <tbody>{d.invoices.map((i: any) => (
              <tr key={i.id} style={{ opacity: i.status === 'cancelled' ? 0.5 : 1 }}>
                <td><b>{i.title}</b>{i.creditedCents > 0 && <div className="dim" style={{ fontSize: 12.5 }}>Credited {money(i.creditedCents, cur)}</div>}{i.remindersText && <div className="dim" style={{ fontSize: 12.5 }}>{i.remindersText}</div>}{i.plan?.length > 0 && <div className="dim" style={{ fontSize: 12.5 }}>Payment plan: {i.plan.filter((p: any) => p.status === 'paid').length} of {i.plan.length} paid{i.nextPaymentText ? ` · ${i.nextPaymentText}` : ''}</div>}</td><td>{i.customer_name}</td><td className="muted">{i.event_date || ''}</td>
                <td className="num">{money(i.totalCents, cur)}</td><td className="num">{money(i.paidCents, cur)}</td><td className="num">{money(i.dueCents, cur)}</td>
                <td><span className={`chip ${i.status === 'paid' ? 'teal' : i.status === 'sent' ? 'amber' : ''}`}>{LABEL[i.status] || i.status}</span></td>
                <td style={{ textAlign: 'right' }}>{i.credits?.length > 0 && <button className="btn sm ghost" onClick={() => setCredits(i)}>Credits ({i.credits.length})</button>}</td></tr>
            ))}</tbody></table>
        )}
      </section>
      {credits && <InvoiceCredits inv={credits} ro onClose={() => setCredits(null)} />}
    </div>
  );
}

/* ===== Round 62: what accountants looked at (owner only, on the Staff page) ===== */
const ACCESS_NAMES: [RegExp, string][] = [
  [/^\/settings/, 'Opened BuzzHub'], [/^\/reports\/day/, 'Daily sales'], [/^\/reports\/sales-tax|^\/sales-tax/, 'Sales tax'], [/^\/accountant-pack/, 'Monthly summary'],
  [/^\/payroll/, 'Payroll'], [/^\/voids-comps/, 'Voids and comps'], [/^\/refunds/, 'Refunds'], [/^\/invoices\/\d+\/credits/, 'Credit notes'], [/^\/invoices/, 'Invoices'],
  [/^\/supplier-bills/, 'Supplier bills'], [/^\/recurring-bills/, 'Recurring bills'], [/^\/paid-outs/, 'Paid-outs'], [/^\/cash-flow/, 'Cash flow'], [/^\/profit-loss/, 'Profit and loss'], [/^\/deposits/, 'Bank deposits'],
  [/^\/weekly-report/, 'Weekly report'], [/^\/emails/, 'Sent emails'], [/^\/books\/closed/, 'Closed months'],
];
const accessName = (path: string) => {
  const [p, q] = path.replace(/^\/api\/staff/, '').split('?');
  const name = ACCESS_NAMES.find(([rx]) => rx.test(p))?.[1] || p;
  const qs = new URLSearchParams(q || '');
  const span = qs.get('month') || [qs.get('from'), qs.get('to')].filter(Boolean).join(' to ');
  return span ? `${name} (${span})` : name;
};
const at = (sql: string | null) => (sql ? new Date(`${String(sql).replace(' ', 'T')}Z`).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'never');

export function AccountantAccess() {
  const [days, setDays] = useState(30);
  const [d] = useLive([], () => api(`/staff/accountant-access?days=${days}`), [days]);
  const [all, setAll] = useState(false);
  if (!d || d.accountants.length === 0) return null;
  const list = all ? d.list : d.list.slice(0, 15);
  return (
    <section className="panel" style={{ marginTop: 16 }}>
      <div className="panel-h"><h3>Accountant access</h3>
        <select className="input" style={{ width: 'auto' }} value={days} onChange={(e) => setDays(Number(e.target.value))}>{[7, 30, 90, 180].map((n) => <option key={n} value={n}>Last {n} days</option>)}</select></div>
      <div className="dim" style={{ fontSize: 13, marginBottom: 8 }}>What your accountants looked at and when they signed in. Repeat visits to the same page within 10 minutes count once. Kept {d.keepDays} days.</div>
      <table className="list"><thead><tr><th>Accountant</th><th>Last sign-in</th><th>Last seen</th><th className="num">Pages opened</th></tr></thead>
        <tbody>{d.accountants.map((a: any) => <tr key={a.id} style={{ opacity: a.active ? 1 : 0.5 }}><td><b>{a.name}</b>{!a.active && <span className="dim"> (turned off)</span>}</td>
          <td>{at(a.lastSignIn)}</td><td>{at(a.lastSeen)}</td><td className="num">{a.requests}</td></tr>)}</tbody></table>
      {d.list.length === 0 ? <div className="muted" style={{ marginTop: 8 }}>Nothing looked at in the last {d.days} days.</div> : (
        <table className="list" style={{ marginTop: 12 }}><thead><tr><th>When</th><th>Who</th><th>Looked at</th><th className="num">Times</th><th>From</th></tr></thead>
          <tbody>{list.map((x: any) => <tr key={x.id}><td className="dim">{at(x.lastAt)}</td><td>{x.name}</td><td>{accessName(x.path)}</td><td className="num">{x.hits}</td><td className="dim">{x.ip}</td></tr>)}</tbody></table>)}
      {d.list.length > 15 && <button className="btn sm ghost" style={{ marginTop: 8 }} onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${d.list.length}`}</button>}
    </section>
  );
}
