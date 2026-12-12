"""shiftrules.js vs shiftrules.go (round 40): fair workweek posting and change premiums, pay rate history and raise
reviews, hours wanted per week, and the responsible alcohol service log."""
import re, datetime
from contractlib import *
from tablekit import *

JN, JG = '/tmp/j40s_n', '/tmp/j40s_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Fay Shiftrule', 'staff', '5871'), ('Gus Shiftrule', 'staff', '5872'), ('Hal Shiftrule', 'manager', '5873')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    for who, pin in [('fay', '5871'), ('gus', '5872'), ('hal', '5873')]:
        JAR[(lab, who)] = f'/tmp/j40s_{lab}_{who}'; login(base, pin, JAR[(lab, who)])

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'userId', 'user_id')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v

GETS = ['/api/staff/fair-schedule', '/api/staff/pay-rates', '/api/staff/hours-wanted', '/api/staff/service-log', '/api/staff/me/hours-wanted', '/api/staff/me/schedule-changes']
for p in GETS: same_get(p, JN, JG)

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    fj, gj, hj = (JAR[(lab, k)] for k in ('fay', 'gus', 'hal'))
    uid = {k: q(lab, f"SELECT id FROM users WHERE name = '{k} Shiftrule'") for k in ('Fay', 'Gus', 'Hal')}
    today = C('GET', '/mod?days=1')[1]['days'][0]['day']
    day = lambda n: (datetime.date.fromisoformat(today) + datetime.timedelta(days=n)).isoformat()

    # ---- fair workweek
    own(lab, "DELETE FROM schedule")
    C('PUT', '/settings', {'fair_notice_days': 14, 'fair_premium_cents': 1500})
    nxt = C('GET', f'/fair-schedule?weekStart={day(7)}')[1]['weekStart']
    wk = lambda n: (datetime.date.fromisoformat(nxt) + datetime.timedelta(days=n)).isoformat()
    r.append(S('GET', f'/fair-schedule?weekStart={day(7)}'))
    r.append(S('POST', '/schedule-posts', {'weekStart': nxt}))
    r.append(S('POST', '/schedule-posts', {'weekStart': day(-14)}))
    r.append(S('POST', '/schedule-posts', {'weekStart': 'soon'}))
    for d, who, st, en in [(0, 'Fay', '09:00', '17:00'), (1, 'Fay', '09:00', '17:00'), (2, 'Gus', '16:00', '22:00'), (3, 'Gus', '16:00', '22:00'), (4, 'Hal', '10:00', '18:00')]:
        C('POST', '/schedule', {'userId': uid[who], 'date': wk(d), 'start': st, 'end': en})
    r.append(S('POST', '/schedule-posts', {'weekStart': wk(3)}, j=fj)[0])
    r.append(S('POST', '/schedule-posts', {'weekStart': wk(3)}))
    r.append(S('POST', '/schedule-posts', {'weekStart': nxt}))
    sid = lambda who, d: q(lab, f"SELECT id FROM schedule WHERE user_id = {uid[who]} AND start_local LIKE '{wk(d)}%'")
    C('DELETE', f'/schedule/{sid("Fay", 1)}')
    own(lab, f"UPDATE schedule SET end_local = '{wk(2)} 23:30' WHERE id = {sid('Gus', 2)}")
    own(lab, f"UPDATE schedule SET user_id = {uid['Fay']} WHERE id = {sid('Gus', 3)}")
    C('POST', '/schedule', {'userId': uid['Gus'], 'date': wk(5), 'start': '11:00', 'end': '15:00'})
    d = C('GET', f'/fair-schedule?weekStart={nxt}')[1]
    r.append((d['post']['shifts'], d['post']['late'], d['shiftsNow'], d['totals'], strip(sorted(d['changes'], key=lambda c: (c['day'], c['kind'], c['name']))), strip(d['people'])))
    r.append(S('GET', f'/fair-schedule?weekStart={nxt}')[1]['totals'])
    ch = sorted(d['changes'], key=lambda c: (c['day'], c['kind']))[0]['id']
    r.append(S('POST', f'/schedule-changes/{ch}/waive', {}))
    r.append(S('POST', f'/schedule-changes/{ch}/waive', {'note': 'Fay asked for the day off'}, j=fj)[0])
    r.append(S('POST', f'/schedule-changes/{ch}/waive', {'note': 'Fay asked for the day off'}, j=hj))
    r.append(S('POST', f'/schedule-changes/{ch}/waive', {'note': 'again'}))
    r.append(S('GET', f'/fair-schedule?weekStart={nxt}')[1]['totals'])
    r.append(sorted(strip(C('GET', '/me/schedule-changes', j=fj)[1]), key=lambda c: (c['day'], c['kind'])))
    r.append(strip(C('GET', f'/fair-schedule?weekStart={nxt}')[1]['recent']))
    C('PUT', '/settings', {'fair_notice_days': 0})
    own(lab, f"UPDATE schedule SET start_local = '{wk(4)} 11:00' WHERE id = {sid('Hal', 4)}")
    d = C('GET', f'/fair-schedule?weekStart={nxt}')[1]
    r.append((d['noticeDays'], d['deadline'], d['post']['late'], d['totals'], [c['premiumCents'] for c in d['changes'] if c['kind'] == 'changed' and c['name'] == 'Hal Shiftrule']))
    C('PUT', '/settings', {'fair_notice_days': 14})
    r.append(S('GET', '/fair-schedule', j=fj)[0])

    # ---- pay rate history and raise reviews
    r.append(S('PUT', f'/users/{uid["Fay"]}/wage', {'hourlyCents': 1500, 'reason': 'Starting rate'}))
    C('PUT', f'/users/{uid["Fay"]}/wage', {'hourlyCents': 1500})
    C('PUT', f'/users/{uid["Fay"]}/wage', {'hourlyCents': 1650, 'reason': 'Annual raise'})
    C('PUT', f'/users/{uid["Gus"]}/wage', {'hourlyCents': 1400})
    r.append(q(lab, f"SELECT COUNT(*) FROM pay_rates WHERE user_id = {uid['Fay']}"))
    r.append(S('POST', f'/pay-rates/{uid["Gus"]}/review', {'note': ''}))
    r.append(S('POST', f'/pay-rates/{uid["Gus"]}/review', {'note': 'Solid; raise in 3 months'}))
    r.append(S('POST', f'/pay-rates/{uid["Gus"]}/review', {'note': 'x'}, j=hj)[0])
    r.append(S('POST', '/pay-rates/99999999/review', {'note': 'x'})[0])
    r.append(S('GET', f'/pay-rates/{uid["Fay"]}'))
    a = C('POST', '/applicants', {'name': 'Ivy Shiftrule', 'position': 'Host'})[1]['id']
    C('POST', f'/applicants/{a}/hire', {'pin': '5874', 'hourlyCents': 1300})
    ivy = q(lab, "SELECT id FROM users WHERE name = 'Ivy Shiftrule'")
    r.append(S('GET', f'/pay-rates/{ivy}'))
    own(lab, f"UPDATE pay_rates SET at = '2024-01-05 10:00:00' WHERE user_id = {uid['Fay']}")
    own(lab, f"UPDATE users SET created_at = '2024-01-01 10:00:00' WHERE id = {uid['Hal']}")
    d = C('GET', '/pay-rates')[1]
    r.append((d['reviewMonths'], strip([p for p in d['people'] if p['name'].endswith('Shiftrule')]), strip([x for x in d['history'] if x['name'].endswith('Shiftrule')])))
    C('PUT', '/settings', {'pay_review_months': 0})
    r.append([p['reviewDue'] for p in C('GET', '/pay-rates')[1]['people'] if p['name'].endswith('Shiftrule')])
    C('PUT', '/settings', {'pay_review_months': 12})
    r.append(S('GET', '/pay-rates', j=hj)[0])

    # ---- hours wanted
    r.append(S('GET', '/me/hours-wanted', j=fj))
    r.append(S('PUT', '/me/hours-wanted', {'minHours': 30, 'maxHours': 20}, j=fj))
    r.append(S('PUT', '/me/hours-wanted', {'minHours': 0, 'maxHours': 0}, j=fj))
    r.append(S('PUT', '/me/hours-wanted', {'minHours': 20, 'maxHours': 25, 'note': 'School on Tuesdays'}, j=fj))
    r.append(S('PUT', f'/hours-wanted/{uid["Gus"]}', {'minHours': 15, 'maxHours': 30}, j=fj)[0])
    r.append(S('PUT', f'/hours-wanted/{uid["Gus"]}', {'minHours': 15, 'maxHours': 30}, j=hj))
    r.append(S('PUT', '/hours-wanted/99999999', {'minHours': 1, 'maxHours': 2})[0])
    d = C('GET', f'/hours-wanted?weekStart={wk(2)}')[1]
    r.append((d['weekStart'] == nxt, strip([p for p in d['people'] if p['name'].endswith('Shiftrule')]), d['totals']['over'], d['totals']['under']))
    r.append(S('GET', '/hours-wanted', j=fj)[0])

    # ---- alcohol service log
    r.append(S('POST', '/service-log', {'kind': 'drunk'}, j=fj))
    r.append(S('POST', '/service-log', {'kind': 'cutoff'}, j=fj))
    r.append(S('POST', '/service-log', {'kind': 'other', 'place': 'Bar 3'}, j=fj))
    i1 = C('POST', '/service-log', {'kind': 'cutoff', 'place': 'Bar 3', 'guest': 'Man in green jacket', 'note': 'Slurring, offered water and food'}, fj)[1]['id']
    i2 = C('POST', '/service-log', {'kind': 'fake_id', 'guest': 'Young woman, Ohio license', 'note': 'Kept the ID for police'}, gj)[1]['id']
    i3 = C('POST', '/service-log', {'kind': 'ride', 'place': 'Table 12'}, hj)[1]['id']
    i4 = C('POST', '/service-log', {'kind': 'refused', 'place': 'Patio'}, fj)[1]['id']
    d = C('GET', '/service-log', j=fj)[1]
    r.append((len(d['incidents']), [k for k in d['kinds'] if k['count']], d['unsigned']))
    r.append(S('POST', f'/service-log/{i1}/sign', {}, j=fj)[0])
    r.append(S('POST', f'/service-log/{i3}/sign', {}, j=hj))
    r.append(S('POST', f'/service-log/{i1}/sign', {}, j=hj))
    r.append(S('POST', f'/service-log/{i1}/sign', {}))
    r.append(S('DELETE', f'/service-log/{i1}', j=hj))
    r.append(S('DELETE', f'/service-log/{i2}', j=fj)[0])
    r.append(S('DELETE', f'/service-log/{i4}', j=fj))
    own(lab, f"UPDATE service_incidents SET at = '2020-01-01 00:00:00' WHERE id = {i2}")
    r.append(S('DELETE', f'/service-log/{i2}', j=gj)[0])
    r.append(S('GET', '/service-log?days=7'))
    d = C('GET', '/service-log?days=400')[1]
    r.append((d['days'], len(d['incidents']), d['people'][:1]))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
