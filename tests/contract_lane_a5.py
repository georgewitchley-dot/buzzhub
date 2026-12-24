"""Lane A round 5, Node vs Go:
1. schedcheck.js vs schedcheck.go: GET /schedule-check now has a `labor` forecast for the week: scheduled hours x pay
   rate (overtime past the weekly line at time and a half, premium days on top) against the usual sales, per day and
   for the week, with labor % against the labor target. People with no pay rate count in hours and are listed.
2. shiftrules.js vs shiftrules.go: POST /schedule-posts asks for a yes (409 + warnings) when the week has hours with
   too few people or the labor forecast is over target; with confirm it posts and the audit says so."""
import re, datetime, zoneinfo
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jla5_n', '/tmp/jla5_g'
login(N, '8642', JN); login(G, '8642', JG)
STAFF = [('Ann Sample', 'staff', '5981', 1500), ('Pat Example', 'staff', '5982', 2000), ('Lee Example', 'staff', '5983', 0), ('Sam Example', 'staff', '5984', 1800),
         ('Kim Example', 'manager', '5985', 2500)]
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin, _ in STAFF:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)

TZ = zoneinfo.ZoneInfo('America/New_York')
def own(lab, sql):
    if lab == 'node': return sqlite(sql)
    return pg(sql)
def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def add_days(d, n):
    return (datetime.date.fromisoformat(d) + datetime.timedelta(days=n)).isoformat()
def utc(day, hh, mm=10):
    t = datetime.datetime.fromisoformat(f'{day}T{hh:02d}:{mm:02d}:00').replace(tzinfo=TZ).astimezone(datetime.timezone.utc)
    return t.strftime('%Y-%m-%d %H:%M:%S')
def wd(d):  # 0 = Sunday
    return (datetime.date.fromisoformat(d).weekday() + 1) % 7

