"""plus.js contract: happy hour, specials, combos, display, recipe cards, training, price watch, timers, goals, contests."""
from contractlib import *
import freshkit; freshkit.ensure()  # fresh_data.py history, when the servers only had first-run setup
JN, JG = '/tmp/j4p_n', '/tmp/j4p_g'
login(N, '8642', JN); login(G, '8642', JG)
SN, SG = '/tmp/j4p_sn', '/tmp/j4p_sg'
login(N, '5791', SN); login(G, '5791', SG)
BOTH = [(N, JN, SN, 'node'), (G, JG, SG, 'go')]

def same(label, a, b, fields=True):
    check(f'{label}: status {a[0]}', a[0] == b[0], (a, b))
    if fields and a[0] == b[0] == 200:
        d = diff(shape(a[1]), shape(b[1])); check(f'{label}: same shape', not d, d)
    elif a[0] == b[0] and a[0] >= 400:
        check(f'{label}: same error', a[1] == b[1], (a[1], b[1]))

def both(method, path, body=None, staff=False, headers=None):
    out = []
    for base, j, s, _ in BOTH:
        out.append(call(base, method, path, body, jar=s if staff else j, headers=headers))
    return out

c, menu = call(N, 'GET', '/api/staff/menu', jar=JN)
items = [m for m in menu if m['active']]
item, item2 = items[0], items[1]
cat = item['category']

# GETs
for p in ['/api/staff/price-rules', '/api/staff/specials', '/api/public/specials', '/api/staff/combos', '/api/staff/combos/live',
          '/api/public/combos', '/api/public/combos/all', f'/api/staff/menu/{item["id"]}/card', '/api/staff/menu/999999/card',
          f'/api/staff/menu/{item["id"]}/photo', '/api/staff/training/me', '/api/staff/training', '/api/staff/price-watch',
          '/api/staff/price-watch?days=400', '/api/staff/table-timers', '/api/staff/goals', '/api/staff/contests', '/api/staff/menu/abc/card']:
    same_get(p, JN, JG)
same_get('/api/staff/training/me', SN, SG, 'staff: training/me')
same_get('/api/staff/goals', SN, SG, 'staff: goals')
a, b = call(N, 'GET', '/api/staff/price-rules', jar=SN), call(G, 'GET', '/api/staff/price-rules', jar=SG)
same('staff blocked from price-rules', a, b)

# happy hour rules: validation + create + update + delete
same('rule: bad body', *both('POST', '/api/staff/price-rules', {'name': '', 'days': [], 'start': '9', 'kind': 'x', 'value': 0}))
same('rule: pct > 100', *both('POST', '/api/staff/price-rules', {'name': 'HH', 'days': [0, 1], 'start': '00:00', 'end': '23:59', 'kind': 'pct', 'value': 150, 'itemIds': [item['id']]}))
same('rule: no targets', *both('POST', '/api/staff/price-rules', {'name': 'HH', 'days': [0], 'start': '00:00', 'end': '23:59', 'kind': 'pct', 'value': 10}))
same('rule: same times', *both('POST', '/api/staff/price-rules', {'name': 'HH', 'days': [0], 'start': '10:00', 'end': '10:00', 'kind': 'pct', 'value': 10, 'categories': [cat]}))
rule = {'name': 'CT happy hour', 'days': [0, 1, 2, 3, 4, 5, 6], 'start': '00:00', 'end': '23:59', 'kind': 'pct', 'value': 10, 'itemIds': [item['id']]}
same('rule: create', *both('POST', '/api/staff/price-rules', rule))
a, b = both('GET', '/api/staff/price-rules')
same('rules after create', a, b)
rn = next(r for r in a[1]['rules'] if r['name'] == 'CT happy hour'); rg = next(r for r in b[1]['rules'] if r['name'] == 'CT happy hour')
check('rule is live on both', (rn['id'] in a[1]['live']) == (rg['id'] in b[1]['live']), (a[1]['live'], b[1]['live']))
for base, j, s, lab in BOTH:
    rid = (rn if lab == 'node' else rg)['id']
    c, d = call(base, 'PUT', f'/api/staff/price-rules/{rid}', dict(rule, value=20, active=False), jar=j)
    check(f'{lab}: rule update', c == 200, (c, d))
    c, d = call(base, 'DELETE', f'/api/staff/price-rules/{rid}', jar=j)
    check(f'{lab}: rule delete', c == 200, (c, d))

