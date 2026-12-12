"""ledger.js vs ledger.go (round 35): theoretical vs actual food cost, the menu price simulator, the weekly purchase
budget, paid-out categories and receipts, paid time off, and product recalls."""
import re, datetime, base64
from contractlib import *
from tablekit import *

JN, JG, SN, SG = '/tmp/j35l_n', '/tmp/j35l_g', '/tmp/j35l_sn', '/tmp/j35l_sg'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, pin in [('Pia Ledger', '5771'), ('Quin Ledger', '5772')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': 'staff', 'pin': pin}, jar=jar)
login(N, '5771', SN); login(G, '5771', SG)

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'userId', 'supplierId', 'move_id')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
utc = lambda mins: (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(minutes=mins)).strftime('%Y-%m-%d %H:%M:%S')
png = 'data:image/png;base64,' + base64.b64encode(b'\x89PNG\r\n\x1a\n' + b'0' * 40).decode()

GETS = ['/api/staff/food-cost', '/api/staff/food-cost?from=2026-13-01', '/api/staff/food-cost?from=2020-01-01&to=2099-01-01', '/api/staff/price-sim', '/api/staff/price-sim?days=3',
        '/api/staff/price-sim?days=500', '/api/staff/purchase-budget', '/api/staff/purchase-budget?weeks=99', '/api/staff/paid-outs', '/api/staff/pto', '/api/staff/recalls', '/api/staff/pto/999999', '/api/staff/pto/abc']
for p in GETS: same_get(p, JN, JG)

