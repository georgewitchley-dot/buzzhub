"""counter.js vs counter.go (round 26): lock-screen time card, order extras (auto-gratuity, surcharge, age items),
tax-exempt orders, card surcharge in the pay route, age checks, chargebacks, settings history + undo,
round-up donations, inspection practice, staff meals and the receipt footer."""
import re
from contractlib import *
from tablekit import *

JN, JG, SN, SG = '/tmp/j26_n', '/tmp/j26_g', '/tmp/j26_sn', '/tmp/j26_sg'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Bo Baker', 'role': 'staff', 'pin': '5792'}, jar=jar)
login(N, '5792', SN); login(G, '5792', SG)
bo = int(pg("SELECT id FROM users WHERE name = 'Bo Baker'"))
items = [int(x) for x in pg("SELECT id FROM menu_items ORDER BY id LIMIT 3").split()]

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
def strip(v):
    """Drop timestamps and row ids that differ between the two databases."""
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in ('at', 'since', 'created_at', 'updated_at', 'id', 'order_id', 'item_id', 'itemId', 'user_id', 'userId', 'undo_of')}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
def S(r): return (r[0], strip(r[1]))

GETS = ['/api/staff/counter/age-items', '/api/staff/counter/age-checks', '/api/staff/counter/age-checks?from=bad', '/api/staff/counter/chargebacks',
        '/api/staff/counter/settings-history', '/api/staff/counter/donations', '/api/staff/counter/donations?month=2026-01', '/api/staff/counter/inspection/items',
        '/api/staff/counter/inspections', '/api/staff/counter/inspections/999', '/api/staff/counter/meals', '/api/staff/counter/meals/mine', '/api/staff/counter/orders/99999',
        '/api/staff/counter/orders/abc']
for p in GETS: same_get(p, JN, JG)
for p in ['/api/staff/counter/chargebacks', '/api/staff/counter/settings-history', '/api/staff/counter/meals', '/api/staff/counter/inspections', '/api/staff/counter/age-items', '/api/staff/counter/meals/mine']:
    same_get(p, SN, SG, f'staff {p}')