IDS = {'userId', 'id'}
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    return v

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    J = {}
    for name, role, pin, _ in STAFF:
        J[name.split()[0]] = f'/tmp/jla5_{lab}_{pin}'; login(base, pin, J[name.split()[0]])
    uid = {n.split()[0]: q(lab, f"SELECT id FROM users WHERE name = '{n}'") for n, _, _, _ in STAFF}
    for n, _, _, cents in STAFF:
        own(lab, f"UPDATE users SET hourly_cents = {cents} WHERE id = {uid[n.split()[0]]}")
    C('PUT', '/settings', {'payroll_week_start': 1, 'labor_target_pct': 25, 'ot_weekly_hours': 40})
    own(lab, "DELETE FROM schedule"); own(lab, "DELETE FROM schedule_posts"); own(lab, "DELETE FROM premium_days")

    # ---- nothing scheduled, no sales yet
    st, e = C('GET', '/schedule-check')
    r.append([st, e['labor']])
    ws, frm, to = e['weekStart'], e['from'], e['to']
    wb = add_days(ws, 7)

    # 8 weeks of sales: every day $1,200 at noon and $100 at 3 PM, Fridays $2,000 at 6 PM, Sundays $500 at 9 AM
    rows = []; oid = 970000
    d = frm
    while d <= to:
        for hh, cents in [(12, 40000), (12, 40000), (12, 40000), (15, 10000)] + ([(18, 200000)] if wd(d) == 5 else []) + ([(9, 50000)] if wd(d) == 0 else []):
            oid += 1; rows.append(f"({oid}, {oid}, 'paid', {cents}, {cents}, 1, '{utc(d, hh)}', '{utc(d, hh)}')")
        d = add_days(d, 1)
    own(lab, "INSERT INTO orders (id, number, status, subtotal_cents, total_cents, created_by, created_at, paid_at) VALUES " + ', '.join(rows))

    # week A (next week): Ann 9-5 every day (56 hours: 16 overtime), Pat 11-2, Lee 2:30-4 (no pay rate),
    # Sam Friday 10 PM to 1:30 AM, nobody Friday evening; a time-and-a-half day on Tuesday and a $25 bonus day on Wednesday
    for i in range(7):
        day = add_days(ws, i)
        r.append(C('POST', '/schedule', {'userId': uid['Ann'], 'date': day, 'start': '09:00', 'end': '17:00'})[0])
        r.append(C('POST', '/schedule', {'userId': uid['Pat'], 'date': day, 'start': '11:00', 'end': '14:00'})[0])
        r.append(C('POST', '/schedule', {'userId': uid['Lee'], 'date': day, 'start': '14:30', 'end': '16:00'})[0])
    own(lab, f"INSERT INTO schedule (user_id, start_local, end_local) VALUES ({uid['Sam']}, '{add_days(ws, 4)} 22:00', '{add_days(ws, 5)} 01:30')")
    own(lab, f"INSERT INTO premium_days (day, name, kind, multiplier, bonus_cents, at) VALUES ('{add_days(ws, 1)}', 'Holiday', 'multiplier', 1.5, 0, '2026-01-01 00:00:00')")
    own(lab, f"INSERT INTO premium_days (day, name, kind, multiplier, bonus_cents, at) VALUES ('{add_days(ws, 2)}', 'Big game', 'bonus', 1, 2500, '2026-01-01 00:00:00')")
    st, e = C('GET', '/schedule-check')
    r.append([st, strip(e['labor']), e['few']])
    C('PUT', '/settings', {'labor_target_pct': 10})
    r.append(strip(C('GET', f'/schedule-check?weekStart={add_days(ws, 3)}')[1]['labor']))
    C('PUT', '/settings', {'labor_target_pct': 25})

    # week B: enough people at the busy hours, labor well under target
    for i in range(7):
        r.append(C('POST', '/schedule', {'userId': uid['Ann'], 'date': add_days(wb, i), 'start': '12:00', 'end': '13:00'})[0])
    r.append(C('POST', '/schedule', {'userId': uid['Ann'], 'date': add_days(wb, 6), 'start': '09:00', 'end': '10:00'})[0])
    r.append(C('POST', '/schedule', {'userId': uid['Ann'], 'date': add_days(wb, 4), 'start': '18:00', 'end': '19:00'})[0])
    r.append(C('POST', '/schedule', {'userId': uid['Pat'], 'date': add_days(wb, 4), 'start': '18:00', 'end': '19:00'})[0])
    st, e = C('GET', f'/schedule-check?weekStart={wb}')
    r.append([st, strip(e['labor']), e['few'], e['many']])

    # ---- posting
    r.append(C('POST', '/schedule-posts', {'weekStart': wb}))                       # clean week: posts at once
    r.append(C('POST', '/schedule-posts', {'weekStart': ws}))                       # flagged: asks first
    r.append(C('POST', '/schedule-posts', {'weekStart': ws, 'confirm': False}))
    r.append(C('POST', '/schedule-posts', {'weekStart': ws, 'confirm': True}, j=J['Ann'])[0])   # staff cannot post
    r.append(C('POST', '/schedule-posts', {'weekStart': ws, 'confirm': 'yes'})[0])
    C('PUT', '/settings', {'labor_target_pct': 10})
    r.append(C('POST', '/schedule-posts', {'weekStart': ws}))                       # labor over target too
    r.append(q(lab, f"SELECT COUNT(*) FROM schedule_posts WHERE week_start = '{ws}'"))
    st, p = C('POST', '/schedule-posts', {'weekStart': ws, 'confirm': True}, j=J['Kim'])
    r.append([st, {k: v for k, v in p.items() if k != 'id'}])
    r.append(C('POST', '/schedule-posts', {'weekStart': ws, 'confirm': True}))     # already posted
    r.append([q(lab, "SELECT user_name FROM audit WHERE action = 'schedule.post' ORDER BY id DESC LIMIT 1"),
              q(lab, "SELECT detail FROM audit WHERE action = 'schedule.post' ORDER BY id DESC LIMIT 1"),
              q(lab, "SELECT detail FROM audit WHERE action = 'schedule.post' ORDER BY id LIMIT 1")])
    C('PUT', '/settings', {'labor_target_pct': 25})

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))

