"""Round 64, lane B: the cash flow forecast counts invoices and recurring bills (cashplus.js / desk.js), and profit and
loss by month (pnl.js) vs their Go ports.

1. GET /cash-flow: invoices (plan payments, deposit before the event + balance, plain due date, late ones listed apart
   and not counted, no date listed apart; drafts, paid and cancelled left out) and recurring bills (autopay too, every
   due date in the window, late ones today). Per day invoicesInCents, recurringOutCents, lines; totals.
2. GET /books/pnl?month= and /books/pnl.csv (managers, owners, accountants; staff 403): cash basis sales (orders after
   discounts, refunds' sales part, invoice payments before tax, catering less refunds), cost of goods (food, drinks,
   supplies), labor (payroll wages with overtime), other expenses (tips left out), gross profit, prime cost, net; this
   month beside last month."""
import datetime, re
from contractlib import *
from tablekit import sqlite, pg, raw

JN, JG = '/tmp/jb22_n', '/tmp/jb22_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '7392'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Ann Sample', 'role': 'staff', 'pin': '7391'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Lee Example', 'role': 'accountant', 'pin': '7394'}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro', 'cash_balance_cents': 500000}, jar=jar)

TODAY = call(N, 'GET', '/api/staff/books/pnl', jar=JN)[1]['today']
T = datetime.date.fromisoformat(TODAY)
D = lambda n: (T + datetime.timedelta(days=n)).isoformat()
CM = TODAY[:7]
PM = (T.replace(day=1) - datetime.timedelta(days=1)).isoformat()[:7]
NM = (T.replace(day=28) + datetime.timedelta(days=5)).isoformat()[:7]

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}')
IDS = ('id', 'createdAt', 'userId', 'at')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v

