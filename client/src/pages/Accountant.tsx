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
  { to: '/deposits', icon: 'cash', label: 'Bank deposits', help: 'Deposits matched against the sales they cover.' },
  { to: '/cash-flow', icon: 'chart', label: 'Cash flow', help: 'Money in and out over the coming weeks.' },
  { to: '/report', icon: 'chart', label: 'Weekly report', help: "The owner's weekly summary." },
  { to: '/sent-emails', icon: 'bell', label: 'Sent emails', help: 'The emails BuzzHub sent (the list only).' },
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
