"""Lane A round 9, Node vs Go:
1. Shifts past midnight (a shift whose end is not after its start ends the next morning):
   - staffing forecast: a 6 pm-2 am shift counts for 6 pm to midnight and for midnight to 2 am the next day;
   - manager on duty: a manager working until 1 am is the closer;
   - auto-schedule: an overnight shift already covers the early hours of the next day (no extra shift proposed there)
     and counts 8 hours, not minus 16;
   - overtime heads-up: after midnight, the shift that started yesterday is the one looked up;
   - time card: today's, next and upcoming shifts and shifts up for grabs carry nextDay; removal audit says "(next day)";
   - open shifts: an overnight shift clashes with an open shift after midnight.
2. GET /staff/schedule-vs-worked: scheduled vs worked hours per person for last week (or ?week=), with cost, missed,
   unscheduled, late and early, team totals and plain sentences; managers only."""
import re, datetime
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jla9_n', '/tmp/jla9_g'
login(N, '8642', JN); login(G, '8642', JG)
STAFF = [('Ann Sample', 'staff', '7971'), ('Pat Example', 'staff', '7972'), ('Kim Example', 'staff', '7973'),
         ('Lee Example', 'staff', '7974'), ('Max Example', 'manager', '7975')]
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in STAFF:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'UTC', 'payroll_week_start': 1, 'ot_weekly_hours': 40, 'rest_min_hours': 0}, jar=jar)

def own(lab, sql):
    if lab == 'node': return sqlite(sql)
    return pg(sql)
def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def qall(lab, sql):
    if lab == 'node': return [list(x.values())[0] for x in sqlite(sql)]
    v = pg(sql); return [x for x in (v or '').split('\n') if x]
def add_days(d, n):
    return (datetime.date.fromisoformat(d) + datetime.timedelta(days=n)).isoformat()
def wd(d):  # 0 = Sunday
    return (datetime.date.fromisoformat(d).weekday() + 1) % 7

IDS = {'id', 'userId', 'scheduleId', 'at', 'swapId'}
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    return v