LINES = lambda c: '[{"name":"Package","qty":1,"cents":%d}]' % c
INV = [  # id, token, title, customer, status, cents, tax, deposit %, event, due
    (994001, 'b22tok1', 'Wedding lunch', 'Ann Sample', 'sent', 100000, 0, 0, None, D(5)),
    (994002, 'b22tok2', 'Office party', 'Pat Example', 'sent', 90000, 0, 0, None, D(30)),
    (994003, 'b22tok3', 'Birthday', 'Lee Example', 'accepted', 50000, 0, 20, D(10), D(20)),
    (994004, 'b22tok4', 'Draft party', 'Ann Sample', 'draft', 70000, 0, 0, None, D(3)),
    (994005, 'b22tok5', 'Retirement dinner', 'Pat Example', 'sent', 40000, 0, 0, None, None),
    (994006, 'b22tok6', 'Paid brunch', 'Ann Sample', 'paid', 30000, 0, 0, None, D(3)),
    (994007, 'b22tok7', 'Late lunch', 'Lee Example', 'deposit_paid', 20000, 8, 0, None, D(-2)),
    (994008, 'b22tok8', 'Gala', 'Ann Sample', 'sent', 60000, 0, 50, D(6), None),
    (994009, 'b22tok9', 'Cancelled tea', 'Pat Example', 'cancelled', 10000, 0, 0, None, D(3)),
    (994010, 'b22tok10', 'Board dinner', 'Lee Example', 'paid', 100000, 8, 0, None, f'{CM}-01'),
]

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    MJ = f'/tmp/jb22_{lab}_pat'; login(base, '7392', MJ)
    SJ = f'/tmp/jb22_{lab}_ann'; login(base, '7391', SJ)
    AJ = f'/tmp/jb22_{lab}_lee'; login(base, '7394', AJ)

    # ================= 1. cash flow =================
    r['cf_before'] = S('GET', '/cash-flow?days=30')
    for i, tok, title, cust, st, cents, tax, dep, ev, due in INV:
        own(lab, f"INSERT INTO invoices (id, token, title, customer_name, status, lines, tax_rate, deposit_pct, event_date, due_date) VALUES ({i}, '{tok}', '{title}', '{cust}', '{st}', '{LINES(cents)}', {tax}, {dep}, "
            + (f"'{ev}'" if ev else 'NULL') + ', ' + (f"'{due}'" if due else 'NULL') + ')')
    # a plan on the office party: 30000 late (10000 of it paid), 30000 in 4 days, 30000 in 40 days
    for n, d in [(1, D(-3)), (2, D(4)), (3, D(40))]:
        own(lab, f"INSERT INTO invoice_plan_items (invoice_id, n, due_on, amount_cents) VALUES (994002, {n}, '{d}', 30000)")
    own(lab, "INSERT INTO invoice_payments (invoice_id, amount_cents, method, at) VALUES (994002, 10000, 'cash', '2020-01-01 12:00:00')")
    own(lab, "INSERT INTO invoice_payments (invoice_id, amount_cents, method, at) VALUES (994007, 1600, 'cash', '2020-01-01 12:00:00')")
    own(lab, "INSERT INTO invoice_payments (invoice_id, amount_cents, method, at) VALUES (994008, 30000, 'cash', '2020-01-01 12:00:00')")
    # recurring bills: rent a day late (monthly), internet weekly on autopay, one removed
    own(lab, f"INSERT INTO recurring_bills (id, name, category, amount_cents, every, next_due, due_day, autopay, active) VALUES (994001, 'B22 Rent', 'rent', 200000, 'monthly', '{D(-1)}', {int(D(-1)[8:])}, 0, 1)")
    own(lab, f"INSERT INTO recurring_bills (id, name, category, amount_cents, every, next_due, due_day, autopay, active) VALUES (994002, 'B22 Internet', 'utilities', 8000, 'weekly', '{D(2)}', {int(D(2)[8:])}, 1, 1)")
    own(lab, f"INSERT INTO recurring_bills (id, name, category, amount_cents, every, next_due, due_day, autopay, active) VALUES (994003, 'B22 Old loan', 'loan', 5000, 'monthly', '{D(3)}', 1, 0, 0)")
    r['cf30'] = S('GET', '/cash-flow?days=30')
    r['cf60'] = S('GET', '/cash-flow?days=60')
    r['cf_mgr'] = C('GET', '/cash-flow', j=MJ)[0]
    r['cf_acc'] = C('GET', '/cash-flow', j=AJ)[0]

    # ================= 2. profit and loss =================
    for sql in [
        f"INSERT INTO orders (id, number, status, subtotal_cents, discount_cents, tax_cents, tip_cents, total_cents, payment_method, created_at, paid_at) VALUES (993201, 9201, 'paid', 100000, 10000, 7200, 1500, 98700, 'card', '{CM}-01 18:00:00', '{CM}-01 18:00:00')",
        f"INSERT INTO orders (id, number, status, subtotal_cents, discount_cents, tax_cents, tip_cents, total_cents, payment_method, created_at, paid_at) VALUES (993202, 9202, 'paid', 50000, 0, 4000, 0, 54000, 'card', '{CM}-01 18:00:00', '{CM}-01 18:00:00')",
        f"INSERT INTO orders (id, number, status, subtotal_cents, discount_cents, tax_cents, tip_cents, total_cents, payment_method, created_at, paid_at) VALUES (993203, 9203, 'void', 99999, 0, 0, 0, 99999, 'card', '{CM}-01 18:00:00', '{CM}-01 18:00:00')",
        f"INSERT INTO orders (id, number, status, subtotal_cents, discount_cents, tax_cents, tip_cents, total_cents, payment_method, created_at, paid_at) VALUES (993204, 9204, 'paid', 80000, 0, 6400, 0, 86400, 'cash', '{PM}-15 18:00:00', '{PM}-15 18:00:00')",
        f"INSERT INTO refunds (order_id, amount_cents, reason, method, at) VALUES (993202, 10800, 'cold', 'card', '{CM}-01 20:00:00')",
        f"INSERT INTO invoice_payments (invoice_id, amount_cents, method, at) VALUES (994010, 54000, 'card', '{CM}-01 19:00:00')",
        f"INSERT INTO catering_hold_payments (hold_id, amount_cents, paid_on, method) VALUES (1, 20000, '{CM}-01', 'card')",
        f"INSERT INTO catering_hold_refunds (hold_id, payment_id, amount_cents, refunded_on) VALUES (1, 1, 5000, '{CM}-01')",
        f"INSERT INTO supplier_bills (supplier_id, number, bill_date, due_date, amount_cents, status, category) VALUES (1, 'B22-1', '{CM}-01', '{NM}-01', 30000, 'paid', 'food')",
        f"INSERT INTO supplier_bills (supplier_id, number, bill_date, due_date, amount_cents, status, category) VALUES (1, 'B22-2', '{CM}-01', '{NM}-01', 10000, 'paid', 'drinks')",
        f"INSERT INTO supplier_bills (supplier_id, number, bill_date, due_date, amount_cents, status, category) VALUES (1, 'B22-3', '{CM}-01', '{NM}-01', 5000, 'paid', 'supplies')",
        f"INSERT INTO supplier_bills (supplier_id, number, bill_date, due_date, amount_cents, status, category) VALUES (1, 'B22-4', '{CM}-01', '{NM}-01', 15000, 'paid', 'utilities')",
        f"INSERT INTO supplier_bills (supplier_id, number, bill_date, due_date, amount_cents, status, category) VALUES (1, 'B22-5', '{CM}-01', '{NM}-01', 77777, 'void', 'food')",
        f"INSERT INTO supplier_bills (supplier_id, number, bill_date, due_date, amount_cents, status, category) VALUES (1, 'B22-6', '{PM}-10', '{PM}-20', 25000, 'paid', 'food')",
        f"INSERT INTO supplier_bills (supplier_id, number, bill_date, due_date, amount_cents, status, category) VALUES (1, 'B22-7', '{PM}-10', '{PM}-20', 3000, 'paid', 'repairs')",
        f"INSERT INTO recurring_paid (bill_id, due_on, paid_on, amount_cents, user_id, created_at) VALUES (994001, '{CM}-01', '{CM}-01', 200000, 1, '{CM}-01 10:00:00')",
        f"INSERT INTO recurring_paid (bill_id, due_on, paid_on, amount_cents, user_id, created_at) VALUES (994001, '{PM}-01', '{PM}-01', 190000, 1, '{PM}-01 10:00:00')",
        f"INSERT INTO cash_moves (id, session_id, kind, amount_cents, reason, user_id, at) VALUES (994101, 1, 'out', 700, 'B22 tips', 1, '{CM}-01 18:00:00')",
        "INSERT INTO paidout_info (move_id, category, vendor) VALUES (994101, 'tips', '')",
        "UPDATE users SET hourly_cents = 2000 WHERE name = 'Ann Sample'",
        "UPDATE users SET hourly_cents = 0 WHERE name = 'Pat Example'",
        f"INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) SELECT id, '{CM}-01 14:00:00', '{CM}-01 22:00:00', 0 FROM users WHERE name = 'Ann Sample'",
        f"INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) SELECT id, '{CM}-01 14:00:00', '{CM}-01 16:00:00', 0 FROM users WHERE name = 'Pat Example'",
        f"INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) SELECT id, '{PM}-08 12:00:00', '{PM}-10 09:00:00', 0 FROM users WHERE name = 'Ann Sample'",
    ]:
        own(lab, sql)
    r['pnl'] = S('GET', '/books/pnl')
    r['pnl_q'] = S('GET', f'/books/pnl?month={CM}')
    r['pnl_prev'] = S('GET', f'/books/pnl?month={PM}')
    r['pnl_empty'] = S('GET', '/books/pnl?month=2001-02')
    r['pnl_bad'] = [C('GET', f'/books/pnl?month={x}') for x in ('2026-13', 'abc', '1999-12', NM)]
    r['pnl_roles'] = [C('GET', '/books/pnl', j=MJ)[0], C('GET', '/books/pnl', j=AJ)[0], C('GET', '/books/pnl', j=SJ)[0],
                      C('GET', '/books/pnl.csv', j=AJ)[0], C('GET', '/books/pnl.csv', j=SJ)[0]]
    csv = raw(base, f'/api/staff/books/pnl.csv?month={CM}', jar)
    r['csv'] = (csv[0], csv[1], csv[2].decode())
    r['csv_bad'] = C('GET', '/books/pnl.csv?month=abc')
    r['cf_after'] = S('GET', '/cash-flow?days=30')

