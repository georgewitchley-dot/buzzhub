"""Lane A round 7, Node vs Go:
1. PUT /staff/schedule/:id (shiftrules.js vs schededit.go): change a scheduled shift (times as 'HH:MM' or full stamps,
   day, person, note) with the same checks as adding one, the same warnings, an audit line in plain words, and on a
   posted week the change is logged at once (with predictability pay) and the answer says so.
   DELETE /staff/schedule/:id now writes an audit line too (round 49: the answer also says whether the week was posted).
2. Applying the "Where to cut" suggestions through the PUT brings the day to the labor target.
3. POST /schedule-posts: the 409 for a week over the labor target carries the suggested cuts."""
import re, datetime, zoneinfo
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jla7_n', '/tmp/jla7_g'
login(N, '8642', JN); login(G, '8642', JG)
STAFF = [('Ann Sample', 'staff', '7961', 1500), ('Pat Example', 'staff', '7962', 1500), ('Lee Example', 'staff', '7963', 1200),
         ('Kim Example', 'manager', '7964', 2000), ('Sam Example', 'staff', '7965', 0)]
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
def qall(lab, sql):
    if lab == 'node': return [list(x.values())[0] for x in sqlite(sql)]
    v = pg(sql); return [x for x in (v or '').split('\n') if x]
def add_days(d, n):
    return (datetime.date.fromisoformat(d) + datetime.timedelta(days=n)).isoformat()
def utc(day, hh, mm=10):
    t = datetime.datetime.fromisoformat(f'{day}T{hh:02d}:{mm:02d}:00').replace(tzinfo=TZ).astimezone(datetime.timezone.utc)
    return t.strftime('%Y-%m-%d %H:%M:%S')
def wd(d):  # 0 = Sunday
    return (datetime.date.fromisoformat(d).weekday() + 1) % 7

