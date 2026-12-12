"""menulife.js vs menulife.go (round 37): seasonal menu dates, the first 30 days of a new dish, health inspection
results, dormant gift cards and attach rate by server."""
import re, datetime
from contractlib import *
from tablekit import *

JN, JG, SN, SG = '/tmp/j37m_n', '/tmp/j37m_g', '/tmp/j37m_sn', '/tmp/j37m_sg'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, pin in [('Ivy Menulife', '5821'), ('Oz Menulife', '5822')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': 'staff', 'pin': pin}, jar=jar)
login(N, '5821', SN); login(G, '5821', SG)

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'userId', 'itemId', 'inspection_id', 'created_by', 'fixed_by', 'tastingId')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
utc = lambda mins: (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(minutes=mins)).strftime('%Y-%m-%d %H:%M:%S')

GETS = ['/api/staff/menu-seasons', '/api/staff/dish-launches', '/api/staff/inspections', '/api/staff/gift-cards/dormant', '/api/staff/gift-cards/dormant?days=5',
        '/api/staff/attach-rate', '/api/staff/attach-rate?from=2020-01-01&to=2099-01-01']
for p in GETS: same_get(p, JN, JG)

res = {}
for base, jar, sj, lab in [(N, JN, SN, 'node'), (G, JG, SG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    today = C('GET', '/mod?days=1')[1]['days'][0]['day']
    D = lambda n: (datetime.date.fromisoformat(today) + datetime.timedelta(days=n)).isoformat()
    md = lambda n: D(n)[5:]
    ivy, oz = q(lab, "SELECT id FROM users WHERE name = 'Ivy Menulife'"), q(lab, "SELECT id FROM users WHERE name = 'Oz Menulife'")
    own(lab, "INSERT INTO menu_items (id, name, category, price_cents) VALUES (937401, 'ML Pumpkin soup', 'ML Starters', 800), (937402, 'ML Gazpacho', 'ML Starters', 900), (937403, 'ML Steak', 'ML Mains', 3000), "
             "(937404, 'ML Fish', 'ML Mains', 2600), (937405, 'ML Pie', 'ML Desserts', 900), (937406, 'ML Wine', 'ML Drinks', 1200), (937407, 'ML Burger', 'ML Mains', 1800)")

    # ---- seasonal menu
    r.append(S('PUT', '/menu-seasons/937401', {'start': md(-5), 'end': md(20)}, j=sj)[0])
    r.append(S('PUT', '/menu-seasons/937401', {'start': '13-01', 'end': '11-30'}))
    r.append(S('PUT', '/menu-seasons/937401', {'start': '02-30', 'end': '11-30'}))
    r.append(S('PUT', '/menu-seasons/937401', {'start': '10-01', 'end': '10-01'}))
    r.append(S('PUT', '/menu-seasons/99999999', {'start': '10-01', 'end': '11-01'})[0])
    r.append(S('PUT', '/menu-seasons/937401', {'start': md(-5), 'end': md(20)}))
    r.append(S('PUT', '/menu-seasons/937402', {'start': md(30), 'end': md(90)}))
    r.append(q(lab, 'SELECT active FROM menu_items WHERE id = 937401') in (1, True, 't'))
    r.append(q(lab, 'SELECT active FROM menu_items WHERE id = 937402') in (0, False, 'f'))
    r.append(S('GET', '/menu-seasons'))
    own(lab, 'UPDATE menu_items SET active = 1 WHERE id = 937402')  # a manager turns it on by hand: the season leaves it alone until the next change
    r.append([x['active'] for x in C('GET', '/menu-seasons')[1] if x['name'] == 'ML Gazpacho'])
    r.append(S('DELETE', '/menu-seasons/937402'))
    r.append(S('DELETE', '/menu-seasons/937402')[0])

    # ---- new dish launches
    for oid, num, mins, by in [(937411, 9741, -60 * 24 * 3, ivy), (937412, 9742, -60 * 24 * 2, ivy), (937413, 9743, -60 * 24 * 2, oz), (937414, 9744, -60 * 24 * 1, oz), (937415, 9745, -60 * 24 * 40, oz)]:
        own(lab, f"INSERT INTO orders (id, number, status, created_by, subtotal_cents, tax_cents, total_cents, created_at, paid_at) VALUES ({oid}, {num}, 'paid', {by}, 5000, 0, 5000, '{utc(mins)}', '{utc(mins + 30)}')")
    for oid, it, qty, price, note in [(937411, 937407, 2, 1800, None), (937411, 937406, 2, 1200, None), (937411, 937405, 1, 900, None), (937412, 937407, 3, 1800, None), (937412, 937407, 1, 0, 'REMAKE: overcooked'),
                                      (937412, 937403, 1, 3000, None), (937413, 937404, 2, 2600, None), (937413, 937406, 1, 1200, None), (937414, 937403, 1, 3000, None), (937414, 937405, 2, 900, None),
                                      (937415, 937407, 9, 1800, None)]:
        own(lab, f"INSERT INTO order_items (order_id, item_id, name, qty, price_cents, note) VALUES ({oid}, {it}, 'x', {qty}, {price}, {'NULL' if note is None else repr(note)})")
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents) VALUES (937421, 'ML Patty', 'each', 450)")
    own(lab, "INSERT INTO item_recipes (item_id, ingredient_id, qty) VALUES (937407, 937421, 1)")
    own(lab, "INSERT INTO tastings (id, name, status, decision) VALUES (937431, 'ML Burger tasting', 'closed', 'launch')")
    r.append(S('POST', '/dish-launches', {'itemId': 937407, 'launchedOn': D(-3)}, j=sj)[0])
    r.append(S('POST', '/dish-launches', {'itemId': 937407, 'launchedOn': D(2)}))
    r.append(S('POST', '/dish-launches', {'itemId': 99999999, 'launchedOn': D(-3)}))
    r.append(S('POST', '/dish-launches', {'itemId': 937407, 'launchedOn': D(-3), 'tastingId': 99999999}))
    r.append(S('POST', '/dish-launches', {'itemId': 937407, 'launchedOn': D(-3), 'tastingId': 937431, 'targetCostPct': 28, 'note': 'Smash style'}))
    r.append(S('POST', '/dish-launches', {'itemId': 937407, 'launchedOn': D(-3)}))
    C('POST', '/dish-launches', {'itemId': 937404, 'launchedOn': D(-45)})
    C('POST', '/dish-launches', {'itemId': 937405, 'launchedOn': D(0)})
    r.append(S('GET', '/dish-launches'))
    lid = q(lab, 'SELECT id FROM dish_launches WHERE item_id = 937405')
    r.append(S('DELETE', f'/dish-launches/{lid}'))
    r.append(S('DELETE', f'/dish-launches/{lid}')[0])

    # ---- attach rate
    r.append(S('GET', '/attach-rate', j=sj)[0])
    g = C('GET', f'/attach-rate?from={D(-5)}&to={D(0)}')[1]
    r.append(([c for c in strip(g['categories']) if c['name'].startswith('ML ')], [ {**x, 'rates': {k: v for k, v in x['rates'].items() if k.startswith('ML ')}} for x in strip(g['servers']) if x['name'].endswith('Menulife')]))

    # ---- inspections
    insp = {'day': D(-20), 'agency': 'County Health', 'inspector': 'J. Park', 'score': 88, 'grade': 'B', 'result': 'conditional', 'reinspectDue': D(10),
            'violations': [{'code': '4-601', 'description': 'Cutting boards scored', 'fixBy': D(-10)}, {'code': '3-501', 'description': 'Walk-in at 44F', 'critical': True, 'fixBy': D(5)}]}
    r.append(S('POST', '/inspections', insp, j=sj)[0])
    r.append(S('POST', '/inspections', {**insp, 'agency': ''}))
    r.append(S('POST', '/inspections', {**insp, 'result': 'meh'}))
    r.append(S('POST', '/inspections', {**insp, 'day': D(3)}))
    r.append(S('POST', '/inspections', {**insp, 'reinspectDue': D(-25)}))
    r.append(S('POST', '/inspections', {**insp, 'violations': [{'description': ''}]}))
    i1 = C('POST', '/inspections', insp)[1]['id']
    i0 = C('POST', '/inspections', {'day': D(-200), 'agency': 'County Health', 'score': 92, 'grade': 'A', 'result': 'pass', 'violations': [{'code': '4-601', 'description': 'Boards worn'}]})[1]['id']
    r.append(S('POST', f'/inspections/{i1}/violations', {'description': 'Missing thermometer in reach-in', 'code': '4-204'}))
    r.append(S('POST', '/inspections/99999999/violations', {'description': 'x'})[0])
    r.append(S('GET', '/inspections'))
    vid = q(lab, f"SELECT id FROM health_violations WHERE inspection_id = {i1} AND code = '3-501'")
    r.append(S('POST', f'/inspection-violations/{vid}/fix', {'note': ''}))
    r.append(S('POST', f'/inspection-violations/{vid}/fix', {'note': 'Compressor repaired, logged at 38F'}))
    r.append(S('POST', f'/inspection-violations/{vid}/fix', {'note': 'again'}))
    r.append(S('GET', '/inspections'))
    r.append(S('DELETE', f'/inspections/{i0}'))
    r.append(S('DELETE', f'/inspections/{i0}')[0])
    r.append(S('GET', '/inspections', j=sj)[0])

    # ---- dormant gift cards
    for cid, code, init, bal, status, made in [(937501, 'GCML00001111', 5000, 5000, 'active', -60 * 24 * 800), (937502, 'GCML00002222', 10000, 2500, 'active', -60 * 24 * 500),
                                               (937503, 'GCML00003333', 2500, 2500, 'active', -60 * 24 * 10), (937504, 'GCML00004444', 4000, 0, 'active', -60 * 24 * 900),
                                               (937505, 'GCML00005555', 3000, 3000, 'disabled', -60 * 24 * 900)]:
        own(lab, f"INSERT INTO gift_cards (id, code, initial_cents, balance_cents, status, name, created_at) VALUES ({cid}, '{code}', {init}, {bal}, '{status}', 'Holder {cid}', '{utc(made)}')")
    own(lab, f"INSERT INTO gift_txns (card_id, delta_cents, at) VALUES (937502, -7500, '{utc(-60 * 24 * 400)}')")
    g = C('GET', '/gift-cards/dormant')[1]
    keep = lambda xs: [strip(x) for x in xs if (x.get('name') or '').startswith('Holder 9375')]
    r.append((g['days'], strip(g['buckets']), keep(g['dormant'])))
    g = C('GET', '/gift-cards/dormant?days=30')[1]
    r.append((g['days'], keep(g['dormant'])))
    r.append(S('GET', '/gift-cards/dormant', j=sj)[0])

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
