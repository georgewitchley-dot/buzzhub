"""huddle.js vs huddle.go (round 27): lock-screen requests (time off, availability, shift swaps), time card extras,
pre-shift lineup, floor sections, supplier price comparison, driver mileage and recipe cards."""
import re
from contractlib import *
from tablekit import *

JN, JG, SN, SG = '/tmp/j27_n', '/tmp/j27_g', '/tmp/j27_sn', '/tmp/j27_sg'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Cy Cook', 'role': 'staff', 'pin': '5793'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Di Driver', 'role': 'staff', 'pin': '5794'}, jar=jar)
login(N, '5793', SN); login(G, '5793', SG)

def q(lab, sql):
    """One value from the backend's own database."""
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    """Change only this backend's database."""
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'at', 'since', 'updatedAt', 'updated_at', 'latestAt', 'itemId', 'ingredientId', 'supplierId', 'userId', 'user_id', 'ref', 'created_at')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
def S(r): return (r[0], strip(r[1]))

import datetime
today = datetime.date.today().isoformat()
tomorrow = (datetime.date.today() + datetime.timedelta(days=1)).isoformat()
later = (datetime.date.today() + datetime.timedelta(days=5)).isoformat()

GETS = ['/api/staff/huddle/lineup', '/api/staff/huddle/lineup?day=bad', '/api/staff/huddle/sections', '/api/staff/huddle/prices', '/api/staff/huddle/prices/99999',
        '/api/staff/huddle/mileage', '/api/staff/huddle/mileage?from=2020-01-01&to=2020-01-05', '/api/staff/huddle/mileage/estimate', '/api/staff/huddle/recipes',
        '/api/staff/huddle/recipes/99999', '/api/staff/huddle/recipes/abc']
for p in GETS: same_get(p, JN, JG)
for p in ['/api/staff/huddle/lineup', '/api/staff/huddle/sections', '/api/staff/huddle/prices', '/api/staff/huddle/mileage', '/api/staff/huddle/recipes']:
    same_get(p, SN, SG, f'staff {p}')