NOW = datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None, second=0, microsecond=0)
TODAY = NOW.date().isoformat()
fmt = lambda t: t.strftime('%Y-%m-%d %H:%M:%S')
LATE_CASE = NOW.hour >= 20   # after 8 pm: the overnight shift starts today instead of yesterday
WS = add_days(TODAY, -((wd(TODAY) - 1 + 7) % 7) - 7)   # last week's Monday

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    J = {}
    for name, role, pin in STAFF:
        J[name.split()[0]] = f'/tmp/jla9_{lab}_{pin}'; login(base, pin, J[name.split()[0]])
    uid = {n.split()[0]: q(lab, f"SELECT id FROM users WHERE name = '{n}'") for n, _, _ in STAFF}
    uid['Owner'] = q(lab, "SELECT id FROM users WHERE role = 'owner' ORDER BY id LIMIT 1")
    for t in ['schedule', 'shifts', 'open_shifts', 'shift_swaps', 'orders']:
        own(lab, f"DELETE FROM {t}")
    today = C('GET', '/mod?days=1')[1]['days'][0]['day']
    r.append(today == TODAY)
    D = add_days(today, 2); D1 = add_days(D, 1)
    sid = lambda who, d: q(lab, f"SELECT id FROM schedule WHERE user_id = {uid[who]} AND substr(start_local,1,10) = '{d}' ORDER BY id LIMIT 1")
    def overnight(who, d, start, end, via_put=True):
        """A shift on day d from start to end the next morning (saved the way the edit screen saves it)."""
        C('POST', '/schedule', {'userId': uid[who], 'date': d, 'start': start, 'end': '23:59' if start < '23:59' else start})
        return C('PUT', f"/schedule/{sid(who, d)}", {'start': start, 'end': f'{add_days(d, 1)} {end}'})[0]

    # ---- staffing forecast: Kim 6 pm-2 am on D
    r.append(overnight('Kim', D, '18:00', '02:00'))
    st, f = C('GET', '/forecast')
    byday = {x['date']: [(h['hour'], h['scheduled']) for h in x['hours'] if h['scheduled']] for x in f['days']}
    r.append([st, byday.get(D), byday.get(D1)])

    # ---- manager on duty: Max 12-11 pm, the owner 5 pm-1 am on D
    C('POST', '/schedule', {'userId': uid['Max'], 'date': D, 'start': '12:00', 'end': '23:00'})
    r.append(overnight('Owner', D, '17:00', '01:00'))
    st, m = C('GET', f'/mod?from={D}&days=1')
    r.append([st, strip(m['days'][0])])

    # ---- open shifts: one after midnight on D1 clashes with Kim's overnight shift, one later does not
    r.append(C('POST', '/open-shifts', {'date': D1, 'start': '00:00', 'end': '04:00', 'position': 'Dish'})[0])
    r.append(C('POST', '/open-shifts', {'date': D1, 'start': '03:00', 'end': '06:00', 'position': 'Prep'})[0])
    st, o = C('GET', '/open-shifts', j=J['Kim'])
    r.append([st, [(x['start'], x['end'], x['clash']) for x in o['list']]])
    oid = q(lab, "SELECT id FROM open_shifts WHERE start = '00:00'")
    r.append(C('POST', f'/open-shifts/{oid}/claim', {}, j=J['Kim'])[0])

    # ---- time card: Kim's shifts carry nextDay; Ann sees Kim's overnight shift up for grabs with nextDay
    C('POST', '/schedule', {'userId': uid['Kim'], 'date': add_days(D, 3), 'start': '09:00', 'end': '13:00'})
    st, tc = call(base, 'POST', '/api/auth/timecard', {'pin': '7973'})
    r.append([st, strip(tc['card']['next']), strip(tc['extra']['upcoming'])])
    r.append(C('POST', '/me/swaps', {'scheduleId': sid('Kim', D)}, j=J['Kim']))
    st, tc = call(base, 'POST', '/api/auth/timecard', {'pin': '7971'})
    r.append([st, strip(tc['extra']['openSwaps'])])
    own(lab, f"INSERT INTO schedule (user_id, start_local, end_local, role_note) VALUES ({uid['Lee']}, '{today} 23:00', '{today} 03:00', 'Night')")
    st, tc = call(base, 'POST', '/api/auth/timecard', {'pin': '7974'})
    r.append([st, tc['card']['scheduledToday']])
    st, me = C('GET', '/me/schedule', j=J['Kim'])
    r.append([st, [(x['start_local'], x['end_local']) for x in me['shifts']]])

    # ---- removal audit says "(next day)"
    r.append(C('DELETE', f"/schedule/{sid('Lee', today)}"))
    r.append(qall(lab, "SELECT detail FROM audit WHERE action = 'schedule.remove' ORDER BY id"))

    # ---- auto-schedule: sales at 12:30 am on W+1's weekday in the past weeks; Ann works W 8 pm-2 am
    W = add_days(today, 1)
    for k in (1, 2, 3):
        day = add_days(W, 1 - 7 * k)
        own(lab, f"INSERT INTO orders (number, status, subtotal_cents, total_cents, paid_at, created_at) VALUES ({900 + k}, 'paid', 10000, 10000, '{day} 00:30:00', '{day} 00:30:00')")
    st, a0 = C('GET', f'/schedule/auto?week={W}')
    r.append([st, [(x['name'], x['date'], x['start'], x['end']) for x in a0['shifts']], a0['gaps'], a0['hours']])
    r.append(overnight('Ann', W, '20:00', '02:00'))
    st, a1 = C('GET', f'/schedule/auto?week={W}')
    r.append([st, [(x['name'], x['date'], x['start'], x['end']) for x in a1['shifts']], a1['gaps'], a1['hours']])
    own(lab, "DELETE FROM orders")

    # ---- overtime heads-up: the week starts yesterday; Pat worked 17 hours yesterday, clocked in an hour ago,
    # and is scheduled until 3 hours from now on a shift that started last night (or, late in the day, tonight,
    # saved with the end on the same date)
    y = add_days(today, -1)
    C('PUT', '/settings', {'payroll_week_start': wd(y), 'ot_weekly_hours': 20})
    own(lab, f"DELETE FROM schedule WHERE user_id = {uid['Pat']}")
    own(lab, f"INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) VALUES ({uid['Pat']}, '{y} 00:00:00', '{y} 17:00:00', 0)")
    own(lab, f"INSERT INTO shifts (user_id, clock_in, break_minutes) VALUES ({uid['Pat']}, '{fmt(NOW - datetime.timedelta(hours=1))}', 0)")
    end = (NOW + datetime.timedelta(hours=3)).strftime('%H:%M')
    if not LATE_CASE:
        own(lab, f"INSERT INTO schedule (user_id, start_local, end_local) VALUES ({uid['Pat']}, '{y} 23:59', '{today} {end}')")
    else:
        own(lab, f"INSERT INTO schedule (user_id, start_local, end_local) VALUES ({uid['Pat']}, '{today} {(NOW - datetime.timedelta(hours=1)).strftime('%H:%M')}', '{today} {end}')")
    st, ot = C('GET', '/overtime-heads-up')
    r.append([st, [(x['name'], x['basis']) for x in ot['people']]])
    own(lab, f"DELETE FROM shifts WHERE user_id = {uid['Pat']}")
    own(lab, f"DELETE FROM schedule WHERE user_id = {uid['Pat']}")
    C('PUT', '/settings', {'payroll_week_start': 1, 'ot_weekly_hours': 40})

    # ---- cash flow (owner): the overnight shifts are priced as 8 hours, the same on both
    own(lab, f"UPDATE users SET hourly_cents = 2000 WHERE id = {uid['Kim']}")
    st, cf = C('GET', '/cash-flow?days=14')
    r.append([st, cf['days']])

    # ---- 2. scheduled vs worked, last week
    for who, rate in [('Ann', 2000), ('Pat', 1500), ('Kim', 1800), ('Lee', 0)]:
        own(lab, f"UPDATE users SET hourly_cents = {rate} WHERE id = {uid[who]}")
    rows = [  # (who, day offset, start, end) on the schedule
        ('Ann', 0, '09:00', '17:00'), ('Ann', 1, '18:00', '02:00'), ('Ann', 2, '09:00', '17:00'),
        ('Pat', 0, '10:00', '16:00'),
    ] + [('Kim', i, '09:00', '17:00') for i in range(5)]
    for who, i, a, b in rows:
        d = add_days(WS, i); e = f'{add_days(d, 1) if b <= a else d} {b}'
        own(lab, f"INSERT INTO schedule (user_id, start_local, end_local) VALUES ({uid[who]}, '{d} {a}', '{e}')")
    punches = [  # (who, day offset, in, out, day offset of out)
        ('Ann', 0, '09:10', '17:30', 0), ('Ann', 1, '18:00', '02:30', 2), ('Ann', 3, '10:00', '14:00', 3),
        ('Pat', 0, '10:00', '15:00', 0),
        ('Lee', 4, '11:00', '14:00', 4),
    ] + [('Kim', i, '08:00', '17:00', i) for i in range(5)]
    for who, i, a, b, j in punches:
        own(lab, f"INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) VALUES ({uid[who]}, '{add_days(WS, i)} {a}:00', '{add_days(WS, j)} {b}:00', 0)")
    st, v = C('GET', '/schedule-vs-worked')
    r.append([st, strip(v)])
    r.append(strip(C('GET', f'/schedule-vs-worked?week={add_days(WS, 3)}')))
    r.append(strip(C('GET', f'/schedule-vs-worked?week={add_days(WS, -7)}')))
    r.append(strip(C('GET', '/schedule-vs-worked?week=nope')))
    st, cw = C('GET', f'/schedule-vs-worked?week={today}')
    r.append([st, cw['lastWeek'], cw['nextWeek'], cw['weekStart']])
    r.append(C('GET', '/schedule-vs-worked', j=J['Ann'])[0])

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))

