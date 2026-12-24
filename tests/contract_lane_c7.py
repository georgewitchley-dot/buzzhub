"""Lane C round 7, Node vs Go: menumix.js vs menumix.go, GET /menu-mix (menu mix shift).
Each dish's share of sales by quantity and by money this period against the period before (?period=month: this month
so far vs the same days last month, the default; ?period=4w: the last 4 weeks vs the 4 before), change in share points,
biggest gainers and losers, dishes new to the menu, dishes not sold this period, per category share. Only paid,
non-void orders count. Seeded orders in both periods, checked against a small model of the rules in this file."""
import datetime, zoneinfo, calendar
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jlc7_n', '/tmp/jlc7_g'
login(N, '8642', JN); login(G, '8642', JG)
STAFF = [('Ann Sample', 'staff', '7961'), ('Kim Example', 'manager', '7964')]
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in STAFF:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)

TZ = zoneinfo.ZoneInfo('America/New_York')
def own(lab, sql):
    return sqlite(sql) if lab == 'node' else pg(sql)
def add_days(d, n):
    return (datetime.date.fromisoformat(d) + datetime.timedelta(days=n)).isoformat()
def utc(day, hh=12, mm=10):
    t = datetime.datetime.fromisoformat(f'{day}T{hh:02d}:{mm:02d}:00').replace(tzinfo=TZ).astimezone(datetime.timezone.utc)
    return t.strftime('%Y-%m-%d %H:%M:%S')
TODAY = datetime.datetime.now(TZ).date().isoformat()

def periods(mode):
    if mode == '4w':
        return (add_days(TODAY, -27), TODAY), (add_days(TODAY, -55), add_days(TODAY, -28))
    y, m, d = map(int, TODAY.split('-'))
    py, pm = (y - 1, 12) if m == 1 else (y, m - 1)
    dim = calendar.monthrange(py, pm)[1]
    return (TODAY[:8] + '01', TODAY), (f'{py}-{pm:02d}-01', f'{py}-{pm:02d}-{min(d, dim):02d}')

(MCF, MCT), (MPF, MPT) = periods('month')
# menu: id, name, category, price, active
MENU = [(9101, 'Wings', 'Starters', 1000, 1), (9102, 'Burger', 'Mains', 1500, 1), (9103, 'Salad', 'Starters', 800, 1),
        (9104, 'Tacos', 'Mains', 1200, 1), (9105, 'Pie', 'Desserts', 600, 1), (9106, 'Soup', 'Starters', 500, 1),
        (9107, 'Old Fries', 'Sides', 400, 0)]
ITEM = {n: (i, p) for i, n, _, p, _ in MENU}
# orders: (day, status, paid, [(name, qty)]) ; 'Open food' has no menu item ($4)
ORDERS = [
    (MPF, 'paid', True, [('Wings', 2), ('Burger', 2)]),
    (MPT, 'paid', True, [('Burger', 2), ('Salad', 3), ('Old Fries', 1)]),
    (MCF, 'paid', True, [('Wings', 1), ('Burger', 2), ('Soup', 1)]),
    (MCT, 'paid', True, [('Wings', 3), ('Burger', 2), ('Tacos', 2), ('Open food', 1)]),
    (MCT, 'void', True, [('Wings', 10)]),
    (MCT, 'sent', False, [('Burger', 5)]),
    (add_days(TODAY, -200), 'paid', True, [('Soup', 2)]),
]

