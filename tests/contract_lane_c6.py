"""Lane C round 6, Node vs Go:
1. schedcheck.js vs schedcheck.go: labor.days[].cuts, afterPct and stillOverCents on GET /schedule-check: "Cut here"
   suggestions for days over the labor target (shorten shifts 30 minutes at a time, never leave an hour with too few
   people, never under 3 hours). Applying the cuts gives the promised labor % and no new short-handed hours.
2. sidework.js vs sidework.go: GET /breaks/compliance (missed meal breaks): ?weeks=1..8, clock-in and clock-out times,
   payroll week of each shift, and byWeek with the people who missed breaks each week."""
import re, datetime, zoneinfo
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jlc6_n', '/tmp/jlc6_g'
login(N, '8642', JN); login(G, '8642', JG)
STAFF = [('Ann Sample', 'staff', '6961', 1500), ('Pat Example', 'staff', '6962', 1500), ('Lee Example', 'staff', '6963', 1200),
         ('Kim Example', 'manager', '6964', 2000), ('Sam Example', 'staff', '6965', 0)]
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
TODAY = datetime.datetime.now(TZ).date().isoformat()

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    J = {}
    for name, role, pin, _ in STAFF:
        J[name.split()[0]] = f'/tmp/jlc6_{lab}_{pin}'; login(base, pin, J[name.split()[0]])
    uid = {n.split()[0]: q(lab, f"SELECT id FROM users WHERE name = '{n}'") for n, _, _, _ in STAFF}
    for n, _, _, cents in STAFF:
        r.append(C('PUT', f"/users/{uid[n.split()[0]]}/wage", {'hourlyCents': cents})[0])
    r.append(C('PUT', '/settings', {'payroll_week_start': 1, 'labor_target_pct': 25, 'ot_weekly_hours': 40})[0])

    # ================= 1. "Cut here" suggestions =================
    own(lab, "DELETE FROM schedule")
    st, e = C('GET', '/schedule-check')
    ws, frm, to = e['weekStart'], e['from'], e['to']
    r.append([st, [(d['cuts'], d['afterPct'], d['stillOverCents']) for d in e['labor']['days']]])   # nothing scheduled
    # 8 weeks of sales: noon $300, 1 PM $60, 3 PM $50, 5 PM $20; Fridays $400 more at 6 PM
    rows = []; oid = 970000
    d = frm
    while d <= to:
        for hh, cents in [(12, 10000), (12, 10000), (12, 10000), (13, 6000), (15, 5000), (17, 2000)] + ([(18, 40000)] if wd(d) == 5 else []):
            oid += 1; rows.append(f"({oid}, {oid}, 'paid', {cents}, {cents}, 1, '{utc(d, hh)}', '{utc(d, hh)}')")
        d = add_days(d, 1)
    own(lab, "INSERT INTO orders (id, number, status, subtotal_cents, total_cents, created_by, created_at, paid_at) VALUES " + ', '.join(rows))
    plan = []
    # Monday: Ann 10-17, Lee 12:30-18:30 (over; reachable)
    plan += [('Ann', 0, '10:00', '17:00'), ('Lee', 0, '12:30', '18:30')]
    # Tuesday: four people all day (over, not reachable without going under 3 hours / short-handed)
    plan += [('Ann', 1, '09:00', '21:00'), ('Pat', 1, '09:00', '21:00'), ('Lee', 1, '09:00', '21:00'), ('Kim', 1, '09:00', '21:00')]
    # Wednesday: within target
    plan += [('Ann', 2, '11:00', '14:00')]
    # Thursday: Sam has no pay rate (never cut), Kim with odd minutes
    plan += [('Sam', 3, '10:00', '18:00'), ('Kim', 3, '11:15', '17:45'), ('Pat', 3, '11:00', '15:00')]
    # Friday: busy evening, Kim works it, Lee all day
    plan += [('Kim', 4, '16:00', '22:00'), ('Lee', 4, '10:00', '19:00'), ('Ann', 4, '11:00', '14:00')]
    # Saturday: Kim again (overtime is past 40 hours: Kim has 12 + 6.5 + 6 + 10 + 10)
    plan += [('Kim', 5, '08:00', '18:00'), ('Pat', 5, '11:00', '17:00')]
    for who, i, a, b in plan:
        r.append(C('POST', '/schedule', {'userId': uid[who], 'date': add_days(ws, i), 'start': a, 'end': b})[0])
    own(lab, f"INSERT INTO schedule (user_id, start_local, end_local) VALUES ({uid['Kim']}, '{add_days(ws, 6)} 12:00', '{add_days(ws, 6)} 22:00')")
    own(lab, f"INSERT INTO schedule (user_id, start_local, end_local) VALUES ({uid['Lee']}, '{add_days(ws, 6)} 20:00', '{add_days(ws, 7)} 01:30')")  # past midnight
    r.append(C('POST', '/premium-days', {'day': add_days(ws, 5), 'name': 'Festival', 'kind': 'multiplier', 'multiplier': 1.5})[0])
    st, e = C('GET', '/schedule-check')
    r.append([st, e['labor'], e['days']])
    before = e
    # apply every cut (delete and add the shift again with the new times), then check again
    for day in e['labor']['days']:
        for c in day['cuts']:
            C('DELETE', f"/schedule/{c['scheduleId']}")
            own(lab, f"INSERT INTO schedule (user_id, start_local, end_local) VALUES ({c['userId']}, '{c['newStart']}', '{c['newEnd']}')")
    st, e = C('GET', '/schedule-check')
    r.append([st, e['labor'], e['days']])
    after = e
    # a higher target: nothing over, no cuts; staff cannot see
    r.append(C('PUT', '/settings', {'labor_target_pct': 80})[0])
    st, e = C('GET', '/schedule-check')
    r.append([st, [(d['over'], d['cuts'], d['stillOverCents']) for d in e['labor']['days']]])
    r.append(C('GET', '/schedule-check', j=J['Ann'])[0])
    C('PUT', '/settings', {'labor_target_pct': 25})
    r.append([before, after])

    # ================= 2. missed meal breaks =================
    own(lab, "DELETE FROM shifts")
    sh = []
    def shift(who, day, h1, m1, h2, m2, brk):
        sh.append(f"({uid[who]}, '{utc(day, h1, m1)}', '{utc(day, h2, m2)}', {brk})")
    for back in (0, 1, 3, 8, 12, 20, 30, 50, 60):
        day = add_days(TODAY, -back)
        shift('Ann', day, 9, 0, 17, 30, 0)          # 8.5 h, no break
        shift('Pat', day, 10, 0, 17, 0, 15)         # 7 h, 15 minutes: short
        shift('Lee', day, 10, 0, 18, 0, 30)         # 8 h, 30 minutes: fine
        shift('Kim', day, 11, 0, 16, 30, 0)         # 5.5 h: not long
    shift('Sam', add_days(TODAY, -2), 17, 0, 23, 45, 0)   # 6.75 h, no break
    own(lab, "INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) VALUES " + ', '.join(sh))
    own(lab, f"INSERT INTO shifts (user_id, clock_in, break_minutes) VALUES ({uid['Kim']}, '{utc(TODAY, 6)}', 0)")   # still on the clock
    for qs in ('', '?weeks=1', '?weeks=2', '?weeks=4', '?weeks=8', '?weeks=9', '?weeks=0', '?weeks=abc', '?weeks=1.5', '?days=62', '?days=10', '?weeks=3&days=5'):
        st, x = C('GET', '/breaks/compliance' + qs)
        r.append([qs, st, x])
    C('PUT', '/settings', {'payroll_week_start': 0, 'break_after_hours': 7, 'break_minutes_planned': '20'})
    st, x = C('GET', '/breaks/compliance?weeks=4')
    r.append(['sunday', st, x])
    C('PUT', '/settings', {'payroll_week_start': 1, 'break_after_hours': 6, 'break_minutes_planned': '30'})
    r.append(C('GET', '/breaks/compliance', j=J['Ann'])[0])
    r.append(C('GET', '/breaks/compliance?weeks=2', j=J['Kim'])[0])

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b) if a != b else '')
check('same number of steps', len(res['node']) == len(res['go']))

