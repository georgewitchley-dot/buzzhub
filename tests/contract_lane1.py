"""pricedesk.js / watchreports.js vs their Go ports: "did the price change work?" (/price-desk/results), one person's
discounts, comps, voids and refunds (/watch-reports/staff/:id, which must add up to the per-person totals), and the
Google rating trend (/reviews-desk/trend). Google itself is never called: rating snapshots are written straight into
the database, as the other suites do with orders."""
import json, re, datetime, uuid
from contractlib import *
from tablekit import *

JN, JG = '/tmp/j_l1_n', '/tmp/j_l1_g'
login(N, '8642', JN); login(G, '8642', JG)
STAFF = [('Ann Lane', 'staff', '6121'), ('Bob Lane', 'manager', '6122'), ('Cat Lane', 'manager', '6123')]
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in STAFF:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}')
IDS = ('id', 'userId', 'itemId', 'orderId', 'orderNumber', 'batch', 'from', 'to', 'today', 'day', 'since')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
utc = lambda days=0: (datetime.datetime.now(datetime.UTC).replace(tzinfo=None) + datetime.timedelta(days=days)).strftime('%Y-%m-%d %H:%M:%S')
addd = lambda d, n: (datetime.date.fromisoformat(d) + datetime.timedelta(days=n)).isoformat()
tag = uuid.uuid4().hex[:8]

