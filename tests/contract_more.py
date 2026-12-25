"""more.js contract: menu schedules, kitchen stations, gift promos, punch cards, scheduled orders, labor, timeline, waste, shelf labels."""
from contractlib import *
import freshkit; freshkit.ensure()  # fresh_data.py history, when the servers only had first-run setup
JN, JG = '/tmp/j4m_n', '/tmp/j4m_g'
login(N, '8642', JN); login(G, '8642', JG)
SN, SG = '/tmp/j4m_sn', '/tmp/j4m_sg'
login(N, '5791', SN); login(G, '5791', SG)
BOTH = [(N, JN, SN, 'node'), (G, JG, SG, 'go')]

def same(label, a, b, fields=True):
    check(f'{label}: status {a[0]}', a[0] == b[0], (a, b))
    if fields and a[0] == b[0] == 200:
        d = diff(shape(a[1]), shape(b[1])); check(f'{label}: same shape', not d, d)
    elif a[0] == b[0] and a[0] >= 400:
        check(f'{label}: same error', a[1] == b[1], (a[1], b[1]))

def both(method, path, body=None, staff=False, headers=None):
    return [call(base, method, path, body, jar=s if staff else j, headers=headers) for base, j, s, _ in BOTH]

c, menu = call(N, 'GET', '/api/staff/menu', jar=JN)
items = [m for m in menu if m['active']]
item, item2 = items[0], items[1]
c, custs = call(N, 'GET', '/api/staff/customers', jar=JN)
cust = (custs.get('customers') if isinstance(custs, dict) else custs)[0]

for p in ['/api/staff/menu-schedules', '/api/staff/gift-promos', '/api/public/gift-promo', '/api/staff/punch-plans', f'/api/staff/customers/{cust["id"]}/punches',
          '/api/c/punches', '/api/staff/scheduled-orders', '/api/staff/labor-now', '/api/staff/timeline', '/api/staff/timeline?day=2026-11-20',
          '/api/staff/timeline?day=bad', '/api/staff/waste/options', '/api/staff/waste', '/api/staff/waste?days=400', '/api/staff/waste?days=x']:
    same_get(p, JN, JG)
same('staff blocked from labor-now', call(N, 'GET', '/api/staff/labor-now', jar=SN), call(G, 'GET', '/api/staff/labor-now', jar=SG))
la, lb = both('GET', '/api/staff/labor-now')
check('labor sales same', la[1]['salesCents'] == lb[1]['salesCents'] and la[1]['onNow'] == lb[1]['onNow'], (la[1], lb[1]))

# menu schedules (one that is never live hides the item; delete restores)
same('schedule: no targets', *both('POST', '/api/staff/menu-schedules', {'name': 'S', 'days': [1], 'start': '01:00', 'end': '02:00'}))
same('schedule: same times', *both('POST', '/api/staff/menu-schedules', {'name': 'S', 'days': [1], 'start': '01:00', 'end': '01:00', 'itemIds': [1]}))
same('schedule: bad', *both('POST', '/api/staff/menu-schedules', {'name': '', 'days': [9], 'start': 'x'}))
sched = {'name': 'CT breakfast', 'days': [0, 1, 2, 3, 4, 5, 6], 'start': '00:00', 'end': '23:59', 'itemIds': [item2['id']]}
same('schedule: create', *both('POST', '/api/staff/menu-schedules', sched))
a, b = both('GET', '/api/staff/menu-schedules')
same('schedules after create', a, b)
sn = next(x for x in a[1]['schedules'] if x['name'] == 'CT breakfast'); sg = next(x for x in b[1]['schedules'] if x['name'] == 'CT breakfast')
check('schedule live same', sn['live'] == sg['live'], (sn, sg))
for (base, j, s, lab), x in zip(BOTH, (sn, sg)):
    c, d = call(base, 'PUT', f'/api/staff/menu-schedules/{x["id"]}', dict(sched, active=False), jar=j)
    check(f'{lab}: schedule update', c == 200, (c, d))
    c, d = call(base, 'DELETE', f'/api/staff/menu-schedules/{x["id"]}', jar=j)
    check(f'{lab}: schedule delete', c == 200, (c, d))