R = res['node']
check('wages and settings saved', all(x == 200 for x in R[0:6]), R[0:6])
check('nothing scheduled: no cuts', R[6][0] == 200 and all(c == [] and s == 0 for c, _, s in R[6][1]), R[6])
k = 7 + 15
check('every shift and the premium day added', all(x == 200 for x in R[7:k + 1]), R[7:k + 1])
bl, al = R[k + 1][1], R[k + 2][1]
bd = R[k + 1][2]; ad = R[k + 2][2]
mon, tue, wed, thu = bl['days'][0], bl['days'][1], bl['days'][2], bl['days'][3]
check('Monday is over and gets cuts that reach the target', mon['over'] and len(mon['cuts']) > 0 and mon['afterPct'] <= 25 and mon['stillOverCents'] == 0, mon)
check('Tuesday cannot reach the target: still over by some amount', tue['over'] and tue['stillOverCents'] > 0 and tue['afterPct'] > 25, tue)
check('Wednesday within target: no cuts', not wed['over'] and wed['cuts'] == [] and wed['afterPct'] == wed['pct'], wed)
check('no cut for someone without a pay rate', all(c['name'] != 'Sam Example' for d in bl['days'] for c in d['cuts']), thu)
allcuts = [c for d in bl['days'] for c in d['cuts']]
check('cuts are 30-minute steps and keep 3 hours', all(c['minutes'] > 0 and c['minutes'] % 30 == 0 for c in allcuts)
      and all((datetime.datetime.fromisoformat(c['newEnd']) - datetime.datetime.fromisoformat(c['newStart'])).total_seconds() >= 3 * 3600 for c in allcuts), allcuts)
