"""Round 43, lane A: copyweek.js vs copyweek.go (copy last week's schedule into another pay week: same weekday and
times, overnight shifts end the next morning, people who left / are off / not available / already on are left out
with a plain reason, preview first) and certificate reminders (desk.js / desk.go: "Needs you" lists expired
certificates of people still on the team)."""
import re, datetime
from contractlib import *
from tablekit import sqlite, pg

JN, JG = '/tmp/ja13_n', '/tmp/ja13_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Ann Sample', 'staff', '7131'), ('Pat Example', 'staff', '7132'), ('Lee Tester', 'staff', '7133'), ('Kim Sample', 'manager', '7134')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
SJ = {}
for lab, base in [('node', N), ('go', G)]:
    SJ[lab] = f'/tmp/ja13_{lab}_ann'; login(base, '7131', SJ[lab])

# ONE "today" for both servers (the business's local day, from Node), used wherever days are compared.
TODAY = call(N, 'GET', '/api/staff/shifts', jar=JN)[1]['today']
day = lambda n: (datetime.date.fromisoformat(TODAY) + datetime.timedelta(days=n)).isoformat()

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

IDS = ('id', 'user_id', 'userId')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str): return re.sub(r'(cert-expired-)\d+', r'\1N', v)
    return v

# Source week: Monday 2027-03-01 (pay weeks start on Monday by default). US clocks change on Sunday 2027-03-14.
W1, W2, W3 = '2027-03-01', '2027-03-08', '2027-03-15'
res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    uid = {n: q(lab, f"SELECT id FROM users WHERE name = '{n}'") for n in ['Ann Sample', 'Pat Example', 'Lee Tester', 'Kim Sample']}
    add = lambda who, d, s, e, note=None: C('POST', '/schedule', {'userId': uid[who], 'date': d, 'start': s, 'end': e, **({'note': note} if note else {})})

    # ---- the source week
    add('Ann Sample', '2027-03-01', '09:00', '17:00', 'Host')        # Monday: copied
    add('Ann Sample', '2027-03-03', '10:00', '16:00')                 # Wednesday: approved time off in the target week
    add('Ann Sample', '2027-03-05', '18:00', '23:00', 'Bar')          # Friday: made overnight below (ends Saturday 02:00)
    sid = q(lab, "SELECT id FROM schedule WHERE start_local = '2027-03-05 18:00'")
    r.append(C('PUT', f'/schedule/{sid}', {'start': '2027-03-05 18:00', 'end': '2027-03-06 02:00'})[0])
    add('Pat Example', '2027-03-02', '10:00', '14:00')                # Tuesday: Pat is not available on Tuesdays
    add('Pat Example', '2027-03-04', '12:00', '20:00')                # Thursday: already on in the target week
    add('Pat Example', '2027-03-06', '08:00', '20:00')                # Saturday: Pat is only available 09:00-17:00
    add('Pat Example', '2027-03-07', '11:00', '15:00')                # Sunday (last day of the week): copied
    add('Lee Tester', '2027-03-02', '09:00', '13:00')                 # Lee no longer works here
    add('Kim Sample', '2027-03-03', '07:00', '15:00')
    add('Kim Sample', '2027-03-03', '07:00', '15:00')                 # the same shift twice: the second is left out
    add('Kim Sample', '2027-02-28', '09:00', '12:00')                 # Sunday before the week: not copied
    add('Kim Sample', '2027-03-08', '09:00', '12:00')                 # already in the target week: stays, not copied
    add('Pat Example', '2027-03-11', '12:00', '16:00')                # Pat's Thursday in the target week
    own(lab, f"INSERT INTO time_off (user_id, start_date, end_date, reason, status) VALUES ({uid['Ann Sample']}, '2027-03-10', '2027-03-10', 'Dentist', 'approved')")
    own(lab, f"INSERT INTO time_off (user_id, start_date, end_date, reason, status) VALUES ({uid['Ann Sample']}, '2027-03-08', '2027-03-08', 'Maybe', 'pending')")
    own(lab, f"INSERT INTO availability (user_id, dow, available, start_time, end_time) VALUES ({uid['Pat Example']}, 2, 0, NULL, NULL)")
    own(lab, f"INSERT INTO availability (user_id, dow, available, start_time, end_time) VALUES ({uid['Pat Example']}, 6, 1, '09:00', '17:00')")
    own(lab, f"UPDATE users SET active = 0 WHERE id = {uid['Lee Tester']}")

    # ---- checks
    r.append(S('POST', '/schedule/copy-week', {'from': '2027-02-30', 'to': W2}))
    r.append(S('POST', '/schedule/copy-week', {'from': W1}))
    r.append(S('POST', '/schedule/copy-week', {'from': '2027-03-03', 'to': '2027-03-07'}))      # the same pay week
    r.append(S('POST', '/schedule/copy-week', {'from': W1, 'to': W2}, SJ[lab]))                # staff can't
    before = q(lab, 'SELECT COUNT(*) FROM schedule')
    r.append(S('POST', '/schedule/copy-week', {'from': '2027-03-03', 'to': '2027-03-12', 'dryRun': True}))  # any day of each week
    r.append(('dry run saved nothing', q(lab, 'SELECT COUNT(*) FROM schedule') == before))
    r.append(S('POST', '/schedule/copy-week', {'from': W1, 'to': W2}))
    r.append(S('GET', f'/shifts?from={W2}')[1]['schedule'])
    r.append([(x['start_local'], x['end_local']) for x in C('GET', f'/shifts?from={W2}')[1]['schedule'] if x['name'] == 'Ann Sample'])
    r.append(q(lab, "SELECT detail FROM audit WHERE action = 'schedule.copy_week' ORDER BY id DESC LIMIT 1"))
    r.append(S('POST', '/schedule/copy-week', {'from': W1, 'to': W2}))                       # again: everything is already there
    # across the clock change: the same local times
    r.append(S('POST', '/schedule/copy-week', {'from': W2, 'to': W3, 'dryRun': True}))
    # Sunday pay weeks: Wednesday 2027-03-03 belongs to the week of Sunday 2027-02-28
    r.append(C('PUT', '/settings', {'payroll_week_start': 0})[0])
    r.append(S('POST', '/schedule/copy-week', {'from': '2027-03-03', 'to': '2027-03-24', 'dryRun': True}))
    r.append(C('PUT', '/settings', {'payroll_week_start': 1})[0])

    # ---- certificates: expired ones show in "Needs you" (people still on the team only)
    for who, kind, exp in [('Ann Sample', 'Food handler', day(-5)), ('Ann Sample', 'Alcohol server', day(0)), ('Pat Example', 'Food handler', day(20)),
                           ('Kim Sample', 'Food protection manager', day(-1)), ('Lee Tester', 'Food handler', day(-3))]:
        own(lab, f"INSERT INTO certificates (user_id, kind, expires) VALUES ({uid[who]}, '{kind}', '{exp}')")
    needs = C('GET', '/command/autopilot')[1]['needs']
    r.append([{k: v for k, v in strip(n).items() if k != 'at'} for n in needs if 'cert-expired' in n['id']])
    r.append([(c['name'], c['kind'], c['daysLeft']) for c in C('GET', '/certificates')[1]['certificates']])

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']), (len(res['node']), len(res['go'])))