R = res['node']
L0 = R[0][1]
check('empty week: zero hours and cost, no labor %', R[0][0] == 200 and L0['week']['hours'] == 0 and L0['week']['laborCents'] == 0 and L0['week']['pct'] is None
      and L0['targetPct'] == 25 and L0['noRate'] == [] and len(L0['days']) == 7, L0)
k = 1 + 21
A = R[k][1]
check('every shift added', all(x == 200 for x in R[1:k]), R[1:k])
days = A['days']
check('Monday: Ann 8h + Pat 3h + Lee 1.5h, $180 cost, $1,300 usual sales', [days[0]['hours'], days[0]['laborCents'], days[0]['salesCents'], days[0]['pct']] == [12.5, 18000, 130000, 13.8], days[0])
check('Tuesday time and a half on top', days[1]['laborCents'] == 18000 + 9000, days[1])
check('Wednesday bonus once a person with a rate', days[2]['laborCents'] == 18000 + 5000, days[2])
check('Friday: past-midnight shift counts on Friday', days[4]['hours'] == 16 and days[4]['laborCents'] == 18000 + 6300 and days[4]['salesCents'] == 330000, days[4])
check('Saturday and Sunday: Ann past 40 hours at time and a half', days[5]['laborCents'] == 18000 + 6000 and days[6]['laborCents'] == 24000, (days[5], days[6]))
w = A['week']
check('week totals', [w['hours'], w['laborCents'], w['salesCents'], w['overtimeHours'], w['premiumCents'], w['over']] == [91, 158300, 1160000, 16, 14000, False], w)
check('week labor %', w['pct'] == 13.6, w)
check('no pay rate: Lee listed with hours', A['noRate'] == [{'name': 'Lee Example', 'hours': 10.5}], A['noRate'])
check('Friday evening is short', R[k][2] >= 1, R[k][2])
L10 = R[k + 1]
check('mid-week date, target 10%: over', L10['targetPct'] == 10 and L10['week']['over'] is True and L10['days'][0]['over'] is True, L10)
k2 = k + 2 + 10
check('week B shifts added', all(x == 200 for x in R[k + 2:k2]), R[k + 2:k2])
B = R[k2]
check('week B: no short hours, labor under target', B[2] == 0 and B[1]['week']['over'] is False and B[1]['week']['hours'] == 10 and B[1]['week']['laborCents'] == 9 * 1500 + 2000, B)
P = R[k2 + 1:]
check('clean week posts without asking', P[0][0] == 200 and P[0][1]['warnings'] == [] and P[0][1]['shifts'] == 10, P[0])
check('flagged week answers 409 with a plain list', P[1][0] == 409 and P[1][1].get('needsConfirm') is True and 'Friday 6–7 pm: too few people' in P[1][1]['warnings']
      and not any(x.startswith('Labor') for x in P[1][1]['warnings']), P[1])
check('confirm false asks again', P[2][0] == 409 and P[2][1]['warnings'] == P[1][1]['warnings'], P[2])
check('staff cannot post', P[3] == 403, P[3])
check('confirm must be yes/no', P[4] == 400, P[4])
check('labor over target warns too', P[5][0] == 409 and 'Labor forecast 13.6% vs target 10%' in P[5][1]['warnings'], P[5])
check('nothing posted while asking', P[6] == 0, P[6])
check('with confirm it posts', P[7][0] == 200 and P[7][1]['weekStart'] == R[0][1]['days'][0]['date'] and P[7][1]['warnings'] == P[5][1]['warnings'], P[7])
check('already posted', P[8][0] == 409 and 'already posted' in P[8][1]['error'], P[8])
check('audit says posted with warnings, by the manager', P[9][0] == 'Kim Example' and ', posted with warnings: ' in P[9][1] and 'Labor forecast 13.6% vs target 10%' in P[9][1]
      and 'warnings' not in P[9][2], P[9])
done()
