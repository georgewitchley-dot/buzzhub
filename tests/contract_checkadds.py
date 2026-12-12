"""checkadds.js vs checkadds.go (round 38): corkage and cake-cutting fees, container deposits and the bag fee, food and
drink pairings, the lost sales log and cash drop alerts."""
import re, datetime
from contractlib import *
from tablekit import *

JN, JG = '/tmp/j38c_n', '/tmp/j38c_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Rio Checkadds', 'staff', '5831'), ('Uma Checkadds', 'manager', '5832')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    for who, pin in [('rio', '5831'), ('uma', '5832')]:
        JAR[(lab, who)] = f'/tmp/j38c_{lab}_{who}'; login(base, pin, JAR[(lab, who)])

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'userId', 'user_id', 'itemId', 'order_id', 'number', 'sessionId', 'session_id')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v

GETS = ['/api/staff/item-fees', '/api/staff/check-fees', '/api/staff/check-fees?from=2020-01-01&to=2099-01-01', '/api/staff/pairings', '/api/staff/pairings/for?items=1,2,3',
        '/api/staff/lost-sales', '/api/staff/me/lost-sales', '/api/staff/cash-drops']
for p in GETS: same_get(p, JN, JG)

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    rj, uj = JAR[(lab, 'rio')], JAR[(lab, 'uma')]
    own(lab, "INSERT INTO menu_items (id, name, category, price_cents) VALUES (938101, 'CA Steak', 'CA Mains', 3200), (938102, 'CA Cabernet', 'CA Wine', 1400), (938103, 'CA Soda', 'CA Drinks', 300), "
             "(938104, 'CA Cake', 'CA Desserts', 900), (938105, 'CA Old', 'CA Wine', 1000)")
    own(lab, "UPDATE menu_items SET active = 0 WHERE id = 938105")
    O = lambda items, j=jar: C('POST', '/orders', {'items': items, 'customerName': 'CA'}, j)[1]['id']
    fees = lambda oid: (q(lab, f'SELECT fee_cents FROM orders WHERE id = {oid}'), q(lab, f'SELECT total_cents - subtotal_cents + discount_cents - tax_cents FROM orders WHERE id = {oid}'))

    # ---- corkage and cake
    o1 = O([{'itemId': 938101, 'qty': 2}])
    r.append(S('POST', f'/orders/{o1}/byo', {'bottles': 2}))
    C('PUT', '/settings', {'corkage_cents': 2000, 'corkage_free_bottles': 1, 'cake_fee_cents': 250})
    r.append(S('GET', f'/orders/{o1}/byo'))
    r.append(S('POST', '/orders/99999999/byo', {'bottles': 1})[0])
    r.append(S('POST', f'/orders/{o1}/byo', {'bottles': 3, 'cakeGuests': 6}, j=rj))
    r.append(fees(o1))
    r.append(S('POST', f'/orders/{o1}/byo', {'bottles': 1, 'cakeGuests': 0}, j=rj))
    r.append(fees(o1))
    r.append(S('POST', f'/orders/{o1}/byo', {'bottles': 2, 'cakeGuests': 4, 'waive': True, 'note': 'Regulars'}, j=rj)[0])
    r.append(S('POST', f'/orders/{o1}/byo', {'bottles': 2, 'cakeGuests': 4, 'waive': True}, j=uj))
    r.append(S('POST', f'/orders/{o1}/byo', {'bottles': 2, 'cakeGuests': 4, 'waive': True, 'note': 'Owner friends'}, j=uj))
    r.append(fees(o1))
    o2 = O([{'itemId': 938101, 'qty': 1}])
    r.append(S('POST', f'/orders/{o2}/byo', {'bottles': 4}, j=rj))
    C('PUT', '/settings', {'cake_fee_cents': 0})
    r.append(S('POST', f'/orders/{o2}/byo', {'bottles': 4, 'cakeGuests': 2}))
    own(lab, f"UPDATE orders SET status = 'paid', paid_at = created_at, payment_method = 'card' WHERE id IN ({o1}, {o2})")
    r.append(S('POST', f'/orders/{o2}/byo', {'bottles': 1})[0])

    # ---- container deposits and bag fee
    r.append(S('PUT', '/item-fees/938103', {'cents': 5, 'label': 'Bottle deposit'}, j=rj)[0])
    r.append(S('PUT', '/item-fees/938103', {'cents': 0, 'label': 'Bottle deposit'}))
    r.append(S('PUT', '/item-fees/938103', {'cents': 5, 'label': ''}))
    r.append(S('PUT', '/item-fees/99999999', {'cents': 5, 'label': 'x'})[0])
    r.append(S('PUT', '/item-fees/938103', {'cents': 10, 'label': 'Bottle deposit'}))
    r.append(S('PUT', '/item-fees/938102', {'cents': 25, 'label': 'Glass deposit'}))
    r.append(S('GET', '/item-fees'))
    o3 = O([{'itemId': 938103, 'qty': 3}, {'itemId': 938101, 'qty': 1}, {'itemId': 938103, 'qty': 1}, {'itemId': 938102, 'qty': 2}])
    r.append(fees(o3))
    r.append(S('GET', f'/orders/{o3}/byo')[1]['corkage'])
    C('PUT', '/settings', {'bag_fee_cents': 10, 'online_enabled': '1', 'online_pickup': '1', 'online_pay_later': '1'})
    oc = call(base, 'POST', '/api/o/checkout', {'items': [{'itemId': 938103, 'qty': 2}], 'fulfillment': 'pickup', 'name': 'CA Online', 'phone': '555-123-4567', 'payNow': False})
    r.append(oc[0])
    oo = q(lab, "SELECT id FROM orders WHERE customer_name = 'CA Online' ORDER BY id DESC LIMIT 1")
    r.append(fees(oo) if oo else None)
    o4 = O([{'itemId': 938103, 'qty': 1}])
    r.append(fees(o4))
    own(lab, f"UPDATE orders SET status = 'paid', paid_at = created_at, payment_method = 'card' WHERE id IN ({o3}, {o4}{', ' + str(oo) if oo else ''})")
    r.append(S('DELETE', '/item-fees/938102'))
    r.append(S('DELETE', '/item-fees/938102')[0])
    r.append(S('GET', '/check-fees', j=rj)[0])
    r.append(S('GET', '/check-fees'))
    C('PUT', '/settings', {'bag_fee_cents': 0, 'corkage_cents': 0, 'online_enabled': '0'})

    # ---- pairings
    r.append(S('PUT', '/pairings/938101', {'pairs': [{'itemId': 938102}]}, j=rj)[0])
    r.append(S('PUT', '/pairings/938101', {'pairs': [{'itemId': 938101}]}))
    r.append(S('PUT', '/pairings/938101', {'pairs': [{'itemId': 938102}, {'itemId': 938102}]}))
    r.append(S('PUT', '/pairings/938101', {'pairs': [{'itemId': 99999999}]}))
    r.append(S('PUT', '/pairings/938101', {'pairs': [{'itemId': 938102}, {'itemId': 938103}, {'itemId': 938104}, {'itemId': 938105}]}))
    r.append(S('PUT', '/pairings/99999999', {'pairs': []})[0])
    r.append(S('PUT', '/pairings/938101', {'pairs': [{'itemId': 938102, 'note': 'Big red for the steak'}, {'itemId': 938105}, {'itemId': 938104}]}))
    r.append(S('PUT', '/pairings/938104', {'pairs': [{'itemId': 938103}]}))
    r.append(S('GET', '/pairings/for?items=938101', j=rj))
    r.append(S('GET', '/pairings/for?items=938101,938104,abc,938102', j=rj))
    r.append(S('GET', '/pairings/for?items=', j=rj))
    r.append(S('GET', '/pairings'))
    r.append(S('GET', '/pairings', j=rj)[0])
    r.append(S('PUT', '/pairings/938104', {'pairs': []}))
    r.append(len(C('GET', '/pairings')[1]['dishes']))

    # ---- lost sales
    r.append(S('POST', '/lost-sales', {'itemId': 938101, 'qty': 2, 'reason': 'sold_out'}, j=rj)[0])
    r.append(S('POST', '/lost-sales', {'reason': 'not_on_menu'}, j=rj))
    r.append(S('POST', '/lost-sales', {'name': 'Oat milk latte', 'reason': 'pizza'}, j=rj))
    r.append(S('POST', '/lost-sales', {'itemId': 99999999, 'reason': 'sold_out'}, j=rj))
    C('POST', '/lost-sales', {'name': 'Oat milk latte', 'reason': 'not_on_menu', 'note': 'Third this week'}, j=rj)
    C('POST', '/lost-sales', {'name': 'oat MILK latte', 'qty': 2, 'reason': 'not_on_menu'}, j=uj)
    C('POST', '/lost-sales', {'itemId': 938102, 'reason': 'price'}, j=uj)
    C('POST', '/lost-sales', {'itemId': 938101, 'reason': 'too_long', 'qty': 1}, j=uj)
    r.append(S('GET', '/me/lost-sales', j=rj))
    lid = q(lab, "SELECT id FROM lost_sales WHERE reason = 'price'")
    r.append(S('DELETE', f'/lost-sales/{lid}', j=rj)[0])
    r.append(S('GET', '/lost-sales', j=rj)[0])
    r.append(S('GET', '/lost-sales'))
    r.append(S('DELETE', f'/lost-sales/{lid}', j=uj))
    r.append(S('DELETE', f'/lost-sales/{lid}', j=uj)[0])

    # ---- cash drop alerts
    own(lab, "UPDATE cash_sessions SET closed_at = opened_at, counted_cents = 0, expected_cents = 0 WHERE closed_at IS NULL")
    r.append(S('GET', '/cash-drops'))
    r.append(S('POST', '/cash-drops', {'amountCents': 100})[0])
    C('POST', '/cash/open', {'openingCents': 20000})
    sess = q(lab, 'SELECT id FROM cash_sessions WHERE closed_at IS NULL')
    opened = q(lab, f"SELECT opened_at FROM cash_sessions WHERE id = {sess}")
    r.append(S('POST', '/cash-drops/check'))
    C('PUT', '/settings', {'cash_drop_limit_cents': 50000})
    r.append(S('POST', '/cash-drops/check'))
    own(lab, f"INSERT INTO orders (id, number, status, subtotal_cents, tax_cents, total_cents, payment_method, created_at, paid_at) VALUES (938201, 98201, 'paid', 40000, 0, 40000, 'cash', '{opened}', '{opened}')")
    r.append(S('POST', '/cash-drops/check'))
    r.append(S('POST', '/cash-drops/check'))
    own(lab, f"INSERT INTO orders (id, number, status, subtotal_cents, tax_cents, total_cents, payment_method, created_at, paid_at) VALUES (938202, 98202, 'paid', 50000, 0, 50000, 'cash', '{opened}', '{opened}')")
    r.append(S('POST', '/cash-drops/check'))
    r.append(S('POST', '/cash-drops', {'amountCents': 0}))
    r.append(S('POST', '/cash-drops', {'amountCents': 99999999}))
    r.append(S('POST', '/cash-drops', {'amountCents': 30000}, j=rj)[0])
    r.append(S('POST', '/cash-drops', {'amountCents': 60000, 'note': 'Bag 12'}))
    r.append(S('POST', '/cash-drops', {'amountCents': 5000}))
    C('PUT', '/settings', {'safe_log_enabled': '1'})
    r.append(S('POST', '/cash-drops', {'amountCents': 100}))
    C('PUT', '/settings', {'safe_log_enabled': '0', 'cash_drop_limit_cents': 0})
    r.append(S('GET', '/cash-drops'))
    own(lab, "UPDATE cash_sessions SET closed_at = opened_at, counted_cents = 0, expected_cents = 0 WHERE closed_at IS NULL")

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
