"""Lane A round 10, Node vs Go:
1. Pay weeks that start on Sunday (payroll_week_start = 0). Payroll used to read 0 as Monday while the time card read it
   as Sunday; now every pay-week reader agrees that 0 is Sunday:
   - payroll: overtime is counted on Sunday-Saturday weeks (and still on Monday-Sunday weeks when the setting is 1);
   - overtime by week and scheduled vs worked: the same weeks as payroll (weekStartsOn / weekStart is the Sunday);
   - time card, timesheet sign-off and the tip-credit check: the week starts on Sunday too.
2. Who's on (GET /staff/whos-on): the scheduled end comes from today's shifts and yesterday's shifts that run past
   midnight; the one covering now wins, otherwise the nearest. nextDay says the end is the day after the shift's date and
   scheduledEndAt gives the local date and time of the end. Cases depend on the current UTC hour (business time zone UTC)."""
import re, datetime
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jla10_n', '/tmp/jla10_g'
login(N, '8642', JN); login(G, '8642', JG)
STAFF = [('Ann Sample', 'staff', '7981'), ('Pat Example', 'staff', '7982'), ('Kim Example', 'staff', '7983'),
         ('Lee Example', 'staff', '7984'), ('Max Example', 'manager', '7985')]
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in STAFF:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'UTC', 'payroll_week_start': 0, 'ot_weekly_hours': 40, 'rest_min_hours': 0, 'min_wage_cents': 1500}, jar=jar)

def own(lab, sql):
    if lab == 'node': return sqlite(sql)
    return pg(sql)
def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def add_days(d, n):
    return (datetime.date.fromisoformat(d) + datetime.timedelta(days=n)).isoformat()
def wd(d):  # 0 = Sunday
    return (datetime.date.fromisoformat(d).weekday() + 1) % 7

IDS = {'id', 'userId', 'at', 'hours'}
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    return v

