"""Round 63, lane D: bank deposits by month with reconcile (depmonth.js / depmonth.go) and the close-month checklist
(closecheck.js / closecheck.go, the force rule in monthclose), each against its Go port.

1. GET /deposits/month: expected per source for the month's days, deposits split by their share of covered days,
   fees, differences, uncovered days and the status; POST/DELETE /deposits/month/reconcile with its refusals (a closed
   month can't be un-reconciled); accountants read the month view, can't reconcile.
2. GET /books/close-check: open orders, still clocked in, unsettled cash-outs (drivers and servers, once used),
   supplier bills, recurring bills, days without a deposit, unpaid invoices, not reconciled; POST /books/close answers
   409 while blocking items are open unless force: true (audited with the count).
3. Needs you dep-uncovered: card sales 5 to 30 days ago without a deposit, gone once a deposit covers them."""
import datetime, re, zoneinfo
from contractlib import *
from tablekit import sqlite, pg


def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?Z?$')
IDS = ('id', 'at', 'closedAt', 'reopenedAt', 'ts', 'created_at')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v

def addm(m, n):
    k = int(m[:4]) * 12 + int(m[5:7]) - 1 + n
    return f'{k // 12}-{k % 12 + 1:02d}'
def addd(d, n):
    return (datetime.date.fromisoformat(d) + datetime.timedelta(days=n)).isoformat()

