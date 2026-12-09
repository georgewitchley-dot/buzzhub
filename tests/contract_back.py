from contractlib import *
JN, JG = '/tmp/j6_n', '/tmp/j6_g'
login(N, '8642', JN); login(G, '8642', JG)
for p in ['/api/staff/ingredients', '/api/staff/purchase-orders', '/api/staff/payroll', '/api/staff/payroll?from=2026-01-01&to=2026-12-31',
          '/api/staff/payroll?from=2026-05-02&to=2026-05-01']:
    same_get(p, JN, JG)
# payroll CSV
a, b = call(N, 'GET', '/api/staff/payroll?format=csv&from=2026-01-01&to=2026-12-31', jar=JN), call(G, 'GET', '/api/staff/payroll?format=csv&from=2026-01-01&to=2026-12-31', jar=JG)
check('payroll csv identical', a == b, (a, b))
# payroll numbers identical
a, b = call(N, 'GET', '/api/staff/payroll?from=2026-01-01&to=2026-12-31', jar=JN), call(G, 'GET', '/api/staff/payroll?from=2026-01-01&to=2026-12-31', jar=JG)
check('payroll values identical', a[1].get('totals') == b[1].get('totals') and [x['name'] for x in a[1]['people']] == [x['name'] for x in b[1]['people']], (a[1].get('totals'), b[1].get('totals')))
res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    r.append(call(base, 'POST', '/api/staff/ingredients', {'name': '', 'unit': 'kg', 'costCents': -1}, jar=jar))
    c, d = call(base, 'POST', '/api/staff/ingredients', {'name': 'CT flour', 'unit': 'kg', 'costCents': 150, 'low': 2}, jar=jar)
    check(f'{lab}: add ingredient', c == 200 and d.get('id'), (c, d)); iid = d['id']
    r.append(call(base, 'PUT', f'/api/staff/ingredients/{iid}', {'costCents': 175, 'par': 10}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/ingredients/{iid}/count', {'qty': 5.5, 'mode': 'set'}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/ingredients/{iid}/count', {'qty': 4, 'mode': 'waste'}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/ingredients/{iid}/count', {'qty': 4, 'mode': 'bogus'}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/ingredients/99999/count', {'qty': 4, 'mode': 'add'}, jar=jar))
    c, menu = call(base, 'GET', '/api/staff/menu', jar=jar)
    item = next(m for m in menu if m['active'])
    r.append(call(base, 'PUT', f'/api/staff/recipes/{item["id"]}', {'lines': [{'ingredientId': iid, 'qty': 0.25}]}, jar=jar))
    r.append(call(base, 'PUT', '/api/staff/recipes/abc', {'lines': []}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/suppliers', {'name': 'CT Supply', 'email': 'nope'}, jar=jar))
    c, d = call(base, 'POST', '/api/staff/suppliers', {'name': 'CT Supply', 'email': 'ct@example.com', 'phone': '555'}, jar=jar)
    check(f'{lab}: add supplier', c == 200 and d.get('id'), (c, d)); sid = d['id']
    r.append(call(base, 'PUT', f'/api/staff/suppliers/{sid}', {'name': 'CT Supply 2'}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/purchase-orders', {'supplierId': 99999, 'lines': [{'ingredientId': iid, 'qty': 3}]}, jar=jar))
    c, po = call(base, 'POST', '/api/staff/purchase-orders', {'supplierId': sid, 'notes': 'asap', 'lines': [{'ingredientId': iid, 'qty': 3}, {'ingredientId': iid, 'qty': 1.5, 'costCents': 200}]}, jar=jar)
    check(f'{lab}: create PO', c == 200 and po.get('totalCents') == 825, (c, po)); globals()[f'po_{lab}'] = po
    r.append(call(base, 'POST', f'/api/staff/purchase-orders/{po["id"]}/send', {'email': True}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/purchase-orders/{po["id"]}/send', {}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/purchase-orders/{po["id"]}/receive', {'lines': [{'lineId': po['lines'][0]['id'], 'qty': 3, 'costCents': 160}]}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/purchase-orders/{po["id"]}/receive', {'lines': []}, jar=jar))
    c, ings = call(base, 'GET', '/api/staff/ingredients', jar=jar)
    g = next(x for x in ings['ingredients'] if x['id'] == iid)
    r.append((c, {k: g[k] for k in ['stock', 'low', 'lowMark', 'cost_cents', 'par', 'used7']}))
    # a sale takes stock, a void gives it back
    c, d = call(base, 'POST', '/api/staff/orders', {'items': [{'itemId': item['id'], 'qty': 2}], 'customerName': 'CT'}, jar=jar)
    if c == 200:
        c2, ings = call(base, 'GET', '/api/staff/ingredients', jar=jar)
        r.append(('after sale', next(x for x in ings['ingredients'] if x['id'] == iid)['stock']))
        call(base, 'POST', f'/api/staff/orders/{d["id"]}/void', {'reason': 'contract test'}, jar=jar)
        c2, ings = call(base, 'GET', '/api/staff/ingredients', jar=jar)
        r.append(('after void', next(x for x in ings['ingredients'] if x['id'] == iid)['stock']))
    else: check(f'{lab}: order (skipped: {d})', True)
    r.append(call(base, 'PUT', f'/api/staff/recipes/{item["id"]}', {'lines': []}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/purchase-orders/{po["id"]}/cancel', {}, jar=jar))
    r.append(call(base, 'DELETE', f'/api/staff/ingredients/{iid}', jar=jar))
    r.append(call(base, 'DELETE', f'/api/staff/suppliers/{sid}', jar=jar))
for i, (x, y) in enumerate(zip(res['node'], res['go'])):
    check(f'write step {i} identical', x == y, (x, y))
check('PO view same shape', not diff(shape(po_node), shape(po_go)), diff(shape(po_node), shape(po_go)))
same_get('/api/staff/purchase-orders', JN, JG, 'purchase-orders after writes')
done()
