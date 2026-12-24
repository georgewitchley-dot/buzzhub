"""Lane A round 8, Node vs Go:
1. DELETE /staff/schedule/:id on a posted week works like an edit: the removal is logged at once (with predictability
   pay inside the notice window), the person gets an alert when the shift is today or later, and the answer carries
   posted, premiumCents and a plain-words notice (ok: true stays).
2. Shifts that end after midnight: the rest-between-shifts warning measures a 6 pm-2 am shift as ending the next
   morning (both directions), and the under-18 rules and availability see that it runs late too."""
import re, datetime
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jla8_n', '/tmp/jla8_g'
login(N, '8642', JN); login(G, '8642', JG)
STAFF = [('Ann Sample', 'staff', '7971'), ('Pat Example', 'staff', '7972'), ('Kim Example', 'staff', '7973'),
         ('Sam Example', 'staff', '7974'), ('Lee Example', 'staff', '7975')]
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in STAFF:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)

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
    for name, role, pin in STAFF:
        J[name.split()[0]] = f'/tmp/jla8_{lab}_{pin}'; login(base, pin, J[name.split()[0]])
    uid = {n.split()[0]: q(lab, f"SELECT id FROM users WHERE name = '{n}'") for n, _, _ in STAFF}
    own(lab, "DELETE FROM schedule")
    own(lab, "DELETE FROM schedule_changes")
    own(lab, "DELETE FROM schedule_posts")
    C('PUT', '/settings', {'payroll_week_start': 1, 'rest_min_hours': 10, 'fair_notice_days': 0, 'fair_premium_cents': 0})
    today = C('GET', '/mod?days=1')[1]['days'][0]['day']
    D = add_days(today, 2); D1 = add_days(D, 1)
    sid = lambda who, d: q(lab, f"SELECT id FROM schedule WHERE user_id = {uid[who]} AND substr(start_local,1,10) = '{d}' ORDER BY id LIMIT 1")
    W = lambda st: st[1].get('warnings')

    # ---- 2. rest between shifts past midnight
    # Ann: an 8 am shift the next day, then her evening shift is stretched to 2 am: 6 hours of rest (10 wanted)
    r.append(W(C('POST', '/schedule', {'userId': uid['Ann'], 'date': D1, 'start': '08:00', 'end': '16:00'})))
    r.append(W(C('POST', '/schedule', {'userId': uid['Ann'], 'date': D, 'start': '18:00', 'end': '23:00'})))
    r.append(C('PUT', f"/schedule/{sid('Ann', D)}", {'start': '18:00', 'end': f'{D1} 02:00'}))
    # Pat: the 6 pm-2 am shift first, then the 8 am shift the next day is added
    r.append(W(C('POST', '/schedule', {'userId': uid['Pat'], 'date': D, 'start': '18:00', 'end': '23:00'})))
    r.append(W(C('PUT', f"/schedule/{sid('Pat', D)}", {'start': '18:00', 'end': f'{D1} 02:00'})))
    r.append(W(C('POST', '/schedule', {'userId': uid['Pat'], 'date': D1, 'start': '08:00', 'end': '14:00'})))
    # Kim: 6-11 pm, then 9 am the next day: exactly 10 hours, no warning either way
    r.append(W(C('POST', '/schedule', {'userId': uid['Kim'], 'date': D, 'start': '18:00', 'end': '23:00'})))
    r.append(W(C('POST', '/schedule', {'userId': uid['Kim'], 'date': D1, 'start': '09:00', 'end': '17:00'})))
    r.append(W(C('PUT', f"/schedule/{sid('Kim', D)}", {'start': '18:00', 'end': '23:00', 'note': 'Bar'})))
    # Sam: 6 pm-2 am, then noon the next day: 10 hours, fine; moved to 11 am: 9 hours, warns
    r.append(W(C('POST', '/schedule', {'userId': uid['Sam'], 'date': D, 'start': '18:00', 'end': '23:00'})))
    r.append(W(C('PUT', f"/schedule/{sid('Sam', D)}", {'start': '18:00', 'end': f'{D1} 02:00'})))
    r.append(W(C('POST', '/schedule', {'userId': uid['Sam'], 'date': D1, 'start': '12:00', 'end': '18:00'})))
    r.append(W(C('PUT', f"/schedule/{sid('Sam', D1)}", {'start': '11:00', 'end': '18:00'})))
    st, g = C('GET', f'/rest-gaps?from={D}&to={D1}')
    r.append([st, strip(g)])
    # availability: Kim is available until 11:30 pm; a shift to 12:30 am is past it
    days = [{'dow': i, 'available': True, 'start': '09:00', 'end': '23:30'} for i in range(7)]
    r.append(C('PUT', '/me/availability', {'days': days}, j=J['Kim']))
    r.append(W(C('PUT', f"/schedule/{sid('Kim', D)}", {'start': '18:00', 'end': '23:00'})))
    r.append(W(C('PUT', f"/schedule/{sid('Kim', D)}", {'start': '18:00', 'end': f'{D1} 00:30'})))
    # under 18: Lee's 4-9 pm shift stretched to 1 am ends after 10 pm and is 9 hours
    bd = f"{int(today[:4]) - 16}{today[4:]}" if today[5:] != '02-29' else f"{int(today[:4]) - 16}-02-28"
    r.append(C('PUT', f"/minors/{uid['Lee']}", {'birthDate': bd}))
    r.append(W(C('POST', '/schedule', {'userId': uid['Lee'], 'date': D, 'start': '16:00', 'end': '21:00'})))
    r.append(W(C('PUT', f"/schedule/{sid('Lee', D)}", {'start': '16:00', 'end': f'{D1} 01:00'})))
    st, m = C('GET', '/minors')
    r.append([st, strip(m['warnings'])])
    # a delete on a week that is not posted: nothing to log
    r.append(C('DELETE', f"/schedule/{sid('Lee', D)}"))

    # ---- 1. deleting a shift on a posted week
    C('PUT', '/settings', {'fair_notice_days': 21, 'fair_premium_cents': 1500})
    WS = C('GET', f'/fair-schedule?weekStart={add_days(today, 14)}')[1]['weekStart']
    for who, i, a, b in [('Ann', 1, '10:00', '16:00'), ('Pat', 2, '12:00', '20:00'), ('Kim', 3, '10:00', '14:00')]:
        C('POST', '/schedule', {'userId': uid[who], 'date': add_days(WS, i), 'start': a, 'end': b})
    r.append(C('POST', '/schedule-posts', {'weekStart': WS, 'confirm': True})[0])
    r.append(C('DELETE', f"/schedule/{sid('Ann', add_days(WS, 1))}", j=J['Ann'])[0])   # staff cannot
    r.append(C('DELETE', f"/schedule/{sid('Ann', add_days(WS, 1))}"))
    C('PUT', '/settings', {'fair_notice_days': 0})
    r.append(C('DELETE', f"/schedule/{sid('Pat', add_days(WS, 2))}"))
    r.append(C('DELETE', '/schedule/999999'))
    st, f = C('GET', f'/fair-schedule?weekStart={WS}')
    r.append([st, strip(f['changes']), f['totals']])
    r.append(q(lab, "SELECT COUNT(*) FROM schedule_changes"))
    r.append(qall(lab, "SELECT detail FROM audit WHERE action = 'schedule.remove' ORDER BY id"))
    # a past shift on a posted week (the week starts yesterday): logged, but nobody is alerted
    y = add_days(today, -1)
    C('PUT', '/settings', {'payroll_week_start': wd(y)})
    C('POST', '/schedule', {'userId': uid['Sam'], 'date': y, 'start': '10:00', 'end': '14:00'})
    r.append(C('POST', '/schedule-posts', {'weekStart': y, 'confirm': True})[0])
    r.append(C('DELETE', f"/schedule/{sid('Sam', y)}"))
    C('PUT', '/settings', {'payroll_week_start': 1, 'rest_min_hours': 10, 'fair_notice_days': 0, 'fair_premium_cents': 0})
    C('PUT', f"/minors/{uid['Lee']}", {'birthDate': None})

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))