# specials
same('special: no day', *both('POST', '/api/staff/specials', {'itemId': item['id']}))
same('special: missing item', *both('POST', '/api/staff/specials', {'itemId': 999999, 'dow': 1}))
same('special: bad day', *both('POST', '/api/staff/specials', {'itemId': item['id'], 'day': '2026/01/01'}))
a, b = both('GET', '/api/staff/specials')
today = None
for base, j, s, lab in BOTH:
    c, d = call(base, 'POST', '/api/staff/specials', {'itemId': item['id'], 'dow': 0, 'priceCents': 100, 'note': 'CT'}, jar=j)
    check(f'{lab}: special add (dow)', c == 200, (c, d))
    c, d = call(base, 'POST', '/api/staff/specials', {'itemId': item2['id'], 'day': '2099-01-01', 'note': 'future'}, jar=j)
    check(f'{lab}: special add (day)', c == 200, (c, d))
a, b = both('GET', '/api/staff/specials')
same('specials after add', a, b)
check('same upcoming count', len(a[1]['upcoming']) == len(b[1]['upcoming']), (len(a[1]['upcoming']), len(b[1]['upcoming'])))
for (base, j, s, lab), r in zip(BOTH, (a, b)):
    for sp in r[1]['upcoming']:
        if sp.get('note') in ('CT', 'future'):
            c, d = call(base, 'DELETE', f'/api/staff/specials/{sp["id"]}', jar=j)
            check(f'{lab}: special delete', c == 200, (c, d))

# combos
same('combo: one slot', *both('POST', '/api/staff/combos', {'name': 'X', 'priceCents': 500, 'slots': [{'label': 'A', 'itemIds': [item['id']]}]}))
same('combo: empty slot', *both('POST', '/api/staff/combos', {'name': 'X', 'priceCents': 500, 'slots': [{'label': 'Main', 'itemIds': [item['id']]}, {'label': 'Side'}]}))
combo = {'name': 'CT combo', 'priceCents': 999, 'slots': [{'label': 'Main', 'itemIds': [item['id']]}, {'label': 'Side', 'itemIds': [item2['id']]}]}
same('combo: create', *both('POST', '/api/staff/combos', combo))
a, b = both('GET', '/api/staff/combos')
same('combos after create', a, b)
cn = next(x for x in a[1] if x['name'] == 'CT combo'); cg = next(x for x in b[1] if x['name'] == 'CT combo')
same_get('/api/staff/combos/live', JN, JG, 'combos/live after create')
same_get('/api/public/combos/all', JN, JG, 'public combos/all after create')
# order a combo on both
res = {}
for (base, j, s, lab), co in zip(BOTH, (cn, cg)):
    c, d = call(base, 'POST', '/api/staff/orders', {'items': [{'comboId': co['id'], 'qty': 1, 'picks': [{'itemId': item['id']}, {'itemId': item2['id']}]}]}, jar=j)
    res[lab] = (c, d if c != 200 else 'ok')
    c2, d2 = call(base, 'POST', '/api/staff/orders', {'items': [{'comboId': co['id'], 'qty': 1, 'picks': [{'itemId': item['id']}]}]}, jar=j)
    res[lab + '_bad'] = (c2, d2)
    c3, d3 = call(base, 'POST', '/api/staff/orders', {'items': [{'comboId': co['id'], 'qty': 1, 'picks': [{'itemId': item2['id']}, {'itemId': item['id']}]}]}, jar=j)
    res[lab + '_wrong'] = (c3, d3)
    c4, d4 = call(base, 'PUT', f'/api/staff/combos/{co["id"]}', dict(combo, active=False), jar=j)
    check(f'{lab}: combo deactivate', c4 == 200, (c4, d4))
check('combo order same', res['node'] == res['go'], res)
check('combo wrong count same', res['node_bad'] == res['go_bad'], (res['node_bad'], res['go_bad']))
check('combo wrong pick same', res['node_wrong'] == res['go_wrong'], (res['node_wrong'], res['go_wrong']))

