"""Lane C round 10: meal-break compliance pinned at the day and week boundaries (in several time zones and with each
payroll week start), and the weekly waste alert (waste watch: GET /waste/watch, POST /waste/watch/check, the
waste_alert_pct setting, Needs you)."""
import re, datetime
from zoneinfo import ZoneInfo
from contractlib import *
from tablekit import *

JN, JG, SN, SG, MN, MG = '/tmp/jc10_n', '/tmp/jc10_g', '/tmp/jc10_sn', '/tmp/jc10_sg', '/tmp/jc10_mn', '/tmp/jc10_mg'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Ann Sample', 'role': 'staff', 'pin': '5795'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'staff', 'pin': '5796'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Sam Sample', 'role': 'manager', 'pin': '5797'}, jar=jar)
login(N, '5795', SN); login(G, '5795', SG); login(N, '5797', MN); login(G, '5797', MG)
LABS = [(N, JN, SN, MN, 'node'), (G, JG, SG, MG, 'go')]

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)
IDS = ('id', 'userId', 'shiftId', 'at', 'alertedAt')
TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
def S(r): return (r[0], strip(r[1]))
def dd(a, b, path=''):
    if isinstance(a, dict) and isinstance(b, dict):
        return [x for k in sorted(set(a) | set(b)) for x in dd(a.get(k), b.get(k), f'{path}.{k}')]
    if isinstance(a, (list, tuple)) and isinstance(b, (list, tuple)):
        return ([f'{path}: {len(a)} vs {len(b)} items'] if len(a) != len(b) else []) + [x for i, (u, v) in enumerate(zip(a, b)) for x in dd(u, v, f'{path}[{i}]')]
    return [] if a == b else [f'{path}: node {a!r} vs go {b!r}']
def same(name, a, b): check(name, a == b, dd(a, b)[:6])

UTC = datetime.timezone.utc
def utc_of(tz, day, hm='00:00:00', plus_sec=0):
    """UTC 'YYYY-MM-DD HH:MM:SS' of a local wall time in tz."""
    t = datetime.datetime.fromisoformat(f'{day}T{hm}').replace(tzinfo=ZoneInfo(tz)) + datetime.timedelta(seconds=plus_sec)
    return t.astimezone(UTC).strftime('%Y-%m-%d %H:%M:%S')
def local_today(tz): return datetime.datetime.now(ZoneInfo(tz)).strftime('%Y-%m-%d')
def add_days(d, n): return (datetime.date.fromisoformat(d) + datetime.timedelta(days=n)).isoformat()
def week_of(d, wsd): return add_days(d, -(((datetime.date.fromisoformat(d).weekday() + 1) % 7 - wsd + 7) % 7))