def model(mode):
    (cf, ct), (pf, pt) = periods(mode)
    dish = {}
    def d(n):
        if n not in dish:
            i, p = ITEM.get(n, (None, 400))
            cat = next((c for _, nm, c, _, _ in MENU if nm == n), 'Other')
            act = next((a for _, nm, _, _, a in MENU if nm == n), 0) == 1
            dish[n] = dict(name=n, category=cat, onMenu=act, qty=0, cents=0, prevQty=0, prevCents=0, earlier=False)
        return dish[n]
    for day, st, paid, lines in ORDERS:
        if st == 'void' or not paid: continue
        for n, q in lines:
            p = ITEM.get(n, (None, 400))[1]
            if cf <= day <= ct: d(n)['qty'] += q; d(n)['cents'] += q * p
            if pf <= day <= pt: d(n)['prevQty'] += q; d(n)['prevCents'] += q * p
            if day < cf: d(n)['earlier'] = True
    for _, n, _, _, a in MENU:
        if a: d(n)
    rows = [x for x in dish.values() if x['qty'] or x['prevQty'] or x['onMenu']]
    T = {k: sum(x[k] for x in rows) for k in ('qty', 'cents', 'prevQty', 'prevCents')}
    sh = lambda a, t: int((a * 1000 / t) + 0.5) if t else 0
    out = {}
    for x in rows:
        out[x['name']] = dict(qty=x['qty'], cents=x['cents'], prevQty=x['prevQty'], prevCents=x['prevCents'], category=x['category'],
                              moneyShare=sh(x['cents'], T['cents']) / 10, prevMoneyShare=sh(x['prevCents'], T['prevCents']) / 10,
                              qtyShare=sh(x['qty'], T['qty']) / 10, prevQtyShare=sh(x['prevQty'], T['prevQty']) / 10,
                              isNew=x['qty'] > 0 and not x['earlier'], notSold=x['qty'] == 0)
    return out, T

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, j=jar: call(base, m, '/api/staff' + p, jar=j)
    J = {}
    for name, role, pin in STAFF:
        J[name.split()[0]] = f'/tmp/jlc7_{lab}_{pin}'; login(base, pin, J[name.split()[0]])
    own(lab, "DELETE FROM order_items")
    own(lab, "UPDATE orders SET status = 'void'")
    own(lab, "UPDATE menu_items SET active = 0")
    r.append(C('GET', '/menu-mix'))                       # nothing sold, nothing on the menu
    own(lab, "INSERT INTO menu_items (id, name, category, price_cents, active) VALUES " + ', '.join(f"({i}, {lit(n)}, {lit(c)}, {p}, {a})" for i, n, c, p, a in MENU))
    r.append(C('GET', '/menu-mix'))                       # menu but no sales
    oid, lid = 980000, 990000
    for day, st, paid, lines in ORDERS:
        oid += 1
        tot = sum(q * ITEM.get(n, (None, 400))[1] for n, q in lines)
        own(lab, f"INSERT INTO orders (id, number, status, subtotal_cents, total_cents, created_by, created_at, paid_at) VALUES ({oid}, {oid}, '{st}', {tot}, {tot}, 1, '{utc(day)}', {lit(utc(day, 12, 40)) if paid else 'NULL'})")
        for n, q in lines:
            lid += 1; i, p = ITEM.get(n, (None, 400))
            own(lab, f"INSERT INTO order_items (id, order_id, item_id, name, qty, price_cents) VALUES ({lid}, {oid}, {lit(i)}, {lit(n)}, {q}, {p})")
    for qs in ('', '?period=month', '?period=4w', '?period=year', '?period='):
        r.append(C('GET', '/menu-mix' + qs))
    r.append(C('GET', '/menu-mix', j=J['Ann'])[0])
    r.append(C('GET', '/menu-mix?period=4w', j=J['Kim'])[0])

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b) if a != b else '')
check('same number of steps', len(res['node']) == len(res['go']))

R = res['node']
e0, e1 = R[0][1], R[1][1]
check('nothing sold: empty lists, zero totals', R[0][0] == 200 and e0['dishes'] == [] and e0['gainers'] == [] and e0['categories'] == [] and e0['totals'] == {'qty': 0, 'cents': 0, 'prevQty': 0, 'prevCents': 0}, e0)
check('menu but no sales: every dish on the menu is listed as not sold, inactive ones are left out',
      sorted(x['name'] for x in e1['notSold']) == ['Burger', 'Pie', 'Salad', 'Soup', 'Tacos', 'Wings'] and all(x['text'].endswith('did not sell in either period') for x in e1['notSold']), e1['notSold'])
