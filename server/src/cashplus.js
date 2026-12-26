// Round 64 (lane B): the cash flow forecast (desk.js cashFlow, GET /cash-flow) also counts invoices coming in and
// recurring bills going out. Ported to Go in backend/internal/server/cashplus.go.
// Money in from invoices (sent, accepted or deposit paid, with money still owed; drafts and cancelled ones are left out):
// - with a payment plan (invplan.js): every payment not paid in full, for what is left on it, on its due date
//   ("Invoice: Ann Sample, Wedding lunch, payment 2");
// - without a plan: the deposit still owed comes the day before the event when that is earlier than the rest is due
//   ("..., deposit"), and the rest on the invoice's due date, or the event day when there is no due date ("..., balance"
//   after a deposit line, else just "Invoice: Ann Sample, Wedding lunch"). An invoice with neither date is listed in
//   invoicesNoDate and not counted.
// - Late money (a date before today) is NOT counted in the forecast: it is listed in overdueInvoices with
//   overdueInvoicesCents, so the balance never leans on money that is already late.
// Money out from recurring bills (books.js), autopay ones too (the money leaves either way): every due date from the
// bill's next due date up to the last day of the forecast, the bill's name as the label ("Rent"). A due date already
// past (not marked paid) counts today, labelled "Rent (late)", like late supplier bills.
// Each day adds invoicesInCents and recurringOutCents (both positive amounts) and lines: [{kind: invoice|recurring,
// label, cents (in is positive, out negative), invoiceId|billId, ...}]; the same lines are in items, so netCents and
// the balance include them. The answer adds invoicesInCents, recurringOutCents, overdueInvoices, overdueInvoicesCents,
// invoicesNoDate.
import { db } from './db.js';
import { invoiceTotals } from './club.js';
import { invoicePlan } from './invplan.js';

const OPEN = ['sent', 'accepted', 'deposit_paid'];
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const dim = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m is 1-12
const addMonths = (d, n, dueDay) => { const y = Number(d.slice(0, 4)); const m = Number(d.slice(5, 7)) - 1 + n; const ny = y + Math.floor(m / 12); const nm = (m % 12) + 1;
  return `${ny}-${String(nm).padStart(2, '0')}-${String(Math.min(dueDay, dim(ny, nm))).padStart(2, '0')}`; };
const advance = (b, d) => (b.every === 'weekly' ? addDays(d, 7) : addMonths(d, b.every === 'monthly' ? 1 : b.every === 'quarterly' ? 3 : 12, b.due_day));
const realDay = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);

/** Invoice money still to come: [{date|null, label, cents, invoiceId, n?, part}] in invoice order. */
export function invoiceInflows(today) {
  const out = [];
  for (const inv of db.prepare(`SELECT * FROM invoices WHERE status IN (${OPEN.map(() => '?').join(',')}) ORDER BY id`).all(...OPEN)) {
    const t = invoiceTotals(inv);
    if (t.dueCents <= 0) continue;
    const name = `Invoice: ${inv.customer_name}, ${inv.title}`;
    const { plan } = invoicePlan(inv, t, undefined, today);
    if (plan.length) {
      for (const p of plan) {
        const left = p.amountCents - p.paidCents;
        if (left > 0) out.push({ date: p.dueOn, label: `${name}, payment ${p.n}`, cents: left, invoiceId: inv.id, part: 'payment', n: p.n });
      }
      continue;
    }
    const ev = realDay(inv.event_date) ? inv.event_date : null;
    const due = realDay(inv.due_date) ? inv.due_date : ev;
    const dep = t.depositDueCents;
    if (dep > 0 && ev && addDays(ev, -1) < due) {
      out.push({ date: addDays(ev, -1), label: `${name}, deposit`, cents: dep, invoiceId: inv.id, part: 'deposit' });
      if (t.dueCents - dep > 0) out.push({ date: due, label: `${name}, balance`, cents: t.dueCents - dep, invoiceId: inv.id, part: 'balance' });
    } else out.push({ date: due, label: name, cents: t.dueCents, invoiceId: inv.id, part: 'all' });
  }
  return out;
}

/** Recurring bill due dates from today to end (late ones on today): [{date, label, cents (negative), billId, autopay, late, dueOn}]. */
export function recurringOutflows(today, end) {
  const out = [];
  for (const b of db.prepare('SELECT * FROM recurring_bills WHERE active = 1 ORDER BY id').all()) {
    let d = b.next_due;
    for (let i = 0; i < 400 && d <= end; i += 1) {
      const late = d < today;
      out.push({ date: late ? today : d, label: `${b.name}${late ? ' (late)' : ''}`, cents: -b.amount_cents, billId: b.id, autopay: !!b.autopay, late, dueOn: d });
      d = advance(b, d);
    }
  }
  return out;
}

/** What cashFlow adds: lines by day and the totals. */
export function cashFlowExtras(today, end) {
  const byDay = {};
  const put = (d, l) => { (byDay[d] = byDay[d] || []).push(l); };
  const overdue = []; const noDate = [];
  for (const x of invoiceInflows(today)) {
    const l = { kind: 'invoice', label: x.label, cents: x.cents, invoiceId: x.invoiceId, part: x.part, n: x.n ?? null, dueOn: x.date };
    if (!x.date) noDate.push({ label: x.label, cents: x.cents, invoiceId: x.invoiceId });
    else if (x.date < today) overdue.push({ date: x.date, label: x.label, cents: x.cents, invoiceId: x.invoiceId });
    else if (x.date <= end) put(x.date, l);
  }
  for (const x of recurringOutflows(today, end)) put(x.date, { kind: 'recurring', label: x.label, cents: x.cents, billId: x.billId, autopay: x.autopay, late: x.late, dueOn: x.dueOn });
  // invoices first, then recurring bills (each in the order found)
  for (const d of Object.keys(byDay)) byDay[d].sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'invoice' ? -1 : 1));
  overdue.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.invoiceId - b.invoiceId));
  return { byDay, overdue, noDate };
}