for p in ('/api/staff/price-desk/results', '/api/staff/reviews-desk/trend'): same_get(p, JN, JG)

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    J = {}
    for name, role, pin in STAFF:
        J[name.split()[0]] = f'/tmp/j_l1_{lab}_{pin}'; login(base, pin, J[name.split()[0]])

    # ================= did the price change work? =================
    r.append(C('GET', '/price-desk/results', j=J['Ann'])[0])            # staff may not look
    own(lab, "DELETE FROM price_changes")
    own(lab, "INSERT INTO menu_items (id, name, category, price_cents) VALUES (940611, 'L1 Burger', 'L1', 1500), (940612, 'L1 Latte', 'L1', 500), (940613, 'L1 Pie', 'L1', 700), (940614, 'L1 Soup', 'L1', 900)")
    orders = [  # (days ago paid, status, [(item, qty, price)])
        (-30, 'paid', [(940611, 2, 1400)]), (-25, 'paid', [(940611, 4, 1400), (940612, 1, 450)]), (-21, 'paid', [(940611, 1, 1400)]),
        (-15, 'paid', [(940611, 2, 1500)]), (-10, 'paid', [(940611, 1, 1500), (940612, 3, 450)]), (-3, 'paid', [(940611, 5, 1500), (940612, 6, 500)]),
        (-2, 'paid', [(940612, 2, 500)]), (-12, 'void', [(940611, 40, 1500)]), (-8, None, [(940611, 30, 1500)]),
        (-40, 'paid', [(940613, 3, 700)]), (-1, 'paid', [(940614, 2, 900)]),
    ]
    for i, (d, st, items) in enumerate(orders):
        paid = f"'{utc(d)}'" if st else 'NULL'
        own(lab, f"INSERT INTO orders (id, number, status, subtotal_cents, total_cents, created_by, created_at, paid_at) VALUES ({940621 + i}, {9621 + i}, '{st or 'open'}', 1000, 1000, 1, '{utc(d)}', {paid})")
        for it, qty, pc in items:
            own(lab, f"INSERT INTO order_items (order_id, item_id, name, qty, price_cents) VALUES ({940621 + i}, {it}, 'x', {qty}, {pc})")
    changes = [  # (item, old, new, days ago, batch, undone)
        (940611, 1400, 1500, -20, 'aaaaaaaaaaaa', False),   # full 14 days after
        (940612, 450, 500, -5, None, False),                # still collecting (5 days)
        (940613, 700, 650, -60, None, False),               # nothing sold after
        (940613, 650, 700, -100, None, False),              # too old
        (940614, 900, 950, -4, 'bbbbbbbbbbbb', True),       # undone
        (940614, 900, 900, -2, None, False),                # no change
        (940614, 0, 900, -1.5, None, False),                # was free, nothing before
    ]
    for it, o, n, d, b, u in changes:
        own(lab, f"INSERT INTO price_changes (item_id, name, old_cents, new_cents, at, batch, undone_at) VALUES ({it}, 'L1 dish {it}', {o}, {n}, '{utc(d)}', {repr(b) if b else 'NULL'}, {repr(utc(d + 1)) if u else 'NULL'})")
    r.append(S('GET', '/price-desk/results', j=J['Bob']))
    r.append(S('GET', '/price-desk/results?days=7'))
    r.append(S('GET', '/price-desk/results?days=30'))
    for qs in ('days=3', 'days=x', 'days=99', 'days=10.7', 'days=0', 'days=-4'):
        r.append(C('GET', f'/price-desk/results?{qs}')[1]['days'])
    d = C('GET', '/price-desk/results')[1]
    r.append([(c['name'], c['complete'], c['daysAfter'], c['before'], c['after'], c['unitsPct'], c['salesPct'], c['pricePct']) for c in d['changes']])

    # ================= one person's discounts, comps, voids and refunds =================
    for sql in ("UPDATE orders SET created_by = NULL", "DELETE FROM void_log", "DELETE FROM refunds"):
        own(lab, sql)
    C('POST', '/menu', {'name': f'L1 Plate {tag}', 'category': 'L1', 'price_cents': 1000})
    item = q(lab, f"SELECT id FROM menu_items WHERE name = 'L1 Plate {tag}'")
    O = lambda j, extra=None: C('POST', '/orders', {'items': [{'itemId': item, 'qty': 2}], 'customerName': 'L1', **(extra or {})}, j)[1]['id']
    ann = [O(J['Ann'], {'discountPct': 10}) for _ in range(4)]
    own(lab, f"UPDATE orders SET promo_code = 'SPRING' WHERE id = {ann[0]}")
    cat = [O(J['Cat']) for _ in range(5)]
    r.append(C('POST', f'/orders/{cat[0]}/comp', {'amountCents': 500, 'reason': 'quality'}, J['Cat'])[0])
    r.append(C('POST', f'/orders/{ann[1]}/comp', {'amountCents': 300, 'reason': 'slow'}, J['Cat'])[0])
    r.append(C('POST', f'/orders/{cat[1]}/pay', {'method': 'cash'}, J['Cat'])[0])
    r.append(C('POST', f'/orders/{cat[1]}/refund', {'amountCents': 400, 'reason': 'Cold food'}, J['Cat'])[0])
    r.append(C('POST', f'/orders/{cat[2]}/void', {'reason': 'mistake'}, J['Cat'])[0])
    r.append(C('POST', f'/orders/{ann[2]}/void', {'reason': 'duplicate'}, J['Bob'])[0])
    own(lab, f"UPDATE orders SET created_at = '{utc(-40)}' WHERE id = {ann[3]}")    # only in a longer period
    tot = {p['name']: p for p in C('GET', '/watch-reports/staff')[1]['people']}
    uids = {k: q(lab, f"SELECT id FROM users WHERE name = '{k} Lane'") for k in ('Ann', 'Bob', 'Cat')}
    r.append(C('GET', f'/watch-reports/staff/{uids["Ann"]}', j=J['Ann'])[0])   # staff may not look
    for k in ('Ann', 'Bob', 'Cat'):
        st, dd = C('GET', f'/watch-reports/staff/{uids[k]}')
        sd = strip(dd)
        if isinstance(sd, dict) and isinstance(sd.get('events'), list):   # same-second events can sort either way
            sd['events'] = sorted(sd['events'], key=lambda e: json.dumps(e, sort_keys=True))
        r.append((st, sd))
        t = tot.get(f'{k} Lane')
        adds = all(dd['totals'][m]['cents'] == (t[m]['cents'] if t else 0) and dd['totals'][m]['count'] == (t[m]['count'] if t else 0) for m in ('discount', 'comp', 'void', 'refund'))
        sums = all(sum(e['amountCents'] for e in dd['events'] if e['kind'] == m) == dd['totals'][m]['cents'] for m in ('discount', 'comp', 'void', 'refund'))
        r.append((k, adds, sums, len(dd['events'])))
    r.append(S('GET', f'/watch-reports/staff/{uids["Ann"]}?days=60'))
    r.append(S('GET', '/watch-reports/staff/99999999'))
    r.append(C('GET', '/watch-reports/staff/abc')[0])
    r.append(C('GET', f'/watch-reports/staff/{uids["Cat"]}?days=500')[1]['days'])

    # ================= Google rating trend =================
    own(lab, "DELETE FROM google_rating_days")
    r.append(C('GET', '/reviews-desk/trend', j=J['Ann'])[0])
    st, d = C('GET', '/reviews-desk/trend', j=J['Bob'])
    r.append((st, strip(d)))
    today = d['today']
    own(lab, f"INSERT INTO google_rating_days (day, rating, count) VALUES ('{addd(today, -35)}', 4.4, 100)")
    r.append(S('GET', '/reviews-desk/trend'))
    for n, rt, ct in ((-100, 3.9, 50), (-60, 4.3, 90), (-31, 4.5, 104), (-10, 4.5, 120), (0, 4.6, 130)):
        own(lab, f"INSERT INTO google_rating_days (day, rating, count) VALUES ('{addd(today, n)}', {rt}, {ct})")
    st, d = C('GET', '/reviews-desk/trend')
    r.append((st, strip(d)))
    r.append(([x['day'] == addd(today, 0) for x in d['days']][-1], d['change30']['since'] == addd(today, -31), d['latest']['day'] == today, len(d['days'])))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
check('watch detail adds up to the totals', all(x[1] and x[2] for x in res['node'] if isinstance(x, tuple) and len(x) == 4 and x[0] in ('Ann', 'Bob', 'Cat')), res['node'])
done()