dflt, month, fourw, bad1, bad2 = [x[1] for x in R[2:7]]
check('default and bad period mean this month vs the same days last month', all(x['period'] == 'month' for x in (dflt, month, bad1, bad2)) and dflt == month == bad1 == bad2)
check('month dates', (month['current']['from'], month['current']['to'], month['previous']['from'], month['previous']['to']) == (MCF, MCT, MPF, MPT), (month['current'], month['previous']))
check('4 week dates', fourw['period'] == '4w' and (fourw['current']['from'], fourw['current']['to'], fourw['previous']['from'], fourw['previous']['to']) == (add_days(TODAY, -27), TODAY, add_days(TODAY, -55), add_days(TODAY, -28)), (fourw['current'], fourw['previous']))
for mode, e in (('month', month), ('4w', fourw)):
    want, T = model(mode)
    got = {x['name']: {k: x[k] for k in ('qty', 'cents', 'prevQty', 'prevCents', 'category', 'moneyShare', 'prevMoneyShare', 'qtyShare', 'prevQtyShare', 'isNew', 'notSold')} for x in e['dishes']}
    check(f'{mode}: every dish matches the rules (void and unpaid orders left out)', got == want, (got, want))
    check(f'{mode}: totals', e['totals'] == T, (e['totals'], T))
    check(f'{mode}: share points are the change in shown shares', all(abs(x['moneyPoints'] - (x['moneyShare'] - x['prevMoneyShare'])) < 1e-9 and abs(x['qtyPoints'] - (x['qtyShare'] - x['prevQtyShare'])) < 1e-9 for x in e['dishes']))
    check(f'{mode}: dishes sorted by sales', [x['cents'] for x in e['dishes']] == sorted([x['cents'] for x in e['dishes']], reverse=True))
    g = [x['moneyPoints'] for x in e['gainers']]; l = [x['moneyPoints'] for x in e['losers']]
    check(f'{mode}: gainers biggest first, losers biggest drop first, at most 5', all(p > 0 for p in g) and g == sorted(g, reverse=True) and all(p < 0 for p in l) and l == sorted(l) and len(g) <= 5 and len(l) <= 5, (g, l))
    check(f'{mode}: new and not-sold lists', sorted(x['name'] for x in e['newDishes']) == sorted(n for n, w in want.items() if w['isNew'])
          and sorted(x['name'] for x in e['notSold']) == sorted(n for n, w in want.items() if w['notSold']), (e['newDishes'], e['notSold']))
    cats = {}
    for n, w in want.items():
        c = cats.setdefault(w['category'], [0, 0, 0, 0])
        c[0] += w['qty']; c[1] += w['cents']; c[2] += w['prevQty']; c[3] += w['prevCents']
    check(f'{mode}: categories add up', {c['category']: [c['qty'], c['cents'], c['prevQty'], c['prevCents']] for c in e['categories']} == cats, (e['categories'], cats))
    check(f'{mode}: category money shares add to about 100%', (not T['cents']) or abs(sum(c['moneyShare'] for c in e['categories']) - 100) <= 0.5, e['categories'])

# month, fixed expectations (always: every seeded order is in this month or last month)
# (current: Wings 4, Burger 4, Tacos 2, Soup 1, Open food 1; before: Wings 2, Burger 4, Salad 3, Fries 1)
W = next(x for x in month['dishes'] if x['name'] == 'Wings')
check('Wings went from 18.5% to 30.1% of sales: +11.6 points', W['text'] == 'Wings went from 18.5% to 30.1% of sales: +11.6 points' and W['moneyPoints'] == 11.6, W)
B = next(x for x in month['dishes'] if x['name'] == 'Burger')
check('Burger by quantity: 33.3% of dishes sold now, 40% before', B['qtyText'] == 'Burger went from 40% to 33.3% of dishes sold: -6.7 points', B['qtyText'])
check('Tacos are new, Soup is not (sold long ago)', [x['name'] for x in month['newDishes']] == ['Tacos', 'Open food'] and month['newDishes'][0]['text'] == 'Tacos is new: 18% of sales so far', month['newDishes'])
S = next(x for x in month['dishes'] if x['name'] == 'Soup')
check('Soup went from 0%', S['text'] == 'Soup went from 0% to 3.8% of sales: +3.8 points' and not S['isNew'], S)
check('not sold: Salad (was 22.2%), Old Fries (off the menu now), Pie', [(x['name'], x['onMenu']) for x in month['notSold']] == [('Salad', True), ('Old Fries', False), ('Pie', True)]
      and month['notSold'][0]['text'] == 'Salad did not sell this period (it was 22.2% of sales before)' and month['notSold'][2]['text'] == 'Pie did not sell in either period', month['notSold'])
check('open food line is listed by its name under Other', any(x['name'] == 'Open food' and x['itemId'] is None and x['category'] == 'Other' and x['key'] == 'name:Open food' for x in month['dishes']))
check('gainers and losers', [x['name'] for x in month['gainers']] == ['Tacos', 'Wings', 'Soup', 'Open food'] and [x['name'] for x in month['losers']] == ['Salad', 'Burger', 'Old Fries'], (month['gainers'], month['losers']))
st = next(c for c in month['categories'] if c['category'] == 'Starters')
check('Starters category text', st['text'] == 'Starters went from 40.7% to 33.8% of sales: -6.9 points', st)
check('staff cannot see it, a manager can', R[7] == 403 and R[8] == 200, R[7:9])
done()