res = {}
for base, jar, sj, lab in [(N, JN, SN, 'node'), (G, JG, SG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    today = C('GET', '/mod?days=1')[1]['days'][0]['day']
    D = lambda n: (datetime.date.fromisoformat(today) + datetime.timedelta(days=n)).isoformat()
    uid = lambda n: q(lab, f"SELECT id FROM users WHERE name = '{n}'")
    pia, quin = uid('Pia Ledger'), uid('Quin Ledger')

    # ---- staff can't see the manager reports
    for p in ['/food-cost', '/price-sim', '/purchase-budget', '/paid-outs', '/pto', '/recalls']: r.append(S('GET', p, j=sj)[0])
    r.append(S('GET', '/purchase-budget')[0])  # owner

    # ---- food cost
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents, stock) VALUES (935101, 'Test Beef', 'lb', 500, 20), (935102, 'Test Buns', 'each', 40, 100), (935103, 'Test Oil', 'qt', 250, 8)")
    for ing, delta, why, mins in [(935101, -3, 'sale', -300), (935101, -2, 'sale', -200), (935101, 1, 'void', -190), (935101, -1, 'waste', -150), (935101, -1.5, 'count', -60), (935101, -0.5, 'waste: spoiled', -50),
                                  (935102, -8, 'sale', -200), (935103, -2, 'count', -100), (935103, 0.5, 'count', -40), (935103, 4, 'added', -30), (935101, -9, 'sale', -60 * 24 * 20)]:
        own(lab, f"INSERT INTO ingredient_moves (ingredient_id, delta, reason, at) VALUES ({ing}, {delta}, '{why}', '{utc(mins)}')")
    own(lab, f"INSERT INTO orders (id, number, status, subtotal_cents, discount_cents, created_at, paid_at) VALUES (935201, 9201, 'paid', 10000, 500, '{utc(-100)}', '{utc(-100)}'), (935202, 9202, 'void', 7000, 0, '{utc(-100)}', '{utc(-100)}')")
    r.append(S('GET', '/food-cost'))
    r.append(S('GET', f'/food-cost?from={D(-30)}&to={D(0)}'))
    r.append(S('GET', f'/food-cost?from={D(-3)}&to={D(-1)}'))

    # ---- price simulator
    item = q(lab, 'SELECT id FROM menu_items WHERE active = 1 ORDER BY id LIMIT 1')
    item2 = q(lab, 'SELECT id FROM menu_items WHERE active = 1 ORDER BY id LIMIT 1 OFFSET 1')
    own(lab, f"DELETE FROM item_recipes WHERE item_id IN ({item}, {item2})")
    own(lab, f"INSERT INTO item_recipes (item_id, ingredient_id, qty) VALUES ({item}, 935101, 0.5), ({item}, 935102, 1)")
    for oid, mins, qty in [(935211, -60 * 24 * 25, 28), (935212, -60 * 24 * 10, 10), (935213, -60 * 24 * 3, 5)]:
        own(lab, f"INSERT INTO orders (id, number, status, subtotal_cents, created_at, paid_at) VALUES ({oid}, {oid - 935000 + 9000}, 'paid', {qty * 1200}, '{utc(mins)}', '{utc(mins)}')")
        own(lab, f"INSERT INTO order_items (order_id, item_id, name, qty, price_cents) VALUES ({oid}, {item}, 'Sim item', {qty}, 1200)")
    own(lab, f"INSERT INTO price_changes (item_id, name, old_cents, new_cents, at) VALUES ({item}, 'Sim item', 1000, 1200, '{utc(-60 * 24 * 20)}'), ({item}, 'Sim item', 1200, 1200, '{utc(-60 * 24 * 19)}'), ({item2}, 'Other', 900, 1000, '{utc(-60 * 24 * 5)}')")
    g = C('GET', '/price-sim')[1]
    r.append((g['days'], g['elasticity'], [x for x in g['items'] if x['id'] in (item, item2)]))
    r.append(S('GET', '/price-sim?days=7')[1]['elasticity'])
    r.append(S('POST', '/price-sim', {'changes': [{'itemId': item, 'priceCents': 1400}, {'itemId': item2, 'priceCents': 500}]}))
    r.append(S('POST', '/price-sim', {'days': 7, 'elasticity': -1, 'changes': [{'itemId': item, 'priceCents': 1000}]}))
    r.append(S('POST', '/price-sim', {'elasticity': 0, 'changes': [{'itemId': item, 'priceCents': 0}]}))
    for bad in [{'changes': []}, {'changes': [{'itemId': 99999999, 'priceCents': 100}]}, {'days': 3, 'changes': [{'itemId': item, 'priceCents': 100}]}, {'elasticity': 2, 'changes': [{'itemId': item, 'priceCents': 100}]}, {}]:
        r.append(S('POST', '/price-sim', bad))
    r.append(S('POST', '/price-sim', {'changes': [{'itemId': item, 'priceCents': 1}]}, j=sj)[0])

    # ---- purchase budget
    own(lab, "INSERT INTO suppliers (id, name) VALUES (935301, 'Budget Foods')")
    for amt, cat, d, st in [(2500, 'food', D(0), 'open'), (900, 'drinks', D(0), 'paid'), (4000, 'food', D(0), 'void'), (1200, 'supplies', D(-8), 'open'), (700, 'food', D(-9), 'open')]:
        own(lab, f"INSERT INTO supplier_bills (supplier_id, bill_date, due_date, amount_cents, category, status) VALUES (935301, '{d}', '{d}', {amt}, '{cat}', '{st}')")
    r.append(S('GET', '/purchase-budget?weeks=3'))
    r.append(S('PUT', '/settings', {'budget_food_pct': 20, 'budget_drinks_pct': '12.5', 'budget_supplies_pct': 0})[0])
    r.append(S('PUT', '/settings', {'budget_food_pct': 101})[0])
    r.append(S('GET', '/purchase-budget?weeks=2'))

    # ---- paid-outs
    C('POST', '/cash/open', {'openingCents': 10000}, j=sj)
    C('POST', '/cash/move', {'kind': 'out', 'amountCents': 1500, 'reason': 'Ice run'}, j=sj)
    C('POST', '/cash/move', {'kind': 'out', 'amountCents': 2500, 'reason': 'Plumber'})
    C('POST', '/cash/move', {'kind': 'in', 'amountCents': 500, 'reason': 'Change'})
    mv = [q(lab, f"SELECT id FROM cash_moves WHERE reason = '{x}'") for x in ('Ice run', 'Plumber', 'Change')]
    r.append(S('GET', '/paid-outs'))
    r.append(S('PUT', f'/paid-outs/{mv[0]}', {'category': 'food', 'vendor': 'Corner store'}))
    r.append(S('PUT', f'/paid-outs/{mv[0]}', {'category': 'supplies'}))
    r.append(S('PUT', f'/paid-outs/{mv[1]}', {'category': 'repairs', 'vendor': 'Ace Plumbing'}))
    r.append(S('PUT', f'/paid-outs/{mv[1]}', {'category': 'snacks'}))
    r.append(S('PUT', f'/paid-outs/{mv[2]}', {'category': 'food'}))
    r.append(S('PUT', f'/paid-outs/{mv[0]}', {'category': 'food'}, j=sj)[0])
    r.append(S('PUT', f'/paid-outs/{mv[0]}/receipt', {'dataUrl': png}, j=sj))
    r.append(S('PUT', f'/paid-outs/{mv[1]}/receipt', {'dataUrl': png}, j=sj))
    r.append(S('PUT', f'/paid-outs/{mv[1]}/receipt', {'dataUrl': 'data:image/gif;base64,AAAA'}))
    r.append(S('PUT', f'/paid-outs/{mv[1]}/receipt', {'dataUrl': 'data:image/png;base64,AAAA'}))
    r.append(S('PUT', f'/paid-outs/{mv[2]}/receipt', {'dataUrl': png}))
    r.append(S('GET', f'/paid-outs/{mv[0]}/receipt')[0])
    r.append(S('GET', f'/paid-outs/{mv[1]}/receipt')[0])
    r.append(S('GET', '/paid-outs'))
    r.append(S('GET', f'/paid-outs?from={D(-1)}&to={D(-1)}'))
    r.append(S('DELETE', f'/paid-outs/{mv[0]}/receipt'))
    r.append(S('DELETE', f'/paid-outs/{mv[2]}/receipt')[0])
    r.append(S('GET', '/paid-outs')[1]['noReceipt'])

    # ---- paid time off
    r.append(S('GET', f'/pto/{pia}', j=sj))
    r.append(S('POST', f'/pto/{pia}', {'kind': 'adjust', 'hours': 2, 'day': D(0)})[0])
    r.append(S('PUT', '/settings', {'pto_hours_per_30': 1, 'pto_cap_hours': 5, 'pto_start': ''})[0])
    r.append(S('PUT', '/settings', {'pto_start': 'soon'})[0])
    for uid_, a, b_, br in [(pia, -60 * 24 * 10, -60 * 24 * 10 + 600, 30), (pia, -60 * 24 * 9, -60 * 24 * 9 + 480, 0), (pia, -60 * 24 * 2, -60 * 24 * 2 + 900, 0), (pia, -60, None, 0), (quin, -60 * 24 * 3, -60 * 24 * 3 + 300, 0)]:
        own(lab, f"INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) VALUES ({uid_}, '{utc(a)}', {repr(utc(b_)) if b_ else 'NULL'}, {br})")
    r.append(S('GET', f'/pto/{pia}', j=sj))
    r.append(S('GET', f'/pto/{quin}', j=sj)[0])
    r.append(S('GET', '/pto'))
    r.append(S('POST', f'/pto/{pia}', {'kind': 'use', 'hours': 3, 'day': D(-1), 'note': 'Dentist'}))
    r.append(S('POST', f'/pto/{pia}', {'kind': 'use', 'hours': 9, 'day': D(-1)}))
    r.append(S('POST', f'/pto/{pia}', {'kind': 'use', 'hours': 0, 'day': D(-1)}))
    r.append(S('POST', f'/pto/{pia}', {'kind': 'adjust', 'hours': 0, 'day': D(-1)}))
    r.append(S('POST', f'/pto/{pia}', {'kind': 'adjust', 'hours': -1.25, 'day': 'tuesday'}))
    r.append(S('POST', f'/pto/{pia}', {'kind': 'adjust', 'hours': -1.25, 'day': D(0), 'note': 'Fix'}))
    r.append(S('POST', '/pto/99999999', {'kind': 'adjust', 'hours': 1, 'day': D(0)})[0])
    r.append(S('POST', f'/pto/{pia}', {'kind': 'adjust', 'hours': 1, 'day': D(0)}, j=sj)[0])
    r.append(S('GET', f'/pto/{pia}'))
    tc = call(base, 'POST', '/api/auth/timecard', {'pin': '5771', 'action': 'check'})
    r.append((tc[0], tc[1].get('extra', {}).get('pto')))
    e1 = q(lab, f"SELECT id FROM pto_entries WHERE user_id = {pia} AND note = 'Fix'")
    r.append(S('DELETE', f'/pto/entries/{e1}'))
    r.append(S('DELETE', f'/pto/entries/{e1}')[0])
    r.append(S('PUT', '/settings', {'pto_start': D(-5)})[0])
    r.append(S('GET', f'/pto/{pia}'))
    r.append(S('PUT', '/settings', {'pto_hours_per_30': 0})[0])
    tc = call(base, 'POST', '/api/auth/timecard', {'pin': '5771', 'action': 'check'})
    r.append((tc[0], tc[1].get('extra', {}).get('pto')))
    r.append(S('GET', '/pto')[1]['on'])

    # ---- recalls
    own(lab, "INSERT INTO ingredient_lots (ingredient_id, qty, received_on, use_by, status) VALUES (935101, 4, '2026-01-01', '2099-01-01', 'open')")
    r.append(S('POST', '/recalls', {'product': '', 'noticeDate': D(0)}))
    r.append(S('POST', '/recalls', {'product': 'Ground beef', 'noticeDate': D(1)}))
    r.append(S('POST', '/recalls', {'product': 'Ground beef', 'noticeDate': D(0), 'ingredientId': 99999999}))
    r.append(S('POST', '/recalls', {'product': 'Ground beef', 'noticeDate': D(0), 'supplierId': 99999999}))
    r.append(S('POST', '/recalls', {'product': 'Ground beef', 'noticeDate': 'today'}))
    rc = C('POST', '/recalls', {'product': 'Ground beef 80/20', 'noticeDate': D(-1), 'ingredientId': 935101, 'supplierId': 935301, 'lots': 'L123, L124', 'reason': 'E. coli', 'source': 'FSIS'})[1]['id']
    rc2 = C('POST', '/recalls', {'product': 'Romaine', 'noticeDate': D(0)})[1]['id']
    r.append(S('POST', '/recalls', {'product': 'x', 'noticeDate': D(0)}, j=sj)[0])
    r.append(S('GET', '/recalls'))
    r.append(S('POST', f'/recalls/{rc}/close'))
    r.append(S('POST', f'/recalls/{rc}/actions', {'action': 'pulled', 'qty': 6, 'note': 'Walk-in shelf 2'}))
    r.append(S('POST', f'/recalls/{rc}/actions', {'action': 'discarded', 'qty': 2.5, 'takeFromStock': True}))
    r.append(S('POST', f'/recalls/{rc}/actions', {'action': 'returned', 'qty': 1, 'takeFromStock': False}))
    r.append(S('POST', f'/recalls/{rc}/actions', {'action': 'burned'}))
    r.append(S('POST', f'/recalls/{rc2}/actions', {'action': 'discarded', 'qty': 3, 'takeFromStock': True}))
    r.append(S('DELETE', f'/recalls/{rc}'))
    r.append(S('PUT', f'/recalls/{rc}', {'product': 'Ground beef 80/20', 'noticeDate': D(-2), 'ingredientId': 935101, 'lots': 'L123'}))
    r.append(S('PUT', '/recalls/99999999', {'product': 'x', 'noticeDate': D(0)})[0])
    r.append(S('POST', f'/recalls/{rc}/close'))
    r.append(S('POST', f'/recalls/{rc}/close'))
    r.append(S('POST', f'/recalls/{rc}/actions', {'action': 'pulled'}))
    r.append(S('GET', '/recalls'))
    rc3 = C('POST', '/recalls', {'product': 'Old notice', 'noticeDate': D(-3)})[1]['id']
    r.append(S('DELETE', f'/recalls/{rc3}'))
    r.append(S('DELETE', f'/recalls/{rc3}')[0])
    r.append(q(lab, "SELECT COUNT(*) FROM ingredient_moves WHERE reason = 'waste: recall'"))
    r.append(S('GET', f'/food-cost?from={D(-1)}'))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
