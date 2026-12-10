"""books.js vs books.go (round 32): recurring bills, the storage map and the stock count in walking order, local
events with how busy similar days were, and void/comp reasons with totals by person and reason."""
import re, datetime
from contractlib import *
from tablekit import *

JN, JG, SN, SG, MN, MG = '/tmp/j32b_n', '/tmp/j32b_g', '/tmp/j32b_sn', '/tmp/j32b_sg', '/tmp/j32b_mn', '/tmp/j32b_mg'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Ana Server', 'role': 'staff', 'pin': '5795'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Max Manager', 'role': 'manager', 'pin': '5799'}, jar=jar)
login(N, '5795', SN); login(G, '5795', SG); login(N, '5799', MN); login(G, '5799', MG)

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'at', 'ingredientId', 'orderId', 'userId', 'barcode', 'number')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
def S(r): return (r[0], strip(r[1]))
def ts(delta_min):
    return (datetime.datetime.utcnow() + datetime.timedelta(minutes=delta_min)).strftime('%Y-%m-%d %H:%M:%S')

GETS = ['/api/staff/recurring-bills', '/api/staff/recurring-bills/99999/payments', '/api/staff/storage-map', '/api/staff/count-walk', '/api/staff/local-events',
        '/api/staff/local-events?from=2026-01-01&to=2028-01-01', '/api/staff/local-events?from=2026-13-01', '/api/staff/voids-comps', '/api/staff/voids-comps?days=999']
for p in GETS: same_get(p, JN, JG)
same_get('/api/staff/recurring-bills', MN, MG, 'manager cannot see bills')
same_get('/api/staff/storage-map', SN, SG, 'staff cannot see storage map')

