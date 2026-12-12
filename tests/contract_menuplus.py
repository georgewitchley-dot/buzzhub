"""menuplus.js vs menuplus.go (round 36): spend per guest, delivery app prices and margins, prix fixe / tasting
menus rung in by course, and theme nights with their sales lift."""
import re, datetime
from contractlib import *
from tablekit import *

JN, JG, SN, SG = '/tmp/j36m_n', '/tmp/j36m_g', '/tmp/j36m_sn', '/tmp/j36m_sg'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Rae Menuplus', 'role': 'staff', 'pin': '5796'}, jar=jar)
login(N, '5796', SN); login(G, '5796', SG)

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return [list(x.values()) for x in r] if r else []
    v = pg(sql); return [[None if c == '' else (int(c) if re.fullmatch(r'-?\d+', c) else c) for c in ln.split('|')] for ln in (v or '').splitlines()]

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'userId', 'itemId')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v

GETS = ['/api/staff/spend-per-guest', '/api/staff/spend-per-guest?from=2020-01-01&to=2099-01-01', '/api/staff/spend-per-guest?from=x', '/api/staff/prix-fixe', '/api/staff/theme-nights',
        '/api/staff/theme-nights/99999/lift', '/api/staff/delivery-apps/99999/prices']
for p in GETS: same_get(p, JN, JG)