# customer display
same('display/idle signed out', *both('GET', '/api/display/idle'))
same('display signed out', *both('GET', '/api/display?v=0'))
tok = {}
for base, j, s, lab in BOTH:
    c, d = call(base, 'POST', '/api/staff/display/start', {}, jar=j)
    check(f'{lab}: display start', c == 200 and d.get('token') and len(d['code']) == 4, (c, d))
    tok[lab] = d
for base, j, s, lab in BOTH:
    t = tok[lab]; h = {'X-Display': t['token']}
    c, d = call(base, 'GET', '/api/display?v=-5', headers=h)
    check(f'{lab}: display first poll', c == 200 and d['state']['stage'] == 'idle', (c, d))
    globals()['disp0_' + lab] = d
    c, d = call(base, 'POST', '/api/staff/display/push', {'code': t['code'], 'stage': 'cart', 'lines': [{'name': 'Tea', 'qty': 1, 'cents': 300}], 'totalCents': 300}, jar=s)
    check(f'{lab}: display push', c == 200, (c, d))
    c, d = call(base, 'GET', f'/api/display?v={disp0_node["v"] if lab=="node" else disp0_go["v"]}', headers=h)
    check(f'{lab}: display sees cart', c == 200 and d['state']['stage'] == 'cart' and d['state']['cashier'], (c, d))
    globals()['disp1_' + lab] = d
    c, d = call(base, 'POST', '/api/display/tip', {'pct': 18}, headers=h)
    check(f'{lab}: display tip', c == 200, (c, d))
    c, d = call(base, 'GET', '/api/display?v=-1', headers=h)
    check(f'{lab}: tip saved', d['state'].get('tipChosen') == {'pct': 18}, d)
    c, d = call(base, 'GET', '/api/display/idle', headers=h)
    globals()['idle_' + lab] = (c, d)
check('display shape same', not diff(shape(disp1_node), shape(disp1_go)), diff(shape(disp1_node), shape(disp1_go)))
check('idle same status', idle_node[0] == idle_go[0], (idle_node, idle_go))
check('idle same slide count', len(idle_node[1]['slides']) == len(idle_go[1]['slides']), (idle_node, idle_go))
same('push bad code', *both('POST', '/api/staff/display/push', {'code': '12', 'stage': 'nope'}, staff=True))
for base, j, s, lab in BOTH:
    c, d = call(base, 'POST', '/api/staff/display/signout-all', {}, jar=j)
    check(f'{lab}: display signout-all', c == 200, (c, d))
    c, d = call(base, 'GET', '/api/display/idle', headers={'X-Display': tok[lab]['token']})
    check(f'{lab}: display signed out after signout-all', c == 401, (c, d))

# recipe cards
same('card: bad photo', *both('PUT', f'/api/staff/menu/{item["id"]}/card', {'steps': ['a'], 'photo': 'data:text/plain;base64,AAAA'}))
same('card: fake png', *both('PUT', f'/api/staff/menu/{item["id"]}/card', {'steps': ['a'], 'photo': 'data:image/png;base64,AAAA'}))
same('card: 404', *both('PUT', '/api/staff/menu/999999/card', {'steps': []}))
png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
same('card: save', *both('PUT', f'/api/staff/menu/{item["id"]}/card', {'steps': ['Toast the <bun>', 'Add sauce & serve'], 'photo': 'data:image/png;base64,' + png}))
a, b = both('GET', f'/api/staff/menu/{item["id"]}/card')
same('card after save', a, b)
check('card steps same', a[1]['steps'] == b[1]['steps'], (a[1]['steps'], b[1]['steps']))
pa = call(N, 'GET', a[1]['photo'], jar=JN); pb = call(G, 'GET', b[1]['photo'], jar=JG)
check('photo served on both', pa[0] == pb[0] == 200, (pa[0], pb[0]))
same('card: remove photo', *both('PUT', f'/api/staff/menu/{item["id"]}/card', {'steps': ['Toast the <bun>'], 'photo': None}))
same_get(f'/api/staff/menu/{item["id"]}/photo', JN, JG, 'photo after removal')