n, g = res['node'], res['go']
for k in n:
    check(f'same: {k}', n[k] == g[k], diff(n[k], g[k]))
e = n
E = lambda msg, st=400: (st, {'error': msg})

# ---- cash flow ----
b0 = e['cf_before'][1]
check('before: new fields, nothing yet', b0['invoicesInCents'] == 0 and b0['recurringOutCents'] == 0 and b0['overdueInvoices'] == [] and b0['invoicesNoDate'] == []
      and all(d['lines'] == [] and d['invoicesInCents'] == 0 and d['recurringOutCents'] == 0 for d in b0['days']), b0)
cf = e['cf30'][1]
day = {d['date']: d for d in cf['days']}
L = lambda d: [(l['kind'], l['label'], l['cents']) for l in day[d]['lines']]
check('plan payment in 4 days', L(D(4)) == [('invoice', 'Invoice: Pat Example, Office party, payment 2', 30000)], L(D(4)))
check('plain invoice on its due date', L(D(5)) == [('invoice', 'Invoice: Ann Sample, Wedding lunch', 100000)], L(D(5)))
check('deposit the day before the event, balance on the due date', ('invoice', 'Invoice: Lee Example, Birthday, deposit', 10000) in L(D(9))
      and L(D(20)) == [('invoice', 'Invoice: Lee Example, Birthday, balance', 40000)], (L(D(9)), L(D(20))))