R = res['node']
check('test clock matches the server day', R[0] is True, R[0])
check('Kim 6 pm-2 am saved', R[1] == 200, R[1])
FC = R[2]
check('forecast: 6 pm to midnight on the day', FC[0] == 200 and FC[1] == [(h, 1) for h in range(18, 24)], FC)
check('forecast: midnight to 2 am the next day', FC[2] == [(0, 1), (1, 1)], FC)
check('owner 5 pm-1 am saved', R[3] == 200, R[3])
check('manager on duty: the 1 am finish closes', R[4][0] == 200 and R[4][1]['close']['name'] == 'Owner' and R[4][1]['open']['name'] == 'Max Example', R[4])
check('open shifts posted', R[5] == 200 and R[6] == 200, R[5:7])
check('open shift after midnight clashes with the overnight shift', R[7] == [200, [('00:00', '04:00', True), ('03:00', '06:00', False)]], R[7])
check('cannot claim the clashing open shift', R[8] == 409, R[8])
TC = R[9]
check('next shift carries nextDay', TC[0] == 200 and TC[1]['nextDay'] is True and TC[1]['end'] == '02:00', TC)
check('upcoming: overnight marked, day shift not', [(x['day'], x['nextDay']) for x in TC[2]] == [(add_days(TODAY, 2), True), (add_days(TODAY, 5), False)], TC)
check('swap offered', R[10] == (200, {'ok': True}), R[10])
check('shift up for grabs carries nextDay', R[11][0] == 200 and [(x['start'], x['end'], x['nextDay']) for x in R[11][1]] == [('18:00', '02:00', True)], R[11])
check("today's overnight shift carries nextDay", R[12] == [200, [{'start': '23:00', 'end': '03:00', 'nextDay': True, 'position': 'Night', 'lastNight': False}]], R[12])
check('my schedule lists the overnight shift', R[13][0] == 200 and len(R[13][1]) == 2, R[13])
check('removal ok', R[14][0] == 200, R[14])
check('removal audit says next day', R[15][-1].startswith("Removed Lee Example's ") and '11 pm–3 am (next day) shift' in R[15][-1], R[15])
A0, A1 = R[16], R[18]
W1 = add_days(TODAY, 2)
check('auto-schedule: the after-midnight sales need a shift', A0[0] == 200 and (any(x[1] == W1 and x[2] == '00:00' for x in A0[1]) or any(g['date'] == W1 for g in A0[2])), A0)
check('Ann 8 pm-2 am saved', R[17] == 200, R[17])
check('auto-schedule: the overnight shift already covers it', A1[0] == 200 and not any(x[1] == W1 for x in A1[1]) and not any(g['date'] == W1 for g in A1[2]), A1)
check('auto-schedule: the 8 pm-2 am shift counts 6 hours (not minus 18)', any(h['name'] == 'Ann Sample' and h['hours'] == 6 for h in A1[3]), A1[3])
check('overtime heads-up finds the shift that runs past now', R[19] == [200, [('Pat Example', 'schedule')]], R[19])
check('cash flow answered', R[20][0] == 200, R[20][0])
V = R[21]
check('schedule vs worked answered', V[0] == 200 and V[1]['weekStart'] == WS and V[1]['lastWeek'] is True and V[1]['nextWeek'] == add_days(WS, 7), V)
P = {x['name']: x for x in V[1]['people']}
check('sorted by cost over', [x['name'] for x in V[1]['people']] == ['Kim Example', 'Lee Example', 'Pat Example', 'Ann Sample'], [x['name'] for x in V[1]['people']])
k = P['Kim Example']
check('Kim: 45 worked vs 40 scheduled, overtime at time and a half', (k['scheduledHours'], k['workedHours'], k['overtimeHours'], k['diffHours'], k['scheduledCents'], k['workedCents'], k['diffCents']) == (40, 45, 5, 5, 72000, 85500, 13500), k)
check('Kim sentence', k['line'] == 'Kim Example worked 5 hours more than scheduled, about $135 more.', k['line'])
a = P['Ann Sample']
check('Ann: 24 scheduled (overnight counts 8), 20.83 worked', (a['scheduledHours'], a['workedHours'], a['shifts'], a['missed'], a['unscheduled'], a['late'], a['earlyOut']) == (24, 20.83, 3, 1, 1, 1, 0), a)
check('Ann sentence', a['line'] == 'Ann Sample worked 3.2 hours less than scheduled, about $63 less. Missed 1 shift, 1 shift not on the schedule, late in once.', a['line'])
p = P['Pat Example']
check('Pat: left an hour early', (p['diffHours'], p['diffCents'], p['earlyOut'], p['late']) == (-1, -1500, 1, 0) and p['line'] == 'Pat Example worked 1 hour less than scheduled, about $15 less. Left early once.', p)
l = P['Lee Example']
check('Lee: unscheduled, no pay rate', (l['scheduledHours'], l['workedHours'], l['unscheduled'], l['diffCents']) == (0, 3, 1, 0) and l['line'] == 'Lee Example worked 3 hours more than scheduled. 1 shift not on the schedule.', l)
T = V[1]['totals']
check('team totals', (T['scheduledHours'], T['workedHours'], T['diffHours'], T['diffCents'], T['missed'], T['unscheduled'], T['late'], T['earlyOut']) == (70, 73.83, 3.83, 5660, 1, 2, 1, 1), T)
check('team sentence', T['line'] == 'The team worked 3.8 hours more than scheduled last week, about $57 more. Missed 1 shift, 2 shifts not on the schedule, late in once, left early once.', T['line'])
check('?week= picks the same week by any day in it', R[22] == V, R[22][1]['weekStart'] if isinstance(R[22][1], dict) else R[22])
check('an empty week', R[23][0] == 200 and R[23][1]['people'] == [] and R[23][1]['totals']['line'] == 'Nothing was scheduled or worked that week.' and R[23][1]['lastWeek'] is False, R[23])
check('a bad week falls back to last week', R[24] == V, R[24])
check('this week: no week after', R[25][0] == 200 and R[25][1] is False and R[25][2] is None, R[25])
check('staff cannot see it', R[26] == 403, R[26])
done()
