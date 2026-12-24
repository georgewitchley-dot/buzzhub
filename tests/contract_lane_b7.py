"""otheads.js + watchreports.js vs otheads.go + watchweeks.go:
- overtime heads-up: everyone on the clock who will cross the weekly overtime line (by their scheduled end today, or within
  1 hour when no end is ahead), what it costs, whether an approved overtime request covers it; Needs you; one alert per
  person per week through POST /overtime-heads-up/check and the "overtime heads-up" job;
- voids, refunds and comps by person, week by week (GET /watch-reports/weeks?weeks=N), with top reasons and flags."""
import re, datetime
from zoneinfo import ZoneInfo
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jb7l2_n', '/tmp/jb7l2_g'
login(N, '8642', JN); login(G, '8642', JG)
PEOPLE = [('Ann Sample', 'staff', '7171', 1100), ('Pat Example', 'manager', '7172', 2000), ('Sam Example', 'staff', '7173', 0),
          ('Lee Example', 'staff', '7174', 1500), ('Kim Example', 'staff', '7175', 1000), ('Jo Sample', 'staff', '7176', 1200)]
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin, _ in PEOPLE:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago'}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    JAR[lab] = f'/tmp/jb7l2_{lab}_ann'; login(base, '7171', JAR[lab])

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$')
IDS = ('id', 'userId', 'at', 'weekHours')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    return v

TZ = ZoneInfo('America/Chicago')
UTC = datetime.timezone.utc
NOW = datetime.datetime.now(UTC).replace(second=0, microsecond=0)
LNOW = NOW.astimezone(TZ)
TODAY = LNOW.date()
WEEK0 = TODAY - datetime.timedelta(days=TODAY.weekday())   # Monday (payroll_week_start 1)
U = lambda d: d.astimezone(UTC).strftime('%Y-%m-%d %H:%M:%S')
L = lambda d: d.astimezone(TZ).strftime('%Y-%m-%d %H:%M')
uid = lambda name: f"(SELECT id FROM users WHERE name = '{name}')"
WS = datetime.datetime.combine(WEEK0, datetime.time(0, 0), TZ)   # start of the payroll week, local

# (name, closed hours earlier this week, hours on the clock now, scheduled end in hours after clock-in or None)
OT = [('Ann Sample', 30, 4, 12), ('Pat Example', 30, 4, 11), ('Sam Example', 35, 4.5, None), ('Lee Example', 36, 5, 7),
      ('Kim Example', 10, 2, 6), ('Jo Sample', 32, 3, 11)]