check('deposit already paid: rest on the event day', L(D(6)) == [('invoice', 'Invoice: Ann Sample, Gala', 30000)], L(D(6)))
check('recurring: late rent today, internet weekly (autopay)', L(TODAY) == [('recurring', 'B22 Rent (late)', -200000)]
      and L(D(2)) == [('recurring', 'B22 Internet', -8000)] and L(D(9)) == [('invoice', 'Invoice: Lee Example, Birthday, deposit', 10000), ('recurring', 'B22 Internet', -8000)], (L(TODAY), L(D(9))))
rent_next = [d for d in day if any(l['label'] == 'B22 Rent' for l in day[d]['lines'])]
check('rent next month', len(rent_next) == 1, rent_next)
check('lines also in items and the balance', all(any(i['label'] == l['label'] and i['cents'] == l['cents'] for i in day[d]['items']) for d in day for l in day[d]['lines'])
      and day[D(5)]['netCents'] == sum(i['cents'] for i in day[D(5)]['items']), day[D(5)])
inv_total = sum(d['invoicesInCents'] for d in cf['days']); rec_total = sum(d['recurringOutCents'] for d in cf['days'])
check('totals', cf['invoicesInCents'] == inv_total == 30000 + 100000 + 10000 + 40000 + 30000 and cf['recurringOutCents'] == rec_total, (cf['invoicesInCents'], inv_total, rec_total))
check('internet 5 times, autopay flag', len([1 for d in cf['days'] for l in d['lines'] if l['label'] == 'B22 Internet' and l['autopay'] is True]) == 5, cf)
check('overdue invoices listed, not counted', [(x['date'], x['label'], x['cents']) for x in cf['overdueInvoices']]
      == [(D(-3), 'Invoice: Pat Example, Office party, payment 1', 20000), (D(-2), 'Invoice: Lee Example, Late lunch', 20000)] and cf['overdueInvoicesCents'] == 40000, cf['overdueInvoices'])
