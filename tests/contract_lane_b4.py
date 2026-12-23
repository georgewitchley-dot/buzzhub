"""caterhold.js + soldearly.js vs caterhold.go + soldearly.go: catering holds on the prep list (the event day, or the day
before with "Prep the day before"; ticked off through the prep log; released holds drop off) and the "Sold out too
early" report on the 86 history page (busiest hour per weekday from paid sales in the business time zone, dishes that ran
out 2+ times before it in 4 weeks, how early, lost sales, "Make about N more" / "Raise par", send to managers)."""
import re, datetime
from zoneinfo import ZoneInfo
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jb4_n', '/tmp/jb4_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Ann Sample', 'staff', '6951'), ('Pat Example', 'manager', '6952')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago'}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    for who, pin in [('ann', '6951'), ('pat', '6952')]:
        JAR[(lab, who)] = f'/tmp/jb4_{lab}_{who}'; login(base, pin, JAR[(lab, who)])

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'holdId', 'ref_id', 'lot_id', 'createdAt', 'doneAt')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v

TZ = ZoneInfo('America/Chicago')
def utc(day, hm):
    """A local Chicago day + HH:MM as a stored UTC stamp."""
    d = datetime.datetime.fromisoformat(f'{day}T{hm}:00').replace(tzinfo=TZ)
    return d.astimezone(datetime.timezone.utc).strftime('%Y-%m-%d %H:%M:%S')

