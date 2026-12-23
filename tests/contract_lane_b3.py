"""caterhold.js + priceschedule.js vs caterhold.go + priceschedule.go: ingredients set aside for a catering event (holds
count against low stock, automatic reorders, Purchasing suggestions, standing orders up to par and the catering "use
what's on hand"; release, "Used" takes them off stock like a stock adjustment, old holds let go on their own) and price
changes planned for a later date and time (applied by the same code as an immediate change, skipped when the price was
changed by hand or the dish is gone, cancel)."""
import re, datetime
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jb3_n', '/tmp/jb3_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Ann Sample', 'staff', '6941'), ('Pat Example', 'manager', '6942')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    for who, pin in [('ann', '6941'), ('pat', '6942')]:
        JAR[(lab, who)] = f'/tmp/jb3_{lab}_{who}'; login(base, pin, JAR[(lab, who)])

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'poId', 'po_id', 'holdId', 'batch', 'now', 'created_at', 'sent_at', 'created_by')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
B3 = lambda xs: [x for x in xs if str(x.get('name', '')).startswith('B3 ')]

GETS = ['/api/staff/catering-holds', '/api/staff/price-schedule', '/api/staff/ingredients', '/api/staff/purchase-orders']
for p in GETS: same_get(p, JN, JG)

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    aj, pj = JAR[(lab, 'ann')], JAR[(lab, 'pat')]
    today = C('GET', '/catering-holds')[1]['today']
    D = lambda n: (datetime.date.fromisoformat(today) + datetime.timedelta(days=n)).isoformat()

    own(lab, "INSERT INTO suppliers (id, name, active) VALUES (953401, 'B3 Farm', 1)")
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents, stock, low, par, supplier_id) VALUES"
             " (953501, 'B3 Flour', 'g', 0.2, 5000, 1000, 8000, 953401), (953502, 'B3 Cream', 'ml', 0.5, 2000, 500, NULL, 953401),"
             " (953503, 'B3 Salt', 'g', 0.1, NULL, 0, NULL, NULL), (953504, 'B3 Eggs', 'each', 30, 40, 10, 60, 953401)")
    own(lab, "INSERT INTO menu_items (id, name, category, price_cents) VALUES (953601, 'B3 Quiche', 'B3 Mains', 1500), (953602, 'B3 Tart', 'B3 Mains', 900),"
             " (953603, 'B3 Soup', 'B3 Starters', 700), (953604, 'B3 Bread', 'B3 Starters', 400)")
    r.append(C('PUT', '/recipes/953601', {'lines': [{'ingredientId': 953501, 'qty': 100}, {'ingredientId': 953502, 'qty': 150}, {'ingredientId': 953504, 'qty': 3}]}))
    ING = lambda: [(g['name'], g['stock'], g['held'], strip(g['heldFor']), g['available'], g['low']) for g in B3(C('GET', '/ingredients')[1]['ingredients'])]
    SUGG = lambda: sorted([(s['name'], s['stock'], s['held'], s['qty']) for s in C('GET', '/purchase-orders')[1]['suggested'] if s['name'].startswith('B3 ')])

    # ---- catering holds: checks
    for body in [{}, {'name': '  ', 'eventDate': D(3), 'lines': [{'ingredientId': 953501, 'qty': 1}]}, {'name': 'x' * 81, 'eventDate': D(3), 'lines': [{'ingredientId': 953501, 'qty': 1}]},
                 {'name': 'Party', 'eventDate': 'soon', 'lines': [{'ingredientId': 953501, 'qty': 1}]}, {'name': 'Party', 'eventDate': '2026-02-30', 'lines': [{'ingredientId': 953501, 'qty': 1}]},
                 {'name': 'Party', 'eventDate': D(-1), 'lines': [{'ingredientId': 953501, 'qty': 1}]}, {'name': 'Party', 'eventDate': D(400), 'lines': [{'ingredientId': 953501, 'qty': 1}]},
                 {'name': 'Party', 'eventDate': D(3), 'lines': []}, {'name': 'Party', 'eventDate': D(3), 'lines': [{'ingredientId': 953501, 'qty': 0}]},
                 {'name': 'Party', 'eventDate': D(3), 'lines': [{'ingredientId': 953501, 'qty': 1}, {'ingredientId': 953501, 'qty': 2}]},
                 {'name': 'Party', 'eventDate': D(3), 'lines': [{'ingredientId': 99999999, 'qty': 1}]}, {'name': 'Party', 'eventDate': D(3), 'lines': [{'ingredientId': 953501, 'qty': -1}]},
                 {'name': 5, 'eventDate': D(3), 'lines': [{'ingredientId': 953501, 'qty': 1}]}]:
        r.append(S('POST', '/catering-holds', body))
    r.append(S('POST', '/catering-holds', {'name': 'Party', 'eventDate': D(3), 'lines': [{'ingredientId': 953501, 'qty': 1}]}, aj)[0])
    r.append(S('GET', '/catering-holds', None, aj)[0])

    # ---- hold A for an event in 3 days
    r.append(ING()); r.append(SUGG())
    a = C('POST', '/catering-holds', {'name': '  Ann Sample wedding ', 'eventDate': D(3), 'lines': [{'ingredientId': 953501, 'qty': 4200}, {'ingredientId': 953502, 'qty': 800},
                                       {'ingredientId': 953504, 'qty': 32}, {'ingredientId': 953503, 'qty': 12.5}]}, pj)
    r.append((a[0], strip(a[1]))); ha = a[1]['id']
    r.append(ING()); r.append(SUGG())
    r.append([q(lab, f"SELECT low_alerted FROM ingredients WHERE id = {i}") for i in (953501, 953502, 953504)])
    made = C('POST', '/purchase-orders/auto', {})[1]['made']
    r.append(strip([m for m in made if m['supplierId'] == 953401]))

    # ---- catering "use what's on hand": other events' holds are not on hand; this event's own hold is
    o = C('POST', '/recipes/scale/order', {'name': 'Pat Example lunch', 'subtractOnHand': True, 'lines': [{'itemId': 953601, 'portions': 10}]})
    r.append((o[0], strip(o[1])))
    o = C('POST', '/recipes/scale/order', {'name': 'Ann Sample wedding', 'subtractOnHand': True, 'holdId': ha, 'lines': [{'itemId': 953601, 'portions': 10}]})
    r.append((o[0], strip(o[1])))
    o = C('POST', '/recipes/scale/order', {'subtractOnHand': False, 'lines': [{'itemId': 953601, 'portions': 2}]})
    r.append((o[0], strip(o[1])))

    # ---- standing order up to par counts holds
    so = C('POST', '/standing-orders', {'supplierId': 953401, 'name': 'B3 weekly', 'dow': 1, 'mode': 'par', 'lines': [{'ingredientId': 953501, 'qty': 1}, {'ingredientId': 953504, 'qty': 1}]})
    r.append(so[0])
    r.append([(x['name'], [(l['name'], l['qty']) for l in x['lines']]) for x in C('GET', '/standing-orders')[1] if x['name'] == 'B3 weekly'])

    # ---- hold B today: used takes it off stock; A in the future can't be used yet
    b = C('POST', '/catering-holds', {'name': 'Pat Example lunch', 'eventDate': D(0), 'lines': [{'ingredientId': 953502, 'qty': 300}, {'ingredientId': 953503, 'qty': 2}]})
    r.append((b[0], strip(b[1]))); hb = b[1]['id']
    r.append(S('GET', '/catering-holds'))
    r.append(S('POST', f'/catering-holds/{ha}/used', {}))
    r.append(S('POST', f'/catering-holds/{hb}/used', {}, aj)[0])
    r.append(S('POST', f'/catering-holds/{hb}/used', {}, pj))
    r.append(S('POST', f'/catering-holds/{hb}/used', {}))
    r.append(S('POST', f'/catering-holds/{hb}/release', {}))
    r.append(S('POST', '/catering-holds/99999999/release', {}))
    r.append(S('POST', '/catering-holds/99999999/used', {}))
    r.append(q(lab, "SELECT COUNT(*) FROM ingredient_moves WHERE reason = 'catering' AND ingredient_id = 953502"))
    r.append(ING())

    # ---- release A: everything is available again
    r.append(S('POST', f'/catering-holds/{ha}/release', {}))
    r.append(S('POST', f'/catering-holds/{ha}/release', {}))
    r.append(ING()); r.append(SUGG())
    r.append([q(lab, f"SELECT low_alerted FROM ingredients WHERE id = {i}") for i in (953501, 953502, 953504)])

    # ---- holds left after their event let go on their own 2 days later
    hc = C('POST', '/catering-holds', {'name': 'Old party', 'eventDate': D(1), 'lines': [{'ingredientId': 953504, 'qty': 5}]})[1]['id']
    hd = C('POST', '/catering-holds', {'name': 'Yesterday party', 'eventDate': D(1), 'lines': [{'ingredientId': 953504, 'qty': 6}]})[1]['id']
    he = C('POST', '/catering-holds', {'name': 'Next week party', 'eventDate': D(7), 'lines': [{'ingredientId': 953501, 'qty': 1000}]})[1]['id']
    own(lab, f"UPDATE catering_holds SET event_date = '{D(-2)}' WHERE id = {hc}")
    own(lab, f"UPDATE catering_holds SET event_date = '{D(-1)}' WHERE id = {hd}")
    r.append(ING())
    r.append(S('POST', '/catering-holds/check', {}))
    r.append(S('POST', '/catering-holds/check', {})[1]['released'])
    r.append(S('POST', '/catering-holds/check', {}, aj)[0])
    r.append(S('POST', f'/catering-holds/{hd}/used', {}))
    r.append(S('GET', '/catering-holds'))
    r.append([q(lab, f"SELECT COUNT(*) FROM audit WHERE action = '{x}'") for x in ('catering.hold', 'catering.hold_release', 'catering.hold_used', 'catering.hold_expired', 'ingredient.catering')])
    r.append(q(lab, "SELECT detail FROM audit WHERE action = 'ingredient.catering' ORDER BY id LIMIT 1"))
    r.append(q(lab, f"SELECT status FROM catering_holds WHERE id = {he}"))

    # ---- planned price changes: checks
    r.append(S('GET', '/price-schedule'))
    nowp = C('GET', '/price-schedule')[1]['now']
    for body in [{}, {'date': D(1), 'time': '25:00', 'itemId': 953601, 'newCents': 1650}, {'date': D(1), 'time': '9:00', 'itemId': 953601, 'newCents': 1650},
                 {'date': '2026-02-30', 'time': '09:00', 'itemId': 953601, 'newCents': 1650}, {'date': D(-1), 'time': '09:00', 'itemId': 953601, 'newCents': 1650},
                 {'date': D(400), 'time': '09:00', 'itemId': 953601, 'newCents': 1650}, {'date': D(1), 'time': '09:00', 'itemId': 953601},
                 {'date': D(1), 'time': '09:00', 'itemId': 99999999, 'newCents': 100}, {'date': D(1), 'time': '09:00', 'itemId': 953601, 'newCents': 1500},
                 {'date': D(1), 'time': '09:00', 'itemId': 953601, 'newCents': -5}, {'date': D(1), 'time': '09:00', 'itemId': 953601, 'newCents': 12.5},
                 {'date': D(1), 'time': '09:00', 'scope': 'category', 'category': 'B3 Starters', 'mode': 'pct', 'amount': 0},
                 {'date': D(1), 'time': '09:00', 'scope': 'category', 'category': 'B3 Nothing', 'mode': 'pct', 'amount': 5},
                 {'date': D(1), 'time': '09:00', 'scope': 'everything', 'mode': 'pct', 'amount': 5},
                 {'date': nowp[:10], 'time': nowp[11:], 'itemId': 953601, 'newCents': 1650}]:
        r.append(S('POST', '/price-schedule', body))
    r.append(S('POST', '/price-schedule', {'date': D(1), 'time': '09:00', 'itemId': 953601, 'newCents': 1650}, pj)[0])
    r.append(S('GET', '/price-schedule', None, aj)[0])

    s1 = C('POST', '/price-schedule', {'date': D(1), 'time': '10:00', 'itemId': 953601, 'newCents': 1650})
    r.append((s1[0], strip(s1[1]))); s1 = s1[1]['id']
    r.append(S('POST', '/price-schedule', {'date': D(2), 'time': '10:00', 'scope': 'items', 'itemIds': [953601, 953602], 'mode': 'cents', 'amount': 50}))
    s2 = C('POST', '/price-schedule', {'date': D(2), 'time': '09:30', 'scope': 'category', 'category': 'B3 Starters', 'mode': 'pct', 'amount': 10, 'round': '0.05'})
    r.append((s2[0], strip(s2[1]))); s2 = s2[1]['id']
    s3 = C('POST', '/price-schedule', {'date': D(1), 'time': '11:00', 'itemId': 953602, 'newCents': 950})
    r.append((s3[0], strip(s3[1]))); s3 = s3[1]['id']
    r.append(S('POST', f'/price-schedule/{s3}/cancel', {}, pj)[0])
    r.append(S('POST', f'/price-schedule/{s3}/cancel', {}))
    r.append(S('POST', f'/price-schedule/{s3}/cancel', {}))
    r.append(S('POST', '/price-schedule/99999999/cancel', {}))
    s4 = C('POST', '/price-schedule', {'date': D(3), 'time': '08:15', 'itemId': 953602, 'newCents': 990})[1]['id']
    # bread's price is changed by hand, the tart is taken off the menu
    own(lab, "UPDATE menu_items SET price_cents = 450 WHERE id = 953604")
    own(lab, "UPDATE menu_items SET active = 0 WHERE id = 953602")
    r.append(S('GET', '/price-schedule'))
    r.append(S('POST', '/price-schedule/check', {})[1]['applied'])
    own(lab, f"UPDATE price_schedules SET start_local = '2000-01-01 00:00' WHERE id IN ({s1}, {s2}, {s4})")
    r.append(S('POST', '/price-schedule/check', {}, pj)[0])
    r.append(S('POST', '/price-schedule/check', {}))
    r.append(S('POST', '/price-schedule/check', {})[1]['applied'])
    r.append([q(lab, f"SELECT price_cents FROM menu_items WHERE id = {i}") for i in (953601, 953602, 953603, 953604)])
    r.append(q(lab, "SELECT COUNT(*) FROM price_changes WHERE item_id BETWEEN 953601 AND 953604 AND batch IS NOT NULL"))
    r.append(q(lab, "SELECT COUNT(*) FROM price_changes WHERE item_id = 953604 AND batch IS NULL"))
    hist = C('GET', '/price-plan/history')[1]['batches']
    r.append(strip([g for g in hist if any(i['name'].startswith('B3 ') for i in g['items'])]))
    res_ = C('GET', '/price-desk/results')[1]['changes']
    r.append(strip(sorted([(c['name'], c['oldCents'], c['newCents'], c['canPutBack']) for c in res_ if c['name'].startswith('B3 ')])))
    r.append([q(lab, f"SELECT COUNT(*) FROM audit WHERE action = '{x}'") for x in ('menu.price_plan', 'menu.price_schedule', 'menu.price_schedule_cancel', 'menu.price_schedule_skip')])
    r.append(q(lab, "SELECT detail FROM audit WHERE action = 'menu.price_plan' ORDER BY id LIMIT 1"))
    r.append(q(lab, "SELECT user_name FROM audit WHERE action = 'menu.price_plan' ORDER BY id LIMIT 1"))
    # a planned batch can be undone like any other
    qb = q(lab, "SELECT batch FROM price_changes WHERE item_id = 953601 AND batch IS NOT NULL")
    r.append(S('POST', f'/price-plan/undo/{qb}', {}))
    r.append(q(lab, "SELECT price_cents FROM menu_items WHERE id = 953601"))
    # after the dish is planned again
    r.append(S('POST', '/price-schedule', {'date': D(5), 'time': '07:45', 'itemId': 953601, 'newCents': 1700})[0])

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