check('no date listed', [(x['label'], x['cents']) for x in cf['invoicesNoDate']] == [('Invoice: Pat Example, Retirement dinner', 40000)], cf['invoicesNoDate'])
check('drafts, paid, cancelled, removed bills left out', not any(w in l['label'] for d in cf['days'] for l in d['lines'] for w in ('Draft', 'Paid brunch', 'Cancelled', 'Old loan', 'Board')), cf)
check('60 days: payment 3', any(l['label'] == 'Invoice: Pat Example, Office party, payment 3' for d in e['cf60'][1]['days'] for l in d['lines']), e['cf60'])
check('cash flow: owner and accountant only', (e['cf_mgr'], e['cf_acc']) == (403, 200), (e['cf_mgr'], e['cf_acc']))

# ---- profit and loss ----
p = e['pnl'][1]
ln = {l['key']: l for l in p['lines']}
V = lambda k: (ln[k]['cents'], ln[k]['prevCents'])
check('pnl: month, last month, partial', (p['month'], p['prevMonth'], p['partial'], p['basis']) == (CM, PM, True, 'cash') and e['pnl_q'] == e['pnl'], p)
check('pnl: line order', [l['key'] for l in p['lines']] == ['orders', 'refunds', 'invoices', 'catering', 'sales', 'cogs-food', 'cogs-drinks', 'cogs-supplies', 'cogs', 'grossProfit',
      'labor', 'primeCost', 'other-repairs', 'other-rent', 'other-utilities', 'otherTotal', 'net'], [l['key'] for l in p['lines']])
check('pnl: sales', (V('orders'), V('refunds'), V('invoices'), V('catering'), V('sales')) == ((140000, 80000), (-10000, 0), (50000, 0), (15000, 0), (195000, 80000)), p['lines'][:5])
check('pnl: cost of goods (void left out)', (V('cogs-food'), V('cogs-drinks'), V('cogs-supplies'), V('cogs')) == ((30000, 25000), (10000, 0), (5000, 0), (45000, 25000)), ln['cogs'])
check('pnl: labor with overtime', V('labor') == (16000, 40 * 2000 + 5 * 3000) and p['noRate'] == ['Pat Example'], (ln['labor'], p['noRate']))
check('pnl: gross, prime, other (tips left out), net', (V('grossProfit'), V('primeCost'), V('other-rent'), V('other-utilities'), V('other-repairs'), V('otherTotal'), V('net'))
      == ((150000, 55000), (61000, 120000), (200000, 190000), (15000, 0), (0, 3000), (215000, 193000), (150000 - 16000 - 215000, 55000 - 95000 - 193000)), p['lines'])
check('pnl: change and %', (ln['sales']['changeCents'], ln['sales']['changePct'], ln['primeCost']['pctOfSales'], ln['primeCost']['prevPctOfSales'], ln['cogs-drinks']['changePct'])
      == (115000, 143.8, 31.3, 150, None) and p['primeCostPct'] == 31.3, ln['primeCost'])
pp = e['pnl_prev'][1]
check('pnl: last month not partial', pp['partial'] is False and pp['month'] == PM and [l['cents'] for l in pp['lines'] if l['key'] == 'sales'] == [80000], pp)
pe = e['pnl_empty'][1]
check('pnl: empty month', all(l['cents'] == 0 and l['changePct'] is None and l['pctOfSales'] is None for l in pe['lines'])
      and [l['key'] for l in pe['lines'] if l['group'] == 'other'] == ['otherTotal'], pe)
check('pnl: bad months', e['pnl_bad'] == [E('Pick a month like 2026-01'), E('Pick a month like 2026-01'), E('Pick a month like 2026-01'), E('That month has not started yet.')], e['pnl_bad'])
check('pnl: roles', e['pnl_roles'] == [200, 200, 403, 200, 403], e['pnl_roles'])
check('pnl csv', e['csv'][:2] == (200, 'text/csv') and e['csv'][2].split('\n')[0] == f"Line,{p['label']},{pp['label']},Change,Change %,% of sales"
      and 'Net sales,1950.00,800.00,1150.00,143.8,100' in e['csv'][2] and "Prime cost (cost of goods + labor),610.00,1200.00,-590.00,-49.2,31.3" in e['csv'][2], e['csv'])
check('pnl csv: bad month', e['csv_bad'] == E('Pick a month like 2026-01'), e['csv_bad'])
done()