res = {}
for base, jar, sj, lab in [(N, JN, SN, 'node'), (G, JG, SG, 'go')]:
    r = res[lab] = []
    cy = q(lab, "SELECT id FROM users WHERE name = 'Cy Cook'"); di = q(lab, "SELECT id FROM users WHERE name = 'Di Driver'")
    # schedule: Cy has tomorrow, Di has the day after
    r.append(call(base, 'POST', '/api/staff/schedule', {'userId': cy, 'date': tomorrow, 'start': '09:00', 'end': '17:00', 'note': 'Line'}, jar=jar)[0])
    r.append(call(base, 'POST', '/api/staff/schedule', {'userId': di, 'date': later, 'start': '16:00', 'end': '22:00'}, jar=jar)[0])
    sched = q(lab, f"SELECT id FROM schedule WHERE user_id = {cy}")
    # lock-screen requests
    T = lambda body, ip='10.27.0.1': S(call(base, 'POST', '/api/auth/timecard/request', body, ip=ip))
    r.append(T({}))
    r.append(T({'pin': '5793'}))
    r.append(T({'pin': '0000', 'kind': 'time_off'}))
    r.append(T({'pin': '5793', 'kind': 'nope'}))
    r.append(T({'pin': '5793', 'kind': 'time_off', 'start': later}))
    r.append(T({'pin': '5793', 'kind': 'time_off', 'start': later, 'end': tomorrow}))
    r.append(T({'pin': '5793', 'kind': 'time_off', 'start': '2020-01-01', 'end': '2020-01-02'}))
    r.append(T({'pin': '5793', 'kind': 'time_off', 'start': later, 'end': later, 'reason': ' Wedding '}))
    r.append(T({'pin': '5793', 'kind': 'availability', 'days': []}))
    r.append(T({'pin': '5793', 'kind': 'availability', 'days': [{'dow': i, 'available': i != 0, 'start': '' if i else '', 'end': ''} for i in range(7)]}))
    r.append(T({'pin': '5793', 'kind': 'swap_offer', 'scheduleId': 99999}))
    r.append(T({'pin': '5793', 'kind': 'swap_offer', 'scheduleId': sched, 'note': ' Doctor '}))
    r.append(T({'pin': '5793', 'kind': 'swap_offer', 'scheduleId': sched}))
    r.append(T({'pin': '5793', 'kind': 'swap_claim'}))
    swap = q(lab, 'SELECT id FROM shift_swaps ORDER BY id DESC LIMIT 1')
    r.append(T({'pin': '5793', 'kind': 'swap_claim', 'id': swap}))
    c, d = call(base, 'POST', '/api/auth/timecard', {'pin': '5794'}, ip='10.27.0.1'); r.append((c, strip(d.get('extra'))))
    r.append(T({'pin': '5794', 'kind': 'swap_claim', 'id': swap}))
    r.append(T({'pin': '5794', 'kind': 'swap_claim', 'id': swap}))
    c, d = call(base, 'POST', '/api/auth/timecard', {'pin': '5793'}, ip='10.27.0.1'); r.append((c, strip(d.get('extra'))))
    r.append(T({'pin': '5793', 'kind': 'swap_cancel', 'id': swap}))
    off = q(lab, 'SELECT id FROM time_off ORDER BY id DESC LIMIT 1')
    r.append(T({'pin': '5793', 'kind': 'cancel_time_off', 'id': off}))
    r.append(T({'pin': '5793', 'kind': 'lineup_read'}))
    r.append(S(call(base, 'GET', '/api/staff/team/requests', jar=jar)))
    # lineup
    r.append(call(base, 'PUT', '/api/staff/huddle/lineup', {'day': today, 'note': 'x'}, jar=sj))
    r.append(call(base, 'PUT', '/api/staff/huddle/lineup', {'day': 'today'}, jar=jar))
    r.append(call(base, 'PUT', '/api/staff/huddle/lineup', {'day': '2020-01-01', 'note': 'old'}, jar=jar))
    r.append(S(call(base, 'PUT', '/api/staff/huddle/lineup', {'day': today, 'note': ' Big Friday, 2 parties of 8. ', 'specials': 'Halibut $32', 'focus': 'Upsell dessert'}, jar=jar)))
    own(lab, "UPDATE menu_items SET stock = 0 WHERE id = (SELECT MIN(id) FROM menu_items)")
    own(lab, "UPDATE menu_items SET stock = 2, low_stock = 5 WHERE id = (SELECT MIN(id) + 1 FROM menu_items)")
    r.append(S(call(base, 'GET', '/api/staff/huddle/lineup', jar=sj)))
    c, d = call(base, 'POST', '/api/auth/timecard', {'pin': '5793', 'action': 'in'}, ip='10.27.0.1'); r.append((c, strip(d.get('extra', {}).get('lineup'))))
    r.append(call(base, 'POST', '/api/staff/huddle/lineup/read', jar=jar))
    r.append(S(call(base, 'GET', '/api/staff/huddle/lineup', jar=jar)))
    r.append(S(call(base, 'GET', f'/api/staff/huddle/lineup?day={tomorrow}', jar=jar)))
    # sections
    t1, t2, t3 = [q(lab, f'SELECT id FROM tables ORDER BY id LIMIT 1 OFFSET {i}') for i in range(3)]
    r.append(call(base, 'POST', '/api/staff/huddle/sections', {'name': 'A'}, jar=sj))
    r.append(call(base, 'POST', '/api/staff/huddle/sections', {'name': '', 'color': 'red'}, jar=jar))
    c, d = call(base, 'POST', '/api/staff/huddle/sections', {'name': ' Patio ', 'color': '#3fc1a5', 'tableIds': [t1, t2, 99999]}, jar=jar); r.append(S((c, d)))
    sa = d.get('id')
    c, d = call(base, 'POST', '/api/staff/huddle/sections', {'name': 'Bar', 'tableIds': [t2, t3]}, jar=jar); r.append(S((c, d)))
    sb = d.get('id')
    r.append(S(call(base, 'GET', '/api/staff/huddle/sections', jar=sj)))
    r.append(call(base, 'POST', f'/api/staff/huddle/sections/{sa}/assign', {'userId': 99999}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/huddle/sections/{sa}/assign', {}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/huddle/sections/99999/assign', {'userId': None}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/huddle/sections/{sa}/assign', {'userId': cy}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/huddle/sections/{sb}/assign', {'userId': di}, jar=sj))
    r.append(S(call(base, 'GET', '/api/staff/huddle/sections', jar=jar)))
    r.append(call(base, 'PUT', f'/api/staff/huddle/sections/{sb}', {'name': 'Bar rail', 'tableIds': [t3, t2]}, jar=jar))
    r.append(call(base, 'PUT', '/api/staff/huddle/sections/99999', {'name': 'x'}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/huddle/sections/{sb}/assign', {'userId': None}, jar=jar))
    r.append(S(call(base, 'GET', '/api/staff/huddle/sections', jar=jar)))
    r.append(call(base, 'POST', '/api/staff/huddle/sections/clear', jar=jar))
    r.append(call(base, 'DELETE', f'/api/staff/huddle/sections/{sa}', jar=jar))
    r.append(call(base, 'DELETE', f'/api/staff/huddle/sections/{sa}', jar=jar))
    r.append(S(call(base, 'GET', '/api/staff/huddle/sections', jar=jar)))
    # supplier prices
    for nm in ['Fresh Farms', 'Metro Foods']: call(base, 'POST', '/api/staff/suppliers', {'name': nm}, jar=jar)
    s1 = q(lab, "SELECT id FROM suppliers WHERE name = 'Fresh Farms'"); s2 = q(lab, "SELECT id FROM suppliers WHERE name = 'Metro Foods'")
    call(base, 'POST', '/api/staff/ingredients', {'name': 'Tomatoes', 'unit': 'lb', 'costCents': 250, 'supplierId': s1}, jar=jar)
    call(base, 'POST', '/api/staff/ingredients', {'name': 'Basil', 'unit': 'bunch', 'costCents': 199.5}, jar=jar)
    tom = q(lab, "SELECT id FROM ingredients WHERE name = 'Tomatoes'"); bas = q(lab, "SELECT id FROM ingredients WHERE name = 'Basil'")
    c, d = call(base, 'POST', '/api/staff/purchase-orders', {'supplierId': s1, 'lines': [{'ingredientId': tom, 'qty': 10, 'costCents': 240}]}, jar=jar); r.append(c)
    po = q(lab, 'SELECT MAX(id) FROM purchase_orders'); line = q(lab, f'SELECT id FROM po_lines WHERE po_id = {po}')
    r.append(call(base, 'POST', f'/api/staff/purchase-orders/{po}/receive', {'lines': [{'lineId': line, 'qty': 10, 'costCents': 245}]}, jar=jar)[0])
    r.append(call(base, 'POST', '/api/staff/huddle/quotes', {'ingredientId': tom, 'supplierId': s2, 'costCents': 0}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/huddle/quotes', {'ingredientId': 99999, 'supplierId': s2, 'costCents': 10}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/huddle/quotes', {'ingredientId': tom, 'supplierId': s2, 'costCents': 10}, jar=sj))
    r.append(S(call(base, 'POST', '/api/staff/huddle/quotes', {'ingredientId': tom, 'supplierId': s2, 'costCents': 212.5, 'note': ' Weekly price '}, jar=jar)))
    r.append(S(call(base, 'POST', '/api/staff/huddle/quotes', {'ingredientId': bas, 'supplierId': s1, 'costCents': 210}, jar=jar)))
    r.append(S(call(base, 'GET', '/api/staff/huddle/prices', jar=jar)))
    r.append(S(call(base, 'GET', f'/api/staff/huddle/prices/{tom}', jar=jar)))
    quote = q(lab, 'SELECT MAX(id) FROM supplier_quotes')
    r.append(call(base, 'DELETE', f'/api/staff/huddle/quotes/{quote}', jar=jar))
    r.append(call(base, 'DELETE', f'/api/staff/huddle/quotes/{quote}', jar=jar))
    # mileage
    r.append(S(call(base, 'GET', '/api/staff/huddle/mileage/estimate', jar=jar)))
    r.append(call(base, 'PUT', '/api/staff/settings', {'biz_lat': '40.7128', 'biz_lng': '-74.0060', 'mileage_rate_cents': 67}, jar=jar)[0])
    r.append(call(base, 'PUT', '/api/staff/settings', {'mileage_rate_cents': 900}, jar=jar)[0])
    oid = q(lab, 'SELECT MIN(id) FROM orders')
    if oid is None:
        call(base, 'POST', '/api/staff/orders', {'items': [{'itemId': q(lab, 'SELECT MAX(id) FROM menu_items'), 'qty': 1}]}, jar=jar)
    own(lab, f"UPDATE orders SET driver_id = (SELECT id FROM users WHERE name = 'Di Driver'), delivered_at = (SELECT MAX(clock_in) FROM shifts), drop_lat = 40.7306, drop_lng = -73.9352")
    r.append(S(call(base, 'GET', f'/api/staff/huddle/mileage/estimate?userId={di}', jar=jar)))
    r.append(S(call(base, 'GET', f'/api/staff/huddle/mileage/estimate?userId={di}', jar=sj)))
    r.append(call(base, 'POST', '/api/staff/huddle/mileage', {'day': today, 'miles': 0}, jar=sj))
    r.append(call(base, 'POST', '/api/staff/huddle/mileage', {'day': '2999-01-01', 'miles': 3}, jar=sj))
    r.append(call(base, 'POST', '/api/staff/huddle/mileage', {'userId': di, 'day': today, 'miles': 3}, jar=sj))
    r.append(S(call(base, 'POST', '/api/staff/huddle/mileage', {'day': today, 'miles': 12.34, 'orders': 3, 'note': ' Lunch run '}, jar=sj)))
    r.append(S(call(base, 'POST', '/api/staff/huddle/mileage', {'userId': di, 'day': today, 'miles': 7.25, 'source': 'auto', 'orders': 1}, jar=jar)))
    r.append(call(base, 'POST', '/api/staff/huddle/mileage', {'userId': 99999, 'day': today, 'miles': 1}, jar=jar))
    r.append(S(call(base, 'GET', '/api/staff/huddle/mileage', jar=sj)))
    r.append(S(call(base, 'GET', '/api/staff/huddle/mileage', jar=jar)))
    trip = q(lab, "SELECT MAX(id) FROM driver_trips")
    r.append(call(base, 'DELETE', f'/api/staff/huddle/mileage/{trip}', jar=sj))
    r.append(call(base, 'DELETE', f'/api/staff/huddle/mileage/{trip}', jar=jar))
    # recipe cards
    item = q(lab, 'SELECT MIN(id) FROM menu_items')
    call(base, 'PUT', f'/api/staff/recipes/{item}', {'lines': [{'ingredientId': tom, 'qty': 0.5}, {'ingredientId': bas, 'qty': 0.25}]}, jar=jar)
    r.append(S(call(base, 'GET', f'/api/staff/huddle/recipes/{item}', jar=sj)))
    r.append(call(base, 'PUT', f'/api/staff/huddle/recipes/{item}', {'steps': [{'text': 'x'}]}, jar=sj))
    r.append(call(base, 'PUT', f'/api/staff/huddle/recipes/{item}', {'steps': [{'text': ''}], 'yieldQty': 0}, jar=jar))
    r.append(call(base, 'PUT', '/api/staff/huddle/recipes/99999', {'steps': []}, jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/huddle/recipes/{item}/steps/0/photo', {'image': 'data:image/png;base64,iVBORw0KGgo='}, jar=jar))
    r.append(S(call(base, 'PUT', f'/api/staff/huddle/recipes/{item}', {'yieldQty': 4, 'yieldUnit': ' burgers ', 'prepMinutes': 25, 'notes': 'Rest the patties', 'steps': [{'text': ' Form patties '}, {'text': 'Sear 3 min a side'}, {'text': 'Toast buns'}]}, jar=jar)))
    r.append(call(base, 'PUT', f'/api/staff/huddle/recipes/{item}/steps/9/photo', {'image': 'data:image/png;base64,iVBORw0KGgo='}, jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/huddle/recipes/{item}/steps/x/photo', {'image': 'data:image/png;base64,iVBORw0KGgo='}, jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/huddle/recipes/{item}/steps/1/photo', {'image': 'not a picture'}, jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/huddle/recipes/{item}/steps/1/photo', {'image': 'data:image/png;base64,iVBORw0KGgo='}, jar=jar))
    r.append(raw(base, f'/api/staff/huddle/recipes/{item}/steps/1/photo', jar=sj))
    r.append(raw(base, f'/api/staff/huddle/recipes/{item}/steps/0/photo', jar=sj)[0])
    r.append(S(call(base, 'GET', f'/api/staff/huddle/recipes/{item}', jar=sj)))
    r.append(S(call(base, 'GET', '/api/staff/huddle/recipes', jar=sj)))
    r.append(S(call(base, 'PUT', f'/api/staff/huddle/recipes/{item}', {'steps': [{'text': 'Only one now'}]}, jar=jar)))
    r.append(call(base, 'DELETE', f'/api/staff/huddle/recipes/{item}/steps/1/photo', jar=jar))
    r.append(call(base, 'DELETE', f'/api/staff/huddle/recipes/{item}/steps/0/photo', jar=sj))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