n = res['node']
copied = n[7]
check('copied: Monday, overnight Friday, Sunday, Kim once', copied[1]['copied'] == 4, copied)
check('left out with reasons', sorted((x['name'], x['day'], x['reason']) for x in copied[1]['skipped']) == sorted([
    ('Ann Sample', '2027-03-10', 'Has approved time off (Dentist)'), ('Pat Example', '2027-03-09', 'Not available on Tuesdays'),
    ('Pat Example', '2027-03-11', 'Already has a shift starting then'), ('Pat Example', '2027-03-13', 'Only available 09:00–17:00 on Saturdays'),
    ('Lee Tester', '2027-03-09', 'No longer on the team'), ('Kim Sample', '2027-03-10', 'Already has a shift starting then')]), copied[1]['skipped'])
check('weeks', (copied[1]['fromWeek'], copied[1]['toWeek']) == (W1, W2), copied[1])
check('overnight shift ends the next morning', ('2027-03-12 18:00', '2027-03-13 02:00') in n[9], n[9])
check('Monday shift kept its time', ('2027-03-08 09:00', '2027-03-08 17:00') in n[9], n[9])
check('audit', n[10] == 'Copied 4 shifts from the week of Mar 1 to the week of Mar 8 (6 left out)', n[10])
check('second copy adds nothing', n[11][1]['copied'] == 0, n[11])
check('dry run 1 shows the same as the real copy', n[5][1]['copied'] == 4 and n[6] == ('dry run saved nothing', True), (n[5], n[6]))
check('across the clock change: same local times', [(x['day'], x['start'], x['end']) for x in n[12][1]['shifts']][:2] == [('2027-03-15', '09:00', '12:00'), ('2027-03-15', '09:00', '17:00')], n[12])
check('Sunday pay weeks', (n[14][1]['fromWeek'], n[14][1]['toWeek']) == ('2027-02-28', '2027-03-21'), n[14])
check('errors', [x[0] for x in n[1:5]] == [400, 400, 400, 403], n[1:5])
check('needs: expired ones of people still here, oldest first', [x['title'] for x in n[16]] == ["Ann Sample's Food handler has expired", "Kim Sample's Food protection manager has expired"], n[16])
done()
