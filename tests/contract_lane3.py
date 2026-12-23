"""recipescale.js vs recipescale.go: recipe scaling for catering (scaled ingredients, combined shopping list,
friendly units, cost per portion, scaled prep time and steps, dishes without a recipe flagged)."""
import re
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jrs_n', '/tmp/jrs_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Sam Scale', 'role': 'staff', 'pin': '5931'}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    JAR[lab] = f'/tmp/jrs_{lab}_sam'; login(base, '5931', JAR[lab])

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents) VALUES (950101, 'RS Flour', 'g', 0.2), (950102, 'RS Milk', 'ml', 0.15), (950103, 'RS Cheese', 'oz', 45),"
             " (950104, 'RS Salt', 'tsp', 1), (950105, 'RS Oil', 'Tbsp', 6), (950106, 'RS Eggs', 'each', 30), (950107, 'RS Butter', 'lb', 400), (950108, 'RS Basil', 'bunch', 150)")
    own(lab, "INSERT INTO menu_items (id, name, category, price_cents) VALUES (950201, 'RS Mac and cheese', 'RS Mains', 1400), (950202, 'RS Pancakes', 'RS Brunch', 1100),"
             " (950203, 'RS Pesto pasta', 'RS Mains', 1600), (950204, 'RS Mystery tart', 'RS Desserts', 900)")
    r.append(C('PUT', '/recipes/950201', {'lines': [{'ingredientId': 950101, 'qty': 120}, {'ingredientId': 950102, 'qty': 250}, {'ingredientId': 950103, 'qty': 3}, {'ingredientId': 950104, 'qty': 0.5}, {'ingredientId': 950107, 'qty': 0.05}]}))
    r.append(C('PUT', '/recipes/950202', {'lines': [{'ingredientId': 950101, 'qty': 400}, {'ingredientId': 950102, 'qty': 600}, {'ingredientId': 950106, 'qty': 3}, {'ingredientId': 950105, 'qty': 1}, {'ingredientId': 950104, 'qty': 1}]}))
    r.append(C('PUT', '/recipes/950203', {'lines': [{'ingredientId': 950108, 'qty': 0.25}, {'ingredientId': 950105, 'qty': 2}, {'ingredientId': 950103, 'qty': 1.5}]}))
    # Pancakes card: a batch makes 8; pesto has a card with no yield change; mystery tart has a card but no ingredients
    r.append(C('PUT', '/huddle/recipes/950202', {'yieldQty': 8, 'yieldUnit': 'pancakes', 'prepMinutes': 25, 'notes': 'Rest the batter', 'steps': [{'text': 'Whisk'}, {'text': 'Rest 10 min'}, {'text': 'Cook'}]})[0])
    r.append(C('PUT', '/huddle/recipes/950203', {'prepMinutes': 12, 'steps': [{'text': 'Boil pasta'}, {'text': 'Toss with pesto'}]})[0])
    r.append(C('PUT', '/huddle/recipes/950204', {'yieldQty': 6, 'steps': [{'text': 'Bake'}]})[0])

    r.append(C('POST', '/recipes/scale', {'lines': [{'itemId': 950201, 'portions': 10}]}))
    r.append(C('POST', '/recipes/scale', {'name': '  Smith wedding  ', 'lines': [{'itemId': 950201, 'portions': 60}, {'itemId': 950202, 'portions': 120}, {'itemId': 950203, 'portions': 45}, {'itemId': 950204, 'portions': 30}]}))
    r.append(C('POST', '/recipes/scale', {'name': '   ', 'lines': [{'itemId': 950202, 'portions': 2.5}, {'itemId': 950202, 'portions': 4}]}))
    r.append(C('POST', '/recipes/scale', {'lines': [{'itemId': 950204, 'portions': 12}]}))
    r.append(C('POST', '/recipes/scale', {'lines': [{'itemId': 950203, 'portions': 1000}, {'itemId': 950201, 'portions': 333}]}))
    r.append(C('POST', '/recipes/scale', {'lines': [{'itemId': 950201, 'portions': 0.3}]}))
    # mistakes
    r.append(C('POST', '/recipes/scale', {'lines': []}))
    r.append(C('POST', '/recipes/scale', {'lines': [{'itemId': 950201, 'portions': 0}]}))
    r.append(C('POST', '/recipes/scale', {'lines': [{'itemId': 950201, 'portions': -4}]}))
    r.append(C('POST', '/recipes/scale', {'lines': [{'itemId': 950201, 'portions': 100001}]}))
    r.append(C('POST', '/recipes/scale', {'lines': [{'itemId': 1.5, 'portions': 3}]}))
    r.append(C('POST', '/recipes/scale', {'lines': [{'itemId': 99999999, 'portions': 3}]}))
    r.append(C('POST', '/recipes/scale', {'lines': [{'itemId': 950201}]}))
    r.append(C('POST', '/recipes/scale', {}))
    r.append(C('POST', '/recipes/scale', {'name': 'x' * 81, 'lines': [{'itemId': 950201, 'portions': 3}]}))
    r.append(C('POST', '/recipes/scale', {'lines': [{'itemId': 950201, 'portions': 3}] * 41})[0])
    r.append(C('POST', '/recipes/scale', {'lines': [{'itemId': 950201, 'portions': 3}]}, JAR[lab])[0])
    # the recipe change flows through: a price change and a removed recipe
    r.append(C('PUT', '/ingredients/950103', {'costCents': 50}))
    r.append(C('PUT', '/recipes/950203', {'lines': []}))
    r.append(C('POST', '/recipes/scale', {'lines': [{'itemId': 950201, 'portions': 20}, {'itemId': 950203, 'portions': 20}]}))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
d = res['node'][7][1]
check('wedding sheet: 4 dishes, tart flagged', d['missing'] == ['RS Mystery tart'] and d['items'][3]['flag'] == 'No recipe yet', d)
flour = [s for s in d['shopping'] if s['name'] == 'RS Flour'][0]
check('flour summed across dishes in kg', flour['amountUnit'] == 'kg' and flour['amount'] == 13.2 and flour['usedIn'] == ['RS Mac and cheese', 'RS Pancakes'], flour)
check('pancakes scaled by the yield of 8', d['items'][1]['batches'] == 15 and d['items'][1]['totalPrepMinutes'] == 375, d['items'][1])
done()