hours_since_week = (NOW - WS.astimezone(UTC)).total_seconds() / 3600
SKIP_OT = hours_since_week < 50   # need room for the closed shifts this week (Monday/early Tuesday runs)

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    aj = JAR[lab]
    for name, _, _, rate in PEOPLE:
        own(lab, f"UPDATE users SET hourly_cents = {rate} WHERE name = '{name}'")

    # ================= overtime heads-up =================
    if not SKIP_OT:
        for name, closed, on, end in OT:
            a = WS + datetime.timedelta(minutes=1)
            own(lab, f"INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) VALUES ({uid(name)}, '{U(a)}', '{U(a + datetime.timedelta(hours=closed))}', 0)")
            t0 = NOW - datetime.timedelta(hours=on)
            own(lab, f"INSERT INTO shifts (user_id, clock_in, break_minutes) VALUES ({uid(name)}, '{U(t0)}', 0)")
            if end is not None:
                own(lab, f"INSERT INTO schedule (user_id, start_local, end_local) VALUES ({uid(name)}, '{TODAY} 00:01', '{L(t0 + datetime.timedelta(hours=end))}')")
        own(lab, f"INSERT INTO ot_requests (user_id, day, hours, reason, status, decided_by, decided_at, at) VALUES ({uid('Pat Example')}, '{TODAY}', 2, 'Big party', 'approved', 1, '{U(NOW)}', '{U(NOW)}')")
        own(lab, f"INSERT INTO ot_requests (user_id, day, hours, reason, status, decided_by, decided_at, at) VALUES ({uid('Jo Sample')}, '{TODAY}', 1, 'Short staffed', 'approved', 1, '{U(NOW)}', '{U(NOW)}')")
    LIST = lambda: S('GET', '/overtime-heads-up')
    NEED = lambda: [(x['severity'], x['title'], x['detail']) for x in C('GET', '/command/autopilot')[1].get('needs', []) if ':overtime-' in x['id']]
    r.append(LIST()); r.append(NEED())
    r.append(C('GET', '/overtime-heads-up', None, aj)[0])
    r.append(C('POST', '/overtime-heads-up/check', {}, aj)[0])
    r.append(S('POST', '/overtime-heads-up/check', {}))
    r.append(C('POST', '/overtime-heads-up/check', {})[1]['sent'])
    r.append([q(lab, f"SELECT detail FROM audit WHERE action = 'overtime.heads_up' ORDER BY id LIMIT 1 OFFSET {k}") for k in range(4)])
    r.append(q(lab, "SELECT COUNT(*) FROM labor_alerts WHERE key LIKE 'ot:%'"))
    r.append(NEED())
    # a different overtime line, then overtime alerts off
    r.append(C('PUT', '/settings', {'ot_weekly_hours': '45'})[0]); r.append(LIST()); r.append(NEED())
    r.append(C('PUT', '/settings', {'ot_weekly_hours': '36', 'ot_alerts': '0'})[0]); r.append(LIST())
    r.append(C('POST', '/overtime-heads-up/check', {})[1]['sent'])
    r.append(C('PUT', '/settings', {'ot_alerts': '1'})[0])
    r.append(C('POST', '/overtime-heads-up/check', {})[1]['sent'])
    r.append(LIST())
    C('PUT', '/settings', {'ot_weekly_hours': '40'})

    # ================= voids, refunds and comps by week =================
    oid = [9710000]
    def order(name, day, n, cents, status='paid'):
        rows = []
        for _ in range(n):
            oid[0] += 1
            at = U(datetime.datetime.combine(day, datetime.time(12, 0), TZ))
            rows.append(f"({oid[0]}, {oid[0]}, '{status}', {cents}, {cents}, {uid(name)}, '{at}', '{at}')")
        own(lab, "INSERT INTO orders (id, number, status, subtotal_cents, total_cents, created_by, created_at, paid_at) VALUES " + ', '.join(rows))
        return oid[0]
    def vlog(kind, name, day, cents, reason, hm='13:00'):
        o = order(name, day, 1, cents, 'void' if kind == 'void' else 'paid')
        at = U(datetime.datetime.combine(day, datetime.time(*map(int, hm.split(':'))), TZ))
        own(lab, f"INSERT INTO void_log (kind, order_id, amount_cents, reason, note, user_id, at) VALUES ('{kind}', {o}, {cents}, '{reason}', '', {uid(name)}, '{at}')")
    def refund(name, day, cents, reason):
        at = U(datetime.datetime.combine(day, datetime.time(14, 0), TZ))
        rs = 'NULL' if reason is None else "'" + reason + "'"
        own(lab, f"INSERT INTO refunds (order_id, amount_cents, reason, method, user_id, at) VALUES (1, {cents}, {rs}, 'card', {uid(name)}, '{at}')")
    W = lambda k, d=2: WEEK0 + datetime.timedelta(days=7 * k + d)
    order('Ann Sample', W(-1), 10, 5000); order('Pat Example', W(-1), 20, 5000); order('Sam Example', W(-1), 10, 5000)
    for reason in ['mistake', 'mistake', 'mistake', 'quality']: vlog('void', 'Ann Sample', W(-1), 2000, reason)
    vlog('void', 'Pat Example', W(-1), 1000, 'changed_mind')
    refund('Pat Example', W(-1), 500, 'Cold food'); refund('Pat Example', W(-1), 500, None)
    for _ in range(3): vlog('comp', 'Sam Example', W(-1), 500, 'vip')
    for reason in [' Wrong order ', 'Wrong order', 'Too slow']: refund('Sam Example', W(-1), 1500, reason)
    vlog('void', 'Lee Example', W(-2), 700, '')
    order('Lee Example', W(-2), 3, 4000)
    vlog('void', 'Ann Sample', W(-6), 3000, 'test')
    order('Ann Sample', W(0, 0), 2, 2500); vlog('comp', 'Ann Sample', W(0, 0), 400, 'birthday', '00:30')
    WK = lambda qs='', j=jar: S('GET', '/watch-reports/weeks' + qs, None, j)
    for qs in ['', '?weeks=1', '?weeks=2', '?weeks=12', '?weeks=99', '?weeks=abc', '?weeks=0', '?weeks=-3', '?weeks=2.7']:
        r.append(WK(qs))
    r.append(WK('', aj)[0])
    C('PUT', '/settings', {'payroll_week_start': '0'})
    r.append(WK('?weeks=3'))
    C('PUT', '/settings', {'payroll_week_start': '1'})

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
e = res['node']
if not SKIP_OT:
    ppl = {p['name']: p for p in e[0][1]['people']}
    check('heads-up: Ann, Pat, Sam, Lee and Jo listed, not Kim', sorted(ppl) == ['Ann Sample', 'Jo Sample', 'Lee Example', 'Pat Example', 'Sam Example'], sorted(ppl))
    a = ppl.get('Ann Sample', {})
    check('heads-up: Ann 2 overtime hours, $33', a.get('overtimeHours') == 2 and a.get('overtimePayCents') == 3300 and 'about $33 extra. Pre-approved: no.' in a.get('text', ''), a)
    check('heads-up: Pat covered by approval', ppl.get('Pat Example', {}).get('covered') is True, ppl.get('Pat Example'))
    check('heads-up: Jo only partly approved', 'only 1 of the 3 hours' in ppl.get('Jo Sample', {}).get('text', ''), ppl.get('Jo Sample'))
    check('heads-up: Sam near, no end', ppl.get('Sam Example', {}).get('basis') == 'near' and ppl.get('Sam Example', {}).get('overtimeHours') is None, ppl.get('Sam Example'))
    check('heads-up: Lee already over', ppl.get('Lee Example', {}).get('already') is True, ppl.get('Lee Example'))
    check('heads-up: Needs you has 4 (Pat covered)', len(e[1]) == 4, e[1])
    check('heads-up: staff blocked', e[2] == 403 and e[3] == 403, e[2:4])
    check('heads-up: 4 alerts, then none', e[4][1]['sent'] == 4 and e[5] == 0, (e[4][1].get('sent'), e[5]))
