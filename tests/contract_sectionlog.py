"""sectionlog.js vs sectionlog.go (round 34): who worked which floor section and when, sales and tips per section,
how the best section is shared out, and a suggested rotation for the people on the clock."""
import re, datetime
from contractlib import *
from tablekit import *

JN, JG, SN, SG = '/tmp/j34_n', '/tmp/j34_g', '/tmp/j34_sn', '/tmp/j34_sg'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, pin in [('Ana Floor', '5761'), ('Ben Floor', '5762'), ('Cal Floor', '5763')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': 'staff', 'pin': pin}, jar=jar)
login(N, '5761', SN); login(G, '5761', SG)

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'sectionId', 'userId')
LIVE = ('minutes', 'salesPerHourCents')
def strip(v, live=True):
    if isinstance(v, dict): return {k: strip(x, live) for k, x in v.items() if k not in IDS and not (live and k in LIVE)}
    if isinstance(v, list): return [strip(x, live) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
utc = lambda mins: (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(minutes=mins)).strftime('%Y-%m-%d %H:%M:%S')

GETS = ['/api/staff/section-history', '/api/staff/section-history?from=2026-13-01', '/api/staff/section-history?from=2020-01-01&to=2099-01-01']
for p in GETS: same_get(p, JN, JG)

res = {}
for base, jar, sj, lab in [(N, JN, SN, 'node'), (G, JG, SG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    H = lambda qs='', live=True: (lambda x: (x[0], strip(x[1], live)))(C('GET', '/section-history' + qs))
    today = C('GET', '/mod?days=1')[1]['days'][0]['day']
    D = lambda n: (datetime.date.fromisoformat(today) + datetime.timedelta(days=n)).isoformat()
    uid = lambda n: q(lab, f"SELECT id FROM users WHERE name = '{n}'")
    ana, ben, cal = uid('Ana Floor'), uid('Ben Floor'), uid('Cal Floor')
    t = [q(lab, f'SELECT id FROM tables ORDER BY id LIMIT 1 OFFSET {i}') for i in range(5)]
    own(lab, 'UPDATE tables SET server_id = NULL')

    r.append(C('GET', '/section-history', j=sj)[0])
    r.append(H())
    pat = C('POST', '/huddle/sections', {'name': 'Patio', 'tableIds': [t[0], t[1]]})[1]['id']
    bar = C('POST', '/huddle/sections', {'name': 'Bar', 'color': '#ffb020', 'tableIds': [t[2]]})[1]['id']
    main = C('POST', '/huddle/sections', {'name': 'Main', 'tableIds': [t[3], t[4]]})[1]['id']
    C('POST', f'/huddle/sections/{pat}/assign', {'userId': ana}); C('POST', f'/huddle/sections/{bar}/assign', {'userId': ben})
    r.append(H())
    own(lab, f"UPDATE section_log SET start_at = '{utc(-300)}' WHERE end_at IS NULL")
    for oid, tb, by, mins, sub, tip, st in [(935001, t[0], ana, -200, 5000, 900, 'paid'), (935002, t[2], 1, -100, 2000, 300, 'paid'), (935003, t[1], ana, -400, 7000, 0, 'paid'),
                                            (935004, t[0], ana, -150, 9999, 0, 'void'), (935005, t[1], 1, -90, 3000, 500, 'paid'), (935006, None, ana, -80, 1500, 0, 'paid')]:
        own(lab, f"INSERT INTO orders (id, number, status, table_id, created_by, created_at, subtotal_cents, tip_cents) VALUES ({oid}, {oid - 935000 + 8800}, '{st}', {tb if tb else 'NULL'}, {by}, '{utc(mins)}', {sub}, {tip})")
    r.append(H())
    C('POST', f'/huddle/sections/{pat}/assign', {'userId': cal})
    r.append(H())
    own(lab, f"UPDATE section_log SET end_at = '{utc(-60)}' WHERE user_id = {ana} AND section_id = {pat}")
    own(lab, f"UPDATE section_log SET start_at = '{utc(-60)}' WHERE user_id = {cal} AND section_id = {pat}")
    own(lab, f"INSERT INTO orders (id, number, status, table_id, created_by, created_at, subtotal_cents, tip_cents) VALUES (935007, 8807, 'paid', {t[0]}, {cal}, '{utc(-30)}', 4200, 800)")
    C('POST', f'/huddle/sections/{main}/assign', {'userId': ana}); C('GET', '/section-history'); C('POST', f'/huddle/sections/{main}/assign', {'userId': None})
    r.append(H())
    r.append(q(lab, f'SELECT COUNT(*) FROM section_log WHERE section_id = {main}'))
    own(lab, f'UPDATE tables SET server_id = {ben} WHERE id = {t[4]}'); own(lab, f'UPDATE tables SET server_id = {cal} WHERE id = {t[3]}')
    r.append(H())
    r.append(C('GET', '/huddle/sections')[1]['sections'][2].get('mixed'))
    # older stints
    for k, (sec, name, who, d, a, b_) in enumerate([(pat, 'Patio', ana, -3, -3 * 1440 - 300, -3 * 1440 - 60), (pat, 'Patio', ana, -5, -5 * 1440 - 300, -5 * 1440 - 60), (bar, 'Bar', cal, -3, -3 * 1440 - 300, -3 * 1440 - 60),
                                                    (pat, 'Patio', ben, -10, -10 * 1440 - 300, -10 * 1440 - 60), (main, 'Main', cal, -40, -40 * 1440 - 300, -40 * 1440 - 60), (bar, 'Old bar name', ben, -5, -5 * 1440 - 200, -5 * 1440 - 195)]):
        own(lab, f"INSERT INTO section_log (section_id, section_name, user_id, start_at, end_at) VALUES ({sec}, '{name}', {who}, '{utc(a)}', '{utc(b_)}')")
    own(lab, f"INSERT INTO orders (id, number, status, table_id, created_by, created_at, subtotal_cents, tip_cents) VALUES (935008, 8808, 'paid', {t[1]}, {ben}, '{utc(-3 * 1440 - 200)}', 6000, 1000), (935009, 8809, 'paid', {t[2]}, {cal}, '{utc(-3 * 1440 - 100)}', 2500, 400)")
    for u_ in (ana, ben, cal): own(lab, f"INSERT INTO shifts (user_id, clock_in, break_minutes) VALUES ({u_}, '{utc(-120)}', 0)")
    r.append(H())
    own(lab, f"UPDATE section_log SET end_at = '{utc(-5)}' WHERE end_at IS NULL")
    own(lab, 'UPDATE tables SET server_id = NULL')
    r.append(H(live=False))
    r.append(H(f'?from={D(-7)}&to={D(-1)}', live=False))
    r.append(H(f'?from={D(-60)}', live=False))
    r.append(H(f'?from={D(-3)}&to={D(-3)}', live=False))
    r.append(H(f'?to={D(5)}', live=False))
    r.append(H(f'?from={D(1)}&to={D(-1)}', live=False))
    C('DELETE', f'/huddle/sections/{bar}')
    r.append(H(f'?from={D(-7)}', live=False))
    r.append(q(lab, 'SELECT COUNT(*) FROM section_log WHERE end_at IS NULL'))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
