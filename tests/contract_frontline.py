"""frontline.js vs frontline.go (round 37): walkouts, server cash-out, overtime pre-approval, employee discount and
catering equipment loans."""
import re, datetime
from contractlib import *
from tablekit import *

JN, JG = '/tmp/j37f_n', '/tmp/j37f_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Wes Frontline', 'staff', '5811'), ('Mae Frontline', 'manager', '5812'), ('Kit Frontline', 'staff', '5813')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    for who, pin in [('wes', '5811'), ('mae', '5812')]:
        JAR[(lab, who)] = f'/tmp/j37f_{lab}_{who}'; login(base, pin, JAR[(lab, who)])

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'userId', 'user_id', 'server_id', 'created_by', 'decided_by', 'order_id', 'gear_id', 'out_by', 'returned_by', 'number')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
utc = lambda mins: (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(minutes=mins)).strftime('%Y-%m-%d %H:%M:%S')

GETS = ['/api/staff/walkouts', '/api/staff/walkouts?from=2020-01-01&to=2099-01-01', '/api/staff/server-cashout', '/api/staff/server-cashout?day=2099-01-01', '/api/staff/ot-requests',
        '/api/staff/me/ot-requests', '/api/staff/employee-discounts', '/api/staff/cater-gear']
for p in GETS: same_get(p, JN, JG)

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    wj, mj = JAR[(lab, 'wes')], JAR[(lab, 'mae')]
    today = C('GET', '/mod?days=1')[1]['days'][0]['day']
    D = lambda n: (datetime.date.fromisoformat(today) + datetime.timedelta(days=n)).isoformat()
    uid = lambda n: q(lab, f"SELECT id FROM users WHERE name = '{n}'")
    wes, mae, kit = uid('Wes Frontline'), uid('Mae Frontline'), uid('Kit Frontline')
    item = q(lab, 'SELECT id FROM menu_items WHERE active = 1 ORDER BY id LIMIT 1')

    # ---- walkouts
    own(lab, "INSERT INTO tables (id, label, seats, zone) VALUES (937001, 'W1', 4, 'Patio')")
    own(lab, f"INSERT INTO orders (id, number, status, table_id, created_by, subtotal_cents, discount_cents, tax_cents, total_cents, created_at) VALUES (937011, 9711, 'sent', 937001, {wes}, 4000, 0, 350, 4350, '{utc(-30)}')")
    own(lab, f"INSERT INTO orders (id, number, status, created_by, subtotal_cents, tax_cents, total_cents, created_at, paid_at) VALUES (937012, 9712, 'paid', {wes}, 1000, 0, 1000, '{utc(-30)}', '{utc(-20)}')")
    r.append(S('POST', '/walkouts', {'orderId': 937011}, j=wj)[0])
    r.append(S('POST', '/walkouts', {}))
    r.append(S('POST', '/walkouts', {'orderId': 937012}))
    r.append(S('POST', '/walkouts', {'orderId': 99999999})[0])
    r.append(S('POST', '/walkouts', {'orderId': 937011, 'description': 'Party of 4, two men in caps', 'cameraRef': 'Cam 2 20:14'}))
    r.append(S('POST', '/walkouts', {'orderId': 937011}))
    r.append(q(lab, "SELECT status FROM orders WHERE id = 937011"))
    r.append(q(lab, "SELECT reason || ':' || note FROM void_log WHERE order_id = 937011"))
    w2 = C('POST', '/walkouts', {'amountCents': 2200, 'tableLabel': 'W1', 'serverId': mae, 'description': 'Bar tab'})[1]['id']
    r.append(S('POST', f'/walkouts/{w2}/recovered', {'cents': 5000}))
    r.append(S('POST', f'/walkouts/{w2}/recovered', {'cents': 2200}))
    r.append(S('GET', '/walkouts', j=wj)[0])
    g = S('GET', '/walkouts'); r.append((g[0], {k: v for k, v in g[1].items() if k != 'byHour'}, len(g[1]['byHour'])))
    wid1 = q(lab, 'SELECT id FROM walkouts WHERE order_id = 937011')
    r.append(S('DELETE', f'/walkouts/{wid1}'))
    r.append(S('DELETE', f'/walkouts/{w2}'))
    r.append(S('DELETE', f'/walkouts/{w2}')[0])

    # ---- server cash-out
    for oid, num, by, meth, total, tip, gift in [(937021, 9721, wes, 'cash', 5400, 900, 0), (937022, 9722, wes, 'card', 3300, 600, 0), (937023, 9723, wes, 'cash+gift', 2000, 0, 500),
                                                 (937024, 9724, kit, 'card', 2500, 400, 0), (937025, 9725, wes, 'other', 1000, 0, 0)]:
        own(lab, f"INSERT INTO orders (id, number, status, created_by, subtotal_cents, tax_cents, total_cents, tip_cents, gift_cents, payment_method, created_at, paid_at) VALUES ({oid}, {num}, 'paid', {by}, {total - tip}, 0, {total}, {tip}, {gift}, '{meth}', '{utc(-40)}', '{utc(-35)}')")
    g = C('GET', '/server-cashout')[1]
    r.append([strip(s) for s in g['servers'] if 'Frontline' in s['name']])
    r.append(S('GET', '/server-cashout', j=wj)[0])
    r.append(S('POST', '/server-cashout/settle', {'userId': wes, 'countedCents': 5000}))
    r.append(S('POST', '/server-cashout/settle', {'userId': 99999999, 'countedCents': 0}))
    r.append(S('POST', '/server-cashout/settle', {'userId': wes, 'countedCents': 5000, 'note': 'Short a fiver'}))
    r.append(S('POST', '/server-cashout/settle', {'userId': wes, 'countedCents': 5000, 'note': 'again'}))
    r.append(S('POST', '/server-cashout/settle', {'userId': kit, 'countedCents': -400}))
    g = C('GET', '/server-cashout')[1]
    r.append([strip(s) for s in g['servers'] if 'Frontline' in s['name']])
    sid = [s for s in g['servers'] if s['name'] == 'Wes Frontline'][0]['settled']['id']
    r.append(S('DELETE', f'/server-cashout/settle/{sid}'))
    r.append(S('GET', f'/server-cashout?day={D(-1)}')[1]['servers'] == [])

    # ---- overtime pre-approval
    r.append(S('POST', '/me/ot-requests', {'day': D(-1), 'hours': 2, 'reason': 'Inventory'}, j=wj))
    r.append(S('POST', '/me/ot-requests', {'day': D(40), 'hours': 2, 'reason': 'Inventory'}, j=wj))
    r.append(S('POST', '/me/ot-requests', {'day': D(0), 'hours': 2, 'reason': ''}, j=wj))
    r.append(S('POST', '/me/ot-requests', {'day': D(0), 'hours': 20, 'reason': 'x'}, j=wj))
    o1 = C('POST', '/me/ot-requests', {'day': D(0), 'hours': 2, 'reason': 'Covering for Kit'}, j=wj)[1]['id']
    r.append(S('POST', '/me/ot-requests', {'day': D(0), 'hours': 1, 'reason': 'again'}, j=wj))
    o2 = C('POST', '/me/ot-requests', {'day': D(3), 'hours': 3, 'reason': 'Big party'}, j=wj)[1]['id']
    o3 = C('POST', '/me/ot-requests', {'day': D(1), 'hours': 1, 'reason': 'Mine'}, j=mj)[1]['id']
    r.append(S('GET', '/me/ot-requests', j=wj))
    r.append(S('GET', '/ot-requests', j=wj)[0])
    r.append(S('POST', f'/ot-requests/{o3}/decide', {'approve': True}, j=mj))
    r.append(S('POST', f'/ot-requests/{o2}/decide', {'approve': False}, j=mj))
    r.append(S('POST', f'/ot-requests/{o2}/decide', {'approve': True}, j=mj))
    r.append(S('DELETE', f'/me/ot-requests/{o2}', j=wj))
    # the clock-in guard: one-hour weeks so Wes is already in overtime
    wk_saved = C('GET', '/settings')[1].get('payroll_week_start', '1')
    dow = datetime.date.fromisoformat(today).isoweekday() % 7
    r.append(S('PUT', '/settings', {'ot_guard': '1', 'ot_weekly_hours': 20, 'payroll_week_start': (dow + 5) % 7})[0])
    for k in range(3): own(lab, f"INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) VALUES ({wes}, '{utc(-60 * (8 * k + 8) + 10)}', '{utc(-60 * 8 * k - 20)}', 0)")
    tc = call(base, 'POST', '/api/auth/timecard', {'pin': '5811', 'action': 'in'}, ip='10.9.37.1')
    r.append((tc[0], tc[1].get('needsManager') if isinstance(tc[1], dict) else None))
    r.append(S('POST', f'/ot-requests/{o1}/decide', {'approve': True}, j=mj))
    tc = call(base, 'POST', '/api/auth/timecard', {'pin': '5811', 'action': 'check'}, ip='10.9.37.1')
    r.append((tc[0], tc[1].get('otWarn')))
    r.append(q(lab, f'SELECT COUNT(*) FROM ot_requests WHERE id = {o1} AND used_at IS NOT NULL'))
    tc = call(base, 'POST', '/api/auth/timecard', {'pin': '5811', 'action': 'in'}, ip='10.9.37.1')
    r.append((tc[0], tc[1].get('approval'), (tc[1].get('result') or {}).get('action')))
    r.append(q(lab, f'SELECT COUNT(*) FROM ot_requests WHERE id = {o1} AND used_at IS NOT NULL'))
    r.append(S('DELETE', f'/me/ot-requests/{o1}', j=wj))
    r.append(S('GET', '/ot-requests'))
    C('PUT', '/settings', {'ot_guard': '0', 'ot_weekly_hours': 40, 'payroll_week_start': int(wk_saved)})

    # ---- employee discount
    for oid, num in [(937031, 9731), (937032, 9732), (937033, 9733)]:
        own(lab, f"INSERT INTO orders (id, number, status, created_by, subtotal_cents, tax_cents, total_cents, created_at) VALUES ({oid}, {num}, 'sent', {wes}, 3000, 0, 3000, '{utc(-10)}')")
        own(lab, f"INSERT INTO order_items (order_id, item_id, name, qty, price_cents) VALUES ({oid}, {item}, 'Staff food', 1, 3000)")
    r.append(S('POST', '/orders/937031/employee-discount', {'pin': '5811'}, j=wj))
    r.append(S('PUT', '/settings', {'employee_discount_pct': 50, 'employee_discount_cap_cents': 2000}, j=wj)[0])
    C('PUT', '/settings', {'employee_discount_pct': 50, 'employee_discount_cap_cents': 2000})
    r.append(S('POST', '/orders/937031/employee-discount', {'pin': '0000'}, j=wj))
    r.append(S('POST', '/orders/937031/employee-discount', {'pin': '12'}, j=wj))
    r.append(S('POST', '/orders/937031/employee-discount', {'pin': '5811'}, j=wj))
    r.append(S('POST', '/orders/937031/employee-discount', {'pin': '5811'}, j=wj))
    r.append(S('POST', '/orders/937032/employee-discount', {'pin': '5811'}, j=wj))
    r.append(S('POST', '/orders/937033/employee-discount', {'pin': '5811'}, j=wj))
    r.append(S('POST', '/orders/937033/employee-discount', {'pin': '5813'}, j=wj))
    r.append(S('POST', '/orders/937012/employee-discount', {'pin': '5813'}, j=wj))
    r.append(q(lab, 'SELECT discount_cents || \'/\' || total_cents FROM orders WHERE id = 937031'))
    r.append(S('GET', '/employee-discounts', j=wj)[0])
    r.append(S('GET', '/employee-discounts'))
    C('PUT', '/settings', {'employee_discount_pct': 0, 'employee_discount_cap_cents': 0})

    # ---- catering gear
    r.append(S('POST', '/cater-gear', {'name': '', 'qty': 2}))
    r.append(S('POST', '/cater-gear', {'name': 'Chafer', 'qty': 2}, j=wj)[0])
    gid = C('POST', '/cater-gear', {'name': 'Chafing dish', 'qty': 6, 'depositCents': 2500})[1]['id']
    gid2 = C('POST', '/cater-gear', {'name': 'Cooler', 'qty': 2})[1]['id']
    r.append(S('POST', '/cater-loans', {'gearId': gid, 'qty': 7, 'client': 'Acme Corp', 'dueDate': D(3)}))
    r.append(S('POST', '/cater-loans', {'gearId': gid, 'qty': 2, 'client': '', 'dueDate': D(3)}))
    r.append(S('POST', '/cater-loans', {'gearId': gid, 'qty': 2, 'client': 'Acme Corp', 'dueDate': D(-1)}))
    l1 = C('POST', '/cater-loans', {'gearId': gid, 'qty': 4, 'client': 'Acme Corp', 'phone': '555-0100', 'dueDate': D(3), 'note': 'Lunch for 60'})
    r.append((l1[0], l1[1].get('depositCents')))
    l2 = C('POST', '/cater-loans', {'gearId': gid2, 'qty': 1, 'client': 'Smith wedding', 'dueDate': D(1), 'depositCents': 1000})[1]['id']
    r.append(S('POST', '/cater-loans', {'gearId': gid, 'qty': 3, 'client': 'Another', 'dueDate': D(3)}))
    r.append(S('PUT', f'/cater-gear/{gid}', {'name': 'Chafing dish', 'qty': 3, 'depositCents': 2500}))
    r.append(S('PUT', f'/cater-gear/{gid}', {'name': 'Chafing dish, full size', 'qty': 8, 'depositCents': 2500}))
    own(lab, f"UPDATE cater_loans SET due_date = '{D(-1)}' WHERE id = {l2}")
    r.append(S('GET', '/cater-gear'))
    r.append(S('POST', f"/cater-loans/{l1[1]['id']}/return", {'condition': 'damaged'}))
    r.append(S('POST', f"/cater-loans/{l1[1]['id']}/return", {'condition': 'ok', 'refundCents': 20000}))
    r.append(S('POST', f"/cater-loans/{l1[1]['id']}/return", {'condition': 'damaged', 'refundCents': 7500, 'note': 'One lid dented'}))
    r.append(S('POST', f"/cater-loans/{l1[1]['id']}/return", {'condition': 'ok'}))
    r.append(S('POST', f'/cater-loans/{l2}/return', {'condition': 'ok'}))
    r.append(S('GET', '/cater-gear'))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