check('each cut says what it saves and the labor % after it', all(c['savesCents'] > 0 and re.match(r"^(Cut|Start) \w+'s \w+day shift .*: saves \$\d+\.\d\d, labor [\d.]+%$", c['text']) for c in allcuts), [c['text'] for c in allcuts])
for d in bl['days']:
    p = [c['pct'] for c in d['cuts']]
    check(f"{d['name']}: labor % goes down cut by cut and ends at afterPct", p == sorted(p, reverse=True) and (not p or p[-1] == d['afterPct']), d)
check('wording names the person, day and times', any(re.match(r"^(Cut Ann's Monday shift to|Start Ann's Monday shift at) ", c['text']) and ('5 pm' in c['text'] or '10 am' in c['text']) for c in mon['cuts']), [c['text'] for c in mon['cuts']])
# applying the cuts gives the promised labor % and no new short-handed hours
check('after applying: each day lands on its afterPct', [d['pct'] for d in al['days']] == [d['afterPct'] for d in bl['days']], ([d['pct'] for d in al['days']], [d['afterPct'] for d in bl['days']]))
few_b = {(d['date'], f['h']) for d in bd for f in d['flags'] if f['flag'] == 'few'}
few_a = {(d['date'], f['h']) for d in ad for f in d['flags'] if f['flag'] == 'few'}
check('after applying: no new hour with too few people', few_a <= few_b, (few_a - few_b))
check('after applying: Monday no longer over', not al['days'][0]['over'] and al['days'][0]['cuts'] == [], al['days'][0])
check('higher target: Monday no longer over, days within target have no cuts', R[k + 4][0] == 200 and not R[k + 4][1][0][0] and all(c == [] and s == 0 for o, c, s in R[k + 4][1] if not o), R[k + 4])
check('staff cannot check the schedule', R[k + 5] == 403, R[k + 5])

B = R[k + 7:k + 7 + 12]
dflt, w1, w2, w4, w8, w9, w0, wabc, w15, d62, d10, both_ = [x[2] for x in B]
check('default is 2 weeks', dflt['days'] == 14 and dflt['weeks'] == 2 and dflt['from'] == add_days(TODAY, -13) and dflt['to'] == TODAY, dflt)
check('weeks=1/4/8', w1['days'] == 7 and w4['days'] == 28 and w8['days'] == 56 and w8['weeks'] == 8, (w1['days'], w4['days'], w8['days']))
check('bad weeks fall back to 2 weeks', all(x['days'] == 14 for x in (w9, w0, wabc, w15)), [x['days'] for x in (w9, w0, wabc, w15)])
check('days still works; weeks wins', d62['days'] == 62 and d62['weeks'] is None and d10['days'] == 10 and both_['days'] == 21, (d62['days'], d10['days'], both_['days']))
check('2 weeks: Ann no break and Pat short break on 5 days each, Sam once', len(w2['missed']) == 11 and w2['longShifts'] == 16
      and [(p['name'], p['missed'], p['shifts']) for p in w2['byPerson']] == [('Ann Sample', 5, 5), ('Pat Example', 5, 5), ('Sam Example', 1, 1)], (w2['longShifts'], w2['byPerson']))
m = next(x for x in w2['missed'] if x['name'] == 'Ann Sample')
check('a shift shows its date, clock-in and clock-out times, week', m['start'] == '09:00' and m['end'] == '17:30' and m['problem'] == 'none' and m['hours'] == 8.5
      and m['endDate'] == m['date'] and wd(m['weekStart']) == 1 and m['weekStart'] <= m['date'] <= add_days(m['weekStart'], 6), m)
check('short break shows its minutes', any(x['name'] == 'Pat Example' and x['problem'] == 'short' and x['breakMinutes'] == 15 and x['start'] == '10:00' for x in w2['missed']), w2['missed'])
check('by week: newest first, every week has its long shifts and the people who missed', [w['weekStart'] for w in w8['byWeek']] == sorted([w['weekStart'] for w in w8['byWeek']], reverse=True)
      and sum(w['longShifts'] for w in w8['byWeek']) == w8['longShifts'] and sum(w['missed'] for w in w8['byWeek']) == len(w8['missed'])
      and all(w['weekEnd'] == add_days(w['weekStart'], 6) for w in w8['byWeek'])
      and all(sum(p['missed'] for p in w['people']) == w['missed'] for w in w8['byWeek']), w8['byWeek'])
check('still on the clock and short shifts do not count', all(x['name'] != 'Kim Example' for x in w8['missed']), w8['missed'])
sun = R[k + 7 + 12][2]
check('Sunday week start, 7-hour line, 20-minute break', sun['afterHours'] == 7 and sun['minMinutes'] == 20 and all(wd(w['weekStart']) == 0 for w in sun['byWeek'])
      and all(x['name'] == 'Ann Sample' for x in sun['missed']), sun)
check('staff cannot see it, a manager can', R[k + 7 + 13] == 403 and R[k + 7 + 14] == 200, R[k + 7 + 13:k + 7 + 15])
done()