# ================= meal-break compliance at the boundaries =================
# Every shift is placed at an exact local wall time (worked out here from the time zone), the same strings go to both
# servers, and the two requests are made back to back, so the answers can be compared field for field (dates, clock
# times, week starts, from/to) whatever time of day the suite runs.
ids = {lab: (q(lab, "SELECT id FROM users WHERE name = 'Ann Sample'"), q(lab, "SELECT id FROM users WHERE name = 'Pat Example'")) for *_, lab in LABS}
ZONES = ['America/New_York', 'UTC', 'Pacific/Kiritimati', 'Etc/GMT+12', 'Asia/Kolkata', 'America/St_Johns']
for tz in ZONES:
    for wsd in [0, 1, 3, 6]:
        T = local_today(tz); f14 = add_days(T, -13); W = week_of(add_days(T, -7), wsd)
        out = {}
        for base, jar, sj, mj, lab in LABS:
            ann, pat = ids[lab]
            call(base, 'PUT', '/api/staff/settings', {'timezone': tz, 'payroll_week_start': wsd}, jar=jar)
            own(lab, 'DELETE FROM shifts')
            rows = [
                (ann, utc_of(tz, f14), utc_of(tz, f14, '07:00:00'), 0),                          # first second of the window: counts
                (pat, utc_of(tz, f14, plus_sec=-1), utc_of(tz, f14, '07:00:00'), 0),             # one second before: only in 62 days
                (ann, utc_of(tz, add_days(T, -2), '23:30:00'), utc_of(tz, add_days(T, -1), '07:30:00'), 0),  # past midnight
                (pat, utc_of(tz, W), utc_of(tz, W, '06:03:00'), 10),                             # first minute of a payroll week, 6.05 h
                (pat, utc_of(tz, add_days(W, -1), '23:59:59'), utc_of(tz, W, '06:29:59'), 0),    # last second of the week before
                (ann, utc_of(tz, add_days(T, -3), '09:00:00'), utc_of(tz, add_days(T, -3), '15:00:00'), 0),  # exactly 6 h: not long
                (ann, utc_of(tz, add_days(T, -4), '09:00:00'), utc_of(tz, add_days(T, -4), '15:00:01'), 0),  # 6 h and 1 s: long
                (pat, utc_of(tz, add_days(T, -5), '10:00:00'), utc_of(tz, add_days(T, -5), '18:00:00'), 30), # full break
                (pat, utc_of(tz, add_days(T, -6), '10:00:00'), utc_of(tz, add_days(T, -6), '18:00:00'), 29), # one minute short
            ]
            own(lab, 'INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) VALUES ' + ', '.join(f"({u}, '{a}', '{b}', {k})" for u, a, b, k in rows))
            own(lab, f"INSERT INTO shifts (user_id, clock_in, break_minutes) VALUES ({pat}, '{utc_of(tz, T, '00:00:00')}', 0)")
            out[lab] = [call(base, 'GET', '/api/staff/breaks/compliance' + p, jar=jar) for p in ['', '?days=62', '?weeks=2']]
        for i, p in enumerate(['', '?days=62', '?weeks=2']):
            same(f'breaks {tz} week start {wsd} {p or "default"}: same answer', S(out['node'][i]), S(out['go'][i]))
        c, d = out['node'][0]
        if c != 200: check(f'breaks {tz} {wsd}: 200', False, c); continue
        miss = {(m['name'][0], m['date'], m['start']): m for m in d['missed']}
        check(f'breaks {tz} {wsd}: from and to are local days', (d['from'], d['to']) == (f14, T), (d['from'], d['to'], f14, T))
        check(f'breaks {tz} {wsd}: the first second of the window counts', ('A', f14, '00:00') in miss, sorted(miss))
        check(f'breaks {tz} {wsd}: one second before the window does not', ('P', add_days(f14, -1), '23:59') not in miss)
        x = miss.get(('A', add_days(T, -2), '23:30'))
        check(f'breaks {tz} {wsd}: a shift past midnight keeps its start day and shows the end day', bool(x) and x['endDate'] == add_days(T, -1) and x['end'] == '07:30' and x['hours'] == 8, x)
        y = miss.get(('P', W, '00:00'))
        check(f'breaks {tz} {wsd}: a shift starting the first minute of a week is in that week', bool(y) and y['weekStart'] == W and y['hours'] == 6.1 and y['problem'] == 'short', y)
        z = next((m for m in out['node'][1][1]['missed'] if m['date'] == add_days(W, -1) and m['start'] == '23:59'), None)
        check(f'breaks {tz} {wsd}: a shift starting the last second of a week is in the week before', bool(z) and z['weekStart'] == add_days(W, -7) and z['endDate'] == W, z)
        check(f'breaks {tz} {wsd}: exactly 6 hours is not a long shift, 6 hours and a second is', ('A', add_days(T, -3), '09:00') not in miss and ('A', add_days(T, -4), '09:00') in miss)
        check(f'breaks {tz} {wsd}: a full break is fine, a minute short is not', ('P', add_days(T, -5), '10:00') not in miss and miss.get(('P', add_days(T, -6), '10:00'), {}).get('problem') == 'short')
for base, jar, *_ in LABS: call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/New_York', 'payroll_week_start': 1}, jar=jar)

