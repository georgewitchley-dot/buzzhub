"""pricedesk.js vs pricedesk.go: the price increase planner (preview, apply as a batch, history, undo) and the Google
reviews desk (setup without a key, the owner-only key, reply drafts, marking replied). Google itself is never called:
the place ID and key are never both set while the desk is read."""
import re, datetime, json
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jpd_n', '/tmp/jpd_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Kim Pricedesk', 'staff', '5891'), ('Lou Pricedesk', 'manager', '5892')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    for who, pin in [('kim', '5891'), ('lou', '5892')]:
        JAR[(lab, who)] = f'/tmp/jpd_{lab}_{who}'; login(base, pin, JAR[(lab, who)])

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def qs(lab, sql):
    if lab == 'node': return '\n'.join('|'.join('' if v is None else str(v) for v in row.values()) for row in sqlite(sql))
    return pg(sql)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}')
IDS = ('id', 'batch', 'itemId', 'item_id')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
utc = lambda days=0: (datetime.datetime.now(datetime.UTC).replace(tzinfo=None) + datetime.timedelta(days=days)).strftime('%Y-%m-%d %H:%M:%S')

GETS = ['/api/staff/price-plan/history', '/api/staff/reviews-desk/setup', '/api/staff/reviews-desk', '/api/staff/reviews-desk/replied']
for p in GETS: same_get(p, JN, JG)

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    kj, lj = JAR[(lab, 'kim')], JAR[(lab, 'lou')]

    # ---- data: only our dishes are on the menu
    own(lab, "UPDATE menu_items SET active = 0")
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents) VALUES (940501, 'PD Beef', 'lb', 650), (940502, 'PD Bun', 'ea', 45), (940503, 'PD Coffee', 'oz', 30.5)")
    own(lab, "INSERT INTO menu_items (id, name, category, price_cents) VALUES (940511, 'PD Burger', 'PD Mains', 1450), (940512, 'PD Double', 'PD Mains', 1899), "
             "(940513, 'PD Latte', 'PD Drinks', 475), (940514, 'PD Water', 'PD Drinks', 0), (940515, 'PD Soup', 'PD Mains', 1299)")
    own(lab, "INSERT INTO item_recipes (item_id, ingredient_id, qty) VALUES (940511, 940501, 0.4), (940511, 940502, 1), (940512, 940501, 0.75), (940512, 940502, 1), (940513, 940503, 2)")
    for i, (d, items) in enumerate([(-2, [(940511, 3, 1450), (940513, 2, 475)]), (-10, [(940511, 1, 1300), (940512, 2, 1899)]), (-20, [(940513, 5, 400)]), (-45, [(940511, 9, 1450)])]):
        own(lab, f"INSERT INTO orders (id, number, status, subtotal_cents, total_cents, created_by, created_at, paid_at) VALUES ({940521 + i}, {9521 + i}, 'paid', 1000, 1000, 1, '{utc(d)}', '{utc(d)}')")
        for it, qty, pc in items:
            own(lab, f"INSERT INTO order_items (order_id, item_id, name, qty, price_cents) VALUES ({940521 + i}, {it}, 'x', {qty}, {pc})")
    own(lab, f"INSERT INTO orders (id, number, status, subtotal_cents, total_cents, created_by, created_at, paid_at) VALUES (940529, 9529, 'void', 1000, 1000, 1, '{utc(-1)}', '{utc(-1)}')")
    own(lab, "INSERT INTO order_items (order_id, item_id, name, qty, price_cents) VALUES (940529, 940511, 'x', 50, 1450)")

    # ---- preview: checks
    good = {'scope': 'all', 'mode': 'pct', 'amount': 5}
    r.append(S('POST', '/price-plan/preview', good, j=kj)[0])
    r.append(S('POST', '/price-plan/preview', {**good, 'scope': 'some'})[0])
    r.append(S('POST', '/price-plan/preview', {**good, 'amount': 60}))
    r.append(S('POST', '/price-plan/preview', {**good, 'amount': -51}))
    r.append(S('POST', '/price-plan/preview', {**good, 'mode': 'cents', 'amount': 12.5}))
    r.append(S('POST', '/price-plan/preview', {**good, 'mode': 'cents', 'amount': 1001}))
    r.append(S('POST', '/price-plan/preview', {**good, 'amount': 0}))
    r.append(S('POST', '/price-plan/preview', {**good, 'scope': 'category'}))
    r.append(S('POST', '/price-plan/preview', {**good, 'scope': 'category', 'category': 'Nope'}))
    r.append(S('POST', '/price-plan/preview', {**good, 'scope': 'items'}))
    r.append(S('POST', '/price-plan/preview', {**good, 'scope': 'items', 'itemIds': [99999999]}))
    r.append(S('POST', '/price-plan/preview', {**good, 'round': '0.10'})[0])
    # ---- preview: answers
    r.append(S('POST', '/price-plan/preview', good, j=lj))
    r.append(S('POST', '/price-plan/preview', {'scope': 'category', 'category': 'PD Mains', 'mode': 'pct', 'amount': 7.5, 'round': '0.25'}))
    r.append(S('POST', '/price-plan/preview', {'scope': 'items', 'itemIds': [940511, 940513, 940514], 'mode': 'cents', 'amount': 50, 'round': '0.99'}))
    r.append(S('POST', '/price-plan/preview', {'scope': 'all', 'mode': 'pct', 'amount': -10, 'round': '0.05'}))
    r.append(S('POST', '/price-plan/preview', {'scope': 'all', 'mode': 'cents', 'amount': -600}))
    r.append(S('POST', '/price-plan/preview', {'scope': 'all', 'mode': 'pct', 'amount': 3.3, 'round': 'none'})[1]['totals'])

    # ---- apply
    plan = {'scope': 'category', 'category': 'PD Mains', 'mode': 'pct', 'amount': 4, 'round': '0.25'}
    r.append(S('POST', '/price-plan/apply', plan, j=lj)[0])
    r.append(S('POST', '/price-plan/apply', {'scope': 'items', 'itemIds': [940515], 'mode': 'cents', 'amount': 1, 'round': '0.99'}))
    x = C('POST', '/price-plan/apply', plan)
    r.append((x[0], strip(x[1]), bool(re.fullmatch(r'[a-f0-9]{12}', x[1].get('batch', '')))))
    b1 = x[1]['batch']
    r.append(qs(lab, "SELECT id, price_cents FROM menu_items WHERE id >= 940511 AND id <= 940515 ORDER BY id"))
    r.append(qs(lab, "SELECT item_id, old_cents, new_cents, CASE WHEN user_id IS NULL THEN 0 ELSE 1 END FROM price_changes WHERE item_id >= 940511 ORDER BY id"))
    x = C('POST', '/price-plan/apply', {'scope': 'items', 'itemIds': [940513], 'mode': 'cents', 'amount': 25}, lj)
    r.append(x[0])
    b2 = C('POST', '/price-plan/apply', {'scope': 'items', 'itemIds': [940513, 940511], 'mode': 'cents', 'amount': 25})[1]['batch']
    r.append(S('GET', '/price-plan/history', j=lj))
    r.append(S('GET', '/price-plan/history', j=kj)[0])
    # someone edits the burger by hand, then the first batch is undone
    own(lab, "UPDATE menu_items SET price_cents = 1600 WHERE id = 940511")
    r.append(S('POST', f'/price-plan/undo/{b1}', {}, j=lj)[0])
    r.append(S('POST', f'/price-plan/undo/{b1}', {}))
    r.append(S('POST', f'/price-plan/undo/{b1}', {}))
    r.append(S('POST', '/price-plan/undo/abcdefabcdef', {}))
    r.append(S('POST', '/price-plan/undo/zzz', {})[0])
    r.append(qs(lab, "SELECT id, price_cents FROM menu_items WHERE id >= 940511 AND id <= 940515 ORDER BY id"))
    r.append(S('POST', f'/price-plan/undo/{b2}', {}))
    d = C('GET', '/price-plan/history')[1]
    r.append(strip(d))
    r.append([(c['name'], c['old_cents'], c['new_cents']) for c in C('GET', '/office/prices')[1]['changes'] if c['name'].startswith('PD')])
    r.append(qs(lab, "SELECT action, detail FROM audit WHERE action LIKE 'menu.price%' ORDER BY id"))

    # ---- Google reviews desk
    r.append(S('GET', '/reviews-desk'))
    r.append(S('GET', '/reviews-desk', j=kj)[0])
    r.append(S('PUT', '/reviews-desk/key', {'key': 'AIzaTestKeyTestKeyTestKeyTestKey1234567'}, j=lj)[0])
    r.append(S('PUT', '/reviews-desk/key', {'key': 'short'}))
    r.append(S('PUT', '/reviews-desk/key', {'key': 'AIzaTestKeyTestKey TestKeyTestKey1234567'}))
    r.append(S('PUT', '/reviews-desk/key', {'key': '  AIzaTestKeyTestKeyTestKeyTestKey1234567  '}))
    r.append(S('GET', '/reviews-desk/setup', j=lj))
    r.append(S('GET', '/reviews-desk'))
    st = C('GET', '/settings', j=kj)[1]
    r.append(('google_places_key' in st, 'AIzaTestKeyTestKeyTestKeyTestKey1234567' in str(st), st.get('google_place_id')))
    r.append(qs(lab, "SELECT name, value FROM pricedesk_secrets"))
    r.append(S('PUT', '/reviews-desk/key', {'key': ''}))
    r.append(S('PUT', '/settings', {'google_place_id': 'ChIJ bad id'}))
    r.append(S('PUT', '/settings', {'google_place_id': ' ChIJN1t_tDeuEmsRUsoyG83frY4 '}, j=lj)[0])
    r.append(C('GET', '/settings', j=kj)[1].get('google_place_id'))
    r.append(S('GET', '/reviews-desk'))
    r.append(S('GET', '/reviews-desk/setup'))
    # drafts
    C('PUT', '/settings', {'business_name': 'Pat\'s Diner'})
    for b in [{'author': '  Jane Q Public ', 'rating': 5, 'text': 'Great burgers'}, {'author': 'Raj', 'rating': 4}, {'rating': 3, 'text': 'Slow'}, {'author': 'Moe', 'rating': 2}, {'author': 'Al', 'rating': 1, 'text': 'Cold food'}]:
        r.append(S('POST', '/reviews-desk/draft', b, j=lj))
    C('PUT', '/settings', {'business_phone': '555-010-2000'})
    r.append(S('POST', '/reviews-desk/draft', {'author': 'Al', 'rating': 1}))
    r.append(S('POST', '/reviews-desk/draft', {'author': 'Al', 'rating': 0}))
    r.append(S('POST', '/reviews-desk/draft', {'author': 'Al', 'rating': 6}))
    r.append(S('POST', '/reviews-desk/draft', {'author': 'Al'})[0])
    r.append(S('POST', '/reviews-desk/draft', {'rating': 5}, j=kj)[0])
    # marking replied
    r.append(S('POST', '/reviews-desk/replied', {'reviewKey': '', 'reply': 'x'}))
    r.append(S('POST', '/reviews-desk/replied', {'reviewKey': 'places/X/reviews/1', 'reply': 'Thanks!'}, j=kj)[0])
    r.append(S('POST', '/reviews-desk/replied', {'reviewKey': 'places/X/reviews/1', 'reply': ' Thanks Jane! '}, j=lj))
    r.append(S('POST', '/reviews-desk/replied', {'reviewKey': 'places/X/reviews/2'}))
    r.append(S('POST', '/reviews-desk/replied', {'reviewKey': 'places/X/reviews/1', 'reply': 'Thanks again'}))
    r.append(sorted(json.dumps(x, sort_keys=True) for x in strip(C('GET', '/reviews-desk/replied')[1])))
    r.append(S('POST', '/reviews-desk/replied', {'reviewKey': 'places/X/reviews/2', 'replied': False}))
    r.append(S('GET', '/reviews-desk/replied'))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
