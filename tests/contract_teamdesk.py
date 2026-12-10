"""teamdesk.js vs teamdesk.go (round 33): timesheet sign-off on the clock-in screen, open shifts, the staff handbook
with sign-off per version, and the checklist for someone leaving."""
import re, datetime
from zoneinfo import ZoneInfo
from contractlib import *
from tablekit import *

JN, JG, SN, SG, MN, MG = '/tmp/j33_n', '/tmp/j33_g', '/tmp/j33_sn', '/tmp/j33_sg', '/tmp/j33_mn', '/tmp/j33_mg'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, pin, role in [('Ana Server', '5795', 'staff'), ('Ben Cook', '5796', 'staff'), ('Cal Host', '5797', 'staff'), ('Max Manager', '5799', 'manager')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
login(N, '5795', SN); login(G, '5795', SG); login(N, '5799', MN); login(G, '5799', MG)

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'ids', 'at', 'userId', 'scheduleId', 'updatedAt', 'signedAt', 'createdAt', 'claimedAt')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
def S(r): return (r[0], strip(r[1]))
TZ = ZoneInfo('America/New_York')
def utc_of(day, hm):
    return datetime.datetime.fromisoformat(f'{day}T{hm}:00').replace(tzinfo=TZ).astimezone(datetime.timezone.utc).strftime('%Y-%m-%d %H:%M:%S')

GETS = ['/api/staff/timesheets', '/api/staff/timesheets?week=2026-13-01', '/api/staff/open-shifts', '/api/staff/policies', '/api/staff/policies/99999', '/api/staff/leavers']
for p in GETS: same_get(p, JN, JG)
for p in ['/api/staff/timesheets', '/api/staff/open-shifts', '/api/staff/policies', '/api/staff/leavers']: same_get(p, SN, SG, f'staff {p}')

