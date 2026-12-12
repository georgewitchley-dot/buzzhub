"""teamcycle.js vs teamcycle.go (round 38): the hiring pipeline, offboarding checklists, mystery shopper scorecards
and staff shout-outs."""
import re, datetime
from contractlib import *
from tablekit import *

JN, JG = '/tmp/j38t_n', '/tmp/j38t_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Ned Teamcycle', 'staff', '5841'), ('Ola Teamcycle', 'manager', '5842'), ('Pip Teamcycle', 'staff', '5843'), ('Quin Teamcycle', 'manager', '5844')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    for who, pin in [('ned', '5841'), ('ola', '5842'), ('pip', '5843')]:
        JAR[(lab, who)] = f'/tmp/j38t_{lab}_{who}'; login(base, pin, JAR[(lab, who)])

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'userId', 'user_id', 'referred_by', 'created_by', 'from_id', 'to_id', 'server_id')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v

GETS = ['/api/staff/applicants', '/api/staff/offboards', '/api/staff/mystery-shops', '/api/staff/mystery-shops?days=5', '/api/staff/shoutouts', '/api/staff/shoutouts?days=400']
for p in GETS: same_get(p, JN, JG)

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    nj, oj, pj = JAR[(lab, 'ned')], JAR[(lab, 'ola')], JAR[(lab, 'pip')]
    today = C('GET', '/mod?days=1')[1]['days'][0]['day']
    D = lambda n: (datetime.date.fromisoformat(today) + datetime.timedelta(days=n)).isoformat()
    uid = lambda n: q(lab, f"SELECT id FROM users WHERE name = '{n}'")
    ned, ola, pip, quin = uid('Ned Teamcycle'), uid('Ola Teamcycle'), uid('Pip Teamcycle'), uid('Quin Teamcycle')
    owner = q(lab, "SELECT id FROM users WHERE role = 'owner' ORDER BY id LIMIT 1")

    # ---- hiring
    r.append(S('POST', '/applicants', {'name': 'Ana Applicant'}, j=nj)[0])
    r.append(S('POST', '/applicants', {'name': ''}))
    r.append(S('POST', '/applicants', {'name': 'Ana Applicant', 'source': 'newspaper'}))
    r.append(S('POST', '/applicants', {'name': 'Ana Applicant', 'referredBy': 99999999}))
    a1 = C('POST', '/applicants', {'name': 'Ana Applicant', 'phone': '555-0101', 'position': 'Server', 'source': 'referral', 'referredBy': ned, 'note': 'Worked at the diner for 3 years'}, oj)[1]['id']
    a2 = C('POST', '/applicants', {'name': 'Ben Applicant', 'position': 'Line cook', 'source': 'walk_in'})[1]['id']
    a3 = C('POST', '/applicants', {'name': 'Cy Applicant', 'position': 'Host', 'source': 'online'})[1]['id']
    r.append(S('GET', f'/applicants/{a1}'))
    r.append(S('GET', '/applicants/99999999')[0])
    r.append(S('PUT', f'/applicants/{a1}', {'stage': 'hired'}))
    r.append(S('PUT', f'/applicants/{a1}', {'interviewAt': '2026-13-01 10:00'}))
    r.append(S('PUT', f'/applicants/{a1}', {'interviewAt': f'{D(2)} 15:30', 'stage': 'interview', 'rating': 4}))
    r.append(S('PUT', f'/applicants/{a1}', {'rating': 6}))
    r.append(S('PUT', f'/applicants/{a1}', {'trialDay': D(5), 'stage': 'trial'}))
    r.append(S('PUT', f'/applicants/{a3}', {'stage': 'rejected'}))
    r.append(S('POST', f'/applicants/{a1}/notes', {'body': ''}))
    r.append(S('POST', f'/applicants/{a1}/notes', {'body': 'Great trial shift, guests loved her'}, j=oj)[0])
    r.append(S('POST', f'/applicants/{a3}/hire', {'pin': '5849'}))
    r.append(S('POST', f'/applicants/{a1}/hire', {'pin': '12'}))
    r.append(S('POST', f'/applicants/{a1}/hire', {'pin': '5841'}))
    r.append(S('POST', f'/applicants/{a1}/hire', {'pin': '5848', 'role': 'manager'}, j=oj))
    c, d = C('POST', f'/applicants/{a1}/hire', {'pin': '5848', 'hourlyCents': 1500}, oj)
    r.append((c, sorted(d)))
    r.append(q(lab, "SELECT role || ':' || hourly_cents || ':' || active FROM users WHERE name = 'Ana Applicant'"))
    r.append(S('POST', f'/applicants/{a1}/hire', {'pin': '5847'})[0])
    r.append(S('PUT', f'/applicants/{a1}', {'stage': 'new'}))
    r.append(S('DELETE', f'/applicants/{a1}'))
    r.append(S('DELETE', f'/applicants/{a2}'))
    r.append(S('DELETE', f'/applicants/{a2}')[0])
    r.append(S('GET', '/applicants', j=nj)[0])
    r.append(S('GET', '/applicants'))

    # ---- offboarding
    r.append(S('POST', '/offboards', {'userId': pip, 'lastDay': D(3), 'reason': 'quit'}, j=nj)[0])
    r.append(S('POST', '/offboards', {'userId': owner, 'lastDay': D(3), 'reason': 'quit'}))
    r.append(S('POST', '/offboards', {'userId': ola, 'lastDay': D(3), 'reason': 'quit'}, j=oj))
    r.append(S('POST', '/offboards', {'userId': quin, 'lastDay': D(3), 'reason': 'quit'}, j=oj))
    r.append(S('POST', '/offboards', {'userId': pip, 'lastDay': 'soon', 'reason': 'quit'}))
    r.append(S('POST', '/offboards', {'userId': pip, 'lastDay': D(3), 'reason': 'bored'}))
    r.append(S('POST', '/offboards', {'userId': 99999999, 'lastDay': D(3), 'reason': 'quit'}))
    ob = C('POST', '/offboards', {'userId': pip, 'lastDay': D(3), 'reason': 'quit', 'rehire': 'yes'}, oj)[1]['id']
    r.append(S('POST', '/offboards', {'userId': pip, 'lastDay': D(4), 'reason': 'quit'}))
    own(lab, "INSERT INTO gear (id, name, kind) VALUES (938301, 'Back door key', 'key')")
    own(lab, f"INSERT INTO gear_loans (gear_id, user_id) VALUES (938301, {pip})")
    own(lab, f"INSERT INTO schedule (user_id, start_local, end_local) VALUES ({pip}, '{D(2)} 10:00', '{D(2)} 16:00'), ({pip}, '{D(5)} 10:00', '{D(5)} 16:00'), ({pip}, '{D(9)} 17:00', '{D(9)} 23:00')")
    own(lab, f"INSERT INTO shifts (user_id, clock_in) VALUES ({pip}, '{D(0)} 00:00:01')")
    r.append(S('GET', '/offboards'))
    r.append(S('POST', f'/offboards/{ob}/complete'))
    r.append(S('POST', f'/offboards/{ob}/login-off'))
    own(lab, f"UPDATE shifts SET clock_out = clock_in WHERE user_id = {pip}")
    r.append(S('POST', f'/offboards/{ob}/remove-shifts'))
    r.append(q(lab, f'SELECT COUNT(*) FROM schedule WHERE user_id = {pip}'))
    r.append(S('POST', f'/offboards/{ob}/complete'))
    own(lab, f"UPDATE gear_loans SET back_at = out_at WHERE user_id = {pip}")
    r.append(S('POST', f'/offboards/{ob}/complete'))
    r.append(S('POST', f'/offboards/{ob}/login-off'))
    r.append(C('GET', '/me/schedule', j=pj)[0])
    r.append(q(lab, f'SELECT active FROM users WHERE id = {pip}') in (0, False, 'f'))
    r.append(S('POST', f'/offboards/{ob}/complete'))
    r.append(S('PUT', f'/offboards/{ob}', {'reason': 'nope'}))
    r.append(S('PUT', f'/offboards/{ob}', {'finalPayDone': True, 'rehire': 'no', 'notes': 'Moving out of state'}))
    r.append(S('POST', f'/offboards/{ob}/complete'))
    r.append(S('POST', f'/offboards/{ob}/complete'))
    r.append(S('DELETE', f'/offboards/{ob}'))
    r.append(S('GET', '/offboards'))
    a4 = C('POST', '/applicants', {'name': 'pip teamcycle', 'position': 'Server'})[1]['id']
    r.append(strip(C('GET', f'/applicants/{a4}')[1]['pastStaff']))
    ob2 = C('POST', '/offboards', {'userId': ned, 'lastDay': D(10), 'reason': 'seasonal'})[1]['id']
    r.append(S('DELETE', f'/offboards/{ob2}'))

    # ---- mystery shopper
    full = {'greeting': 5, 'wait': 4, 'server': 5, 'food': 4, 'accuracy': 5, 'clean': 3, 'upsell': 2, 'goodbye': 5}
    r.append(S('POST', '/mystery-shops', {'day': D(-10), 'daypart': 'dinner', 'scores': full}, j=nj)[0])
    r.append(S('POST', '/mystery-shops', {'day': D(1), 'daypart': 'dinner', 'scores': full}))
    r.append(S('POST', '/mystery-shops', {'day': D(-10), 'daypart': 'brunchtime', 'scores': full}))
    r.append(S('POST', '/mystery-shops', {'day': D(-10), 'daypart': 'dinner', 'scores': {**full, 'food': 6}}))
    r.append(S('POST', '/mystery-shops', {'day': D(-10), 'daypart': 'dinner', 'scores': {'greeting': 5, 'food': 4}}))
    r.append(S('POST', '/mystery-shops', {'day': D(-10), 'daypart': 'dinner', 'serverId': 99999999, 'scores': full}))
    r.append(S('POST', '/mystery-shops', {'day': D(-10), 'daypart': 'dinner', 'shopper': 'ShopCo #44', 'serverId': ned, 'section': 'Patio', 'scores': full, 'notes': 'Slow to clear plates'}))
    r.append(S('POST', '/mystery-shops', {'day': D(-40), 'daypart': 'lunch', 'serverId': ned, 'scores': {'greeting': 4, 'wait': 3, 'food': 5, 'upsell': 1}}))
    r.append(S('POST', '/mystery-shops', {'day': D(-3), 'daypart': 'late', 'serverId': ola, 'scores': {'greeting': 5, 'server': 5, 'food': 5, 'goodbye': 5}}))
    r.append(S('GET', '/mystery-shops'))
    r.append(S('GET', '/mystery-shops?days=30')[1]['avgPct'])
    mid = q(lab, "SELECT id FROM shop_visits WHERE daypart = 'late'")
    r.append(S('DELETE', f'/mystery-shops/{mid}'))
    r.append(S('DELETE', f'/mystery-shops/{mid}')[0])
    r.append(S('GET', '/mystery-shops', j=nj)[0])

    # ---- shout-outs
    r.append(S('POST', '/shoutouts', {'toUserId': ned, 'tag': 'teamwork', 'body': 'Covered my section'}, j=nj))
    r.append(S('POST', '/shoutouts', {'toUserId': pip, 'tag': 'teamwork', 'body': 'Thanks'}, j=nj))
    r.append(S('POST', '/shoutouts', {'toUserId': ola, 'tag': 'vibes', 'body': 'Thanks'}, j=nj))
    r.append(S('POST', '/shoutouts', {'toUserId': ola, 'tag': 'guests', 'body': 'ok'}, j=nj))
    s1 = C('POST', '/shoutouts', {'toUserId': ola, 'tag': 'guests', 'body': 'Saved a birthday party when the cake fell'}, nj)[1]['id']
    C('POST', '/shoutouts', {'toUserId': ola, 'tag': 'hustle', 'body': 'Ran food all night on a double'}, jar)
    s3 = C('POST', '/shoutouts', {'toUserId': ned, 'tag': 'clean', 'body': 'Walk-in has never looked better'}, oj)[1]['id']
    r.append(S('GET', '/shoutouts', j=nj))
    r.append(S('DELETE', f'/shoutouts/{s3}', j=nj)[0])
    r.append(S('DELETE', f'/shoutouts/{s1}', j=nj))
    own(lab, f"UPDATE shoutouts SET at = '2020-01-01 00:00:00' WHERE id = {s3}")
    r.append(S('DELETE', f'/shoutouts/{s3}', j=oj))
    r.append(S('DELETE', '/shoutouts/99999999')[0])
    for i in range(9): C('POST', '/shoutouts', {'toUserId': ola, 'tag': 'other', 'body': f'Thanks again {i}'}, nj)
    r.append(S('POST', '/shoutouts', {'toUserId': ola, 'tag': 'other', 'body': 'Tenth today'}, j=nj)[0])
    r.append(S('POST', '/shoutouts', {'toUserId': ola, 'tag': 'other', 'body': 'One too many'}, j=nj))
    r.append(S('GET', '/shoutouts?days=1', j=oj)[1]['leaderboard'])

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
