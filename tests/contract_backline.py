"""backline.js vs backline.go (round 40): repeat no-show flags and the online booking block, donation and sponsorship
requests, ingredient substitutions with allergen warnings, utility meters, and supplier contracts."""
import re, datetime, uuid
from contractlib import *
from tablekit import *

JN, JG = '/tmp/j40b_n', '/tmp/j40b_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Kim Backline', 'staff', '5881'), ('Lou Backline', 'manager', '5882')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    for who, pin in [('kim', '5881'), ('lou', '5882')]:
        JAR[(lab, who)] = f'/tmp/j40b_{lab}_{who}'; login(base, pin, JAR[(lab, who)])

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'customerId', 'bookingId', 'code', 'poId', 'supplierId', 'email')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
utc = lambda mins=0: (datetime.datetime.now(datetime.UTC).replace(tzinfo=None) + datetime.timedelta(minutes=mins)).strftime('%Y-%m-%d %H:%M:%S')
tag = uuid.uuid4().hex[:8]

GETS = ['/api/staff/no-shows', '/api/staff/no-show-flags', '/api/staff/donations', '/api/staff/substitutions', '/api/staff/meters', '/api/staff/supplier-contracts']
for p in GETS: same_get(p, JN, JG)

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    kj, lj = JAR[(lab, 'kim')], JAR[(lab, 'lou')]
    today = C('GET', '/mod?days=1')[1]['days'][0]['day']
    D = lambda n: (datetime.date.fromisoformat(today) + datetime.timedelta(days=n)).isoformat()

    # ---- repeat no-shows
    CJ1, CJ2 = f'/tmp/j40b_c1_{lab}', f'/tmp/j40b_c2_{lab}'
    call(base, 'POST', '/api/c/register', {'name': 'Nora Noshow', 'email': f'nora-{lab}-{tag}@example.com', 'password': 'Correct-Horse-42', 'phone': '555-777-2000'}, jar=CJ1)
    call(base, 'POST', '/api/c/register', {'name': 'Paul Prompt', 'email': f'paul-{lab}-{tag}@example.com', 'password': 'Correct-Horse-42'}, jar=CJ2)
    cn = q(lab, f"SELECT id FROM customers WHERE email = 'nora-{lab}-{tag}@example.com'")
    cp = q(lab, f"SELECT id FROM customers WHERE email = 'paul-{lab}-{tag}@example.com'")
    own(lab, "DELETE FROM bookings")
    for i, (c, n, st) in enumerate([(cn, -40, 'noshow'), (cn, -20, 'noshow'), (cn, -400, 'noshow'), (cn, -10, 'done'), (cp, -15, 'noshow'), (cp, -5, 'done'), (cp, -3, 'cancelled'), (cn, 2, 'booked'), (cp, 3, 'booked')]):
        own(lab, f"INSERT INTO bookings (id, customer_id, start_local, party_size, status) VALUES ({940001 + i}, {c}, '{D(n)} 19:00', {2 + i % 3}, '{st}')")
    r.append(S('GET', '/no-shows'))
    r.append(S('GET', '/no-shows?days=900')[1]['days'])
    r.append(S('GET', '/no-shows?days=730')[1]['totals'])
    flags = C('GET', '/no-show-flags', j=kj)[1]
    r.append((flags['flagAt'], flags['customers'].get(str(cn)), str(cp) in flags['customers']))
    r.append(S('GET', '/no-shows', j=kj)[0])
    C('PUT', '/settings', {'booking_enabled': '1', 'booking_days': '1111111', 'booking_open': '18:00', 'booking_close': '21:00', 'booking_capacity': 5, 'booking_slot_minutes': 30})
    r.append(call(base, 'POST', '/api/c/bookings', {'date': D(4), 'time': '18:00'}, jar=CJ1)[0])
    C('PUT', '/settings', {'noshow_block': '1'})
    r.append(call(base, 'POST', '/api/c/bookings', {'date': D(4), 'time': '18:30'}, jar=CJ1))
    r.append(call(base, 'POST', '/api/c/bookings', {'date': D(4), 'time': '18:30'}, jar=CJ2)[0])
    C('PUT', '/settings', {'noshow_flag_count': 0})
    r.append(call(base, 'POST', '/api/c/bookings', {'date': D(4), 'time': '19:00'}, jar=CJ1)[0])
    r.append(S('GET', '/no-show-flags'))
    r.append(S('GET', '/no-shows')[1]['totals'])
    C('PUT', '/settings', {'noshow_flag_count': 1, 'noshow_block': '0'})
    d = C('GET', '/no-shows')[1]
    r.append((d['flagAt'], d['block'], [(g['name'], g['flagged'], g['upcoming']) for g in d['guests']], [(u['name'], u['noShows']) for u in d['upcoming']]))

    # ---- donations
    C('PUT', '/settings', {'donation_budget_cents': 5000})
    r.append(S('POST', '/donations', {'org': ''}))
    r.append(S('POST', '/donations', {'org': 'PTA', 'eventDay': '2026-02-30'}))
    d1 = C('POST', '/donations', {'org': 'Lincoln PTA', 'contact': 'pta@example.com', 'eventDay': D(20), 'ask': 'Gift card for the raffle'})[1]['id']
    d2 = C('POST', '/donations', {'org': 'Little League', 'ask': 'Team sponsorship'})[1]['id']
    d3 = C('POST', '/donations', {'org': 'Food bank', 'eventDay': D(5)})[1]['id']
    d4 = C('POST', '/donations', {'org': 'Spam ask'})[1]['id']
    r.append(S('POST', '/donations', {'org': 'x'}, j=kj)[0])
    r.append(S('POST', f'/donations/{d1}/fulfil', {'kind': 'gift_card', 'valueCents': 2500}))
    r.append(S('POST', f'/donations/{d1}/decide', {'approve': True}))
    r.append(S('POST', f'/donations/{d1}/decide', {'approve': False}))
    C('POST', f'/donations/{d2}/decide', {'approve': True, 'note': 'Banner on the field'}, lj)
    C('POST', f'/donations/{d3}/decide', {'approve': True})
    C('POST', f'/donations/{d4}/decide', {'approve': False, 'note': 'Not local'})
    r.append(S('POST', f'/donations/{d1}/fulfil', {'kind': 'gift_card', 'valueCents': 0}))
    x = C('POST', f'/donations/{d1}/fulfil', {'kind': 'gift_card', 'valueCents': 2500}, lj)
    r.append((x[0], bool(x[1].get('code'))))
    code = x[1].get('code')
    r.append(q(lab, f"SELECT initial_cents FROM gift_cards WHERE code = '{code}'"))
    r.append(S('POST', f'/donations/{d2}/fulfil', {'kind': 'cash', 'valueCents': 3000}, lj))
    r.append(S('POST', f'/donations/{d2}/fulfil', {'kind': 'cash', 'valueCents': 3000}))
    r.append(S('POST', f'/donations/{d2}/fulfil', {'kind': 'cash', 'valueCents': 3000}))
    own(lab, f"UPDATE gift_cards SET balance_cents = 1000 WHERE code = '{code}'")
    r.append(S('DELETE', f'/donations/{d3}'))
    r.append(S('DELETE', f'/donations/{d4}')[0])
    r.append(S('DELETE', '/donations/99999999')[0])
    r.append(S('GET', '/donations'))
    r.append(S('GET', '/donations?year=2019')[1]['counts'])

    # ---- substitutions
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents) VALUES (940211, 'BL Butter', 'lb', 400), (940212, 'BL Milk', 'gal', 350), (940213, 'BL Basil', 'oz', 90)")
    own(lab, "INSERT INTO menu_items (id, name, category, price_cents, allergens) VALUES (940201, 'BL Pancakes', 'BL Brunch', 1100, '[\"eggs\",\"milk\",\"wheat\"]'), (940202, 'BL Grilled fish', 'BL Mains', 2400, '[\"fish\"]'), (940203, 'BL Pesto', 'BL Mains', 1800, '[\"tree nuts\"]')")
    own(lab, "INSERT INTO item_recipes (item_id, ingredient_id, qty) VALUES (940201, 940211, 0.1), (940202, 940211, 0.2), (940203, 940213, 2)")
    r.append(S('POST', '/substitutions', {'ingredientId': 940211, 'subName': 'Margarine'}, j=kj)[0])
    r.append(S('POST', '/substitutions', {'ingredientId': 99999999, 'subName': 'x'}))
    r.append(S('POST', '/substitutions', {'ingredientId': 940211, 'subName': ''}))
    r.append(S('POST', '/substitutions', {'ingredientId': 940211, 'subName': 'Ghee', 'addsAllergens': ['glitter']}))
    r.append(S('POST', '/substitutions', {'ingredientId': 940211, 'subName': 'Ghee', 'untilDay': D(-1)}))
    s1 = C('POST', '/substitutions', {'ingredientId': 940211, 'subName': 'Margarine (soy)', 'addsAllergens': ['soy', 'milk', 'soy'], 'note': 'Truck late', 'untilDay': D(2)}, lj)[1]['id']
    r.append(S('POST', '/substitutions', {'ingredientId': 940211, 'subName': 'Ghee'}))
    s2 = C('POST', '/substitutions', {'ingredientId': 940213, 'subName': 'Spinach'})[1]['id']
    s3 = C('POST', '/substitutions', {'ingredientId': 940212, 'subName': 'Oat milk', 'untilDay': D(0)})[1]['id']
    d = C('GET', '/substitutions', j=kj)[1]
    r.append((strip([x for x in d['active'] if x['ingredient'].startswith('BL')]), d['allergens']))
    r.append(S('POST', f'/substitutions/{s2}/end', {}, j=kj)[0])
    r.append(S('POST', f'/substitutions/{s2}/end', {}))
    r.append(S('POST', f'/substitutions/{s2}/end', {}))
    own(lab, f"UPDATE substitutions SET until_day = '{D(-1)}' WHERE id = {s3}")
    d = C('GET', '/substitutions')[1]
    r.append(([x['subName'] for x in d['active'] if x['ingredient'].startswith('BL')], strip([x for x in d['past'] if x['ingredient'].startswith('BL')])))
    r.append(S('POST', '/substitutions', {'ingredientId': 940213, 'subName': 'Arugula'})[0])

    # ---- utility meters
    r.append(S('POST', '/meters', {'name': '', 'kind': 'electric', 'unit': 'kWh'}))
    r.append(S('POST', '/meters', {'name': 'Main', 'kind': 'solar', 'unit': 'kWh'}))
    r.append(S('POST', '/meters', {'name': 'Main', 'kind': 'electric', 'unit': 'kWh'}, j=kj)[0])
    m1 = C('POST', '/meters', {'name': 'BL Main power', 'kind': 'electric', 'unit': 'kWh', 'costPerUnitCents': 14.5})[1]['id']
    m2 = C('POST', '/meters', {'name': 'BL Water', 'kind': 'water', 'unit': 'gal', 'active': False})[1]['id']
    for i, (n, v) in enumerate([(-40, 1000), (-30, 1100), (-20, 1200), (-10, 1310), (-5, 1450)]):
        own(lab, f"INSERT INTO orders (id, number, status, subtotal_cents, total_cents, created_by, created_at, paid_at) VALUES ({940301 + i}, {9301 + i}, 'paid', 1000, 1000, 1, '{D(n)} 18:00:00', '{D(n)} 18:30:00')")
        x = C('POST', f'/meters/{m1}/readings', {'day': D(n), 'value': v}, kj)
        r.append(x[0])
    r.append(S('POST', f'/meters/{m1}/readings', {'day': D(-25), 'value': 1050}, kj))
    r.append(S('POST', f'/meters/{m1}/readings', {'day': D(-25), 'value': 1250}, kj))
    r.append(S('POST', f'/meters/{m1}/readings', {'day': D(1), 'value': 2000}, kj))
    r.append(S('POST', f'/meters/{m1}/readings', {'day': 'today', 'value': 2000}, kj))
    r.append(S('POST', f'/meters/{m2}/readings', {'day': D(0), 'value': 5}, kj))
    r.append(S('POST', f'/meters/{m1}/readings', {'day': D(-5), 'value': 1700}, kj)[1]['last'])
    r.append(S('GET', '/meters'))
    rid = q(lab, f"SELECT id FROM meter_readings WHERE meter_id = {m1} AND day = '{D(-10)}'")
    r.append(S('DELETE', f'/meter-readings/{rid}', j=kj)[0])
    r.append(S('DELETE', f'/meter-readings/{rid}'))
    r.append(S('PUT', f'/meters/{m2}', {'name': 'BL Water', 'kind': 'water', 'unit': 'gal', 'costPerUnitCents': 1}))
    r.append(S('PUT', '/meters/99999999', {'name': 'x', 'kind': 'water', 'unit': 'gal'})[0])
    d = C('GET', '/meters')[1]
    r.append((d['spikes'], d['costPerDayCents'], strip(d['meters'])))

    # ---- supplier contracts
    own(lab, "INSERT INTO suppliers (id, name) VALUES (940401, 'BL Produce Co'), (940402, 'BL Dairy')")
    own(lab, f"INSERT INTO purchase_orders (id, supplier_id, status, received_at) VALUES (940411, 940401, 'received', '{D(-3)} 15:00:00'), (940412, 940401, 'received', '{D(-60)} 15:00:00'), (940413, 940401, 'sent', NULL), (940414, 940402, 'received', '{D(-2)} 15:00:00')")
    own(lab, "INSERT INTO po_lines (po_id, ingredient_id, qty, cost_cents, received_qty) VALUES (940411, 940213, 10, 120, 8), (940411, 940212, 4, 350, NULL), (940412, 940213, 10, 150, 10), (940413, 940213, 5, 200, NULL), (940414, 940212, 6, 500, 6)")
    good = {'supplierId': 940401, 'title': 'BL Produce 2027', 'startsOn': D(-30), 'endsOn': D(20), 'noticeDays': 30, 'note': 'Fixed herbs', 'prices': [{'ingredientId': 940213, 'cents': 100}, {'ingredientId': 940212, 'cents': 350}]}
    r.append(S('POST', '/supplier-contracts', {**good, 'endsOn': D(-31)}))
    r.append(S('POST', '/supplier-contracts', {**good, 'supplierId': 99999999}))
    r.append(S('POST', '/supplier-contracts', {**good, 'prices': [{'ingredientId': 940213, 'cents': 1}, {'ingredientId': 940213, 'cents': 2}]}))
    r.append(S('POST', '/supplier-contracts', {**good, 'prices': [{'ingredientId': 99999999, 'cents': 1}]}))
    r.append(S('POST', '/supplier-contracts', {**good, 'startsOn': 'soon'}))
    r.append(S('POST', '/supplier-contracts', good, j=kj)[0])
    k1 = C('POST', '/supplier-contracts', good, lj)[1]['id']
    k2 = C('POST', '/supplier-contracts', {'supplierId': 940402, 'title': 'BL Dairy year', 'startsOn': D(-200), 'endsOn': D(165), 'noticeDays': 30, 'prices': [{'ingredientId': 940212, 'cents': 450}]})[1]['id']
    k3 = C('POST', '/supplier-contracts', {'supplierId': 940402, 'title': 'BL Dairy next', 'startsOn': D(166), 'endsOn': D(530)})[1]['id']
    k4 = C('POST', '/supplier-contracts', {'supplierId': 940401, 'title': 'BL Old deal', 'startsOn': D(-400), 'endsOn': D(-31)})[1]['id']
    r.append(S('GET', '/supplier-contracts'))
    r.append(S('PUT', f'/supplier-contracts/{k2}', {'supplierId': 940402, 'title': 'BL Dairy year', 'startsOn': D(-200), 'endsOn': D(10), 'noticeDays': 14, 'prices': [{'ingredientId': 940212, 'cents': 520}]}, lj))
    r.append(S('DELETE', f'/supplier-contracts/{k4}', j=lj)[0])
    r.append(S('DELETE', f'/supplier-contracts/{k4}'))
    r.append(S('PUT', '/supplier-contracts/99999999', good)[0])
    d = C('GET', '/supplier-contracts')[1]
    r.append((d['expiring'], d['overCents'], [(c['title'], c['status'], c['daysLeft'], c['overCents'], len(c['prices'])) for c in d['contracts']]))
    r.append(S('GET', '/supplier-contracts', j=kj)[0])

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