res = {}
for base, jar, sj, mj, lab in [(N, JN, SN, MN, 'node'), (G, JG, SG, MG, 'go')]:
    r = res[lab] = []
    today = call(base, 'GET', '/api/staff/mod?days=1', jar=jar)[1]['days'][0]['day']
    D = lambda n: (datetime.date.fromisoformat(today) + datetime.timedelta(days=n)).isoformat()
    uid = lambda name: q(lab, f"SELECT id FROM users WHERE name = '{name}'")
    ana, ben, cal, mx = uid('Ana Server'), uid('Ben Cook'), uid('Cal Host'), uid('Max Manager')
    TC = lambda pin: call(base, 'POST', '/api/auth/timecard', {'pin': pin})[1]['extra']
    RQ = lambda pin, kind, body={}: call(base, 'POST', '/api/auth/timecard/request', {'pin': pin, 'kind': kind, **body})

    # ---- timesheet sign-off
    week = call(base, 'GET', '/api/staff/timesheets', jar=jar)[1]['week']
    W = lambda n: (datetime.date.fromisoformat(week) + datetime.timedelta(days=n)).isoformat()
    for u_, d_, a, b_, brk in [(ana, 0, '10:00', '18:30', 30), (ana, 2, '16:00', '23:15', 0), (ben, 1, '07:00', '15:00', 45), (cal, 3, '11:00', '19:00', 0)]:
        own(lab, f"INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) VALUES ({u_}, '{utc_of(W(d_), a)}', '{utc_of(W(d_), b_)}', {brk})")
    own(lab, f"INSERT INTO shifts (user_id, clock_in, break_minutes) VALUES ({cal}, '{utc_of(W(5), '09:00')}', 0)")
    own(lab, f"INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) VALUES ({ana}, '{utc_of(W(-3), '09:00')}', '{utc_of(W(-3), '17:00')}', 0)")
    r.append(strip(TC('5795').get('timesheet'))); r.append(strip(TC('5797').get('timesheet')))
    r.append(RQ('5795', 'timesheet', {'ok': False})); r.append(RQ('5795', 'timesheet', {})); r.append(RQ('5795', 'timesheet', {'ok': False, 'note': ' Missing my Tuesday close '}))
    r.append(RQ('5795', 'timesheet', {'ok': True})); r.append(RQ('5796', 'timesheet', {'ok': True})); r.append(RQ('5799', 'timesheet', {'ok': True}))
    r.append((TC('5795').get('timesheet'),))
    own(lab, f"UPDATE shifts SET clock_out = '{utc_of(W(0), '19:30')}' WHERE user_id = {ana} AND clock_in = '{utc_of(W(0), '10:00')}'")
    r.append(S(call(base, 'GET', '/api/staff/timesheets', jar=jar))); r.append(S(call(base, 'GET', f'/api/staff/timesheets?week={W(4)}', jar=jar)))
    r.append(S(call(base, 'GET', f'/api/staff/timesheets?week={W(-7)}', jar=jar)))
    RS = lambda u_, body={}, w=week: call(base, 'POST', f'/api/staff/timesheets/{w}/{u_}/resolve', body, jar=jar)
    r.append(RS(ana, {'note': 'Fixed the punch'})); r.append(RS(ana)); r.append(RS(ben)); r.append(RS(ana, {}, '2026-02-30')); r.append(call(base, 'POST', f'/api/staff/timesheets/{week}/{ana}/resolve', {}, jar=sj)[0])
    r.append(S(call(base, 'GET', '/api/staff/timesheets', jar=jar)))
    call(base, 'PUT', '/api/staff/settings', {'timesheet_signoff': '0'}, jar=jar)
    r.append((TC('5797').get('timesheet'),)); r.append(RQ('5797', 'timesheet', {'ok': True}))
    r.append(S(call(base, 'GET', '/api/staff/timesheets', jar=jar)))
    call(base, 'PUT', '/api/staff/settings', {'timesheet_signoff': '1'}, jar=jar)
    r.append(call(base, 'PUT', '/api/staff/settings', {'timesheet_signoff': 'on'}, jar=jar)[0])

    # ---- open shifts
    OP = lambda body, j=jar: S(call(base, 'POST', '/api/staff/open-shifts', body, jar=j))
    r.append(OP({'date': D(3), 'start': '16:00', 'end': '22:00'}, sj)); r.append(OP({'date': D(3), 'start': '16:00', 'end': '15:00'})); r.append(OP({'date': D(-1), 'start': '16:00', 'end': '22:00'}))
    r.append(OP({'date': '2026-02-30', 'start': '16:00', 'end': '22:00'})); r.append(OP({'date': D(3), 'start': '25:00', 'end': '22:00'})); r.append(OP({'date': D(3), 'start': '16:00', 'end': '22:00', 'count': 11}))
    r.append(OP({'date': D(3), 'start': '16:00', 'end': '22:00', 'position': ' Server ', 'note': 'Big party', 'count': 2}))
    r.append(OP({'date': D(4), 'start': '07:00', 'end': '13:00', 'position': 'Line'}, mj)); r.append(OP({'date': D(40), 'start': '10:00', 'end': '14:00'}))
    r.append(S(call(base, 'GET', '/api/staff/open-shifts', jar=jar))); r.append(S(call(base, 'GET', '/api/staff/open-shifts', jar=sj)))
    r.append(strip(TC('5795')['openShifts']))
    os_ = [q(lab, f"SELECT id FROM open_shifts WHERE day = '{D(3)}' ORDER BY id LIMIT 1 OFFSET {k}") for k in (0, 1)]
    o4 = q(lab, f"SELECT id FROM open_shifts WHERE day = '{D(4)}'"); o40 = q(lab, f"SELECT id FROM open_shifts WHERE day = '{D(40)}'")
    r.append(RQ('5795', 'open_claim', {'id': os_[0]})); r.append(RQ('5796', 'open_claim', {'id': os_[0]})); r.append(RQ('5795', 'open_claim', {'id': os_[1]}))
    r.append(RQ('5795', 'open_claim', {'id': 99999})); r.append(RQ('5795', 'open_claim', {}))
    c, d = call(base, 'POST', f'/api/staff/open-shifts/{os_[1]}/claim', {}, jar=jar); r.append((c, strip(d)))
    own(lab, f"INSERT INTO schedule (user_id, start_local, end_local) VALUES ({ben}, '{D(4)} 12:00', '{D(4)} 18:00')")
    login(base, '5796', '/tmp/j33_b' + lab)
    c, d = call(base, 'POST', f'/api/staff/open-shifts/{o4}/claim', {}, jar='/tmp/j33_b' + lab); r.append((c, strip(d)))
    own(lab, f"INSERT INTO schedule (user_id, start_local, end_local) VALUES ({ana}, '{D(3)} 06:00', '{D(3)} 10:00')")
    c, d = call(base, 'POST', f'/api/staff/open-shifts/{o4}/claim', {}, jar=sj); r.append((c, strip(d)))
    r.append(call(base, 'DELETE', f'/api/staff/open-shifts/{os_[0]}', jar=jar)); r.append(call(base, 'DELETE', f'/api/staff/open-shifts/{o40}', jar=jar)); r.append(call(base, 'DELETE', f'/api/staff/open-shifts/{o40}', jar=jar))
    r.append(call(base, 'DELETE', f'/api/staff/open-shifts/{o4}', jar=sj)[0])
    own(lab, f"INSERT INTO open_shifts (day, start, end_time, created_at) VALUES ('{D(-2)}', '10:00', '12:00', '{utc_of(D(-3), '10:00')}')")
    r.append(RQ('5797', 'open_claim', {'id': q(lab, f"SELECT id FROM open_shifts WHERE day = '{D(-2)}'")}))
    r.append(S(call(base, 'GET', '/api/staff/open-shifts', jar=jar))); r.append(strip(TC('5797')['openShifts']))
    r.append(q(lab, f"SELECT COUNT(*) FROM schedule WHERE user_id = {ana} AND substr(start_local,1,10) = '{D(3)}'"))

    # ---- staff handbook
    PO = lambda body, j=jar: S(call(base, 'POST', '/api/staff/policies', body, jar=j))
    r.append(PO({'title': 'X', 'body': 'Long enough body'}, sj)); r.append(PO({'title': ' ', 'body': 'Long enough body'})); r.append(PO({'title': 'X', 'body': 'short'}))
    r.append(PO({'title': ' Phones on the floor ', 'body': 'Keep phones in your locker during service. Emergencies: tell a manager.'}))
    r.append(PO({'title': 'Shift meals', 'body': 'One meal per shift at 50% off, eaten on a break.'}, mj))
    p1 = q(lab, "SELECT id FROM policies WHERE title = 'Phones on the floor'"); p2 = q(lab, "SELECT id FROM policies WHERE title = 'Shift meals'")
    r.append(S(call(base, 'GET', '/api/staff/policies', jar=sj))); r.append(strip(TC('5795')['policies']))
    r.append(RQ('5795', 'policy_sign', {'id': p1})); r.append(RQ('5795', 'policy_sign', {'id': 99999}))
    r.append(call(base, 'POST', f'/api/staff/policies/{p2}/sign', {}, jar=sj))
    r.append(S(call(base, 'GET', '/api/staff/policies', jar=jar))); r.append(strip(TC('5795')['policies'])); r.append(S(call(base, 'GET', f'/api/staff/policies/{p1}', jar=sj)))
    r.append(S(call(base, 'PUT', f'/api/staff/policies/{p1}', {'title': 'Phones', 'body': 'Keep phones in your locker during service. Emergencies: tell a manager.'}, jar=jar)))
    r.append(strip(TC('5795')['policies']))
    r.append(S(call(base, 'PUT', f'/api/staff/policies/{p1}', {'title': 'Phones', 'body': 'Phones stay in lockers during service. In an emergency, tell a manager.'}, jar=jar)))
    r.append(strip(TC('5795')['policies'])); r.append(S(call(base, 'GET', f'/api/staff/policies/{p1}', jar=sj))); r.append(S(call(base, 'GET', '/api/staff/policies', jar=sj)))
    r.append(call(base, 'DELETE', f'/api/staff/policies/{p2}', jar=sj)[0]); r.append(call(base, 'DELETE', f'/api/staff/policies/{p2}', jar=jar)); r.append(call(base, 'DELETE', f'/api/staff/policies/{p2}', jar=jar))
    r.append(S(call(base, 'GET', '/api/staff/policies', jar=jar)))

    # ---- someone leaving
    LV = lambda body, j=jar: S(call(base, 'POST', '/api/staff/leavers', body, jar=j))
    r.append(LV({'userId': cal, 'lastDay': D(1)}, sj)); r.append(LV({'userId': mx, 'lastDay': D(1)}, mj)); r.append(LV({'userId': 99999, 'lastDay': D(1)})); r.append(LV({'userId': cal, 'lastDay': '2026-02-30'}))
    r.append(LV({'userId': cal, 'lastDay': D(1), 'reason': 'fired'})); r.append(LV({'userId': cal, 'lastDay': D(1), 'reason': 'school', 'rehire': 'yes', 'exitNotes': ' Back next summer '})); r.append(LV({'userId': cal, 'lastDay': D(2)}))
    r.append(LV({'userId': 1, 'lastDay': D(2)}, mj))
    own(lab, f"INSERT INTO schedule (user_id, start_local, end_local) VALUES ({cal}, '{D(1)} 10:00', '{D(1)} 14:00'), ({cal}, '{D(5)} 10:00', '{D(5)} 14:00'), ({cal}, '{D(6)} 10:00', '{D(6)} 14:00')")
    lv = q(lab, f'SELECT id FROM leavers WHERE user_id = {cal}')
    r.append(S(call(base, 'GET', '/api/staff/leavers', jar=jar)))
    r.append(call(base, 'POST', f'/api/staff/leavers/{lv}/close', {}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/leavers/{lv}/clear-shifts', {}, jar=jar)); r.append(call(base, 'POST', f'/api/staff/leavers/{lv}/clear-shifts', {}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/leavers/{lv}/step', {'step': 'final_pay'}, jar=jar)); r.append(call(base, 'POST', f'/api/staff/leavers/{lv}/step', {'step': 'gear'}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/leavers/{lv}/step', {'step': 'interview'}, jar=jar)); r.append(call(base, 'POST', f'/api/staff/leavers/{lv}/step', {'step': 'interview', 'done': False}, jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/leavers/{lv}', {'lastDay': D(1), 'reason': 'school', 'rehire': 'yes', 'exitNotes': 'Great with guests'}, jar=jar))
    r.append(S(call(base, 'GET', '/api/staff/leavers', jar=jar)))
    own(lab, f'UPDATE shifts SET clock_out = clock_in WHERE user_id = {cal} AND clock_out IS NULL')
    r.append(call(base, 'POST', f'/api/staff/leavers/{lv}/step', {'step': 'interview'}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/leavers/{lv}/close', {}, jar=jar))
    call(base, 'PUT', f'/api/staff/users/{cal}', {'active': False}, jar=jar)
    r.append(call(base, 'POST', f'/api/staff/leavers/{lv}/close', {}, jar=jar)); r.append(call(base, 'POST', f'/api/staff/leavers/{lv}/close', {}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/leavers/{lv}/step', {'step': 'final_pay', 'done': False}, jar=jar)); r.append(call(base, 'DELETE', f'/api/staff/leavers/{lv}', jar=jar))
    r.append(S(call(base, 'GET', '/api/staff/leavers', jar=jar)))
    r.append(LV({'userId': ben, 'lastDay': D(9)})); bl = q(lab, f'SELECT id FROM leavers WHERE user_id = {ben}')
    r.append(call(base, 'DELETE', f'/api/staff/leavers/{bl}', jar=jar)); r.append(call(base, 'DELETE', f'/api/staff/leavers/{bl}', jar=jar)); r.append(call(base, 'GET', '/api/staff/leavers', jar=sj)[0])

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
