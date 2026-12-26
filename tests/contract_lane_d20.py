"""Round 62, lane D: close a finished month (monthclose.js / monthclose.go) and the accountant access log
(acctaccess.js / acctaccess.go), each against its Go port.

1. Closing: POST /books/close (owner; the month must be over), POST /books/reopen (owner; a reason), GET /books/closed
   (managers and accountants). While a month is closed, writes that change its money answer 409 "<Month> is closed.
   The owner can reopen it in Books.": order void / pay / comp / tip edit / tax exempt, supplier bills (add, change,
   pay, void), bank deposits (add, delete), recurring bill payments, shift edits and declared tips, paid time off,
   paid-out categories, pay adjustments. A refund of an old order is allowed (it is dated today). Reopening lets them
   through again.
2. Accountant access log: each allowed accountant request is recorded (path with only month/from/to kept), repeats of
   the same request within 10 minutes are folded, a refused one is not recorded; sign-ins and sign-outs come from the
   audit. GET /accountant-access is the owner's only."""
import datetime, re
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
IDS = ('id', 'userId', 'at', 'lastAt', 'closedAt', 'reopenedAt', 'lastSignIn', 'lastSignOut', 'lastSeen', 'ts', 'created_at', 'last_login_at')
def strip(v):
    if isinstance(v, dict): return {k: (bool(x) if k == 'ip' else strip(x)) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v

def addm(m, n):
    k = int(m[:4]) * 12 + int(m[5:7]) - 1 + n
    return f'{k // 12}-{k % 12 + 1:02d}'

res = {}
for base, lab in [(N, 'node'), (G, 'go')]:
    r = res[lab] = {}
    OJ, MJ, AJ, SJ = f'/tmp/jd20_{lab}_o', f'/tmp/jd20_{lab}_m', f'/tmp/jd20_{lab}_a', f'/tmp/jd20_{lab}_s'
    login(base, '8642', OJ)
    C = lambda m, p, b=None, j=OJ: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=OJ: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    C('PUT', '/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro'})
    C('POST', '/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '7382'})
    C('POST', '/users', {'name': 'Sam Sample', 'role': 'staff', 'pin': '7381'})
    C('POST', '/users', {'name': 'Ann Sample', 'role': 'accountant', 'pin': '7391'})
    login(base, '7382', MJ); login(base, '7381', SJ)
    users = {u['name']: u['id'] for u in C('GET', '/users')[1]}

    # ================= 1. closing =================
    first = C('GET', '/books/closed')[1]
    PM1 = first['lastMonth']; CM = addm(PM1, 1); PM2 = addm(PM1, -1)
    r['initial'] = strip(first) | {'lastMonth': first['lastMonth'] == PM1}
    r['close_bad'] = [S('POST', '/books/close', b) for b in ({}, {'month': '2026-13'}, {'month': 202611}, {'month': CM}, {'month': addm(CM, 3)})]
    r['close_mgr'] = S('POST', '/books/close', {'month': PM1}, MJ)
    r['close_staff_list'] = C('GET', '/books/closed', j=SJ)[0]
    r['close'] = S('POST', '/books/close', {'month': PM1})
    r['close_again'] = S('POST', '/books/close', {'month': PM1})
    r['close_pm2'] = S('POST', '/books/close', {'month': PM2})
    r['list_mgr'] = S('GET', '/books/closed', j=MJ)

    # orders: three from last month, one from today
    C('POST', '/menu', {'name': 'Burger', 'category': 'Mains', 'price_cents': 1500})
    item = q(lab, "SELECT id FROM menu_items WHERE name = 'Burger'")
    O = lambda: C('POST', '/orders', {'items': [{'itemId': item, 'qty': 2}], 'customerName': 'Ann Sample'})[1]['id']
    o1, o2, o3, o4, o5 = O(), O(), O(), O(), O()
    old = f'{PM1}-15 18:00:00'
    for o in (o1, o2, o4):
        own(lab, f"UPDATE orders SET created_at = '{old}' WHERE id = {o}")
    own(lab, f"UPDATE orders SET status = 'paid', paid_at = '{old}', total_cents = 3000, payment_method = 'card' WHERE id = {o4}")
    r['void_old'] = S('POST', f'/orders/{o1}/void', {'reason': 'mistake'})
    r['pay_old'] = S('POST', f'/orders/{o2}/pay', {'method': 'cash'})
    r['comp_old'] = S('POST', f'/orders/{o2}/comp', {'amountCents': 100, 'reason': 'quality'})
    r['exempt_old'] = S('POST', f'/counter/orders/{o2}/tax-exempt', {'exempt': True})
    r['tip_old'] = S('POST', f'/orders/{o4}/tip-adjust', {'tipCents': 200, 'reason': 'typo'})
    C('PUT', '/settings', {'employee_discount_pct': '10', 'corkage_cents': '1500'})
    r['more_old'] = [S('POST', f'/orders/{o2}/gift', {'code': 'NOPE'}), S('POST', f'/orders/{o2}/makegood', {'kind': 'discount'}),
                     S('POST', f'/orders/{o2}/employee-discount', {'pin': '7381'}), S('POST', f'/orders/{o2}/byo', {'bottles': 1}),
                     S('POST', '/driver-cash/settle', {'userId': users['Sam Sample'], 'day': f'{PM1}-10', 'countedCents': 0}),
                     S('POST', '/server-cashout/settle', {'userId': users['Sam Sample'], 'day': f'{PM1}-10', 'countedCents': 0}),
                     S('POST', f"/delivery-apps/{C('POST', '/delivery-apps', {'name': 'App Example', 'commissionPct': 20})[1]['id']}/orders",
                       {'rows': [{'ref': 'A1', 'day': f'{CM}-01', 'subtotalCents': 1000}, {'ref': 'A2', 'day': f'{PM1}-10', 'subtotalCents': 1000}]})]
    r['refund_old'] = S('POST', f'/orders/{o4}/refund', {'amountCents': 100, 'reason': 'Cold food'})
    r['void_today'] = S('POST', f'/orders/{o3}/void', {'reason': 'mistake'})
    r['pay_today'] = S('POST', f'/orders/{o5}/pay', {'method': 'cash'})[0]
    r['orders_unchanged'] = [q(lab, f'SELECT status FROM orders WHERE id = {o}') for o in (o1, o2)]

    # supplier bills
    C('POST', '/suppliers', {'name': 'Pat Example Produce'})
    sup = q(lab, "SELECT id FROM suppliers WHERE name = 'Pat Example Produce'")
    bill = lambda d, n: {'supplierId': sup, 'number': n, 'billDate': d, 'dueDate': f'{CM}-28', 'amountCents': 5000, 'category': 'food'}
    r['bill_add_old'] = S('POST', '/supplier-bills', bill(f'{PM1}-10', 'B1'))
    r['bill_add_new'] = S('POST', '/supplier-bills', bill(f'{CM}-01', 'B2'))[0]
    b2 = q(lab, "SELECT id FROM supplier_bills WHERE number = 'B2'")
    r['bill_move_old'] = S('PUT', f'/supplier-bills/{b2}', bill(f'{PM1}-20', 'B2'))
    r['bill_pay_old'] = S('POST', f'/supplier-bills/{b2}/pay', {'amountCents': 1000, 'method': 'check', 'paidOn': f'{PM1}-30' if PM1[5:] != '02' else f'{PM1}-27'})
    own(lab, f"INSERT INTO supplier_bills (supplier_id, number, bill_date, due_date, amount_cents, category, status) VALUES ({sup}, 'B0', '{PM1}-05', '{PM1}-25', 4000, 'food', 'open')")
    b0 = q(lab, "SELECT id FROM supplier_bills WHERE number = 'B0'")
    r['bill_edit_old'] = S('PUT', f'/supplier-bills/{b0}', bill(f'{CM}-01', 'B0'))
    r['bill_void_old'] = S('POST', f'/supplier-bills/{b0}/void', {})
    r['bill_pay_old_bill_today'] = S('POST', f'/supplier-bills/{b0}/pay', {'amountCents': 1000, 'method': 'check', 'paidOn': f'{CM}-01'})

    # bank deposits
    dep = lambda d: {'source': 'cash', 'amountCents': 1000, 'depositDate': d, 'coverFrom': d, 'coverTo': d}
    r['dep_add_old'] = S('POST', '/deposits', dep(f'{PM1}-05'))
    r['dep_add_new'] = S('POST', '/deposits', dep(f'{CM}-01'))
    own(lab, f"INSERT INTO bank_deposits (source, amount_cents, deposit_date, cover_from, cover_to) VALUES ('card', 777, '{PM1}-09', '{PM1}-07', '{PM1}-08')")
    d0 = q(lab, 'SELECT id FROM bank_deposits WHERE amount_cents = 777')
    r['dep_del_old'] = S('DELETE', f'/deposits/{d0}')

    # recurring bills
    C('POST', '/recurring-bills', {'name': 'Rent', 'category': 'rent', 'amountCents': 200000, 'every': 'monthly', 'nextDue': f'{CM}-01'})
    rb = q(lab, "SELECT id FROM recurring_bills WHERE name = 'Rent'")
    r['rec_paid_old'] = S('POST', f'/recurring-bills/{rb}/paid', {'paidOn': f'{PM1}-28'})

    # shifts, tips, time off, pay adjustments
    sam = users['Sam Sample']
    own(lab, f"INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) VALUES ({sam}, '{PM1}-12 15:00:00', '{PM1}-12 23:00:00', 0)")
    sh = q(lab, f"SELECT id FROM shifts WHERE user_id = {sam} AND clock_in = '{PM1}-12 15:00:00'")
    r['shift_edit_old'] = S('PUT', f'/shifts/{sh}', {'break_minutes': 30})
    r['shift_tips_old'] = S('PUT', f'/shifts/{sh}/declared-tips', {'cents': 1500})
    now_s = datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%d %H:%M:%S')
    own(lab, f"INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) VALUES ({sam}, '{now_s}', NULL, 0)")
    sh2 = q(lab, f"SELECT id FROM shifts WHERE user_id = {sam} AND clock_out IS NULL")
    r['shift_move_into_old'] = S('PUT', f'/shifts/{sh2}', {'clock_in': f'{PM1}-20 15:00:00'})
    r['shift_edit_today'] = S('PUT', f'/shifts/{sh2}', {'break_minutes': 5})
    r['pto_old'] = S('POST', f'/pto/{sam}', {'kind': 'adjust', 'hours': 4, 'day': f'{PM1}-10'})
    r['pto_new'] = S('POST', f'/pto/{sam}', {'kind': 'adjust', 'hours': 4, 'day': f'{CM}-01'})[0]
    r['payadj_old'] = S('POST', '/pay-adjustments/record', {'from': f'{PM2}-20', 'to': f'{CM}-01'})

    # paid-outs
    own(lab, "INSERT INTO cash_sessions (opened_by, opening_cents) VALUES (1, 0)") if q(lab, 'SELECT COUNT(*) FROM cash_sessions') == 0 else None
    cs = q(lab, 'SELECT id FROM cash_sessions ORDER BY id DESC LIMIT 1')
    own(lab, f"INSERT INTO cash_moves (session_id, kind, amount_cents, reason, user_id, at) VALUES ({cs}, 'out', 2500, 'Ice', 1, '{PM1}-11 16:00:00')")
    mv = q(lab, "SELECT id FROM cash_moves WHERE reason = 'Ice'")
    r['paidout_old'] = S('PUT', f'/paid-outs/{mv}', {'category': 'food', 'vendor': 'Corner shop'})

    # reopen
    r['reopen_bad'] = [S('POST', '/books/reopen', b) for b in ({'month': PM1}, {'month': PM1, 'reason': '   '}, {'month': PM1, 'reason': 'x' * 201}, {'reason': 'Fix'})]
    r['reopen_mgr'] = S('POST', '/books/reopen', {'month': PM1, 'reason': 'Fix a bill'}, MJ)
    r['reopen_not_closed'] = S('POST', '/books/reopen', {'month': addm(PM2, -1), 'reason': 'Fix'})
    r['reopen'] = S('POST', '/books/reopen', {'month': PM1, 'reason': '  A bill was entered twice  '})
    r['void_after'] = S('POST', f'/orders/{o1}/void', {'reason': 'mistake'})
    r['bill_after'] = S('POST', '/supplier-bills', bill(f'{PM1}-10', 'B1'))[0]
    r['shift_after'] = S('PUT', f'/shifts/{sh}', {'break_minutes': 30})
    r['payadj_pm2'] = S('POST', '/pay-adjustments/record', {'from': f'{PM2}-20', 'to': f'{CM}-01'})
    # round 63: the open order from last month now blocks closing until force: true
    r['reclose_blocked'] = S('POST', '/books/close', {'month': PM1})
    r['reclose'] = S('POST', '/books/close', {'month': PM1, 'force': True})
    r['audit'] = [(a['action'], a['detail']) for a in C('GET', '/audit')[1] if a['action'].startswith('books.')]

    # ================= 2. accountant access log =================
    login(base, '7391', AJ)
    A = lambda p: C('GET', p, j=AJ)[0]
    r['acc_reqs'] = [A('/settings'), A('/settings'), A('/reports/day'), A('/invoices'), A(f'/reports/sales-tax?from={PM1}&to={CM}&email=ann@example.com'), A(f'/accountant-pack?month={PM1}&name=Ann'),
                     A('/books/closed'), A('/users'), A('/accountant-access')]
    r['acc_list_same'] = S('GET', '/books/closed', j=AJ) == S('GET', '/books/closed')
    call(base, 'POST', '/api/auth/logout', {}, jar=AJ)
    r['access_mgr'] = S('GET', '/accountant-access', j=MJ)
    acc = C('GET', '/accountant-access')[1]
    r['access'] = strip({k: v for k, v in acc.items() if k != 'list'}) | {'list': sorted((x['method'], x['path'], x['hits'], x['name'], bool(x['ip'])) for x in acc['list'])}
    r['access_ts'] = all(TS.match(x['at']) and TS.match(x['lastAt']) for x in acc['list']) and all(TS.match(a['lastSignIn'] or '') for a in acc['accountants'])
    # fold window: a repeat after 10 minutes is a new row
    eleven = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(minutes=11)).strftime('%Y-%m-%d %H:%M:%S')
    own(lab, f"UPDATE accountant_access SET at = '{eleven}', last_at = '{eleven}' WHERE path = '/api/staff/settings'")
    login(base, '7391', AJ)
    A('/settings'); A('/settings'); A('/invoices')
    acc2 = C('GET', '/accountant-access')[1]
    r['access_after'] = sorted((x['method'], x['path'], x['hits']) for x in acc2['list'])
    r['access_days'] = [C('GET', f'/accountant-access?days={d}')[1]['days'] for d in ('7', 'abc', '500', '0', '180', '2.5')]
    own(lab, "UPDATE accountant_access SET at = '2020-01-01 00:00:00', last_at = '2020-01-01 00:00:00' WHERE path = '/api/staff/invoices'")
    r['access_window'] = sorted(x['path'] for x in C('GET', '/accountant-access?days=30')[1]['list'])