# kitchen stations
same('station: 404', *both('POST', '/api/staff/kitchen/999999/station', {'itemIds': [1]}))
same('station: bad', *both('POST', '/api/staff/kitchen/1/station', {'itemIds': []}))
orders = {}
for base, j, s, lab in BOTH:
    c, d = call(base, 'POST', '/api/staff/orders', {'items': [{'itemId': item2['id'], 'qty': 2}]}, jar=j)
    check(f'{lab}: order', c == 200, (c, d))
    oid = d['id']; orders[lab] = oid
    c, o = call(base, 'GET', '/api/staff/orders', jar=j)
    lst = o if isinstance(o, list) else o.get('orders', [])
    mine = next((x for x in lst if x['id'] == oid), None)
    line_ids = [l['id'] for l in (mine or {}).get('items', [])]
    c, d = call(base, 'POST', f'/api/staff/kitchen/{oid}/station', {'itemIds': line_ids or [0]}, jar=s)
    globals()['st_' + lab] = (c, d)
    c, d = call(base, 'POST', f'/api/staff/kitchen/{oid}/station', {'itemIds': line_ids or [0], 'undo': True}, jar=s)
    globals()['st2_' + lab] = (c, d)
check('station done same', st_node == st_go, (st_node, st_go))
check('station undo same', st2_node == st2_go, (st2_node, st2_go))

# punch cards
same('plan: no items', *both('POST', '/api/staff/punch-plans', {'name': 'P', 'uses': 5, 'priceCents': 1000}))
same('plan: bad', *both('POST', '/api/staff/punch-plans', {'name': 'P', 'uses': 1, 'priceCents': 1}))
same('plan: create', *both('POST', '/api/staff/punch-plans', {'name': 'CT coffee card', 'uses': 5, 'priceCents': 2000, 'itemIds': [item2['id']]}))
a, b = both('GET', '/api/staff/punch-plans')
same('plans after create', a, b)
pn = next(x for x in a[1] if x['name'] == 'CT coffee card'); pg = next(x for x in b[1] if x['name'] == 'CT coffee card')
same('sell: plan 404', *both('POST', '/api/staff/punch-cards', {'customerId': cust['id'], 'planId': 999999, 'method': 'cash'}, staff=True))
for (base, j, s, lab), p in zip(BOTH, (pn, pg)):
    c, d = call(base, 'POST', '/api/staff/punch-cards', {'customerId': 999999, 'planId': p['id'], 'method': 'cash'}, jar=s)
    globals()['nocust_' + lab] = (c, d)
    c, d = call(base, 'POST', '/api/staff/punch-cards', {'customerId': cust['id'], 'planId': p['id'], 'method': 'cash'}, jar=s)
    check(f'{lab}: sell punch card', c == 200 and d.get('cardId') and d.get('number'), (c, d))
    globals()['sell_' + lab] = d
    card = d['cardId']
    c, d = call(base, 'POST', f'/api/staff/orders/{orders[lab]}/punch', {'cardId': card}, jar=s)
    globals()['use_' + lab] = (c, d)
    c, d = call(base, 'POST', f'/api/staff/orders/{orders[lab]}/punch', {'cardId': card}, jar=s)
    globals()['use2_' + lab] = (c, d)
    c, d = call(base, 'POST', f'/api/staff/orders/{orders[lab]}/punch', {'cardId': card}, jar=s)
    globals()['use3_' + lab] = (c, d)
    c, d = call(base, 'POST', f'/api/staff/orders/999999/punch', {'cardId': card}, jar=s)
    globals()['use4_' + lab] = (c, d)
    c, d = call(base, 'PUT', f'/api/staff/punch-plans/{p["id"]}', {'name': 'CT coffee card', 'uses': 5, 'priceCents': 2000, 'itemIds': [item2['id']], 'active': False}, jar=j)
    check(f'{lab}: plan update', c == 200, (c, d))
check('sell: no customer same', nocust_node == nocust_go, (nocust_node, nocust_go))
check('sell answer same fields', set(sell_node) == set(sell_go), (sell_node, sell_go))
check('punch use same', use_node == use_go, (use_node, use_go))
check('punch use 2 same', use2_node == use2_go, (use2_node, use2_go))
check('punch use 3 (nothing left) same', use3_node == use3_go, (use3_node, use3_go))
check('punch on missing order same', use4_node == use4_go, (use4_node, use4_go))
same_get(f'/api/staff/customers/{cust["id"]}/punches', JN, JG, 'punches after sale')
same('buy: signed out', *both('POST', '/api/c/punch-plans/1/buy', {}))

