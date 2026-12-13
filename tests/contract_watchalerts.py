"""watchalerts.js vs watchalerts.go: the sales-pace alert (today against a normal day for this weekday, up to the same
time of day) and big-ticket alerts to the owner (big orders, big refunds, drawers that are well off)."""
import re, datetime, uuid
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jwa_n', '/tmp/jwa_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Kai Watch', 'staff', '5931'), ('Lee Watch', 'manager', '5932')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    for who, pin in [('kai', '5931'), ('lee', '5932')]:
        JAR[(lab, who)] = f'/tmp/jwa_{lab}_{who}'; login(base, pin, JAR[(lab, who)])

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in ('id',)}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
utc = lambda delta: (datetime.datetime.now(datetime.UTC).replace(tzinfo=None) + delta).strftime('%Y-%m-%d %H:%M:%S')
D, M = datetime.timedelta(days=1), datetime.timedelta(minutes=1)
tag = uuid.uuid4().hex[:6]

for p in ['/api/staff/watch-alerts/pace', '/api/staff/watch-alerts/big']: same_get(p, JN, JG)

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    kj, lj = JAR[(lab, 'kai')], JAR[(lab, 'lee')]
    own(lab, "DELETE FROM order_items"); own(lab, "DELETE FROM refunds"); own(lab, "DELETE FROM orders")
    own(lab, "INSERT INTO menu_items (id, name, category, price_cents) VALUES (939101, 'WA Feast', 'WA', 3000), (939102, 'WA Tea', 'WA', 500)")
    O = lambda item: C('POST', '/orders', {'items': [{'itemId': item, 'qty': 1}], 'customerName': 'WA'})[1]['id']

    # ---- sales pace: settings and the no-history case
    r.append(S('GET', '/watch-alerts/pace', j=kj)[0])
    r.append(S('GET', '/watch-alerts/pace', j=lj))
    r.append(S('PUT', '/settings', {'pace_alert_pct': 0})[0])
    r.append(S('PUT', '/settings', {'pace_alert_hour': 24})[0])
    r.append(S('PUT', '/settings', {'pace_alert': 'yes'})[0])
    st, s = C('PUT', '/settings', {'pace_alert': '1', 'pace_alert_pct': 80, 'pace_alert_hour': 0}, j=lj)
    r.append((st, s.get('pace_alert'), s.get('pace_alert_pct'), s.get('pace_alert_hour')))
    o1 = O(939102); C('POST', f'/orders/{o1}/pay', {'method': 'card'})
    r.append(S('GET', '/watch-alerts/pace'))
    r.append(S('POST', '/watch-alerts/pace/check', j=lj))
    # one week of history is not enough
    own(lab, f"INSERT INTO orders (id, number, status, subtotal_cents, tax_cents, total_cents, payment_method, created_at, paid_at) VALUES (939201, 99201, 'paid', 10000, 0, 10000, 'card', '{utc(-7 * D - 3 * M)}', '{utc(-7 * D - 3 * M)}')")
    r.append(S('GET', '/watch-alerts/pace'))
    # two more weeks: one sold before this time of day, one only later in the day; voids and other days do not count
    rows = [(939202, 'paid', 12000, -14 * D - 3 * M), (939203, 'paid', 50000, -14 * D + 90 * M), (939204, 'paid', 7000, -21 * D + 90 * M),
            (939205, 'void', 90000, -7 * D - 5 * M), (939206, 'paid', 90000, -8 * D - 5 * M), (939207, 'paid', 90000, -35 * D - 5 * M)]
    for i, (oid, stt, cents, when) in enumerate(rows):
        own(lab, f"INSERT INTO orders (id, number, status, subtotal_cents, tax_cents, total_cents, payment_method, created_at, paid_at) VALUES ({oid}, {99202 + i}, '{stt}', {cents}, 0, {cents}, 'card', '{utc(when)}', '{utc(when)}')")
    p = C('GET', '/watch-alerts/pace')[1]
    r.append(strip(p))
    r.append((p['normal']['weeks'] >= 2, p['ratio'] is not None, p['behind']))
    r.append(S('PUT', '/settings', {'pace_alert_pct': 5})[1].get('pace_alert_pct'))
    r.append(S('POST', '/watch-alerts/pace/check'))
    C('PUT', '/settings', {'pace_alert_pct': 80})
    r.append(S('POST', '/watch-alerts/pace/check', j=kj)[0])
    r.append(S('POST', '/watch-alerts/pace/check'))
    r.append(S('POST', '/watch-alerts/pace/check'))
    r.append(q(lab, 'SELECT COUNT(*) FROM pace_alerts'))
    C('PUT', '/settings', {'pace_alert': '0'})
    r.append(S('POST', '/watch-alerts/pace/check')[1]['sent'])

    # ---- big tickets
    r.append(S('GET', '/watch-alerts/big', j=kj)[0])
    r.append(S('GET', '/watch-alerts/big', j=lj))
    r.append(S('PUT', '/watch-alerts/big', {'order': 2000, 'refund': 500, 'drawer': 300}, j=lj))
    r.append(S('PUT', '/watch-alerts/big', {'order': -1, 'refund': 500, 'drawer': 300}))
    r.append(S('PUT', '/watch-alerts/big', {'order': 2000, 'refund': 500}))
    r.append(S('PUT', '/watch-alerts/big', {'order': 2000, 'refund': 500, 'drawer': 300}))
    r.append(S('PUT', '/settings', {'bigticket_order_cents': 100}, j=lj)[0])
    r.append(S('PUT', '/settings', {'bigticket_order_cents': 2000}, j=lj)[0])
    r.append(S('GET', '/watch-alerts/big', j=lj))
    big = O(939101); C('POST', f'/orders/{big}/pay', {'method': 'card'})
    small = O(939102); C('POST', f'/orders/{small}/pay', {'method': 'card'})
    r.append(S('POST', f'/orders/{big}/refund', {'amountCents': 600, 'reason': f'Cold food {tag}'})[0])
    r.append(S('POST', f'/orders/{big}/refund', {'amountCents': 100, 'reason': 'Small'})[0])
    own(lab, "UPDATE cash_sessions SET closed_at = opened_at, counted_cents = 0, expected_cents = 0 WHERE closed_at IS NULL")
    C('POST', '/cash/open', {'openingCents': 20000})
    r.append(S('POST', '/cash/close', {'countedCents': 19000}))
    C('POST', '/cash/open', {'openingCents': 20000})
    r.append(S('POST', '/cash/close', {'countedCents': 20100}))
    C('POST', '/cash/open', {'openingCents': 20000})
    r.append(S('POST', '/cash/close', {'countedCents': 20500}))
    b = C('GET', '/watch-alerts/big')[1]
    r.append(strip(b))
    r.append([x['kind'] for x in b['recent']])
    C('PUT', '/watch-alerts/big', {'order': 0, 'refund': 0, 'drawer': 0})
    o3 = O(939101); C('POST', f'/orders/{o3}/pay', {'method': 'card'})
    r.append(len(C('GET', '/watch-alerts/big')[1]['recent']))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
done()
