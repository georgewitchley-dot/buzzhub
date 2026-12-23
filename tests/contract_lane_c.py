"""recipescale.js vs recipescale.go: catering shopping list into draft supplier orders (POST /recipes/scale/order).
One draft per supplier made like a Purchasing draft (same status, audit), amounts rounded up, what is on hand used first
(only ingredients that track stock), ingredients without a supplier listed apart."""
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jlc_n', '/tmp/jlc_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'staff', 'pin': '5937'}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    JAR[lab] = f'/tmp/jlc_{lab}_pat'; login(base, '5937', JAR[lab])

def own(lab, sql):
    if lab == 'node': return sqlite(sql)
    return pg(sql)
def count(lab, sql):
    v = own(lab, sql)
    return int(list(v[0].values())[0]) if isinstance(v, list) else int(str(v).strip())

DROP = {'id', 'poId', 'po_id', 'created_at', 'sent_at', 'received_at', 'created_by'}
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in DROP}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    return v

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    own(lab, "INSERT INTO suppliers (id, name, active) VALUES (950401, 'LC Farm', 1), (950402, 'LC Dairy', 1), (950403, 'LC Closed', 0)")
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents, stock, supplier_id) VALUES"
             " (950501, 'LC Flour', 'g', 0.2, 5000, 950401), (950502, 'LC Milk', 'ml', 0.15, NULL, 950402), (950503, 'LC Cheese', 'oz', 45, 20, 950402),"
             " (950504, 'LC Salt', 'tsp', 1, 100, NULL), (950505, 'LC Oil', 'Tbsp', 6, 1000, 950401), (950506, 'LC Eggs', 'each', 30, 10, 950401),"
             " (950507, 'LC Basil', 'bunch', 150, -3, 950403)")
    own(lab, "INSERT INTO menu_items (id, name, category, price_cents) VALUES (950601, 'LC Mac and cheese', 'LC Mains', 1400), (950602, 'LC Pancakes', 'LC Brunch', 1100),"
             " (950603, 'LC Pesto pasta', 'LC Mains', 1600), (950604, 'LC Plain tart', 'LC Desserts', 900)")
    r.append(C('PUT', '/recipes/950601', {'lines': [{'ingredientId': 950501, 'qty': 120}, {'ingredientId': 950502, 'qty': 250}, {'ingredientId': 950503, 'qty': 3}, {'ingredientId': 950504, 'qty': 0.5}]}))
    r.append(C('PUT', '/recipes/950602', {'lines': [{'ingredientId': 950501, 'qty': 400}, {'ingredientId': 950502, 'qty': 600}, {'ingredientId': 950506, 'qty': 3}, {'ingredientId': 950505, 'qty': 1}]}))
    r.append(C('PUT', '/recipes/950603', {'lines': [{'ingredientId': 950507, 'qty': 0.25}, {'ingredientId': 950505, 'qty': 2}, {'ingredientId': 950503, 'qty': 1.3333}]}))
    r.append(C('PUT', '/huddle/recipes/950602', {'yieldQty': 8, 'yieldUnit': 'pancakes', 'steps': [{'text': 'Cook'}]})[0])

    # no on-hand: full amounts, rounded up, one draft per active supplier; basil's supplier is closed and salt has none
    r.append(strip(C('POST', '/recipes/scale/order', {'name': '  Ann Sample party ', 'lines': [{'itemId': 950601, 'portions': 7}, {'itemId': 950602, 'portions': 30}, {'itemId': 950603, 'portions': 11}]})))
    r.append(strip(C('GET', '/purchase-orders')))
    # use what is on hand: flour, oil and salt are covered, milk has no stock count so it is ordered in full, basil stock below zero counts as none
    r.append(strip(C('POST', '/recipes/scale/order', {'subtractOnHand': True, 'lines': [{'itemId': 950601, 'portions': 7}, {'itemId': 950602, 'portions': 30}, {'itemId': 950603, 'portions': 11}]})))
    # small order on hand: only the milk, which keeps no stock count, is ordered
    r.append(strip(C('POST', '/recipes/scale/order', {'subtractOnHand': True, 'name': 'Small', 'lines': [{'itemId': 950601, 'portions': 1}]})))
    # only a dish without a recipe
    r.append(strip(C('POST', '/recipes/scale/order', {'lines': [{'itemId': 950604, 'portions': 12}]})))
    # tiny and huge amounts
    r.append(strip(C('POST', '/recipes/scale/order', {'subtractOnHand': False, 'lines': [{'itemId': 950603, 'portions': 0.01}, {'itemId': 950601, 'portions': 4000}]})))
    r.append(strip(C('GET', '/purchase-orders')))
    r.append(count(lab, "SELECT COUNT(*) n FROM audit WHERE action = 'po.create'"))
    # mistakes
    r.append(C('POST', '/recipes/scale/order', {'lines': []}))
    r.append(C('POST', '/recipes/scale/order', {'lines': [{'itemId': 950601, 'portions': 0}]}))
    r.append(C('POST', '/recipes/scale/order', {'lines': [{'itemId': 99999999, 'portions': 3}]}))
    r.append(C('POST', '/recipes/scale/order', {'subtractOnHand': 'yes', 'lines': [{'itemId': 950601, 'portions': 3}]}))
    r.append(C('POST', '/recipes/scale/order', {'name': 'x' * 81, 'lines': [{'itemId': 950601, 'portions': 3}]}))
    r.append(C('POST', '/recipes/scale/order', {}))
    r.append(C('POST', '/recipes/scale/order', {'lines': [{'itemId': 950601, 'portions': 3}]}, JAR[lab])[0])
    # a normal Purchasing draft still works the same way
    r.append(strip(C('POST', '/purchase-orders', {'supplierId': 950401, 'notes': ' Weekly ', 'lines': [{'ingredientId': 950501, 'qty': 2}]})))
    r.append(C('POST', '/purchase-orders', {'supplierId': 950403, 'lines': [{'ingredientId': 950501, 'qty': 2}]}))
    r.append(count(lab, "SELECT COUNT(*) n FROM purchase_orders WHERE status = 'draft'"))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))

