"""opsbook.js vs opsbook.go (round 39): blind drawer counts and the count history, card tip adjustments, merchandise
with sizes (kept off kitchen screens), recipe change history and the draft line cleaning log."""
import re, datetime
from contractlib import *
from tablekit import *

JN, JG = '/tmp/j39o_n', '/tmp/j39o_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Ria Opsbook', 'staff', '5851'), ('Sol Opsbook', 'manager', '5852'), ('Tad Opsbook', 'staff', '5853')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    for who, pin in [('ria', '5851'), ('sol', '5852'), ('tad', '5853')]:
        JAR[(lab, who)] = f'/tmp/j39o_{lab}_{who}'; login(base, pin, JAR[(lab, who)])

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'userId', 'user_id', 'itemId', 'orderId', 'order_id', 'number', 'sessionId', 'opened_by', 'closed_by', 'ingredientId', 'session_id')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v

GETS = ['/api/staff/drawer-counts', '/api/staff/drawer-counts?days=400', '/api/staff/tip-adjustments', '/api/staff/merch', '/api/staff/recipe-history', '/api/staff/line-cleaning']
for p in GETS: same_get(p, JN, JG)

now = lambda h=0: (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=h)).strftime('%Y-%m-%d %H:%M:%S')
res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    rj, sj, tj = JAR[(lab, 'ria')], JAR[(lab, 'sol')], JAR[(lab, 'tad')]
    ria = q(lab, "SELECT id FROM users WHERE name = 'Ria Opsbook'")

    # ---- blind drawer counts
    own(lab, "UPDATE cash_sessions SET closed_at = opened_at, counted_cents = 0, expected_cents = 0 WHERE closed_at IS NULL")
    C('POST', '/cash/open', {'openingCents': 15000}, sj)
    c, d = C('GET', '/cash', j=rj); r.append((c, d['current']['expectedCents'], d['current'].get('blind')))
    C('PUT', '/settings', {'blind_count': '1'})
    c, d = C('GET', '/cash', j=rj); r.append((c, d['current']['expectedCents'], d['current']['cashSalesCents'], d['current'].get('blind')))
    c, d = C('GET', '/cash', j=sj); r.append((c, d['current']['expectedCents'], d['current'].get('blind')))
    r.append(S('POST', '/cash/close', {'countedCents': 14700}, j=sj))
    C('POST', '/cash/open', {'openingCents': 10000}, sj)
    r.append(S('POST', '/cash/close', {'countedCents': 10050}))
    r.append(S('GET', '/drawer-counts', j=rj)[0])
    c, d = C('GET', '/drawer-counts?days=7')
    r.append((c, strip(d['people'][:2]), d['totals'], d['blind'], d['days'], strip(d['closes'][:2])))
    C('PUT', '/settings', {'blind_count': '0'})

    # ---- card tip adjustments
    def order(oid, method, tip, hours_ago=1, prepaid=0, by=None, source='staff'):
        own(lab, f"INSERT INTO orders (id, number, status, subtotal_cents, tax_cents, tip_cents, total_cents, payment_method, created_by, created_at, paid_at, prepaid, source) VALUES "
                 f"({oid}, {oid - 840000}, 'paid', 4000, 0, {tip}, {4000 + tip}, '{method}', {by or ria}, '{now(hours_ago)}', '{now(hours_ago)}', {prepaid}, '{source}')")
    order(939101, 'card', 500); order(939102, 'cash', 0); order(939103, 'card', 0, prepaid=1, source='online'); order(939105, 'card', 300, prepaid=1); order(939104, 'card', 200, hours_ago=30)
    r.append(S('GET', '/orders/939101/tip-adjust', j=rj))
    r.append(S('GET', '/orders/939101/tip-adjust', j=tj))
    r.append(S('GET', '/orders/99999999/tip-adjust')[0])
    r.append(S('POST', '/orders/939101/tip-adjust', {'tipCents': 800, 'reason': 'slip'}, j=tj))
    r.append(S('POST', '/orders/939101/tip-adjust', {'tipCents': 800, 'reason': 'wrong'}, j=rj))
    r.append(S('POST', '/orders/939101/tip-adjust', {'tipCents': 800, 'reason': 'other'}, j=rj))
    r.append(S('POST', '/orders/939101/tip-adjust', {'tipCents': 500, 'reason': 'slip'}, j=rj))
    r.append(S('POST', '/orders/939101/tip-adjust', {'tipCents': 2500, 'reason': 'slip'}, j=rj))
    r.append(S('POST', '/orders/939101/tip-adjust', {'tipCents': 800, 'reason': 'slip', 'note': 'Slip said $8'}, j=rj))
    r.append(q(lab, 'SELECT tip_cents FROM orders WHERE id = 939101') == 800 and q(lab, 'SELECT total_cents FROM orders WHERE id = 939101') == 4800)
    r.append(S('POST', '/orders/939101/tip-adjust', {'tipCents': 2500, 'reason': 'guest_request', 'note': 'Guest called'}, j=sj))
    r.append(S('POST', '/orders/939102/tip-adjust', {'tipCents': 100, 'reason': 'slip'}))
    r.append(S('POST', '/orders/939103/tip-adjust', {'tipCents': 100, 'reason': 'slip'}))
    r.append(S('POST', '/orders/939105/tip-adjust', {'tipCents': 400, 'reason': 'slip'}))
    r.append(S('POST', '/orders/939104/tip-adjust', {'tipCents': 100, 'reason': 'slip'}))
    C('PUT', '/settings', {'tip_adjust_hours': 48})
    r.append(S('POST', '/orders/939104/tip-adjust', {'tipCents': 0, 'reason': 'typo'}))
    today = C('GET', '/mod?days=1')[1]['days'][0]['day']
    own(lab, f"INSERT INTO tip_payouts (period_from, period_to, user_id, hours, points, cents, method, paid_by) VALUES ('{today}', '{today}', {ria}, 1, 1, 100, 'cash', {ria})")
    r.append(S('POST', '/orders/939101/tip-adjust', {'tipCents': 900, 'reason': 'slip'}))
    own(lab, "DELETE FROM tip_payouts WHERE cents = 100 AND points = 1")
    C('PUT', '/settings', {'tip_adjust_hours': 0})
    r.append(S('POST', '/orders/939101/tip-adjust', {'tipCents': 900, 'reason': 'slip'}))
    C('PUT', '/settings', {'tip_adjust_hours': 24})
    r.append(S('GET', '/orders/939101/tip-adjust'))
    r.append(S('GET', '/tip-adjustments', j=rj)[0])
    r.append(S('GET', '/tip-adjustments'))

    # ---- merchandise
    r.append(S('POST', '/merch', {'name': 'Tee', 'priceCents': 2500, 'variants': []}))
    r.append(S('POST', '/merch', {'name': 'Tee', 'priceCents': 2500, 'variants': [{'label': 'M'}, {'label': 'm'}]}))
    r.append(S('POST', '/merch', {'name': 'Tee', 'priceCents': 2500, 'variants': [{'label': 'M'}, {'label': ''}]}))
    r.append(S('POST', '/merch', {'name': 'OB Tee', 'priceCents': 2500, 'variants': [{'label': 'S'}]}, j=rj)[0])
    tee = C('POST', '/merch', {'name': 'OB Tee', 'priceCents': 2500, 'costCents': 900, 'variants': [{'label': 'S', 'stock': 5, 'par': 2}, {'label': 'M', 'stock': 3, 'par': 4}, {'label': 'L'}]})[1]['id']
    sauce = C('POST', '/merch', {'name': 'OB Sauce', 'priceCents': 800, 'costCents': 300, 'variants': [{'stock': 12}]})[1]['id']
    r.append(q(lab, "SELECT COUNT(*) FROM menu_items WHERE category = 'Merchandise' AND name LIKE 'OB %'"))
    r.append(q(lab, "SELECT name || ':' || price_cents || ':' || stock FROM menu_items WHERE name = 'OB Tee (M)'"))
    r.append(S('POST', f'/merch/{sauce}/variants', {'label': 'XL'}))
    r.append(S('POST', f'/merch/{tee}/variants', {'label': ''}))
    r.append(S('POST', f'/merch/{tee}/variants', {'label': 's'}))
    xl = C('POST', f'/merch/{tee}/variants', {'label': 'XL', 'stock': 1})[1]['id']
    sm = q(lab, "SELECT v.id FROM merch_variants v JOIN menu_items m ON m.id = v.item_id WHERE m.name = 'OB Tee (S)'")
    s_item = q(lab, "SELECT id FROM menu_items WHERE name = 'OB Tee (S)'")
    food = q(lab, "SELECT id FROM menu_items WHERE category <> 'Merchandise' AND active = 1 AND (stock IS NULL OR stock > 5) ORDER BY id LIMIT 1")
    c, d = C('POST', '/orders', {'items': [{'itemId': s_item, 'qty': 2}], 'customerName': 'OB merch only'}); merch_only = d['id']
    c, d = C('POST', '/orders', {'items': [{'itemId': s_item, 'qty': 1}, {'itemId': food, 'qty': 1}], 'customerName': 'OB mixed'}); mixed = d['id']
    kds = call(base, 'GET', '/api/kds', jar=jar)[1]
    r.append((any(o['id'] == merch_only for o in kds['orders']), [i['name'] for o in kds['orders'] if o['id'] == mixed for i in o['items']] == [q(lab, f'SELECT name FROM menu_items WHERE id = {food}')]))
    r.append(q(lab, f'SELECT stock FROM menu_items WHERE id = {s_item}'))
    for o in (merch_only, mixed): C('POST', f'/orders/{o}/pay', {'method': 'card'})
    r.append([q(lab, f'SELECT status || \':\' || prepaid FROM orders WHERE id = {o}') for o in (merch_only, mixed)])
    r.append(S('POST', f'/merch/variants/{sm}/stock', {'mode': 'add', 'qty': 0}))
    r.append(S('POST', f'/merch/variants/{sm}/stock', {'mode': 'add', 'qty': 10, 'note': 'Box from printer'}))
    r.append(S('POST', f'/merch/variants/{sm}/stock', {'mode': 'set', 'qty': 12}))
    r.append(S('POST', f'/merch/variants/{sm}/stock', {'mode': 'set', 'qty': 11}))
    r.append(S('PUT', f'/merch/variants/{sm}', {'par': 20}))
    r.append(S('GET', f'/merch/variants/{sm}/moves'))
    r.append(S('DELETE', f'/merch/variants/{sm}'))
    r.append(S('DELETE', f'/merch/variants/{xl}'))
    r.append(S('PUT', f'/merch/{tee}', {'name': 'OB Shirt', 'priceCents': 2800}))
    r.append(q(lab, "SELECT name || ':' || price_cents FROM menu_items WHERE id = " + str(s_item)))
    r.append(S('GET', '/merch?from=2020-01-01'))
    r.append(S('PUT', f'/merch/{sauce}', {'active': False}))
    r.append(q(lab, "SELECT active FROM menu_items WHERE name = 'OB Sauce'") in (0, False, 'f'))
    r.append(S('GET', '/merch', j=rj)[0])

    # ---- recipe change history
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents) VALUES (939201, 'OB Beef', 'oz', 50), (939202, 'OB Bun', 'each', 40), (939203, 'OB Cheese', 'slice', 25)")
    own(lab, "INSERT INTO menu_items (id, name, category, price_cents) VALUES (939301, 'OB Burger', 'OB Mains', 1400)")
    C('PUT', '/recipes/939301', {'lines': [{'ingredientId': 939201, 'qty': 6}, {'ingredientId': 939202, 'qty': 1}]})
    C('PUT', '/recipes/939301', {'lines': [{'ingredientId': 939202, 'qty': 1}, {'ingredientId': 939201, 'qty': 6}]})
    C('PUT', '/recipes/939301', {'lines': [{'ingredientId': 939201, 'qty': 8}, {'ingredientId': 939202, 'qty': 1}, {'ingredientId': 939203, 'qty': 2}]}, sj)
    C('PUT', '/recipes/939301', {'lines': [{'ingredientId': 939201, 'qty': 8}, {'ingredientId': 939203, 'qty': 2}]})
    r.append(q(lab, 'SELECT COUNT(*) FROM recipe_changes WHERE item_id = 939301'))
    r.append(S('GET', '/recipe-history?itemId=939301'))
    r.append(S('GET', '/recipe-history', j=rj)[0])

    # ---- draft line cleaning
    own(lab, "INSERT INTO keg_beers (id, name, size_l) VALUES (939401, 'OB IPA', 50), (939402, 'OB Lager', 50)")
    own(lab, f"INSERT INTO keg_taps (beer_id, line, tapped_at) VALUES (939401, 'OB1', '{now(48)}'), (939402, 'OB2', '{now(48)}')")
    r.append(strip([l for l in C('GET', '/line-cleaning', j=rj)[1]['lines'] if l['line'].startswith('OB')]))
    r.append(S('POST', '/line-cleaning', {'lines': []}, j=rj))
    r.append(S('POST', '/line-cleaning', {'lines': ['OB1'], 'method': 'soak'}, j=rj))
    c, d = C('POST', '/line-cleaning', {'lines': ['OB1', 'OB1', 'OB3'], 'method': 'full', 'note': 'Monthly acid too'}, rj)
    r.append((c, strip([l for l in d['lines'] if l['line'].startswith('OB')]), d['everyDays']))
    own(lab, f"UPDATE line_cleanings SET at = '{now(24 * 20)}' WHERE line = 'OB3'")
    lc = q(lab, "SELECT id FROM line_cleanings WHERE line = 'OB1'")
    r.append(S('DELETE', f'/line-cleaning/{lc}', j=tj)[0])
    own(lab, f"UPDATE line_cleanings SET at = '{now(24 * 15)}' WHERE line = 'OB1'")
    r.append(strip([l for l in C('GET', '/line-cleaning')[1]['lines'] if l['line'].startswith('OB')]))
    r.append(S('DELETE', f'/line-cleaning/{lc}', j=rj)[0])
    r.append(S('DELETE', f'/line-cleaning/{lc}', j=sj))
    C('PUT', '/settings', {'line_clean_days': 0})
    r.append(C('GET', '/line-cleaning')[1]['overdue'])
    C('PUT', '/settings', {'line_clean_days': 14})

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