res = {}
for base, jar, sj, lab in [(N, JN, SN, 'node'), (G, JG, SG, 'go')]:
    r = res[lab] = []
    # lock-screen time card
    for body in [{}, {'pin': '12'}, {'pin': '0000'}, {'pin': '5792', 'action': 'nope'}, {'pin': '5792'}, {'pin': '5792', 'action': 'out'},
                 {'pin': '5792', 'action': 'in'}, {'pin': '5792', 'action': 'in'}, {'pin': '5792', 'action': 'break_start'}, {'pin': '5792', 'action': 'break_start'},
                 {'pin': '5792', 'action': 'break_end'}, {'pin': '5792', 'action': 'out'}, {'pin': '5792'}]:
        r.append(S(call(base, 'POST', '/api/auth/timecard', body, ip='10.9.0.1')))
    r.append(S(call(base, 'POST', '/api/auth/timecard', {'pin': '5792'}, csrf=False, ip='10.9.0.1')))
    # settings: the new fields, then history
    r.append(call(base, 'PUT', '/api/staff/settings', {'card_surcharge_pct': 4}, jar=jar)[0])
    r.append(call(base, 'PUT', '/api/staff/settings', {'age_min': 30}, jar=jar)[0])
    r.append(call(base, 'PUT', '/api/staff/settings', {'roundup_enabled': 'yes'}, jar=jar)[0])
    r.append(call(base, 'PUT', '/api/staff/settings', {'staff_meal_discount_pct': 101}, jar=jar)[0])
    c, d = call(base, 'PUT', '/api/staff/settings', {'auto_grat_party': 6, 'auto_grat_pct': 18, 'card_surcharge_pct': 3, 'age_min': 21, 'roundup_enabled': '1', 'roundup_cause': ' Food bank ',
                                                     'receipt_footer': 'Returns within 7 days with receipt.', 'staff_meal_allowance_cents': 1000, 'staff_meal_discount_pct': 50}, jar=jar)
    r.append((c, {k: d.get(k) for k in ['auto_grat_party', 'auto_grat_pct', 'card_surcharge_pct', 'age_min', 'roundup_enabled', 'roundup_cause', 'receipt_footer', 'staff_meal_allowance_cents', 'staff_meal_discount_pct']}))
    r.append(call(base, 'PUT', '/api/staff/settings', {'auto_grat_party': 6, 'welcome_message': 'Hi there'}, jar=jar)[0])
    c, d = call(base, 'GET', '/api/staff/counter/settings-history', jar=jar); r.append(S((c, d)))
    hid = next(x['id'] for x in d if x['key'] == 'welcome_message')
    first = next(x['id'] for x in d if x['key'] == 'card_surcharge_pct')
    r.append(call(base, 'GET', '/api/staff/counter/settings-history', jar=sj))
    r.append(call(base, 'POST', f'/api/staff/counter/settings-history/{hid}/undo', jar=sj))
    r.append(call(base, 'POST', '/api/staff/counter/settings-history/99999/undo', jar=jar))
    r.append(call(base, 'POST', f'/api/staff/counter/settings-history/{hid}/undo', jar=jar))
    r.append(call(base, 'POST', f'/api/staff/counter/settings-history/{hid}/undo', jar=jar))
    c, d = call(base, 'GET', '/api/staff/counter/settings-history', jar=jar); r.append(S((c, d[:2])))
    r.append(call(base, 'GET', '/api/staff/settings', jar=jar)[1].get('welcome_message'))
    # age items
    r.append(call(base, 'PUT', '/api/staff/counter/age-items', {'itemIds': [items[0]]}, jar=sj))
    r.append(call(base, 'PUT', '/api/staff/counter/age-items', {'itemIds': 'x'}, jar=jar))
    r.append(S(call(base, 'PUT', '/api/staff/counter/age-items', {'itemIds': [items[1], items[1], 999999]}, jar=jar)))
    r.append(S(call(base, 'GET', '/api/staff/counter/age-items', jar=sj)))
    # an order with a big party → auto-gratuity, age item, tax-exempt, surcharge on card
    r.append(call(base, 'POST', '/api/staff/guests', {'name': 'Big Table', 'partySize': 8}, jar=jar)[0])
    c, od = call(base, 'POST', '/api/staff/orders', {'items': [{'itemId': items[0], 'qty': 2}, {'itemId': items[1], 'qty': 1}], 'customerName': 'Party'}, jar=jar)
    oid = od.get('id') if isinstance(od, dict) else 0
    r.append(c)
    both(f"UPDATE orders SET guest_id = (SELECT MAX(id) FROM guests WHERE name = 'Big Table') WHERE id = {oid}")
    r.append(S(call(base, 'GET', f'/api/staff/counter/orders/{oid}', jar=sj)))
    r.append(call(base, 'POST', f'/api/staff/counter/orders/{oid}/tax-exempt', {'exempt': True}, jar=sj))
    r.append(call(base, 'POST', f'/api/staff/counter/orders/{oid}/tax-exempt', {'exempt': True}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/counter/orders/{oid}/tax-exempt', {'exempt': 'yes'}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/counter/orders/99999/tax-exempt', {'exempt': True, 'cert': 'X'}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/counter/orders/{oid}/tax-exempt', {'exempt': True, 'cert': ' TX-1234 '}, jar=jar))
    r.append(S(call(base, 'GET', f'/api/staff/counter/orders/{oid}', jar=jar)))
    r.append(call(base, 'POST', f'/api/staff/counter/orders/{oid}/tax-exempt', {'exempt': False}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/counter/orders/{oid}/tax-exempt', {'exempt': True, 'cert': 'TX-1234'}, jar=jar))
    # age checks
    r.append(call(base, 'POST', '/api/staff/counter/age-checks', {'items': '', 'result': 'passed'}, jar=sj))
    r.append(call(base, 'POST', '/api/staff/counter/age-checks', {'items': 'Beer', 'result': 'maybe'}, jar=sj))
    r.append(S(call(base, 'POST', '/api/staff/counter/age-checks', {'orderId': oid, 'items': 'Beer', 'result': 'passed'}, jar=sj)))
    r.append(S(call(base, 'POST', '/api/staff/counter/age-checks', {'items': 'Wine', 'result': 'refused', 'method': 'id', 'note': ' expired ID '}, jar=sj)))
    r.append(call(base, 'GET', '/api/staff/counter/age-checks', jar=sj))
    r.append(S(call(base, 'GET', '/api/staff/counter/age-checks', jar=jar)))
    r.append(S(call(base, 'GET', f'/api/staff/counter/orders/{oid}', jar=jar)))
    # pay by card with surcharge (tax-exempt keeps tax at 0)
    c, d = call(base, 'POST', f'/api/staff/orders/{oid}/pay', {'method': 'card', 'tipCents': 500}, jar=jar); r.append((c, d))
    r.append(call(base, 'POST', f'/api/staff/counter/orders/{oid}/tax-exempt', {'exempt': False}, jar=jar))
    c, d = call(base, 'GET', f'/api/staff/orders/{oid}/receipt', jar=jar)
    r.append((c, {k: d.get(k) for k in ['subtotalCents', 'taxCents', 'feeCents', 'surchargeCents', 'taxExempt', 'footer', 'totalCents', 'tipCents']} if c == 200 else d))
    # a second order paid in cash: no surcharge
    c, od2 = call(base, 'POST', '/api/staff/orders', {'items': [{'itemId': items[2], 'qty': 1}]}, jar=jar)
    oid2 = od2.get('id') if isinstance(od2, dict) else 0
    r.append(S(call(base, 'GET', f'/api/staff/counter/orders/{oid2}', jar=jar)))
    r.append(call(base, 'POST', f'/api/staff/orders/{oid2}/pay', {'method': 'cash', 'tenderedCents': 100000}, jar=jar))
    # customer certificate
    r.append(call(base, 'PUT', '/api/staff/counter/customers/99999/tax-exempt', {'cert': 'A'}, jar=jar))
    r.append(call(base, 'PUT', '/api/staff/counter/customers/1/tax-exempt', {}, jar=jar))
    # donations
    r.append(call(base, 'POST', '/api/staff/counter/donations', {'amountCents': 0}, jar=sj))
    r.append(call(base, 'POST', '/api/staff/counter/donations', {'amountCents': 20000}, jar=sj))
    r.append(S(call(base, 'POST', '/api/staff/counter/donations', {'orderId': oid, 'amountCents': 45}, jar=sj)))
    r.append(S(call(base, 'POST', '/api/staff/counter/donations', {'amountCents': 100}, jar=jar)))
    r.append(call(base, 'GET', '/api/staff/counter/donations', jar=sj))
    r.append(S(call(base, 'GET', '/api/staff/counter/donations', jar=jar)))
    r.append(S(call(base, 'GET', '/api/staff/counter/donations?month=2020-01', jar=jar)))
    # chargebacks
    r.append(call(base, 'POST', '/api/staff/counter/chargebacks', {'amountCents': 100, 'reason': 'x', 'deadline': '2026-01-01'}, jar=sj))
    r.append(call(base, 'POST', '/api/staff/counter/chargebacks', {'amountCents': 0, 'reason': '', 'deadline': 'soon'}, jar=jar))
    r.append(S(call(base, 'POST', '/api/staff/counter/chargebacks', {'orderNumber': 12, 'amountCents': 4250, 'reason': 'Not received', 'deadline': '2026-01-02', 'notes': ' card ending 4242 '}, jar=jar)))
    r.append(S(call(base, 'POST', '/api/staff/counter/chargebacks', {'amountCents': 1999, 'reason': 'Duplicate', 'deadline': '2099-01-01'}, jar=jar)))
    c, d = call(base, 'GET', '/api/staff/counter/chargebacks', jar=jar); r.append(S((c, d)))
    cb = d['list'][0]['id']
    r.append(call(base, 'PUT', f'/api/staff/counter/chargebacks/{cb}', {'status': 'nope'}, jar=jar))
    r.append(call(base, 'PUT', '/api/staff/counter/chargebacks/99999', {'status': 'won'}, jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/counter/chargebacks/{cb}', {'status': 'submitted', 'notes': 'sent receipts'}, jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/counter/chargebacks/{cb + 1}', {'status': 'lost', 'orderNumber': None}, jar=jar))
    r.append(S(call(base, 'GET', '/api/staff/counter/chargebacks', jar=jar)))
    r.append(call(base, 'DELETE', f'/api/staff/counter/chargebacks/{cb}', jar=sj))
    r.append(call(base, 'DELETE', '/api/staff/counter/chargebacks/99999', jar=jar))
    r.append(call(base, 'DELETE', f'/api/staff/counter/chargebacks/{cb}', jar=jar))
    # inspections
    c, d = call(base, 'GET', '/api/staff/counter/inspection/items', jar=jar); r.append(S((c, d)))
    ids = [x['id'] for x in d]
    r.append(call(base, 'GET', '/api/staff/counter/inspection/items', jar=sj))
    r.append(call(base, 'POST', '/api/staff/counter/inspection/items', {'area': '', 'text': ''}, jar=jar))
    c, d = call(base, 'POST', '/api/staff/counter/inspection/items', {'area': ' Bar ', 'text': 'Ice scoop stored outside the ice'}, jar=jar); r.append(S((c, d)))
    new = d['id']
    r.append(call(base, 'DELETE', f'/api/staff/counter/inspection/items/{ids[0]}', jar=jar))
    r.append(call(base, 'DELETE', f'/api/staff/counter/inspection/items/{ids[0]}', jar=jar))
    r.append(call(base, 'POST', '/api/staff/counter/inspections', {'answers': []}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/counter/inspections', {'answers': [{'itemId': 999999, 'result': 'pass'}]}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/counter/inspections', {'answers': [{'itemId': ids[1], 'result': 'meh'}]}, jar=jar))
    c, d = call(base, 'POST', '/api/staff/counter/inspections', {'answers': [{'itemId': ids[1], 'result': 'pass'}, {'itemId': ids[2], 'result': 'fail', 'note': ' 45F '}, {'itemId': ids[3], 'result': 'na'}, {'itemId': new, 'result': 'pass'}], 'notes': 'Practice run'}, jar=jar)
    r.append(S((c, d))); insp = d.get('id')
    r.append(S(call(base, 'POST', '/api/staff/counter/inspections', {'answers': [{'itemId': ids[3], 'result': 'na'}]}, jar=jar)))
    r.append(S(call(base, 'GET', '/api/staff/counter/inspections', jar=jar)))
    r.append(S(call(base, 'GET', f'/api/staff/counter/inspections/{insp}', jar=jar)))
    # staff meals
    r.append(call(base, 'POST', '/api/staff/counter/meals', {'items': []}, jar=sj))
    r.append(call(base, 'POST', '/api/staff/counter/meals', {'userId': 1, 'items': [{'name': 'Fries', 'cents': 400}]}, jar=sj))
    r.append(S(call(base, 'POST', '/api/staff/counter/meals', {'items': [{'name': 'Burger', 'cents': 800}, {'name': ' Soda ', 'cents': 150, 'qty': 2}]}, jar=sj)))
    r.append(S(call(base, 'POST', '/api/staff/counter/meals', {'items': [{'name': 'Fries', 'cents': 401}]}, jar=sj)))
    r.append(S(call(base, 'POST', '/api/staff/counter/meals', {'userId': bo, 'items': [{'name': 'Salad', 'cents': 900}]}, jar=jar)))
    r.append(call(base, 'POST', '/api/staff/counter/meals', {'userId': 99999, 'items': [{'name': 'Salad', 'cents': 900}]}, jar=jar))
    r.append(S(call(base, 'GET', '/api/staff/counter/meals/mine', jar=sj)))
    r.append(S(call(base, 'GET', '/api/staff/counter/meals', jar=jar)))
    r.append(S(call(base, 'GET', '/api/staff/counter/meals?from=2020-01-01&to=2020-01-02', jar=jar)))
    # time card now shows the quiz / schedule extras
    r.append(S(call(base, 'POST', '/api/auth/timecard', {'pin': '8642'}, ip='10.9.0.2')))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