res = {}
for base, lab in [(N, 'node'), (G, 'go')]:
    r = res[lab] = {}
    OJ, MJ, AJ, SJ = f'/tmp/jd21_{lab}_o', f'/tmp/jd21_{lab}_m', f'/tmp/jd21_{lab}_a', f'/tmp/jd21_{lab}_s'
    login(base, '8642', OJ)
    C = lambda m, p, b=None, j=OJ: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=OJ: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    C('PUT', '/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro'})
    C('POST', '/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '7382'})
    C('POST', '/users', {'name': 'Sam Sample', 'role': 'staff', 'pin': '7381'})
    C('POST', '/users', {'name': 'Ann Sample', 'role': 'accountant', 'pin': '7391'})
    C('POST', '/users', {'name': 'Lee Example', 'role': 'staff', 'pin': '7384'})
    login(base, '7382', MJ); login(base, '7381', SJ); login(base, '7391', AJ)
    users = {u['name']: u['id'] for u in C('GET', '/users')[1]}
    owner_id = users['Owner']
    PM1 = C('GET', '/books/closed')[1]['lastMonth']; CM = addm(PM1, 1); PM2 = addm(PM1, -1)

    # sales in last month (paid orders, each made by the owner)
    C('POST', '/menu', {'name': 'Burger', 'category': 'Mains', 'price_cents': 1500})
    item = q(lab, "SELECT id FROM menu_items WHERE name = 'Burger'")
    def sale(day, method, cents, extra=''):
        oid = C('POST', '/orders', {'items': [{'itemId': item, 'qty': 1}], 'customerName': 'Ann Sample'})[1]['id']
        ts = f'{day} 18:00:00'
        own(lab, f"UPDATE orders SET status = 'paid', created_at = '{ts}', paid_at = '{ts}', payment_method = '{method}', subtotal_cents = {cents}, discount_cents = 0, tax_cents = 0, tip_cents = 0, total_cents = {cents}{extra} WHERE id = {oid}")
        return oid
    sale(f'{PM1}-03', 'card', 10000); sale(f'{PM1}-03', 'cash', 5000); sale(f'{PM1}-04', 'card', 20000)
    sale(f'{PM1}-10', 'venmo', 3000); sale(f'{PM1}-20', 'card', 8000)
    sale(f'{PM1}-12', 'cash', 2500, f", fulfillment = 'delivery', driver_id = {users['Lee Example']}, delivered_at = '{PM1}-12 19:00:00'")

    # ================= 1. deposits by month =================
    r['month_none'] = S('GET', '/deposits/month')
    dep = lambda src, amt, d, f, t: C('POST', '/deposits', {'source': src, 'amountCents': amt, 'depositDate': d, 'coverFrom': f, 'coverTo': t})[0]
    first = f'{PM1}-01'
    r['deps'] = [dep('card', 29220, f'{PM1}-06', f'{PM1}-03', f'{PM1}-04'), dep('cash', 5000, f'{PM1}-04', f'{PM1}-03', f'{PM1}-03'),
                 dep('app', 2943, f'{PM1}-12', f'{PM1}-10', f'{PM1}-10'), dep('card', 1000, f'{PM1}-02', addd(first, -2), first),
                 dep('cash', 2500, f'{PM1}-13', f'{PM1}-12', f'{PM1}-12')]
    r['month_bad'] = [S('GET', f'/deposits/month?month={m}') for m in ('2026-13', 'abc', addm(CM, 1))]
    r['month_pm1'] = S('GET', f'/deposits/month?month={PM1}')
    r['month_pm2'] = S('GET', f'/deposits/month?month={PM2}')
    r['month_cm'] = (lambda x: (x[0], x[1]['status'], x[1]['over'], x[1]['canReconcile']))(S('GET', f'/deposits/month?month={CM}'))
    r['month_mgr'] = S('GET', f'/deposits/month?month={PM1}', j=MJ)[0]
    r['month_acc'] = S('GET', f'/deposits/month?month={PM1}', j=AJ) == r['month_pm1']
    r['rec_bad'] = [S('POST', '/deposits/month/reconcile', b) for b in ({}, {'month': '2026-1'}, {'month': CM}, {'month': PM1, 'note': 'x' * 201}, {'month': PM1, 'note': 5})]
    r['rec_mgr'] = S('POST', '/deposits/month/reconcile', {'month': PM1}, MJ)[0]
    r['rec_acc'] = S('POST', '/deposits/month/reconcile', {'month': PM1}, AJ)
    r['rec'] = S('POST', '/deposits/month/reconcile', {'month': PM1, 'note': '  The 20th is in the next statement  '})
    r['rec_again'] = S('POST', '/deposits/month/reconcile', {'month': PM1})
    r['unrec_bad'] = [S('DELETE', p) for p in ('/deposits/month/reconcile', '/deposits/month/reconcile?month=2026-13', f'/deposits/month/reconcile?month={PM2}')]

    # ================= 2. close checklist =================
    open_o = C('POST', '/orders', {'items': [{'itemId': item, 'qty': 1}], 'customerName': 'Pat Example'})[1]['id']
    own(lab, f"UPDATE orders SET created_at = '{PM1}-15 17:00:00' WHERE id = {open_o}")
    sam = users['Sam Sample']
    own(lab, f"INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) VALUES ({sam}, '{PM1}-28 15:00:00', NULL, 0)")
    own(lab, f"INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) VALUES ({sam}, '{PM1}-27 15:00:00', '{PM1}-27 23:00:00', 0)")
    r['check_before_use'] = [(x['kind'], x['text']) for x in C('GET', f'/books/close-check?month={PM1}')[1]['items'] if x['kind'] == 'cash-out']
    own(lab, f"INSERT INTO server_settles (day, user_id, cash_cents, cash_tips_cents, card_tips_cents, expected_cents, counted_cents, over_short_cents, note, settled_by, at) VALUES ('{PM1}-03', {owner_id}, 0, 0, 0, 0, 0, 0, '', {owner_id}, '{PM1}-03 23:00:00')")
    own(lab, f"INSERT INTO driver_settles (day, user_id, orders, float_cents, cash_cents, tips_cents, expected_cents, counted_cents, over_short_cents, note, settled_by, at) VALUES ('{PM2}-05', {users['Lee Example']}, 0, 0, 0, 0, 0, 0, 0, '', {owner_id}, '{PM2}-05 23:00:00')")
    C('POST', '/suppliers', {'name': 'Pat Example Produce'})
    sup = q(lab, "SELECT id FROM suppliers WHERE name = 'Pat Example Produce'")
    C('POST', '/supplier-bills', {'supplierId': sup, 'number': 'B7', 'billDate': f'{PM1}-05', 'dueDate': f'{CM}-05', 'amountCents': 12000, 'category': 'food'})
    b7 = q(lab, "SELECT id FROM supplier_bills WHERE number = 'B7'")
    C('POST', f'/supplier-bills/{b7}/pay', {'amountCents': 2000, 'method': 'check', 'paidOn': f'{CM}-01'})
    C('POST', '/supplier-bills', {'supplierId': sup, 'number': 'B8', 'billDate': f'{PM2}-05', 'dueDate': f'{PM2}-20', 'amountCents': 3000, 'category': 'food'})
    C('POST', '/recurring-bills', {'name': 'Rent', 'category': 'rent', 'amountCents': 200000, 'every': 'monthly', 'nextDue': f'{PM1}-01'})
    C('POST', '/recurring-bills', {'name': 'Phone', 'category': 'utilities', 'amountCents': 5000, 'every': 'monthly', 'nextDue': f'{PM1}-09', 'autopay': True})
    own(lab, f"INSERT INTO invoices (token, title, customer_name, status, sent_at) VALUES ('d21tok1', 'Office lunch', 'Ann Sample', 'sent', '{PM1}-08 15:00:00')")
    own(lab, f"INSERT INTO invoices (token, title, customer_name, status, sent_at) VALUES ('d21tok2', 'Board dinner', 'Pat Example', 'paid', '{PM1}-09 15:00:00')")

    r['check'] = S('GET', f'/books/close-check?month={PM1}')
    r['check_default'] = S('GET', '/books/close-check') == r['check']
    r['check_pm2'] = S('GET', f'/books/close-check?month={PM2}')
    r['check_bad'] = [S('GET', f'/books/close-check?month={m}') for m in ('2026-00', addm(CM, 2))]
    r['check_mgr'] = S('GET', f'/books/close-check?month={PM1}', j=MJ) == r['check']
    r['check_acc'] = S('GET', f'/books/close-check?month={PM1}', j=AJ) == r['check']
    r['check_staff'] = S('GET', f'/books/close-check?month={PM1}', j=SJ)[0]
    r['close_blocked'] = S('POST', '/books/close', {'month': PM1})
    r['close_force_str'] = S('POST', '/books/close', {'month': PM1, 'force': 'yes'})
    r['close_force'] = S('POST', '/books/close', {'month': PM1, 'force': True})[0]
    r['check_closed'] = (lambda v: (v['closed'], v['blocking']))(C('GET', f'/books/close-check?month={PM1}')[1])
    r['unrec_closed'] = S('DELETE', f'/deposits/month/reconcile?month={PM1}')
    r['month_closed'] = (lambda v: (v['closed'], v['status']))(C('GET', f'/deposits/month?month={PM1}')[1])
    C('POST', '/books/reopen', {'month': PM1, 'reason': 'Fix the deposits'})
    r['unrec'] = S('DELETE', f'/deposits/month/reconcile?month={PM1}')
    r['check_after_unrec'] = [x['kind'] for x in C('GET', f'/books/close-check?month={PM1}')[1]['items'] if not x['blocking']]
    r['close_pm2'] = S('POST', '/books/close', {'month': PM2})[0]
    r['audit'] = [(a['action'], a['detail']) for a in C('GET', '/audit')[1] if a['action'].startswith('books.close') or a['action'].startswith('deposit.')]

    # ================= 3. Needs you =================
    needs = lambda: [strip({k: x[k] for k in ('severity', 'title', 'detail', 'path')}) for x in C('GET', '/command/autopilot')[1]['needs'] if x['id'].endswith(':dep-uncovered')]
    tl = datetime.datetime.now(zoneinfo.ZoneInfo('America/Chicago')).date().isoformat()
    d7, d3 = addd(tl, -7), addd(tl, -3)
    r['needs_none'] = needs()
    sale(d7, 'card', 4400); sale(d7, 'zelle', 1100); sale(d3, 'card', 999)
    r['needs'] = needs()
    dep('card', 4300, tl, d7, d7)
    r['needs_card_done'] = needs()
    dep('app', 1100, tl, d7, d7)
    r['needs_done'] = needs()

n, g = res['node'], res['go']
def same(key, label=None, want=None):
    ok_ = n[key] == g[key] and (want is None or want(n[key]))
    check(label or key, ok_, f'node={n[key]!r}\n      go  ={g[key]!r}')

LBL = n['check'][1].get('label', '?')
src = lambda v, s: next(x for x in v['sources'] if x['source'] == s)
same('month_none', 'month: no month = last month', lambda v: v[0] == 200 and v[1]['label'] == LBL)
same('deps', 'deposits saved', lambda v: v == [200] * 5)
same('month_bad', 'month: bad and future months refused', lambda v: [x[1]['error'] for x in v] == ['Pick a month', 'Pick a month', 'That month has not started yet.'])
same('month_pm1', 'month: per source, split deposit, fees, uncovered', lambda v: v[0] == 200
     and src(v[1], 'card')['expectedCents'] == 38000 and src(v[1], 'card')['depositedCents'] == 29553 and src(v[1], 'card')['uncoveredDays'] == 1
     and src(v[1], 'cash')['expectedCents'] == 7500 and src(v[1], 'cash')['matched'] is True
     and src(v[1], 'app')['estFeesCents'] == 57 and src(v[1], 'app')['unexplainedCents'] == 0
     and [d['monthCents'] for d in v[1]['deposits'] if d['split']] == [333]
     and [(u['source'], u['cents']) for u in v[1]['uncovered']] == [('card', 8000)]
     and v[1]['status'] == 'uncovered' and v[1]['canReconcile'] is True)
same('month_pm2', 'month: the other part of the split deposit', lambda v: v[0] == 200 and v[1]['deposits'][0]['monthCents'] == 667 and v[1]['status'] == 'different')
same('month_cm', 'month: this month is still running', lambda v: v == (200, 'running', False, False))
same('month_mgr', 'month: owners only', lambda v: v == 403)
same('month_acc', 'month: accountants read it', lambda v: v is True)
same('rec_bad', 'reconcile: refusals', lambda v: [x[1]['error'] for x in v] == ['Pick a month', 'Pick a month', 'You can only reconcile a month that has ended.', 'Keep the note to 200 characters or fewer', 'Write the note as text'])
same('rec_mgr', 'reconcile: owners only', lambda v: v == 403)
same('rec_acc', 'reconcile: accountants cannot', lambda v: v[0] == 403)
same('rec', 'reconcile: kept with who, note and the difference', lambda v: v[0] == 200 and v[1]['status'] == 'reconciled' and v[1]['reconciled']['by'] == 'Owner'
     and v[1]['reconciled']['note'] == 'The 20th is in the next statement' and v[1]['reconciled']['diffCents'] == v[1]['totals']['diffCents'] and v[1]['canReconcile'] is False)
same('rec_again', 'reconcile: already reconciled', lambda v: v == (409, {'error': f'{LBL} is already reconciled.'}))
same('unrec_bad', 'undo: refusals', lambda v: [x[0] for x in v] == [400, 400, 409] and v[2][1]['error'].endswith('is not reconciled.'))
same('check_before_use', 'checklist: cash-outs not asked for before the business uses them', lambda v: v == [])
KINDS = ['open-order', 'clocked-in', 'cash-out', 'cash-out', 'cash-out', 'cash-out', 'supplier-bill', 'recurring-bill', 'no-deposit', 'invoice']
same('check', 'checklist: every kind, blocking first', lambda v: v[0] == 200 and [x['kind'] for x in v[1]['items']] == KINDS and v[1]['blocking'] == 6 and v[1]['count'] == 10
     and v[1]['items'][0]['text'].endswith('(Pat Example) from ' + v[1]['items'][0]['text'].split(' from ')[1]) and v[1]['items'][0]['link'] == '/orders'
     and "Lee Example's driver cash for" in v[1]['items'][2]['text'] and v[1]['items'][6]['text'].endswith('is not paid ($100.00 owed)')
     and v[1]['items'][8]['text'] == 'Card sales on 1 day have no bank deposit ($80.00)' and v[1]['items'][9]['blocking'] is False)
same('check_default', 'checklist: no month = last month', lambda v: v is True)
same('check_pm2', 'checklist: month before (bill, not reconciled)', lambda v: v[0] == 200 and [x['kind'] for x in v[1]['items']] == ['supplier-bill', 'not-reconciled'] and v[1]['blocking'] == 0)
same('check_bad', 'checklist: bad months', lambda v: [x[1]['error'] for x in v] == ['Pick a month', 'That month has not started yet.'])
same('check_mgr', 'checklist: managers see it', lambda v: v is True)
same('check_acc', 'checklist: accountants read it', lambda v: v is True)
same('check_staff', 'checklist: not for staff', lambda v: v == 403)
same('close_blocked', 'close: refused while things are open', lambda v: v == (409, {'error': f'{LBL} has 6 things still open. Close it anyway with force.'}))
same('close_force_str', 'close: force must be true', lambda v: v[0] == 409)
same('close_force', 'close: with force', lambda v: v == 200)
same('check_closed', 'checklist: shows the month closed', lambda v: v == (True, 6))
same('unrec_closed', 'undo: refused while the month is closed', lambda v: v == (409, {'error': f'{LBL} is closed. The owner can reopen it in Books.'}))
same('month_closed', 'month: shows closed', lambda v: v == (True, 'reconciled'))
same('unrec', 'undo: works after reopening', lambda v: v[0] == 200 and v[1]['reconciled'] is None and v[1]['status'] == 'uncovered')
same('check_after_unrec', 'checklist: not reconciled again', lambda v: v[-1] == 'not-reconciled')
same('close_pm2', 'close: nothing blocking, no force needed', lambda v: v == 200)
same('audit', 'audited', lambda v: ('books.close', f'{LBL} (closed with 6 things still open)') in v and ('deposit.unreconcile', LBL) in v
     and ('deposit.reconcile', f'{LBL}: $74.59 short after fees, 1 day without a deposit') in v and any(a == 'books.close' and '(' not in d for a, d in v))
same('needs_none', 'needs you: nothing yet', lambda v: v == [])
same('needs', 'needs you: card and app sales without a deposit', lambda v: len(v) == 1 and v[0]['title'] == 'Card and app sales on 1 day have no bank deposit'
     and v[0]['severity'] == 'soon' and v[0]['path'] == '/command/#sales/books' and '$55.00' in v[0]['detail'])
same('needs_card_done', 'needs you: app only after the card deposit', lambda v: len(v) == 1 and v[0]['title'].startswith('App sales on 1 day'))
same('needs_done', 'needs you: gone once covered', lambda v: v == [])

done()