res = {}
for base, jar, sj, mj, lab in [(N, JN, SN, MN, 'node'), (G, JG, SG, MG, 'go')]:
    r = res[lab] = []
    today = call(base, 'GET', '/api/staff/mod?days=1', jar=jar)[1]['days'][0]['day']
    D = lambda n: (datetime.date.fromisoformat(today) + datetime.timedelta(days=n)).isoformat()

    # ---- recurring bills
    B = lambda body, j=jar: S(call(base, 'POST', '/api/staff/recurring-bills', body, jar=j))
    base_bill = {'name': 'Rent', 'category': 'rent', 'amountCents': 450000, 'every': 'monthly', 'nextDue': '2027-01-31'}
    r.append(B(base_bill, mj)); r.append(B({**base_bill, 'name': ' '})); r.append(B({**base_bill, 'category': 'food'})); r.append(B({**base_bill, 'every': 'daily'}))
    r.append(B({**base_bill, 'amountCents': 0})); r.append(B({**base_bill, 'nextDue': '2027-02-30'})); r.append(B({**base_bill, 'nextDue': '2027-13-01'}))
    r.append(B(base_bill)); r.append(B({'name': 'POS software', 'category': 'subscription', 'amountCents': 6900, 'every': 'monthly', 'nextDue': D(2), 'autopay': True}))
    r.append(B({'name': 'Liability insurance', 'category': 'insurance', 'amountCents': 240000, 'every': 'yearly', 'nextDue': D(-3), 'notes': ' Policy 77-1 '}))
    r.append(B({'name': 'Oven lease', 'category': 'lease', 'amountCents': 30000, 'every': 'quarterly', 'nextDue': D(20)}))
    r.append(B({'name': 'Linen service', 'category': 'other', 'amountCents': 8500, 'every': 'weekly', 'nextDue': D(1)}))
    r.append(S(call(base, 'GET', '/api/staff/recurring-bills', jar=jar)))
    rent = q(lab, "SELECT id FROM recurring_bills WHERE name = 'Rent'"); lin = q(lab, "SELECT id FROM recurring_bills WHERE name = 'Linen service'")
    ins = q(lab, "SELECT id FROM recurring_bills WHERE name = 'Liability insurance'"); lease = q(lab, "SELECT id FROM recurring_bills WHERE name = 'Oven lease'")
    PAID = lambda bid, body={}: S(call(base, 'POST', f'/api/staff/recurring-bills/{bid}/paid', body, jar=jar))
    r.append(PAID(rent)); r.append(PAID(rent, {'paidOn': D(-1), 'amountCents': 455000})); r.append(PAID(rent, {'paidOn': '2027-02-31'})); r.append(PAID(99999))
    r.append(PAID(lin)); r.append(PAID(ins)); r.append(PAID(lease))
    r.append(S(call(base, 'GET', f'/api/staff/recurring-bills/{rent}/payments', jar=jar)))
    p1 = q(lab, f'SELECT MIN(id) FROM recurring_paid WHERE bill_id = {rent}'); p2 = q(lab, f'SELECT MAX(id) FROM recurring_paid WHERE bill_id = {rent}')
    r.append(call(base, 'DELETE', f'/api/staff/recurring-paid/{p1}', jar=jar)); r.append(call(base, 'DELETE', f'/api/staff/recurring-paid/{p2}', jar=jar)); r.append(call(base, 'DELETE', '/api/staff/recurring-paid/99999', jar=jar))
    r.append(S(call(base, 'GET', f'/api/staff/recurring-bills/{rent}/payments', jar=jar)))
    r.append(call(base, 'PUT', f'/api/staff/recurring-bills/{lin}', {'name': 'Linen', 'category': 'other', 'amountCents': 9000, 'every': 'monthly', 'nextDue': D(5)}, jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/recurring-bills/{rent}', {**base_bill, 'amountCents': 460000, 'nextDue': q(lab, f'SELECT next_due FROM recurring_bills WHERE id = {rent}')}, jar=jar))
    r.append(PAID(rent)); r.append(PAID(rent)); r.append(PAID(rent))
    r.append(call(base, 'DELETE', f'/api/staff/recurring-bills/{lease}', jar=jar)); r.append(call(base, 'DELETE', f'/api/staff/recurring-bills/{lease}', jar=jar)[0])
    r.append(S(call(base, 'GET', '/api/staff/recurring-bills', jar=jar)))

    # ---- storage map
    for n, u in [('Flour', 'kg'), ('Sugar', 'kg'), ('Milk', 'l'), ('Butter', 'kg'), ('Basil', 'bunch'), ('Lemons', 'each')]:
        call(base, 'POST', '/api/staff/ingredients', {'name': n, 'unit': u, 'stock': 5, 'costCents': 100, 'parLevel': 2}, jar=jar)
    ing = lambda n: q(lab, f"SELECT id FROM ingredients WHERE name = '{n}'")
    A = lambda body, j=jar: S(call(base, 'POST', '/api/staff/storage-areas', body, jar=j))
    r.append(A({'name': 'Walk-in'}, sj)); r.append(A({'name': ' '})); r.append(A({'name': ' Walk-in '})); r.append(A({'name': 'Dry store'})); r.append(A({'name': 'Bar'}))
    wi = q(lab, "SELECT id FROM storage_areas WHERE name = 'Walk-in'"); dry = q(lab, "SELECT id FROM storage_areas WHERE name = 'Dry store'"); bar = q(lab, "SELECT id FROM storage_areas WHERE name = 'Bar'")
    SP_ = lambda n, body: call(base, 'PUT', f'/api/staff/storage-spots/{ing(n)}', body, jar=jar)
    r.append(SP_('Milk', {'areaId': wi, 'shelf': 'Top'})); r.append(SP_('Butter', {'areaId': wi, 'shelf': 'Top'})); r.append(SP_('Basil', {'areaId': wi, 'shelf': ' Door '}))
    r.append(SP_('Sugar', {'areaId': dry, 'shelf': 'B2'})); r.append(SP_('Flour', {'areaId': dry, 'shelf': 'B1'})); r.append(SP_('Lemons', {'areaId': bar}))
    r.append(SP_('Lemons', {'areaId': 99999})); r.append(call(base, 'PUT', '/api/staff/storage-spots/99999', {'areaId': wi}, jar=jar)); r.append(SP_('Lemons', {'shelf': 'x'}))
    r.append(S(call(base, 'GET', '/api/staff/storage-map', jar=jar))); r.append(S(call(base, 'GET', '/api/staff/count-walk', jar=jar)))
    r.append(call(base, 'PUT', '/api/staff/storage-areas/order', {'ids': [dry, wi]}, jar=jar)); r.append(call(base, 'PUT', '/api/staff/storage-areas/order', {'ids': [dry, wi, wi]}, jar=jar))
    r.append(call(base, 'PUT', '/api/staff/storage-areas/order', {'ids': [bar, dry, wi]}, jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/storage-areas/{dry}/items', {'ids': [ing('Flour'), ing('Sugar')]}, jar=jar)); r.append(call(base, 'PUT', f'/api/staff/storage-areas/{dry}/items', {'ids': [ing('Flour')]}, jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/storage-areas/{dry}/items', {'ids': [ing('Flour'), ing('Milk')]}, jar=jar))
    r.append(SP_('Basil', {'areaId': dry, 'shelf': 'Herbs'})); r.append(SP_('Milk', {'areaId': wi, 'shelf': 'Bottom'}))
    r.append(call(base, 'PUT', f'/api/staff/storage-areas/{bar}', {'name': 'Bar well'}, jar=jar)); r.append(call(base, 'PUT', '/api/staff/storage-areas/99999', {'name': 'X'}, jar=jar)[0])
    r.append(S(call(base, 'GET', '/api/staff/count-walk', jar=jar)))
    r.append(SP_('Butter', {'areaId': None})); r.append(call(base, 'DELETE', f'/api/staff/storage-areas/{bar}', jar=jar)); r.append(call(base, 'DELETE', f'/api/staff/storage-areas/{bar}', jar=jar)[0])
    r.append(S(call(base, 'GET', '/api/staff/storage-map', jar=jar))); r.append(S(call(base, 'GET', '/api/staff/count-walk', jar=jar)))

    # ---- local events (with paid orders on event days and the same weekday before)
    oid = [940000]
    def order(day_off, cents, status='paid'):
        oid[0] += 1
        at = (datetime.datetime.fromisoformat(f'{D(day_off)}T18:00:00')).strftime('%Y-%m-%d %H:%M:%S')
        own(lab, f"INSERT INTO orders (id, number, status, total_cents, paid_at) VALUES ({oid[0]}, {oid[0]}, '{status}', {cents}, '{at}')")
    for n, c in [(-10, 30000), (-10, 20000), (-17, 20000), (-24, 20000), (-31, 20000), (-38, 25000), (-9, 10000), (-16, 10000), (-10, 99999)]:
        order(n, c, 'void' if c == 99999 else 'paid')
    E = lambda body: S(call(base, 'POST', '/api/staff/local-events', body, jar=jar))
    r.append(E({'name': ' ', 'kind': 'concert', 'day': D(1)})); r.append(E({'name': 'X', 'kind': 'rave', 'day': D(1)})); r.append(E({'name': 'X', 'kind': 'concert', 'day': D(2), 'endDay': D(1)}))
    r.append(E({'name': 'X', 'kind': 'concert', 'day': D(1), 'endDay': D(20)})); r.append(E({'name': 'X', 'kind': 'concert', 'day': '2026-13-01'}))
    r.append(E({'name': 'Arena show', 'kind': 'concert', 'day': D(-10), 'venue': 'City Arena', 'size': 'large'}))
    r.append(E({'name': 'Street fair', 'kind': 'festival', 'day': D(-10), 'endDay': D(-9), 'size': 'medium'}))
    r.append(E({'name': 'Stadium tour', 'kind': 'concert', 'day': D(12), 'size': 'large', 'notes': 'Doors at 7'}))
    r.append(E({'name': 'Folk night', 'kind': 'concert', 'day': D(13), 'size': 'small'}))
    r.append(E({'name': 'Marathon', 'kind': 'sports', 'day': D(0)}))
    r.append(S(call(base, 'GET', '/api/staff/local-events', jar=jar)))
    r.append(S(call(base, 'GET', f'/api/staff/local-events?from={D(10)}&to={D(12)}', jar=jar)))
    ev = q(lab, "SELECT id FROM local_events WHERE name = 'Folk night'")
    r.append(call(base, 'PUT', f'/api/staff/local-events/{ev}', {'name': 'Folk night', 'kind': 'festival', 'day': D(14), 'endDay': D(15)}, jar=jar))
    r.append(call(base, 'PUT', '/api/staff/local-events/99999', {'name': 'X', 'kind': 'other', 'day': D(1)}, jar=jar)[0])
    r.append(call(base, 'GET', '/api/staff/local-events', jar=sj)[0])
    r.append(call(base, 'DELETE', f"/api/staff/local-events/{q(lab, chr(39).join(['SELECT id FROM local_events WHERE name = ', 'Marathon', '']))}", jar=jar))
    r.append(call(base, 'DELETE', '/api/staff/local-events/99999', jar=jar)[0])
    r.append(S(call(base, 'GET', '/api/staff/local-events', jar=jar)))

    # ---- voids and comps
    call(base, 'POST', '/api/staff/menu', {'name': 'Burger', 'category': 'Mains', 'price_cents': 1500}, jar=jar)
    item = q(lab, "SELECT id FROM menu_items WHERE name = 'Burger'")
    O = lambda qty=2, j=jar: call(base, 'POST', '/api/staff/orders', {'items': [{'itemId': item, 'qty': qty}], 'customerName': 'VC'}, jar=j)[1]['id']
    o1, o2, o3, o4, o5 = O(), O(), O(4), O(1), O()
    V = lambda o, body, j=jar: call(base, 'POST', f'/api/staff/orders/{o}/void', body, jar=j)
    r.append(V(o1, {'reason': 'other'})); r.append(V(o1, {'reason': 'contract test'})); r.append(V(o1, {}))
    r.append(V(o2, {'reason': 'mistake', 'note': ' Rang the wrong table '}, mj))
    call(base, 'PUT', '/api/staff/settings', {'void_reason_required': '1'}, jar=jar)
    r.append(V(o3, {})); r.append(V(o3, {'reason': 'none'})); r.append(V(o3, {'reason': 'changed_mind'}))
    CP = lambda o, body, j=jar: S(call(base, 'POST', f'/api/staff/orders/{o}/comp', body, jar=j))
    r.append(CP(o4, {'amountCents': 500, 'reason': 'quality'}, sj)); r.append(CP(o4, {'reason': 'quality'})); r.append(CP(o4, {'amountCents': 500, 'percent': 10, 'reason': 'quality'}))
    r.append(CP(o4, {'amountCents': 500})); r.append(CP(o4, {'amountCents': 500, 'reason': 'other'})); r.append(CP(o4, {'amountCents': 500, 'reason': 'none'})); r.append(CP(99999, {'amountCents': 1, 'reason': 'vip'}))
    r.append(CP(o4, {'amountCents': 500, 'reason': 'long_wait', 'note': 'Twenty minutes'}, mj)); r.append(CP(o4, {'percent': 50, 'reason': 'vip'})); r.append(CP(o4, {'amountCents': 5000, 'reason': 'birthday'}))
    r.append(CP(o4, {'amountCents': 1, 'reason': 'birthday'})); r.append(CP(o1, {'amountCents': 1, 'reason': 'vip'}))
    own(lab, f"UPDATE orders SET tax_exempt = 1 WHERE id = {o5}")
    r.append(CP(o5, {'percent': 33.3, 'reason': 'staff_meal'}))
    own(lab, f"UPDATE orders SET paid_at = '{ts(0)}', status = 'paid' WHERE id = {o5}")
    r.append(CP(o5, {'amountCents': 1, 'reason': 'vip'}))
    r.append(tuple(q(lab, f'SELECT subtotal_cents FROM orders WHERE id = {o}') for o in (o4, o5)))
    r.append(tuple(q(lab, f'SELECT discount_cents FROM orders WHERE id = {o}') for o in (o4, o5)))
    r.append(tuple(q(lab, f'SELECT tax_cents FROM orders WHERE id = {o}') for o in (o4, o5)))
    r.append(tuple(q(lab, f'SELECT total_cents FROM orders WHERE id = {o}') for o in (o4, o5)))
    own(lab, f"INSERT INTO void_log (kind, order_id, amount_cents, reason, note, user_id, at) VALUES ('void', {o1}, 777, 'test', '', NULL, '{ts(-60 * 24 * 40)}')")
    r.append(S(call(base, 'GET', '/api/staff/voids-comps', jar=jar))); r.append(S(call(base, 'GET', '/api/staff/voids-comps?days=60', jar=jar)))
    r.append(S(call(base, 'GET', '/api/staff/voids-comps?days=1', jar=mj))); r.append(call(base, 'GET', '/api/staff/voids-comps', jar=sj)[0])
    call(base, 'PUT', '/api/staff/settings', {'void_reason_required': '0'}, jar=jar)
    r.append(call(base, 'PUT', '/api/staff/settings', {'void_reason_required': '2'}, jar=jar)[0])

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