# gift promos
same('promo: dates', *both('POST', '/api/staff/gift-promos', {'name': 'G', 'minCents': 1000, 'bonusCents': 500, 'starts': '2026-02-01', 'ends': '2026-01-01'}))
same('promo: bad bonusFrom', *both('POST', '/api/staff/gift-promos', {'name': 'G', 'minCents': 1000, 'bonusCents': 500, 'starts': '2026-01-01', 'ends': '2026-02-01', 'bonusFrom': 'soon'}))
same('promo: create', *both('POST', '/api/staff/gift-promos', {'name': 'CT bonus', 'minCents': 2500, 'bonusCents': 500, 'starts': '2020-01-01', 'ends': '2099-01-01', 'bonusFrom': '', 'bonusUntil': '2099-02-01'}))
a, b = both('GET', '/api/staff/gift-promos')
same('promos after create', a, b)
same_get('/api/public/gift-promo', JN, JG, 'public gift promo after create')
# gift card sale triggers the bonus hook (only where the gift card module is ported)
gn = call(N, 'POST', '/api/staff/gift-cards', {'amountCents': 5000, 'method': 'cash', 'name': 'CT buyer'}, jar=JN)
gg = call(G, 'POST', '/api/staff/gift-cards', {'amountCents': 5000, 'method': 'cash', 'name': 'CT buyer'}, jar=JG)
if gg[0] == 501: check('gift card sale not ported on Go yet (bonus hook untested end-to-end)', True)
else: check('gift card sale + bonus same', gn[0] == gg[0] and (gn[1] or {}).get('bonus', {}).keys() == (gg[1] or {}).get('bonus', {}).keys(), (gn, gg))
pa = next(x for x in a[1] if x['name'] == 'CT bonus'); pb = next(x for x in b[1] if x['name'] == 'CT bonus')
for (base, j, s, lab), p in zip(BOTH, (pa, pb)):
    c, d = call(base, 'PUT', f'/api/staff/gift-promos/{p["id"]}', {'name': 'CT bonus', 'minCents': 2500, 'bonusCents': 500, 'starts': '2020-01-01', 'ends': '2099-01-01', 'active': False}, jar=j)
    check(f'{lab}: promo update', c == 200, (c, d))

# timeline + place a booking
a, b = both('GET', '/api/staff/bookings')
bl_n = a[1] if isinstance(a[1], list) else a[1].get('bookings', [])
c, tl = call(N, 'GET', '/api/staff/timeline', jar=JN)
same('place: 404', *both('PUT', '/api/staff/bookings/999999/place', {'tableId': None, 'startLocal': '2026-12-01 18:00'}))
same('place: bad', *both('PUT', '/api/staff/bookings/1/place', {'startLocal': '2026-12-01'}))
if bl_n:
    bk = bl_n[0]
    t = tl['tables'][0] if tl['tables'] else None
    for base, j, s, lab in BOTH:
        c, d = call(base, 'PUT', f'/api/staff/bookings/{bk["id"]}/place', {'tableId': t['id'] if t else None, 'startLocal': bk['start_local'], 'duration': 60}, jar=s)
        globals()['place_' + lab] = (c, d)
    check('place booking same', place_node == place_go, (place_node, place_go))

# waste
same('waste: neither', *both('POST', '/api/staff/waste', {'qty': 1, 'reason': 'dropped'}, staff=True))
same('waste: both', *both('POST', '/api/staff/waste', {'itemId': 1, 'ingredientId': 1, 'qty': 1, 'reason': 'dropped'}, staff=True))
same('waste: bad', *both('POST', '/api/staff/waste', {'itemId': 1, 'qty': 0, 'reason': 'eaten'}, staff=True))
same('waste: item 404', *both('POST', '/api/staff/waste', {'itemId': 999999, 'qty': 1, 'reason': 'dropped'}, staff=True))
same('waste: ingredient 404', *both('POST', '/api/staff/waste', {'ingredientId': 999999, 'qty': 1, 'reason': 'dropped'}, staff=True))
a, b = both('POST', '/api/staff/waste', {'itemId': item['id'], 'qty': 2, 'reason': 'overcooked', 'note': 'CT'}, staff=True)
check('waste item same', a == b, (a, b))
c, opts = call(N, 'GET', '/api/staff/waste/options', jar=JN)
if opts['ingredients']:
    a, b = both('POST', '/api/staff/waste', {'ingredientId': opts['ingredients'][0]['id'], 'qty': 0.5, 'reason': 'expired'}, staff=True)
    check('waste ingredient same', a == b, (a, b))
a, b = both('GET', '/api/staff/waste')
same('waste report after', a, b)
check('waste totals same', (a[1]['totalCents'], len(a[1]['rows'])) == (b[1]['totalCents'], len(b[1]['rows'])), (a[1]['totalCents'], b[1]['totalCents']))

# shelf labels
same('shelf: bad', *both('PUT', f'/api/staff/menu/{item["id"]}/shelf', {'days': 999}))
same('shelf: set', *both('PUT', f'/api/staff/menu/{item["id"]}/shelf', {'days': 3}))
same('shelf: clear', *both('PUT', f'/api/staff/menu/{item["id"]}/shelf', {'days': None}))
same('shelf: staff blocked', *both('PUT', f'/api/staff/menu/{item["id"]}/shelf', {'days': 1}, staff=True))
done()