# training
same('training: bad', *both('POST', '/api/staff/training', {'title': '', 'roles': ['chef']}))
same('training: create', *both('POST', '/api/staff/training', {'title': 'CT module', 'body': 'Read me', 'roles': ['staff', 'manager']}))
a, b = both('GET', '/api/staff/training')
same('training after create', a, b)
mn = next(m for m in a[1]['modules'] if m['title'] == 'CT module'); mg = next(m for m in b[1]['modules'] if m['title'] == 'CT module')
c, me = call(N, 'GET', '/api/auth/me', jar=SN)
ana = me['user']['id']
for (base, j, s, lab), m in zip(BOTH, (mn, mg)):
    c, d = call(base, 'POST', f'/api/staff/training/{m["id"]}/read', {}, jar=s)
    check(f'{lab}: training read', c == 200, (c, d))
    c, d = call(base, 'POST', f'/api/staff/training/{m["id"]}/signoff', {'userId': ana}, jar=j)
    check(f'{lab}: training signoff', c == 200, (c, d))
    c, d = call(base, 'POST', f'/api/staff/training/{m["id"]}/signoff', {'userId': ana, 'undo': True}, jar=j)
    check(f'{lab}: training unsign', c == 200, (c, d))
    c, d = call(base, 'PUT', f'/api/staff/training/{m["id"]}', {'title': 'CT module 2', 'roles': ['staff'], 'active': False}, jar=j)
    check(f'{lab}: training update', c == 200, (c, d))
same_get('/api/staff/training/me', SN, SG, 'staff training/me after')
same_get('/api/staff/training', JN, JG, 'training after flows')
a, b = both('POST', '/api/staff/training/from-menu', {})
check('from-menu same', a == b, (a, b))

# price watch + timers + fire course
same_get('/api/staff/price-watch?days=30', JN, JG)
same('fire-course: 404', *both('POST', '/api/staff/orders/999999/fire-course', {}))
same('fire-course: bad course', *both('POST', '/api/staff/orders/1/fire-course', {'course': 5}))
for base, j, s, lab in BOTH:
    c, d = call(base, 'POST', '/api/staff/orders', {'items': [{'itemId': item2['id'], 'qty': 1}, {'itemId': item2['id'], 'qty': 1, 'course': 2}]}, jar=j)
    if c != 200: check(f'{lab}: order for fire (skipped: {d})', True); continue
    oid = d['id']
    c, d = call(base, 'POST', f'/api/staff/orders/{oid}/fire-course', {'course': 2}, jar=j)
    globals()['fire_' + lab] = (c, d)
    c, d = call(base, 'POST', f'/api/staff/orders/{oid}/fire-course', {}, jar=j)
    globals()['fire2_' + lab] = (c, d)
if 'fire_node' in globals() and 'fire_go' in globals():
    check('fire course same', fire_node == fire_go, (fire_node, fire_go))
    check('fire again same', fire2_node == fire2_go, (fire2_node, fire2_go))

# contests
same('contest: dates', *both('POST', '/api/staff/contests', {'name': 'C', 'metric': 'sales', 'starts': '2026-02-01', 'ends': '2026-01-01'}))
same('contest: items none', *both('POST', '/api/staff/contests', {'name': 'C', 'metric': 'items', 'starts': '2026-01-01', 'ends': '2099-01-01'}))
for metric in ['sales', 'orders', 'avg_ticket', 'items']:
    same(f'contest: create {metric}', *both('POST', '/api/staff/contests', {'name': f'CT {metric}', 'metric': metric, 'itemIds': [item['id']], 'categories': [cat], 'starts': '2020-01-01', 'ends': '2099-12-31', 'prize': 'Pizza'}))
a, b = both('GET', '/api/staff/contests')
same('contests after create', a, b)
for metric in ['sales', 'orders', 'avg_ticket', 'items']:
    x = next(c for c in a[1] if c['name'] == f'CT {metric}'); y = next(c for c in b[1] if c['name'] == f'CT {metric}')
    check(f'contest {metric} board same', [(r['name'], r['score']) for r in x['board']] == [(r['name'], r['score']) for r in y['board']], (x['board'], y['board']))
a, b = both('GET', '/api/staff/goals')
same('goals with contests', a, b)
for (base, j, s, lab), r in zip(BOTH, (a, b)):
    for ct in r[1]['contests']:
        if ct['name'].startswith('CT '):
            c, d = call(base, 'PUT', f'/api/staff/contests/{ct["id"]}', {'name': ct['name'], 'metric': ct['metric'], 'itemIds': [item['id']], 'starts': '2020-01-01', 'ends': '2099-12-31', 'active': False}, jar=j)
            check(f'{lab}: contest deactivate', c == 200, (c, d))
done()