GETS = ['/api/staff/catering-holds', '/api/staff/prep', '/api/kds/prep', '/api/kds/prep-log', '/api/staff/eighty-six/too-early']
for p in GETS: same_get(p, JN, JG)

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, p if p.startswith('/api/kds') else '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, p if p.startswith('/api/kds') else '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    aj, pj = JAR[(lab, 'ann')], JAR[(lab, 'pat')]
    today = C('GET', '/catering-holds')[1]['today']
    D = lambda n: (datetime.date.fromisoformat(today) + datetime.timedelta(days=n)).isoformat()

    # ================= catering on the prep list =================
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents, stock, low) VALUES (954501, 'B4 Flour', 'g', 0.2, 9000, 0), (954502, 'B4 Cream', 'ml', 0.5, 4000, 0), (954503, 'B4 Herbs', 'bunch', 50, NULL, 0)")
    CAT = lambda d=None: strip(C('GET', f'/prep?date={d}' if d else '/prep')[1].get('catering'))
    KCAT = lambda: strip(C('GET', '/api/kds/prep')[1].get('catering'))
    r.append(CAT(D(0))); r.append(KCAT())
    for body in [{'name': 'B4 Party', 'eventDate': D(1), 'lines': [{'ingredientId': 954501, 'qty': 1}], 'prepDayBefore': 'yes'},
                 {'name': 'B4 Party', 'eventDate': D(1), 'lines': [{'ingredientId': 954501, 'qty': 1}], 'prepDayBefore': 1}]:
        r.append(S('POST', '/catering-holds', body))
    a = C('POST', '/catering-holds', {'name': 'Ann Sample lunch', 'eventDate': D(0), 'lines': [{'ingredientId': 954501, 'qty': 500}, {'ingredientId': 954502, 'qty': 250.5}, {'ingredientId': 954503, 'qty': 2}]}, pj)
    r.append((a[0], strip(a[1]))); ha = a[1]['id']
    b = C('POST', '/catering-holds', {'name': 'Pat Example dinner', 'eventDate': D(1), 'lines': [{'ingredientId': 954502, 'qty': 1200}], 'prepDayBefore': True})
    r.append((b[0], strip(b[1]))); hb = b[1]['id']
    c = C('POST', '/catering-holds', {'name': 'Office party', 'eventDate': D(1), 'lines': [{'ingredientId': 954501, 'qty': 300}], 'prepDayBefore': False})
    r.append((c[0], strip(c[1]))); hc = c[1]['id']
    d = C('POST', '/catering-holds', {'name': 'Called off', 'eventDate': D(0), 'lines': [{'ingredientId': 954501, 'qty': 50}]})
    hd = d[1]['id']
    e = C('POST', '/catering-holds', {'name': 'Next week', 'eventDate': D(7), 'lines': [{'ingredientId': 954501, 'qty': 50}], 'prepDayBefore': True})
    r.append(CAT(D(0))); r.append(CAT()); r.append(CAT(D(6))); r.append(CAT(D(7))); r.append(KCAT())
    # released holds drop off
    r.append(S('POST', f'/catering-holds/{hd}/release', {})[0])
    r.append(CAT(D(0))); r.append(KCAT())
    # move the prep day
    for body, j in [({}, jar), ({'dayBefore': 'x'}, jar), ({'dayBefore': True}, aj)]:
        r.append(S('POST', f'/catering-holds/{hc}/prep-day', body, j))
    r.append(S('POST', '/catering-holds/99999999/prep-day', {'dayBefore': True}))
    r.append(S('POST', f'/catering-holds/{hd}/prep-day', {'dayBefore': True}))
    r.append(S('POST', f'/catering-holds/{hc}/prep-day', {'dayBefore': True}, pj))
    r.append(CAT(D(0))); r.append(CAT(D(1)))
    r.append(S('POST', f'/catering-holds/{hc}/prep-day', {'dayBefore': False}))
    r.append(CAT(D(0))); r.append(CAT(D(1)))
    r.append(S('GET', '/catering-holds'))
    # tick catering lines off like other prep
    lines = C('GET', '/api/kds/prep')[1]['catering']
    la = [l['id'] for g in lines if g['name'] == 'Ann Sample lunch' for l in g['lines']]
    r.append(C('POST', '/api/kds/prep-log', {'kind': 'catering', 'refId': la[0], 'qty': 500, 'done': True, 'by': 'Zed'}))
    r.append(C('POST', '/api/kds/prep-log', {'kind': 'catering', 'refId': la[1], 'qty': 250.5, 'done': True}, aj))
    r.append(C('POST', '/api/kds/prep-log', {'kind': 'catering', 'refId': 99999999, 'qty': 1, 'done': True}))
    r.append(C('POST', '/api/kds/prep-log', {'kind': 'catering', 'refId': 'x', 'qty': 1, 'done': True})[0])
    r.append(S('GET', '/api/kds/prep-log'))
    r.append(CAT(D(0))); r.append(CAT(D(1)))
    r.append(C('POST', '/api/kds/prep-log', {'kind': 'catering', 'refId': la[1], 'qty': 250.5, 'done': False}))
    r.append(S('GET', '/api/kds/prep-log')); r.append(CAT(D(0)))
    r.append(q(lab, "SELECT COUNT(*) FROM ingredient_lots WHERE ingredient_id BETWEEN 954501 AND 954503"))
    r.append([q(lab, f"SELECT stock FROM ingredients WHERE id = {i}") for i in (954501, 954502)])
    r.append(q(lab, "SELECT COUNT(*) FROM audit WHERE action = 'prep.done'"))
    # marked used on the day: still on today's list
    r.append(S('POST', f'/catering-holds/{ha}/used', {})[0])
    r.append(CAT(D(0))); r.append(KCAT())
    r.append([q(lab, f"SELECT detail FROM audit WHERE action = 'catering.hold_prep_day' ORDER BY id LIMIT 1 OFFSET {k}") for k in range(3)])
    r.append(q(lab, "SELECT COUNT(*) FROM audit WHERE action = 'catering.hold_prep_day'"))

    # ================= sold out too early =================
    E = lambda: S('GET', '/eighty-six/too-early')
    r.append(E())
    r.append(S('POST', '/eighty-six/too-early/send', {}))
    own(lab, "INSERT INTO menu_items (id, name, category, price_cents, prep_par) VALUES (954001, 'B4 Brisket', 'B4 Mains', 1200, 10),"
             " (954002, 'B4 Pie', 'B4 Sweets', 900, NULL), (954003, 'B4 Soup', 'B4 Mains', 700, NULL), (954004, 'B4 Wings', 'B4 Mains', 1100, NULL)")
    oid = 954100; ords = []; its = []
    for n in range(1, 57):
        day = D(-n); wd = datetime.date.fromisoformat(day).weekday()  # Monday = 0, Saturday = 5
        big = '13:20' if wd == 5 else '18:20'
        for hm, total, lines in [(big, 6000, [(954001, 2), (954002, 1)]), ('12:10' if wd != 5 else '17:10', 2000, [(954001, 1)])]:
            oid += 1
            ords.append(f"({oid}, {oid}, 'paid', {total}, {total}, '{utc(day, hm)}', '{utc(day, hm)}')")
            its += [f"({oid}, {item}, 'x', {qty}, 1000)" for item, qty in lines]
        if n % 9 == 0:  # void orders do not count
            oid += 1
            ords.append(f"({oid}, {oid}, 'void', 90000, 90000, '{utc(day, '03:00')}', '{utc(day, '03:00')}')")
    # an order today does not count toward the busiest hour
    oid += 1
    ords.append(f"({oid}, {oid}, 'paid', 99000, 99000, '{utc(D(0), '00:30')}', '{utc(D(0), '00:30')}')")
    own(lab, "INSERT INTO orders (id, number, status, subtotal_cents, total_cents, created_at, paid_at) VALUES " + ', '.join(ords))
    own(lab, "INSERT INTO order_items (order_id, item_id, name, qty, price_cents) VALUES " + ', '.join(its))
    weekdays = [n for n in range(2, 27) if datetime.date.fromisoformat(D(-n)).weekday() not in (5, 6)]
    sat = [n for n in range(2, 27) if datetime.date.fromisoformat(D(-n)).weekday() == 5]
    def out(item, name, price, n, at, back=None):
        bk = 'NULL' if back is None else f"'{utc(D(-n), back)}'"
        own(lab, f"INSERT INTO eightysix_log (item_id, name, price_cents, out_at, back_at) VALUES ({item}, '{name}', {price}, '{utc(D(-n), at)}', {bk})")
    out(954001, 'B4 Brisket', 1200, weekdays[0], '15:00', '21:00')
    out(954001, 'B4 Brisket', 1200, weekdays[3], '16:30', '20:00')
    out(954001, 'B4 Brisket', 1200, weekdays[5], '19:00', '20:00')      # after the rush: not early
    out(954001, 'B4 Brisket', 1250, weekdays[7], '17:45', '18:30')
    out(954002, 'B4 Pie', 900, weekdays[1], '14:00', '17:00')
    out(954002, 'B4 Pie', 900, sat[0], '12:00')                           # Saturday's rush is at 1pm; still out (capped at a day)
    out(954003, 'B4 Soup', 700, weekdays[2], '11:00', '12:00')            # only once
    out(954004, 'B4 Wings', 1100, weekdays[4], '18:30', '19:00')          # during the rush
    out(954004, 'B4 Wings', 1100, weekdays[6], '20:00', '21:00')
    out(954004, 'B4 Wings', 1100, 40, '10:00', '11:00')                    # older than 4 weeks
    own(lab, "UPDATE menu_items SET stock = 0 WHERE id = 954002")
    r.append(E())
    r.append(S('GET', '/eighty-six/too-early', None, aj))
    r.append(S('GET', '/eighty-six/too-early', None, pj)[0])
    # with opening hours (closed Sundays, Saturdays past midnight)
    hrs = [None] + [{'open': '11:00', 'close': '22:00'}] * 5 + [{'open': '10:00', 'close': '01:00'}]
    import json as _j
    r.append(C('PUT', '/settings', {'hours_week': _j.dumps(hrs)})[0])
    r.append(E())
    own(lab, "UPDATE menu_items SET prep_par = NULL WHERE id = 954001")
    own(lab, "UPDATE menu_items SET prep_par = 4 WHERE id = 954002")
    r.append(E())
    r.append(S('POST', '/eighty-six/too-early/send', {}, aj))
    r.append(S('POST', '/eighty-six/too-early/send', {}, pj))
    r.append(S('POST', '/eighty-six/too-early/send', {}))
    r.append([q(lab, f"SELECT detail FROM audit WHERE action = 'eightysix.early_sent' ORDER BY id LIMIT 1 OFFSET {k}") for k in range(3)])
    r.append(q(lab, "SELECT COUNT(*) FROM audit WHERE action = 'eightysix.early_sent'"))
    r.append(q(lab, "SELECT COUNT(*) FROM eightysix_log WHERE item_id = 954002 AND back_at IS NULL"))
    # the job is listed for the Command Center switches
    ap = C('GET', '/command/autopilot')[1]
    jobs = ap.get('jobs') if isinstance(ap, dict) else None
    r.append([(j['key'], j['name'], j['group'], j['every']) for j in (jobs or []) if j['key'] == 'sold-out-early'])

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
# a few things the report must say
e = res['node']
rep = [x for x in e if isinstance(x, tuple) and isinstance(x[1], dict) and 'busyHours' in x[1]]
check('busy hours found', rep and rep[1][1]['busyHours'][1]['hour'] == '18:00' and rep[1][1]['busyHours'][6]['hour'] == '13:00', rep[1][1]['busyHours'] if len(rep) > 1 else rep)
names = [i['name'] for i in rep[1][1]['items']] if len(rep) > 1 else []
check('brisket and pie listed, soup and wings not', names == ['B4 Brisket', 'B4 Pie'], names)
br = rep[1][1]['items'][0] if names else {}
check('brisket ran out 3 times early, par suggestion', br.get('times') == 3 and br.get('parSuggestion', '').startswith('Raise par from 10 to '), br)
for p in GETS: same_get(p, JN, JG)
done()