IDS = {'id', 'userId', 'scheduleId', 'at'}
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
        J[name.split()[0]] = f'/tmp/jla7_{lab}_{pin}'; login(base, pin, J[name.split()[0]])
    uid = {n.split()[0]: q(lab, f"SELECT id FROM users WHERE name = '{n}'") for n, _, _, _ in STAFF}
    for n, _, _, cents in STAFF:
        C('PUT', f"/users/{uid[n.split()[0]]}/wage", {'hourlyCents': cents})
    C('PUT', '/settings', {'payroll_week_start': 1, 'labor_target_pct': 15, 'ot_weekly_hours': 40})
    own(lab, "DELETE FROM schedule")
    st, e = C('GET', '/schedule-check')
    ws, frm, to = e['weekStart'], e['from'], e['to']
    # 8 weeks of sales: noon $300, 1 PM $60, 3 PM $50, 5 PM $20; Fridays $400 more at 6 PM
    rows = []; oid = 970000
    d = frm
    while d <= to:
        for hh, cents in [(12, 10000), (12, 10000), (12, 10000), (13, 6000), (15, 5000), (17, 2000)] + ([(18, 40000)] if wd(d) == 5 else []):
            oid += 1; rows.append(f"({oid}, {oid}, 'paid', {cents}, {cents}, 1, '{utc(d, hh)}', '{utc(d, hh)}')")
        d = add_days(d, 1)
    own(lab, "INSERT INTO orders (id, number, status, subtotal_cents, total_cents, created_by, created_at, paid_at) VALUES " + ', '.join(rows))
    plan = [('Ann', 0, '10:00', '17:00'), ('Lee', 0, '12:30', '18:30'),               # Monday: over, cuts reach the target
            ('Ann', 2, '11:00', '14:00'),                                              # Wednesday: within target
            ('Kim', 4, '16:00', '22:00'), ('Lee', 4, '10:00', '19:00'), ('Ann', 4, '11:00', '14:00'),
            ('Pat', 5, '11:00', '17:00')]
    for who, i, a, b in plan:
        r.append(C('POST', '/schedule', {'userId': uid[who], 'date': add_days(ws, i), 'start': a, 'end': b})[0])
    sid = lambda who, i: q(lab, f"SELECT id FROM schedule WHERE user_id = {uid[who]} AND substr(start_local,1,10) = '{add_days(ws, i)}' ORDER BY id LIMIT 1")

    # ---- 3. posting a week over the labor target: the 409 carries the cuts
    st, p = C('POST', '/schedule-posts', {'weekStart': ws})
    r.append([st, strip(p)])
    post409 = p

    # ---- 2. apply the Monday cuts through the PUT
    st, e = C('GET', '/schedule-check')
    mon = e['labor']['days'][0]
    r.append([st, strip(mon)])
    for c in mon['cuts']:
        st, a = C('PUT', f"/schedule/{c['scheduleId']}", {'start': c['newStart'], 'end': c['newEnd']})
        r.append([st, a])
    st, e = C('GET', '/schedule-check')
    r.append([st, strip(e['labor']['days'][0])])
    monAfter = e['labor']['days'][0]
    r.append(qall(lab, "SELECT detail FROM audit WHERE action = 'schedule.edit' ORDER BY id"))

    # ---- 1. the PUT: checks and answers
    ann_wed = sid('Ann', 2)
    r.append(C('PUT', '/schedule/999999', {'start': '10:00', 'end': '12:00'}))                       # gone
    r.append(C('PUT', f'/schedule/{ann_wed}', {'start': '14:00', 'end': '11:00'}))                    # end before start
    r.append(C('PUT', f'/schedule/{ann_wed}', {'start': '14:00', 'end': '14:00'}))
    r.append(C('PUT', f'/schedule/{ann_wed}', {'start': '9am', 'end': '11:00'}))                      # bad time
    r.append(C('PUT', f'/schedule/{ann_wed}', {'end': '11:00'}))                                      # no start
    r.append(C('PUT', f'/schedule/{ann_wed}', {'start': '10:00', 'end': '12:00', 'date': '2026-02-30'}))  # not a day
    r.append(C('PUT', f'/schedule/{ann_wed}', {'start': '10:00', 'end': '12:00', 'userId': 999999}))      # unknown person
    r.append(C('PUT', f'/schedule/{ann_wed}', {'start': '10:00', 'end': '12:00', 'note': 'x' * 41}))
    r.append(C('PUT', f'/schedule/{ann_wed}', {'start': f'{add_days(ws, 2)} 20:00', 'end': f'{add_days(ws, 3)} 21:00'}))  # too long
    r.append(C('PUT', f'/schedule/{ann_wed}', {'start': '10:00', 'end': '12:00'}, j=J['Ann'])[0])     # staff cannot
    r.append(q(lab, f"SELECT start_local || '|' || end_local FROM schedule WHERE id = {ann_wed}"))  # unchanged
    r.append(C('PUT', f'/schedule/{ann_wed}', {'start': '11:00', 'end': '14:00'}))                    # nothing changed: no audit line
    r.append(C('PUT', f'/schedule/{ann_wed}', {'start': '16:00', 'end': '20:30'}))                    # 11-2 -> 4-8:30
    r.append(C('PUT', f'/schedule/{ann_wed}', {'start': '16:00', 'end': '20:30', 'note': 'Bar'}))     # note only
    r.append(C('PUT', f'/schedule/{ann_wed}', {'start': '16:00', 'end': '20:30', 'role_note': None})) # note cleared
    r.append(C('PUT', f'/schedule/{ann_wed}', {'start': '16:00', 'end': '20:30', 'userId': uid['Pat']}))  # given to Pat
    r.append(C('PUT', f'/schedule/{ann_wed}', {'start': '09:30', 'end': '13:00', 'date': add_days(ws, 3), 'userId': uid['Ann']}))  # Thursday, back to Ann
    r.append(C('PUT', f'/schedule/{ann_wed}', {'start': f'{add_days(ws, 3)} 20:00', 'end': f'{add_days(ws, 4)} 01:30'}))  # past midnight
    r.append(q(lab, f"SELECT start_local || '|' || end_local || '|' || COALESCE(role_note, '-') FROM schedule WHERE id = {ann_wed}"))
    # same warnings as adding: rest between shifts
    C('PUT', '/settings', {'rest_min_hours': 12})
    r.append(C('PUT', f'/schedule/{ann_wed}', {'start': '17:00', 'end': '23:00', 'date': add_days(ws, 3)}))  # Friday 11-2 the next day: fine
    r.append(C('PUT', f'/schedule/{ann_wed}', {'start': '20:00', 'end': '23:30', 'date': add_days(ws, 3)}))  # 11.5 hours before Friday 11 am
    C('PUT', '/settings', {'rest_min_hours': 0})
    r.append(qall(lab, "SELECT detail FROM audit WHERE action = 'schedule.edit' ORDER BY id"))
    # delete writes an audit line; the answer is unchanged
    r.append(C('DELETE', f'/schedule/{ann_wed}'))
    r.append(C('DELETE', '/schedule/999999'))
    r.append(qall(lab, "SELECT detail FROM audit WHERE action = 'schedule.remove' ORDER BY id"))

    # ---- 1. a posted week: the change is logged at once, with predictability pay inside the notice window
    C('PUT', '/settings', {'fair_notice_days': 14, 'fair_premium_cents': 1500})
    st, p = C('POST', '/schedule-posts', {'weekStart': ws, 'confirm': True})
    r.append(st)
    pat_sat = sid('Pat', 5)
    r.append(C('PUT', f'/schedule/{pat_sat}', {'start': '11:00', 'end': '15:30'}))
    r.append(C('PUT', f'/schedule/{pat_sat}', {'start': '11:00', 'end': '15:30', 'userId': uid['Lee']}))
    r.append(C('PUT', f'/schedule/{pat_sat}', {'start': '11:00', 'end': '15:30', 'note': 'Patio'}))   # note only: nothing to log
    st, f = C('GET', f'/fair-schedule?weekStart={ws}')
    r.append([st, strip(f['changes']), f['totals']])
    r.append(q(lab, "SELECT COUNT(*) FROM schedule_changes"))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))