R = res['node']
rest = lambda ws: [w for w in ws if 'rest' in w]
check('Ann: next-day shift added clean', R[0] == [], R[0])
check('Ann: 6-11 pm before 8 am is 9 hours', len(rest(R[1])) == 1 and R[1][0].startswith('only 9 hours of rest before'), R[1])
check('Ann: stretched to 2 am warns 6 hours before the 8 am shift', R[2][0] == 200 and rest(R[2][1]['warnings']) == [w for w in R[2][1]['warnings'] if w.startswith('only 6 hours of rest before') and '08:00 (10 wanted)' in w] and len(rest(R[2][1]['warnings'])) == 1, R[2])
check('Pat: 6 pm-2 am alone is fine', R[3] == [] and R[4] == [], R[3:5])
check('Pat: the 8 am shift after a 2 am finish warns 6 hours', len(R[5]) == 1 and R[5][0].startswith('only 6 hours of rest after') and 'ending 02:00 (10 wanted)' in R[5][0], R[5])
check('Kim: 6-11 pm then 9 am is not flagged', R[6] == [] and R[7] == [] and R[8] == [], R[6:9])
check('Sam: 2 am then noon is 10 hours, fine', R[9] == [] and R[10] == [] and R[11] == [], R[9:12])
check('Sam: 2 am then 11 am warns 9 hours', len(R[12]) == 1 and R[12][0].startswith('only 9 hours of rest after'), R[12])
G2 = R[13]
check('rest gaps list Ann, Pat and Sam', G2[0] == 200 and sorted((x['name'], x['hours']) for x in G2[1]['list']) == [('Ann Sample', 6), ('Pat Example', 6), ('Sam Example', 9)], G2)
check('availability saved', R[14][0] == 200, R[14])
check('Kim: until 11 pm is inside availability', R[15] == [], R[15])
check('Kim: until 12:30 am is past availability (and 8.5 hours rest)', any(w.startswith('available 09:00–23:30 on ') for w in R[16]) and any(w.startswith('only 8.5 hours of rest before') for w in R[16]), R[16])
check('Lee marked under 18', R[17][0] == 200, R[17])
check('Lee: 4-9 pm fine', R[18] == [], R[18])
check('Lee: to 1 am ends after 10 pm and is 9 hours', 'under 18: ends after 22:00' in R[19] and 'under 18: 9 hours that day (limit 8)' in R[19], R[19])
check('minors page shows it', R[20][0] == 200 and any('under 18: ends after 22:00' in w['problems'] for w in R[20][1]), R[20])
check('delete on an unposted week', R[21] == (200, {'ok': True, 'posted': False, 'premiumCents': 0, 'notice': None}), R[21])
check('week posted', R[22] == 200, R[22])
check('staff cannot delete', R[23] == 403, R[23])
check('delete on a posted week inside the window', R[24] == (200, {'ok': True, 'posted': True, 'premiumCents': 1500,
      'notice': 'This week was already posted, so removing the shift is logged and Ann gets an alert. It is inside the notice window, so $15.00 predictability pay is owed unless you waive it on the Fair schedule page.'}), R[24])
check('delete on a posted week, no notice window', R[25] == (200, {'ok': True, 'posted': True, 'premiumCents': 0, 'notice': 'This week was already posted, so removing the shift is logged and Pat gets an alert.'}), R[25])
check('delete of a missing shift', R[26] == (200, {'ok': True, 'posted': False, 'premiumCents': 0, 'notice': None}), R[26])
F = R[27]
check('fair schedule lists both removals', F[0] == 200 and sorted((c['name'], c['kind'], c['premiumCents']) for c in F[1]) == [('Ann Sample', 'removed', 1500), ('Pat Example', 'removed', 0)] and F[2]['owedCents'] == 1500, F)
check('logged once each', R[28] == 2, R[28])
check('audit lines', len(R[29]) == 3 and R[29][1].startswith("Removed Ann Sample's ") and R[29][2].startswith("Removed Pat Example's "), R[29])
check('this week posted', R[30] == 200, R[30])
check('past shift on a posted week: logged, nobody alerted', R[31] == (200, {'ok': True, 'posted': True, 'premiumCents': 0, 'notice': 'This week was already posted, so removing the shift is logged.'}), R[31])
done()