d = res['node'][4][1]
sup = {o['supplier']: o for o in d['orders']}
check('two drafts, by supplier name', [o['supplier'] for o in d['orders']] == ['LC Dairy', 'LC Farm'] and all(o['status'] == 'draft' for o in d['orders']), d['orders'])
check('note names the event', all(o['notes'] == 'For catering: Ann Sample party' for o in d['orders']), d['orders'])
eggs = [l for l in sup['LC Farm']['lines'] if l['name'] == 'LC Eggs'][0]
check('eggs rounded up to a whole number', eggs['needed'] == 11.3 and eggs['qty'] == 12, eggs)
cheese = [l for l in sup['LC Dairy']['lines'] if l['name'] == 'LC Cheese'][0]
check('cheese rounded up, never less', cheese['qty'] >= cheese['needed'] and cheese['qty'] == 35.7, cheese)
check('salt and basil listed without a supplier', [x['name'] for x in d['noSupplier']] == ['LC Basil', 'LC Salt'], d['noSupplier'])
check('total is the drafts added up', d['totalCents'] == sum(o['totalCents'] for o in d['orders']), d)
e = res['node'][6][1]
check('on hand: flour, oil and salt covered', sorted(x['name'] for x in e['covered']) == ['LC Flour', 'LC Oil', 'LC Salt'], e['covered'])
milk = [l for o in e['orders'] for l in o['lines'] if l['name'] == 'LC Milk'][0]
check('milk tracks no stock so it is ordered in full', milk['onHand'] is None and milk['qty'] == milk['needed'], milk)
check('note says what is on hand was used', e['orders'][0]['notes'] == 'For catering: catering order (after using what is on hand)', e['orders'])
sm = res['node'][7][1]
check('small order: only the milk (no stock count) is ordered', [l['name'] for o in sm['orders'] for l in o['lines']] == ['LC Milk'] and len(sm['covered']) == 3, sm)
check('no recipe: nothing ordered, dish named', res['node'][8][1]['missing'] == ['LC Plain tart'] and res['node'][8][1]['orders'] == [], res['node'][8])
check('staff cannot make catering orders', res['node'][-4] == 403, res['node'][-4])
done()