R = res['node']
k = 7
check('shifts added', all(x == 200 for x in R[:k]), R[:k])
P = R[k]
check('posting a week over target answers 409 with cuts', P[0] == 409 and P[1]['needsConfirm'] and any(w.startswith('Labor forecast') for w in P[1]['warnings'])
      and len(P[1]['cuts']) > 0 and all(c['text'].startswith(('Cut ', 'Start ')) and c['newStart'] and c['newEnd'] and c['dayName'] for c in P[1]['cuts']), P)
mon = R[k + 1][1]
check('Monday has cuts', mon['over'] and len(mon['cuts']) > 0, mon)
n = len(mon['cuts'])
check('the 409 lists the same Monday cuts', [c['text'] for c in P[1]['cuts'] if c['dayName'] == 'Monday'] == [c['text'] for c in mon['cuts']], P[1]['cuts'])
check('each cut applied', all(x[0] == 200 and x[1]['ok'] and x[1]['posted'] is False and x[1]['notice'] is None for x in R[k + 2:k + 2 + n]), R[k + 2:k + 2 + n])
after = R[k + 2 + n][1]
check('after applying, Monday is where the cuts said, with no cuts left',  after['cuts'] == [] and after['pct'] == mon['afterPct'], after)
aud = R[k + 3 + n]
check('audit in plain words', len(aud) == n and all(x.startswith('Changed ') and "'s Monday shift from " in x for x in aud), aud)
v = R[k + 4 + n:]
check('gone: 404', v[0][0] == 404, v[0])
check('end before start: 400', v[1] == (400, {'error': 'End must be after start'}) and v[2][0] == 400, v[1:3])
check('bad time / missing start / bad day: 400', v[3][0] == 400 and 'Pick a start time' in v[3][1]['error'] and v[4][0] == 400 and v[5][0] == 400, v[3:6])
check('unknown person: 404', v[6] == (404, {'error': 'Unknown team member'}), v[6])
check('note too long, too long a shift: 400', v[7][0] == 400 and v[8] == (400, {'error': 'A shift can end the next morning at the latest'}), v[7:9])
check('staff cannot change the schedule', v[9] == 403, v[9])
check('nothing saved by a refused change', v[10] == f'{add_days(ws, 2)} 11:00|{add_days(ws, 2)} 14:00', v[10])
check('times changed', v[12][0] == 200 and v[12][1]['warnings'] == [], v[12])
check('past midnight is fine', v[17][0] == 200, v[17])
check('final row', v[18].endswith('20:00|' + add_days(v[18][:10], 1) + ' 01:30|-'), v[18])
check('rest warning like adding a shift', v[19][1]['warnings'] == [] and len(v[20][1]['warnings']) == 1 and 'rest' in v[20][1]['warnings'][0], v[19:21])
A = v[21][n:]
check('edit audit lines', A[0] == "Changed Ann Sample's Wednesday shift from 11 am–2 pm to 4–8:30 pm (" + A[0].split('(')[1] and A[1].startswith("Changed the note on Ann Sample's Wednesday 4–8:30 pm shift")
      and A[2].startswith("Changed the note on") and A[3].startswith("Gave Ann Sample's Wednesday 4–8:30 pm shift to Pat Example (")
      and A[4].startswith("Changed Pat Example's Wednesday shift from 4–8:30 pm to Thursday 9:30 am–1 pm and gave it to Ann Sample (") and ' to ' in A[4].split('(')[1]
      and A[5].startswith("Changed Ann Sample's Thursday shift from 9:30 am–1 pm to 8 pm–1:30 am") and len(A) == 8, A)
check('delete answers ok and is in the audit', v[22] == (200, {'ok': True, 'posted': False, 'premiumCents': 0, 'notice': None}) and v[23] == (200, {'ok': True, 'posted': False, 'premiumCents': 0, 'notice': None}) and len(v[24]) == 1 and v[24][0].startswith("Removed Ann Sample's Thursday 8–11:30 pm shift ("), v[22:25])
Pv = v[25:]
check('week posted', Pv[0] == 200, Pv[0])
check('posted week: logged with predictability pay', Pv[1][0] == 200 and Pv[1][1]['posted'] is True and Pv[1][1]['premiumCents'] == 1500
      and Pv[1][1]['notice'].startswith('This week was already posted, so the change is logged') and '$15.00 predictability pay' in Pv[1][1]['notice'], Pv[1])
check('moved to someone else: two changes owed', Pv[2][1]['posted'] is True and Pv[2][1]['premiumCents'] == 3000 and 'Pat and Lee get an alert' in Pv[2][1]['notice'], Pv[2])
check('note only: nothing logged', Pv[3][1]['posted'] is False and Pv[3][1]['notice'] is None, Pv[3])
F = Pv[4]
check('fair schedule shows the changes', F[0] == 200 and F[2]['changes'] == 3 and F[2]['owedCents'] == 4500 and {c['kind'] for c in F[1]} == {'changed', 'removed', 'added'}, F)
check('logged once', Pv[5] == 3, Pv[5])
done()