res = {}
for base, jar, sj, lab in [(N, JN, SN, 'node'), (G, JG, SG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    today = C('GET', '/mod?days=1')[1]['days'][0]['day']
    D = lambda n: (datetime.date.fromisoformat(today) + datetime.timedelta(days=n)).isoformat()
    rae = q(lab, "SELECT id FROM users WHERE name = 'Rae Menuplus'")[0][0]
    owner = q(lab, "SELECT id FROM users WHERE role = 'owner' ORDER BY id LIMIT 1")[0][0]

    # ---- spend per guest (times in UTC; the test business is on New York time)
    own(lab, "INSERT INTO tables (id, label, seats) VALUES (936301, 'T36A', 4), (936302, 'T36B', 6)")
    for gid, tid, size, seat, close in [(936311, 936301, 2, f'{D(-3)} 17:00:00', f'{D(-3)} 18:30:00'), (936312, 936302, 5, f'{D(-3)} 23:00:00', f'{D(-2)} 01:00:00'),
                                        (936313, 936301, 4, f'{D(-10)} 16:30:00', f'{D(-10)} 18:00:00')]:
        own(lab, f"INSERT INTO guests (id, kind, name, party_size, status, token, table_id, seated_at, closed_at, created_at) VALUES ({gid}, 'table', 'Party {gid}', {size}, 'done', 'tok{gid}', {tid}, '{seat}', '{close}', '{seat}')")
    for oid, num, tid, gid, by, sub, disc, at, status in [
            (936321, 9631, 936301, 'NULL', rae, 6400, 0, f'{D(-3)} 17:10:00', 'paid'), (936322, 9632, 936301, 'NULL', rae, 1800, 300, f'{D(-3)} 17:50:00', 'paid'),
            (936323, 9633, 936302, 'NULL', owner, 21000, 0, f'{D(-3)} 23:20:00', 'paid'), (936324, 9634, 'NULL', 936313, owner, 9000, 0, f'{D(-10)} 16:40:00', 'paid'),
            (936325, 9635, 'NULL', 'NULL', rae, 1200, 0, f'{D(-3)} 15:00:00', 'paid'), (936326, 9636, 936301, 'NULL', rae, 5000, 0, f'{D(-3)} 17:30:00', 'void'),
            (936327, 9637, 936301, 'NULL', rae, 2500, 0, f'{D(-3)} 19:30:00', 'paid')]:
        own(lab, f"INSERT INTO orders (id, number, status, table_id, guest_id, created_by, subtotal_cents, discount_cents, tax_cents, total_cents, created_at, paid_at) VALUES ({oid}, {num}, '{status}', {tid}, {gid}, {by}, {sub}, {disc}, 0, {sub - disc}, '{at}', '{at}')")
    r.append(S('GET', '/spend-per-guest', j=sj)[0])
    r.append(S('GET', f'/spend-per-guest?from={D(-14)}&to={D(0)}'))
    r.append(S('GET', f'/spend-per-guest?from={D(-5)}&to={D(-1)}'))

    # ---- delivery app prices
    own(lab, "INSERT INTO menu_items (id, name, category, price_cents) VALUES (936401, 'PF Soup', 'Starters', 900), (936402, 'PF Salad', 'Starters', 1100), (936403, 'PF Steak', 'Mains', 3400), (936404, 'PF Fish', 'Mains', 2800), (936405, 'PF Tart', 'Desserts', 1000)")
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents) VALUES (936411, 'PF Beef', 'lb', 900)")
    own(lab, "INSERT INTO item_recipes (item_id, ingredient_id, qty) VALUES (936403, 936411, 1.25)")
    ap = C('POST', '/delivery-apps', {'name': 'DashEats 36', 'commissionPct': 30})[1]['id']
    pick = lambda p: [i for i in p['items'] if i['name'].startswith('PF ')] if isinstance(p, dict) and 'items' in p else p
    r.append(S('GET', f'/delivery-apps/{ap}/prices', j=sj)[0])
    g = S('GET', f'/delivery-apps/{ap}/prices'); r.append((g[0], pick(g[1])))
    r.append(S('PUT', f'/delivery-apps/{ap}/markup', {'markupPct': 150}))
    r.append(S('PUT', f'/delivery-apps/{ap}/markup', {'markupPct': 20, 'roundTo': 7}))
    r.append(S('PUT', f'/delivery-apps/{ap}/markup', {'markupPct': 20, 'roundTo': 25}))
    r.append(S('PUT', f'/delivery-apps/{ap}/prices/936403', {'priceCents': 4500}))
    r.append(S('PUT', f'/delivery-apps/{ap}/prices/99999999', {'priceCents': 4500})[0])
    r.append(S('PUT', '/delivery-apps/99999999/prices/936403', {'priceCents': 4500})[0])
    g = S('GET', f'/delivery-apps/{ap}/prices'); r.append((g[0], pick(g[1]), g[1]['markupPct'], g[1]['roundTo'], g[1]['app']))
    st, ct, body = raw(base, f'/api/staff/delivery-apps/{ap}/prices?format=csv', jar)
    r.append((st, ct, [ln for ln in body.decode().splitlines() if 'PF ' in ln or ln.startswith('Item')]))
    r.append(S('PUT', f'/delivery-apps/{ap}/prices/936403', {'priceCents': None}))
    g = S('GET', f'/delivery-apps/{ap}/prices'); r.append(pick(g[1]))

    # ---- prix fixe
    menu = {'name': 'Winter tasting', 'description': 'Three courses', 'priceCents': 6500,
            'courses': [{'name': 'Starter', 'fire': 1, 'itemIds': [936401, 936402]}, {'name': 'Main', 'fire': 2, 'itemIds': [936403, 936404]}, {'name': 'Dessert', 'fire': 3, 'itemIds': [936405]}]}
    r.append(S('POST', '/prix-fixe', menu, j=sj)[0])
    r.append(S('POST', '/prix-fixe', {**menu, 'courses': menu['courses'][:1]}))
    r.append(S('POST', '/prix-fixe', {**menu, 'courses': [{'name': 'A', 'fire': 1, 'itemIds': [99999999]}, {'name': 'B', 'fire': 2, 'itemIds': [936403]}]}))
    r.append(S('POST', '/prix-fixe', {**menu, 'name': ''}))
    pf = C('POST', '/prix-fixe', menu)[1]['id']
    pf2 = C('POST', '/prix-fixe', {**menu, 'name': 'Old menu', 'active': False})[1]['id']
    r.append(S('GET', '/prix-fixe', j=sj))
    r.append(S('GET', '/prix-fixe'))
    r.append(S('POST', f'/prix-fixe/{pf}/order', {'guests': []}, j=sj))
    r.append(S('POST', f'/prix-fixe/{pf}/order', {'guests': [{'picks': [936401, 936403]}]}, j=sj))
    r.append(S('POST', f'/prix-fixe/{pf}/order', {'guests': [{'picks': [936403, 936403, 936405]}]}, j=sj))
    r.append(S('POST', f'/prix-fixe/{pf}/order', {'tableId': 99999999, 'guests': [{'picks': [936401, 936403, 936405]}]}, j=sj))
    r.append(S('POST', f'/prix-fixe/{pf2}/order', {'guests': [{'picks': [936401, 936403, 936405]}]}, j=sj)[0])
    o = C('POST', f'/prix-fixe/{pf}/order', {'tableId': 936302, 'customerName': 'Tasting party', 'guests': [{'picks': [936401, 936403, 936405], 'note': 'No nuts'}, {'picks': [936402, 936404, 936405]}]}, j=sj)
    r.append((o[0], {k: v for k, v in o[1].items() if k not in ('id', 'number')}))
    oid = o[1]['id']
    r.append(q(lab, f"SELECT name, qty, price_cents, course, seat, note, CASE WHEN fired_at IS NULL THEN 0 ELSE 1 END FROM order_items WHERE order_id = {oid} ORDER BY seat, course, id"))
    r.append(q(lab, f"SELECT status, table_id, customer_name, subtotal_cents FROM orders WHERE id = {oid}"))
    r.append(S('POST', f'/orders/{oid}/fire-course', {'course': 2}, j=sj))
    r.append(q(lab, f"SELECT course, CASE WHEN fired_at IS NULL THEN 0 ELSE 1 END FROM order_items WHERE order_id = {oid} ORDER BY seat, course, id"))
    r.append(S('PUT', f'/prix-fixe/{pf}', {**menu, 'priceCents': 7000}))
    r.append(S('PUT', '/prix-fixe/99999999', menu)[0])
    r.append(S('GET', '/prix-fixe'))
    r.append(S('DELETE', f'/prix-fixe/{pf}', j=sj)[0])
    r.append(S('DELETE', f'/prix-fixe/{pf}'))
    r.append(S('GET', '/prix-fixe', j=sj))

    # ---- theme nights
    dow = (datetime.date.fromisoformat(D(-14)).isoweekday()) % 7
    night = {'name': 'Taco night 36', 'dow': dow, 'start': '17:00', 'end': '21:00', 'startsOn': D(-14), 'note': '$3 tacos'}
    r.append(S('POST', '/theme-nights', night, j=sj)[0])
    r.append(S('POST', '/theme-nights', {**night, 'end': '16:00'}))
    r.append(S('POST', '/theme-nights', {**night, 'start': '25:00'}))
    r.append(S('POST', '/theme-nights', {**night, 'endsOn': D(-20)}))
    r.append(S('POST', '/theme-nights', {**night, 'startsOn': D(-16), 'endsOn': D(-15)}))
    tn = C('POST', '/theme-nights', night)[1]['id']
    tn2 = C('POST', '/theme-nights', {**night, 'name': 'Trivia 36', 'dow': (dow + 2) % 7, 'start': '19:00', 'end': '22:00', 'startsOn': D(1), 'endsOn': D(20)})[1]['id']
    for k, (sub, hh) in enumerate([(30000, '23:00:00'), (42000, '23:30:00'), (9999, '15:00:00')]):
        own(lab, f"INSERT INTO orders (id, number, status, subtotal_cents, discount_cents, tax_cents, total_cents, created_at, paid_at) VALUES ({936501 + k}, {9651 + k}, 'paid', {sub}, 0, 0, {sub}, '{D(-7)} {hh}', '{D(-7)} {hh}')")
    for k, (d, sub) in enumerate([(D(-14), 26000), (D(-21), 20000), (D(-28), 18000), (D(-42), 22000)]):
        own(lab, f"INSERT INTO orders (id, number, status, subtotal_cents, discount_cents, tax_cents, total_cents, created_at, paid_at) VALUES ({936511 + k}, {9661 + k}, 'paid', {sub}, 0, 0, {sub}, '{d} 23:15:00', '{d} 23:15:00')")
    r.append(S('GET', '/theme-nights', j=sj))
    r.append(S('GET', f'/theme-nights/{tn}/lift', j=sj)[0])
    r.append(S('GET', f'/theme-nights/{tn}/lift'))
    r.append(S('GET', f'/theme-nights/{tn2}/lift'))
    r.append(S('DELETE', f'/theme-nights/{tn2}'))
    r.append(S('DELETE', '/theme-nights/99999999')[0])
    r.append(S('GET', '/theme-nights'))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