n, g = res['node'], res['go']
def same(key, label=None, want=None):
    ok_ = n[key] == g[key] and (want is None or want(n[key]))
    check(label or key, ok_, f'node={n[key]!r}\n      go  ={g[key]!r}')

CLOSED = lambda m: (409, {'error': f'{m} is closed. The owner can reopen it in Books.'})
LBL = n['close'][1]['months'][0]['label'] if n['close'][0] == 200 else '?'
same('initial', 'closed list: nothing closed yet', lambda v: v['months'] == [] and v['lastMonthClosed'] is False)
same('close_bad', 'close: bad months refused', lambda v: [x[1]['error'] for x in v] == ['Pick a month', 'Pick a month', 'Pick a month', 'You can only close a month that has ended.', 'You can only close a month that has ended.'])
same('close_mgr', 'close: owners only', lambda v: v[0] == 403)
same('close_staff_list', 'closed list: not for staff', lambda v: v == 403)
same('close', 'close: last month', lambda v: v[0] == 200 and v[1]['lastMonthClosed'] is True and v[1]['months'][0]['closedBy'] == 'Owner')
same('close_again', 'close: already closed', lambda v: v == (409, {'error': f'{LBL} is already closed.'}))
same('close_pm2', 'close: the month before too', lambda v: v[0] == 200 and len(v[1]['months']) == 2)
same('list_mgr', 'closed list: managers see it', lambda v: v[0] == 200)
same('void_old', 'closed: void an old order refused', lambda v: v == CLOSED(LBL))
same('pay_old', 'closed: pay an old order refused', lambda v: v == CLOSED(LBL))
same('comp_old', 'closed: comp refused', lambda v: v == CLOSED(LBL))
same('exempt_old', 'closed: tax exempt refused', lambda v: v == CLOSED(LBL))
same('tip_old', 'closed: tip edit refused', lambda v: v == CLOSED(LBL))
same('more_old', 'closed: gift card, make-good, employee discount, corkage, driver and server cash-out, delivery app orders refused', lambda v: all(x == CLOSED(LBL) for x in v))
same('refund_old', 'closed: a refund (dated today) is allowed', lambda v: v[0] == 200)
same('void_today', 'open: void today works', lambda v: v[0] == 200)
same('pay_today', 'open: pay today works', lambda v: v == 200)
same('orders_unchanged', 'closed: old orders unchanged')
same('bill_add_old', 'closed: supplier bill dated in it refused', lambda v: v == CLOSED(LBL))
same('bill_add_new', 'open: supplier bill this month', lambda v: v == 200)
same('bill_move_old', 'closed: moving a bill into it refused', lambda v: v == CLOSED(LBL))
same('bill_pay_old', 'closed: a bill payment dated in it refused', lambda v: v == CLOSED(LBL))
same('bill_edit_old', 'closed: changing a bill from it refused', lambda v: v == CLOSED(LBL))
same('bill_void_old', 'closed: voiding a bill from it refused', lambda v: v == CLOSED(LBL))
same('bill_pay_old_bill_today', 'open: paying an old bill today works', lambda v: v[0] == 200)
same('dep_add_old', 'closed: deposit dated in it refused', lambda v: v == CLOSED(LBL))
same('dep_add_new', 'open: deposit this month', lambda v: v[0] == 200)
same('dep_del_old', 'closed: deleting a deposit from it refused', lambda v: v == CLOSED(LBL))
same('rec_paid_old', 'closed: recurring bill paid in it refused', lambda v: v == CLOSED(LBL))
same('shift_edit_old', 'closed: shift edit refused', lambda v: v == CLOSED(LBL))
same('shift_tips_old', 'closed: declared tips edit refused', lambda v: v == CLOSED(LBL))
same('shift_move_into_old', 'closed: moving a shift into it refused', lambda v: v == CLOSED(LBL))
same('shift_edit_today', 'open: shift edit today', lambda v: v[0] == 200)
same('pto_old', 'closed: time off in it refused', lambda v: v == CLOSED(LBL))
same('pto_new', 'open: time off this month', lambda v: v == 200)
same('payadj_old', 'closed: pay adjustments over it refused (earliest closed month named)', lambda v: v[0] == 409 and v[1]['error'].endswith('is closed. The owner can reopen it in Books.') and LBL not in v[1]['error'])
same('paidout_old', 'closed: paid-out category refused', lambda v: v == CLOSED(LBL))
same('reopen_bad', 'reopen: reason needed, month needed', lambda v: [x[1]['error'] for x in v] == ['Say why you are reopening it', 'Say why you are reopening it', 'Keep the reason to 200 characters or fewer', 'Pick a month'])
same('reopen_mgr', 'reopen: owners only', lambda v: v[0] == 403)
same('reopen_not_closed', 'reopen: a month that is not closed', lambda v: v[0] == 409 and v[1]['error'].endswith('is not closed.'))
same('reopen', 'reopen: works, listed with the reason', lambda v: v[0] == 200 and len(v[1]['months']) == 1 and v[1]['reopened'][0]['reason'] == 'A bill was entered twice' and v[1]['reopened'][0]['reopenedBy'] == 'Owner')
same('void_after', 'reopened: void works again', lambda v: v[0] == 200)
same('bill_after', 'reopened: bill works again', lambda v: v == 200)
same('shift_after', 'reopened: shift edit works again', lambda v: v[0] == 200)
same('payadj_pm2', 'reopened: the month before is still closed', lambda v: v[0] == 409)
same('reclose_blocked', 'close again: the open order blocks it (round 63)', lambda v: v == (409, {'error': f'{LBL} has 1 thing still open. Close it anyway with force.'}))
same('reclose', 'close again after reopening (with force)', lambda v: v[0] == 200 and len(v[1]['months']) == 2 and len(v[1]['reopened']) == 1)
same('audit', 'audited', lambda v: [a for a, _ in v].count('books.close') == 3 and ('books.reopen', f'{LBL}: A bill was entered twice') in v)
same('acc_reqs', 'accountant: allowed requests and refused ones', lambda v: v == [200, 200, 200, 200, 200, 200, 200, 403, 403])
same('acc_list_same', 'accountant: sees the closed months', lambda v: v is True)
same('access_mgr', 'access log: owners only', lambda v: v[0] == 403)
same('access', 'access log: entries folded, query kept to dates, sign-ins', lambda v: (
    ('GET', '/api/staff/settings', 2, 'Ann Sample', True) in v['list']
    and any(re.fullmatch(r'/api/staff/reports/sales-tax\?from=\d{4}-\d{2}&to=\d{4}-\d{2}', p) for _, p, *_ in v['list'])
    and any(re.fullmatch(r'/api/staff/accountant-pack\?month=\d{4}-\d{2}', p) for _, p, *_ in v['list'])
    and not any('/users' in p or 'accountant-access' in p for _, p, *_ in v['list'])
    and v['accountants'][0]['name'] == 'Ann Sample' and v['accountants'][0]['requests'] == 8
    and [s['what'] for s in v['signIns']] == ['out', 'in']))
same('access_ts', 'access log: times', lambda v: v is True)
same('access_after', 'access log: a repeat after 10 minutes is a new row', lambda v: [x for x in v if x[1] == '/api/staff/settings'] == [('GET', '/api/staff/settings', 2), ('GET', '/api/staff/settings', 2)]
     and [x for x in v if x[1] == '/api/staff/invoices'] == [('GET', '/api/staff/invoices', 2)])
same('access_days', 'access log: days 1 to 180, else 30', lambda v: v == [7, 30, 30, 30, 180, 30])
same('access_window', 'access log: older than the window left out', lambda v: '/api/staff/invoices' not in v and '/api/staff/settings' in v)

done()