else:
    print('  (overtime checks skipped: too early in the payroll week)')
wk = [x for x in e if isinstance(x, tuple) and isinstance(x[1], dict) and 'byWeek' in x[1]]
check('weeks: default 4, clamps', [w[1]['weeks'] for w in wk[:9]] == [4, 1, 2, 12, 12, 4, 4, 1, 2], [w[1]['weeks'] for w in wk])
last = wk[0][1]['byWeek'][1]
lp = {p['name']: p for p in last['people']}
check('weeks: Ann flagged for voids last week', lp.get('Ann Sample', {}).get('void', {}).get('flag') is True and lp['Ann Sample']['reasons'][0] == {'kind': 'void', 'reason': 'mistake', 'count': 3, 'cents': 6000}, lp.get('Ann Sample'))
check('weeks: Sam flagged for comps and refunds, trimmed reason', lp.get('Sam Example', {}).get('flags') == 2 and lp['Sam Example']['reasons'][1]['reason'] == 'Wrong order' and lp['Sam Example']['reasons'][1]['count'] == 2, lp.get('Sam Example'))
check('weeks: Pat not flagged', lp.get('Pat Example', {}).get('flags') == 0, lp.get('Pat Example'))
check('weeks: staff blocked', e[len(e) - 2] == 403, e[len(e) - 2])
done()