# ================= waste watch =================
TZ = 'America/New_York'
NOW = datetime.datetime.now(UTC).replace(tzinfo=None)
def ago(mins): return (NOW - datetime.timedelta(minutes=mins)).strftime('%Y-%m-%d %H:%M:%S')
res = {}
for base, jar, sj, mj, lab in LABS:
    r = res[lab] = []
    T = local_today(TZ); f7 = add_days(T, -6)
    W = lambda: S(call(base, 'GET', '/api/staff/waste/watch', jar=jar))
    CHK = lambda j=jar: S(call(base, 'POST', '/api/staff/waste/watch/check', {}, jar=j))
    PUT = lambda v, j=jar: S(call(base, 'PUT', '/api/staff/settings', {'waste_alert_pct': v}, jar=j))
    def needs():
        c, d = call(base, 'GET', '/api/staff/command/autopilot', jar=jar)
        return (c, [strip({k: v for k, v in n.items() if k != 'id'}) for n in d.get('needs', []) if ':waste' in n.get('id', '')])
    r.append(W()); r.append(call(base, 'GET', '/api/staff/waste/watch', jar=sj)[0]); r.append(call(base, 'POST', '/api/staff/waste/watch/check', {}, jar=sj)[0])
    r.append(CHK())
    # sales: $7,380 in the last 7 days, a void and an old order that do not count
    own(lab, f"""INSERT INTO orders (id, number, status, subtotal_cents, discount_cents, total_cents, paid_at, created_at) VALUES
      (960001, 96001, 'paid', 500000, 0, 500000, '{ago(60 * 24)}', '{ago(60 * 24)}'), (960002, 96002, 'paid', 240000, 2000, 238000, '{ago(60 * 24 * 3)}', '{ago(60 * 24 * 3)}'),
      (960003, 96003, 'void', 900000, 0, 900000, '{ago(60 * 5)}', '{ago(60 * 5)}'), (960004, 96004, 'paid', 900000, 0, 900000, '{utc_of(TZ, f7, plus_sec=-1)}', '{utc_of(TZ, f7, plus_sec=-1)}')""")
    # waste: $190 in the window (2.57% of sales): under the default 3%
    own(lab, f"""INSERT INTO waste_log (name, qty, unit, reason, cost_cents, at) VALUES
      ('Salmon', 2, 'kg', 'expired', 9000, '{ago(60 * 30)}'), ('Salmon', 1, 'kg', 'dropped', 3000, '{ago(60 * 2)}'), ('Fries', 10, NULL, 'dropped', 6000, '{utc_of(TZ, f7)}'),
      ('Bread', 4, NULL, 'other', 1000, '{ago(60 * 50)}'), ('Lobster', 3, NULL, 'expired', 50000, '{utc_of(TZ, f7, plus_sec=-1)}')""")
    r.append(W()); r.append(CHK()); r.append(needs())
    # only the owner moves the line; 0 to 20
    r.append(PUT(2, mj)); r.append(PUT(25)); r.append(PUT(-1)); r.append(PUT('abc'))
    r.append(PUT(2.5)); r.append(W()); r.append(call(base, 'GET', '/api/staff/settings', jar=jar)[1].get('waste_alert_pct'))
    r.append(PUT('2')); r.append(PUT('2', mj))
    r.append(W()); r.append(needs())
    r.append(call(base, 'GET', '/api/staff/waste/watch', jar=mj)[0])
    r.append(CHK(mj)); r.append(CHK()); r.append(W())
    r.append(q(lab, 'SELECT COUNT(*) FROM waste_alerts')); r.append(q(lab, 'SELECT text FROM waste_alerts'))
    r.append(q(lab, "SELECT COUNT(*) FROM audit WHERE action = 'waste.alert'"))
    # a tie on cost goes by name, a tie on reason by reason; small amounts show cents
    own(lab, f"""INSERT INTO waste_log (name, qty, unit, reason, cost_cents, at) VALUES ('Apples', 1, NULL, 'over-prepped', 6000, '{ago(90)}'),
      ('Fries', 1, NULL, 'expired', 6000, '{ago(80)}')""")
    r.append(W())
    own(lab, 'DELETE FROM waste_alerts')
    r.append(CHK())
    own(lab, 'DELETE FROM waste_log'); own(lab, 'DELETE FROM waste_alerts')
    own(lab, f"INSERT INTO waste_log (name, qty, unit, reason, cost_cents, at) VALUES ('Lemons', 3, NULL, 'expired', 450, '{ago(30)}')")
    own(lab, "UPDATE orders SET subtotal_cents = 10000, total_cents = 10000, discount_cents = 0 WHERE id = 960001"); own(lab, "UPDATE orders SET status = 'void' WHERE id = 960002")
    r.append(W())
    # no sales: no percentage, no alert
    own(lab, "UPDATE orders SET status = 'void' WHERE id = 960001")
    r.append(W()); r.append(CHK())
    own(lab, "UPDATE orders SET status = 'paid' WHERE id = 960001")
    r.append(PUT(0)); r.append(W()); r.append(CHK()); r.append(needs())
    r.append(PUT(3))
    c, d = call(base, 'GET', '/api/staff/automations', jar=jar); r.append((c, [strip(j) for j in d.get('jobs', []) if j.get('key') == 'waste-watch']))
    r.append(call(base, 'PUT', '/api/staff/automations/waste-watch', {'enabled': False}, jar=jar)); r.append(CHK())
    r.append(call(base, 'PUT', '/api/staff/automations/waste-watch', {'enabled': True}, jar=jar))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    same(f'waste step {i}: same answer', a, b)
