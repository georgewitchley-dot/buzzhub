"""backroom.js vs backroom.go (round 36): pest control log, driver cash check-out, comp limits per manager,
time-off blackout dates, and holiday / premium pay in payroll."""
import re, datetime
from contractlib import *
from tablekit import *

JN, JG = '/tmp/j36b_n', '/tmp/j36b_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Pia Backroom', 'staff', '5781'), ('Mona Backroom', 'manager', '5782'), ('Dex Backroom', 'staff', '5783')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    for who, pin in [('pia', '5781'), ('mona', '5782'), ('dex', '5783')]:
        JAR[(lab, who)] = f'/tmp/j36b_{lab}_{who}'; login(base, pin, JAR[(lab, who)])

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'userId', 'user_id', 'resolved_by', 'created_by', 'driver_id')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
utc = lambda mins: (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(minutes=mins)).strftime('%Y-%m-%d %H:%M:%S')

GETS = ['/api/staff/pest', '/api/staff/pest/report', '/api/staff/pest/report?from=2020-01-01&to=bad', '/api/staff/driver-cash', '/api/staff/driver-cash?day=2099-01-01',
        '/api/staff/driver-cash?day=nope', '/api/staff/comp-limits', '/api/staff/blackouts', '/api/staff/premium-days']
for p in GETS: same_get(p, JN, JG)

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar, hd=None: call(base, m, '/api/staff' + p, b, jar=j, headers=hd) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j, headers=hd)
    S = lambda m, p, b=None, j=jar, hd=None: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j, hd))
    pj, mj, dj = JAR[(lab, 'pia')], JAR[(lab, 'mona')], JAR[(lab, 'dex')]
    today = C('GET', '/mod?days=1')[1]['days'][0]['day']
    D = lambda n: (datetime.date.fromisoformat(today) + datetime.timedelta(days=n)).isoformat()
    uid = lambda n: q(lab, f"SELECT id FROM users WHERE name = '{n}'")
    pia, mona, dex = uid('Pia Backroom'), uid('Mona Backroom'), uid('Dex Backroom')

    # ---- pest log
    r.append(S('POST', '/pest/sightings', {'area': '', 'pest': 'mice'}, j=pj))
    r.append(S('POST', '/pest/sightings', {'area': 'Dry storage', 'pest': 'dragons'}, j=pj))
    r.append(S('POST', '/pest/sightings', {'area': 'Dry storage', 'pest': 'mice', 'day': D(3)}, j=pj))
    s1 = C('POST', '/pest/sightings', {'area': 'Dry storage', 'pest': 'mice', 'severity': 'high', 'note': 'Droppings by the flour'}, j=pj)[1]['id']
    C('POST', '/pest/sightings', {'area': 'Dish pit', 'pest': 'flies', 'day': D(-2)}, j=pj)
    C('POST', '/pest/sightings', {'area': 'Dry storage', 'pest': 'cockroaches', 'severity': 'medium', 'day': D(-1)})
    r.append(S('GET', '/pest', j=pj)[0])
    r.append(S('POST', f'/pest/sightings/{s1}/resolve', {'resolution': 'x'}, j=pj)[0])
    r.append(S('POST', f'/pest/sightings/{s1}/resolve', {'resolution': ''}))
    r.append(S('POST', f'/pest/sightings/{s1}/resolve', {'resolution': 'Sealed the gap, set traps'}))
    r.append(S('POST', f'/pest/sightings/{s1}/resolve', {'resolution': 'again'}))
    r.append(S('POST', '/pest/sightings/99999999/resolve', {'resolution': 'x'})[0])
    r.append(S('POST', '/pest/visits', {'day': D(-5), 'company': 'Acme Pest', 'nextDue': D(-6)}))
    r.append(S('POST', '/pest/visits', {'day': D(2), 'company': 'Acme Pest'}))
    r.append(S('POST', '/pest/visits', {'day': D(-5), 'company': ''}))
    r.append(S('POST', '/pest/visits', {'day': D(-1), 'company': 'Acme'}, j=pj)[0])
    C('POST', '/pest/visits', {'day': D(-40), 'company': 'Acme Pest', 'technician': 'Lou', 'reportNo': 'R-100', 'findings': 'Activity in dry storage', 'treatments': 'Bait stations x4', 'areas': 'Dry storage, back door', 'nextDue': D(-10)})
    r.append(S('GET', '/pest'))
    v2 = C('POST', '/pest/visits', {'day': D(-3), 'company': 'Acme Pest', 'technician': 'Lou', 'reportNo': 'R-131', 'nextDue': D(27)})[1]['id']
    r.append(S('GET', '/pest'))
    r.append(S('GET', f'/pest/report?from={D(-60)}&to={D(0)}'))
    r.append(S('DELETE', f'/pest/visits/{v2}'))
    r.append(S('DELETE', f'/pest/visits/{v2}')[0])
    r.append(S('GET', '/pest')[1]['status'])

    # ---- driver cash
    r.append(S('POST', '/driver-cash/float', {'userId': dex, 'cents': 2000}))   # not a driver yet
    C('PUT', f'/users/{dex}/driver', {'driver': True})
    for oid, num, method, total, tip, mins in [(936101, 9601, 'cash', 3250, 500, -90), (936102, 9602, 'cash', 1800, 0, -60), (936103, 9603, 'card', 2400, 400, -30)]:
        own(lab, f"INSERT INTO orders (id, number, status, fulfillment, subtotal_cents, tax_cents, total_cents, tip_cents, payment_method, driver_id, delivered_at, paid_at, created_at) VALUES ({oid}, {num}, 'paid', 'delivery', {total - tip}, 0, {total}, {tip}, '{method}', {dex}, '{utc(mins)}', '{utc(mins)}', '{utc(mins - 30)}')")
    r.append(S('GET', '/driver-cash'))
    r.append(S('GET', '/driver-cash', j=pj)[0])
    r.append(S('POST', '/driver-cash/float', {'userId': dex, 'cents': 2000}))
    r.append(S('POST', '/driver-cash/float', {'userId': dex, 'cents': 2000, 'day': D(1)}))
    r.append(S('GET', '/driver-cash'))
    r.append(S('POST', '/driver-cash/settle', {'userId': dex, 'countedCents': 6000}))
    r.append(S('POST', '/driver-cash/settle', {'userId': pia, 'countedCents': 6000}))
    r.append(S('POST', '/driver-cash/settle', {'userId': dex, 'countedCents': 6000, 'note': 'Short a fiver, customer paid exact'}))
    r.append(S('POST', '/driver-cash/settle', {'userId': dex, 'countedCents': 6550}))
    r.append(S('POST', '/driver-cash/float', {'userId': dex, 'cents': 1000}))
    r.append(S('GET', '/driver-cash'))
    sid = C('GET', '/driver-cash')[1]['drivers'][0]['settled']['id']
    r.append(S('DELETE', f'/driver-cash/settle/{sid}'))
    r.append(S('POST', '/driver-cash/settle', {'userId': dex, 'countedCents': 6550}))
    r.append(S('GET', f'/driver-cash?day={D(-1)}'))

    # ---- comp limits
    r.append(S('PUT', '/settings', {'comp_limit_cents': 2000}, j=mj)[0])
    r.append(S('PUT', '/settings', {'comp_limit_cents': 2000})[0])
    r.append(S('PUT', '/settings', {'comp_limit_cents': 2000, 'checkback_minutes': 2}, j=mj)[0])
    item = q(lab, 'SELECT id FROM menu_items WHERE active = 1 ORDER BY id LIMIT 1')
    for oid, num in [(936201, 9621), (936202, 9622), (936203, 9623), (936204, 9624)]:
        own(lab, f"INSERT INTO orders (id, number, status, subtotal_cents, tax_cents, total_cents, created_at) VALUES ({oid}, {num}, 'sent', 3000, 0, 3000, '{utc(-20)}')")
        own(lab, f"INSERT INTO order_items (order_id, item_id, name, qty, price_cents) VALUES ({oid}, {item}, 'Comp test', 1, 3000)")
    r.append(S('POST', '/orders/936201/comp', {'amountCents': 1500, 'reason': 'quality'}, j=mj))
    r.append(S('POST', '/orders/936202/comp', {'amountCents': 1000, 'reason': 'quality'}, j=mj))
    r.append(S('GET', '/comp-limits', j=mj))
    r.append(S('GET', '/comp-limits'))
    r.append(S('GET', '/comp-limits', j=pj)[0])
    r.append(S('POST', '/approve', {'pin': '5782', 'action': 'comp_over'}, j=mj))
    tok = C('POST', '/approve', {'pin': '8642', 'action': 'comp_over'}, j=mj)[1]['token']
    r.append(S('POST', '/orders/936202/comp', {'amountCents': 1000, 'reason': 'quality'}, j=mj, hd={'X-Approval': tok}))
    r.append(S('POST', '/orders/936203/comp', {'amountCents': 100, 'reason': 'quality'}, j=pj))
    dt = C('POST', '/approve', {'pin': '5782', 'action': 'discount'}, j=pj)[1]['token']
    r.append(S('POST', '/orders/936203/comp', {'amountCents': 100, 'reason': 'quality'}, j=pj, hd={'X-Approval': dt}))
    ot = C('POST', '/approve', {'pin': '8642', 'action': 'discount'}, j=pj)[1]['token']
    r.append(S('POST', '/orders/936203/comp', {'amountCents': 100, 'reason': 'quality'}, j=pj, hd={'X-Approval': ot}))
    r.append(S('POST', '/orders/936204/comp', {'amountCents': 2500, 'reason': 'quality'}))  # owner: no limit
    r.append(S('PUT', f'/comp-limits/{mona}', {'cents': 5000}, j=mj)[0])
    r.append(S('PUT', f'/comp-limits/{pia}', {'cents': 5000})[0])
    r.append(S('PUT', f'/comp-limits/{mona}', {'cents': 5000}))
    r.append(S('GET', '/comp-limits'))
    r.append(S('POST', '/orders/936203/comp', {'amountCents': 200, 'reason': 'quality'}, j=mj))
    r.append(S('PUT', f'/comp-limits/{mona}', {'cents': None}))
    r.append(S('GET', '/comp-limits', j=mj))
    r.append(q(lab, "SELECT COUNT(*) FROM void_log WHERE kind = 'comp' AND order_id BETWEEN 936201 AND 936204"))
    C('PUT', '/settings', {'comp_limit_cents': 0})

    # ---- blackout dates
    r.append(S('POST', '/blackouts', {'start': D(10), 'end': D(12), 'reason': 'Holiday weekend'}, j=pj)[0])
    r.append(S('POST', '/blackouts', {'start': D(10), 'end': D(9), 'reason': 'x'}))
    r.append(S('POST', '/blackouts', {'start': D(10), 'end': D(80), 'reason': 'x'}))
    r.append(S('POST', '/blackouts', {'start': D(10), 'end': D(12), 'reason': ''}))
    r.append(S('POST', '/blackouts', {'start': D(-5), 'end': D(-2), 'reason': 'Past'}))
    C('POST', '/blackouts', {'start': D(10), 'end': D(12), 'reason': 'Holiday weekend'})
    b2 = C('POST', '/blackouts', {'start': D(20), 'end': D(20), 'reason': 'Big private event', 'mode': 'flag'}, j=mj)[1]['id']
    r.append(S('POST', '/me/time-off', {'start': D(9), 'end': D(11), 'reason': 'Trip'}, j=pj))
    r.append(S('POST', '/me/time-off', {'start': D(12), 'end': D(12)}, j=pj))
    r.append(S('POST', '/me/time-off', {'start': D(20), 'end': D(21), 'reason': 'Wedding'}, j=pj))
    r.append(S('POST', '/me/time-off', {'start': D(30), 'end': D(30)}, j=pj))
    r.append(S('GET', '/blackouts', j=pj))
    r.append(S('GET', '/blackouts'))
    r.append(S('DELETE', f'/blackouts/{b2}', j=pj)[0])
    r.append(S('DELETE', f'/blackouts/{b2}'))
    r.append(S('DELETE', f'/blackouts/{b2}')[0])
    r.append(S('GET', '/blackouts'))

    # ---- premium pay
    r.append(S('POST', '/premium-days', {'day': D(-2), 'name': 'Founders Day', 'kind': 'multiplier'}, j=mj)[0])
    r.append(S('POST', '/premium-days', {'day': D(-2), 'name': 'Founders Day', 'kind': 'bonus'}))
    r.append(S('POST', '/premium-days', {'day': D(-2), 'name': '', 'kind': 'multiplier'}))
    r.append(S('POST', '/premium-days', {'day': D(-2), 'name': 'Founders Day', 'kind': 'multiplier', 'multiplier': 5}))
    r.append(S('POST', '/premium-days', {'day': D(-2), 'name': 'Founders Day', 'kind': 'multiplier'}))
    r.append(S('POST', '/premium-days', {'day': D(-2), 'name': 'Again', 'kind': 'multiplier'}))
    pd2 = C('POST', '/premium-days', {'day': D(-1), 'name': 'Staff party night', 'kind': 'bonus', 'bonusCents': 2500})[1]['id']
    r.append(S('GET', '/premium-days', j=mj))
    own(lab, f"UPDATE users SET hourly_cents = 1600 WHERE id = {pia}")
    for d, a, b in [(D(-2), '14:00:00', '20:00:00'), (D(-1), '14:00:00', '18:30:00'), (D(-1), '19:00:00', '21:00:00'), (D(-3), '14:00:00', '20:00:00')]:
        own(lab, f"INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) VALUES ({pia}, '{d} {a}', '{d} {b}', 0)")
    pay = C('GET', f'/payroll?from={D(-6)}&to={D(0)}')[1]
    r.append(strip([p for p in pay['people'] if p['name'] == 'Pia Backroom']))
    r.append(strip(pay['totals']))
    for fmt in ['csv', 'gusto', 'adp']:
        st, ct, body = raw(base, f'/api/staff/payroll?from={D(-6)}&to={D(0)}&format={fmt}', jar)
        r.append((st, ct, [ln for ln in body.decode().splitlines() if 'Pia' in ln or ln.startswith(('Name', 'first_name', 'Co Code'))]))
    r.append(S('DELETE', f'/premium-days/{pd2}', j=mj)[0])
    r.append(S('DELETE', f'/premium-days/{pd2}'))
    r.append(S('DELETE', f'/premium-days/{pd2}')[0])
    r.append(strip([p for p in C('GET', f'/payroll?from={D(-6)}&to={D(0)}')[1]['people'] if p['name'] == 'Pia Backroom']))

    # ---- lock screen shows upcoming blackouts
    lk = call(base, 'POST', '/api/auth/timecard', {'pin': '5781'}, ip='10.9.36.1')
    r.append((lk[0], strip(lk[1].get('extra', {}).get('blackouts')) if isinstance(lk[1], dict) else lk[1]))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