NOW = datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None, second=0, microsecond=0)
TODAY = NOW.date().isoformat()
Y = add_days(TODAY, -1)
HM = lambda t: t.strftime('%H:%M')
fmt = lambda t: t.strftime('%Y-%m-%d %H:%M:%S')
SUN = add_days(TODAY, -wd(TODAY))      # this week's Sunday
S = add_days(SUN, -14)                 # the Sunday two weeks ago
LATE_CASE = NOW.hour >= 20             # after 8 pm the overnight shift starts tonight instead of last night
MID_CASE = 4 <= NOW.hour <= 20         # a shift that ended at 1 am, and one later today, can be told apart
END3 = HM(NOW + datetime.timedelta(hours=3))

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    uid = {n.split()[0]: q(lab, f"SELECT id FROM users WHERE name = '{n}'") for n, _, _ in STAFF}
    for t in ['schedule', 'shifts', 'open_shifts', 'shift_swaps', 'orders', 'tip_payouts']:
        own(lab, f"DELETE FROM {t}")
    own(lab, f"UPDATE users SET hourly_cents = 2000 WHERE id = {uid['Ann']}")
    r.append(C('GET', '/mod?days=1')[1]['days'][0]['day'] == TODAY)

    # ---- 1. Ann works 10 hours Sunday to Thursday (50 hours) and 10 hours the next Sunday, as scheduled
    for i in [0, 1, 2, 3, 4, 7]:
        d = add_days(S, i)
        own(lab, f"INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) VALUES ({uid['Ann']}, '{d} 08:00:00', '{d} 18:00:00', 0)")
        own(lab, f"INSERT INTO schedule (user_id, start_local, end_local) VALUES ({uid['Ann']}, '{d} 08:00', '{d} 18:00')")
    pay = lambda a, b: (lambda st, p: [st, p['from'], p['to'], [(x['name'], x['regular'], x['overtime'], x['regularPayCents'], x['overtimePayCents'], x['grossCents']) for x in p['people']], p['totals']])(*C('GET', f'/payroll?from={a}&to={b}'))
    r.append(pay(S, add_days(S, 6)))             # Sunday weeks: 10 hours of overtime in the first week
    r.append(pay(add_days(S, 7), add_days(S, 13)))  # the next Sunday is the start of a new week: no overtime
    st, ow = C('GET', '/overtime/weeks?weeks=4')
    r.append([st, ow.get('weekStartsOn'), [(w['start'], w['end']) for w in ow['byWeek']], strip(ow['byWeek'])])
    st, sv = C('GET', f'/schedule-vs-worked?week={add_days(S, 3)}')
    r.append([st, sv['weekStart'], [(p['name'], p['scheduledHours'], p['workedHours'], p['overtimeHours'], p['scheduledCents'], p['workedCents']) for p in sv['people']]])
    st, tc = call(base, 'POST', '/api/auth/timecard', {'pin': '7981'})
    r.append([st, tc['card']['weekStart']])
    st, ts = C('GET', f'/timesheets?week={add_days(S, 3)}')
    r.append([st, ts['week'], ts['to'], [(x['name'], x['hours']) for x in ts['list']]])
    st, tcr = C('GET', f'/tip-credit?week={add_days(S, 3)}')
    r.append([st, tcr['from'], tcr['to']])
    # the same period on Monday weeks: the first Sunday belongs to the week before, the second Sunday to Ann's 40-hour week
    C('PUT', '/settings', {'payroll_week_start': 1})
    r.append(pay(S, add_days(S, 6)))
    r.append(pay(add_days(S, 7), add_days(S, 13)))
    st, ow1 = C('GET', '/overtime/weeks?weeks=4')
    r.append([st, ow1.get('weekStartsOn'), [(w['start'], w['end']) for w in ow1['byWeek']]])
    C('PUT', '/settings', {'payroll_week_start': 0})
    own(lab, "DELETE FROM shifts"); own(lab, "DELETE FROM schedule")

    # ---- 2. who's on
    for who in ['Ann', 'Pat', 'Kim', 'Lee']:
        own(lab, f"INSERT INTO shifts (user_id, clock_in, break_minutes) VALUES ({uid[who]}, '{fmt(NOW - datetime.timedelta(hours=1))}', 0)")
    if not LATE_CASE:
        # Ann: last night 11:59 pm until 3 hours from now (saved with the end on today's date)
        own(lab, f"INSERT INTO schedule (user_id, start_local, end_local, role_note) VALUES ({uid['Ann']}, '{Y} 23:59', '{TODAY} {END3}', 'Night bar')")
    else:
        # Ann: an hour ago until 2 am tomorrow; last night's 6 pm-2 am shift is over
        own(lab, f"INSERT INTO schedule (user_id, start_local, end_local, role_note) VALUES ({uid['Ann']}, '{Y} 18:00', '{Y} 02:00', 'Old')")
        own(lab, f"INSERT INTO schedule (user_id, start_local, end_local, role_note) VALUES ({uid['Ann']}, '{TODAY} {HM(NOW - datetime.timedelta(hours=1))}', '{add_days(TODAY, 1)} 02:00', 'Night bar')")
    # Pat: only yesterday's day shift, long over: no scheduled end
    own(lab, f"INSERT INTO schedule (user_id, start_local, end_local) VALUES ({uid['Pat']}, '{Y} 09:00', '{Y} 17:00')")
    if MID_CASE:
        # Kim: last night 8 pm-1 am, and today an hour from now for an hour: today's is nearer
        own(lab, f"INSERT INTO schedule (user_id, start_local, end_local) VALUES ({uid['Kim']}, '{Y} 20:00', '{TODAY} 01:00')")
        own(lab, f"INSERT INTO schedule (user_id, start_local, end_local, role_note) VALUES ({uid['Kim']}, '{TODAY} {HM(NOW + datetime.timedelta(hours=1))}', '{TODAY} {HM(NOW + datetime.timedelta(hours=2))}', 'Prep')")
        # Lee: only last night 8 pm-1 am: that end shows (still on after their shift ended)
        own(lab, f"INSERT INTO schedule (user_id, start_local, end_local, role_note) VALUES ({uid['Lee']}, '{Y} 20:00', '{TODAY} 01:00', 'Dish')")
    st, wo = C('GET', '/whos-on')
    r.append([st, wo['count'], sorted([strip(p) for p in wo['on']], key=lambda p: p['name'])])
    st, bp = C('GET', '/break-plan')
    r.append([st, sorted([(p['name'], p['position']) for p in bp['plan']])])
    own(lab, "DELETE FROM shifts"); own(lab, "DELETE FROM schedule")

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))