check('waste: same number of steps', len(res['node']) == len(res['go']))
n = res['node']
check('waste: off for staff', n[1] == 403 and n[2] == 403, (n[1], n[2]))
check('waste: under the line, nothing sent', n[4][1]['over'] is False and n[4][1]['pct'] == 2.6 and n[5][1]['sent'] == 0 and n[6][1] == [], (n[4], n[5], n[6]))
check('waste: the window holds the first second of the 7 days and not the second before', n[4][1]['totalCents'] == 19000 and n[4][1]['salesCents'] == 738000, n[4])
check('waste: only the owner moves the line', n[7][0] == 403 and n[8][0] == 400 and n[9][0] == 400 and n[10][0] == 400 and n[11][0] == 200, n[7:12])
check('waste: 2.5 is kept as 2.5', n[12][1]['alertPct'] == 2.5 and n[13] == '2.5' and n[12][1]['over'] is True, (n[12], n[13]))
check('waste: a manager may send the same value', n[15][0] == 200, n[15])
check('waste: the alert text', n[16][1]['text'] == 'Waste is at 2.6% of sales in the last 7 days ($190): mostly Salmon ($120, expired) and Fries ($60, dropped).', n[16][1].get('text'))
check('waste: in Needs you', len(n[17][1]) == 1 and n[17][1][0]['title'] == 'Waste is at 2.6% of sales' and n[17][1][0]['severity'] == 'soon', n[17])
check('waste: one alert a week', n[19][1]['sent'] == 1 and n[20][1]['sent'] == 0 and n[21][1]['alertedThisWeek'] is True and n[22] == 1 and n[24] == 1, n[19:25])
check('waste: ties go by name and by reason', [(x['name'], x['reason']) for x in n[25][1]['top']] == [('Fries', 'dropped'), ('Salmon', 'expired')], n[25][1]['top'])
check('waste: small amounts show cents', 'Lemons ($4.50, expired)' in (n[27][1]['text'] or ''), n[27])
check('waste: no sales, no percentage and no alert', n[28][1]['pct'] is None and n[28][1]['over'] is False and n[29][1]['sent'] == 0, n[28:30])
check('waste: 0 turns it off', n[31][1]['on'] is False and n[31][1]['over'] is False and n[32][1]['sent'] == 0 and n[33][1] == [], n[31:34])
check('waste: listed in Automations', n[35][0] == 200 and len(n[35][1]) == 1, n[35])
done()