R = res['node']
check('test clock matches the server day', R[0] is True, R[0])
P1 = R[1]
check('Sunday weeks: payroll counts 10 overtime hours in the Sunday-Thursday week',
      P1[0] == 200 and P1[3] == [('Ann Sample', 40, 10, 80000, 30000, 110000)] and P1[4]['overtime'] == 10, P1)
check('Sunday weeks: the next Sunday starts a new week, no overtime', R[2][3] == [('Ann Sample', 10, 0, 20000, 0, 20000)], R[2])
OW = R[3]
check('overtime by week: weeks start on Sunday', OW[0] == 200 and OW[1] == 0 and all(wd(a) == 0 for a, _ in OW[2]) and OW[2][0][0] == SUN, OW[:3])
wk = {w['start']: w for w in OW[3]}
check('overtime by week: 10 hours in the week of ' + S, wk[S]['team']['overtime'] == 10 and wk[add_days(S, 7)]['team']['overtime'] == 0, OW[3])
SV = R[4]
check('scheduled vs worked: the week starts on Sunday, overtime as payroll', SV[0] == 200 and SV[1] == S and SV[2] == [('Ann Sample', 50, 50, 10, 110000, 110000)], SV)
check('time card week starts on Sunday', R[5] == [200, SUN], R[5])
check('timesheet sign-off week starts on Sunday', R[6] == [200, S, add_days(S, 6), [('Ann Sample', 50)]], R[6])
check('tip-credit week starts on Sunday', R[7] == [200, S, add_days(S, 6)], R[7])
check('Monday weeks: no overtime in the first period (the Sunday belongs to the week before)', R[8][3] == [('Ann Sample', 50, 0, 100000, 0, 100000)], R[8])
check('Monday weeks: the second Sunday makes 50 hours in the Monday-Sunday week', R[9][3] == [('Ann Sample', 0, 10, 0, 30000, 30000)], R[9])
check('Monday weeks: overtime by week starts on Monday', R[10][0] == 200 and R[10][1] == 1 and all(wd(a) == 1 for a, _ in R[10][2]), R[10])
WO = R[11]
on = {p['name']: p for p in WO[2]}
check("who's on answered", WO[0] == 200 and WO[1] == 4, WO[:2])
a = on['Ann Sample']
if not LATE_CASE:
    check("Ann: last night's shift runs to " + END3 + ' today', (a['scheduledEnd'], a['nextDay'], a['scheduledEndAt'], a['position']) == (END3, True, f'{TODAY} {END3}', 'Night bar'), a)
else:
    check("Ann: tonight's shift runs to 2 am tomorrow", (a['scheduledEnd'], a['nextDay'], a['scheduledEndAt'], a['position']) == ('02:00', True, f'{add_days(TODAY, 1)} 02:00', 'Night bar'), a)
p = on['Pat Example']
check("Pat: yesterday's day shift does not count", (p['scheduledEnd'], p['nextDay'], p['scheduledEndAt']) == (None, False, None), p)
if MID_CASE:
    k = on['Kim Example']; l = on['Lee Example']
    END2 = HM(NOW + datetime.timedelta(hours=2))
    check("Kim: today's shift is nearer than last night's", (k['scheduledEnd'], k['nextDay'], k['scheduledEndAt'], k['position']) == (END2, False, f'{TODAY} {END2}', 'Prep'), k)
    check("Lee: last night's shift ended at 1 am", (l['scheduledEnd'], l['nextDay'], l['scheduledEndAt'], l['position']) == ('01:00', True, f'{TODAY} 01:00', 'Dish'), l)
check('break plan answered with the same positions', R[12][0] == 200, R[12])
done()
