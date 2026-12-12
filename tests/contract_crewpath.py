"""crewpath.js vs crewpath.go (round 39): pay advances, staff referral bonuses from the hiring pipeline, the pay
adjustments list for a payroll run, trainee shadow shifts that sign training modules, and interview scorecards."""
import re, datetime
from contractlib import *
from tablekit import *

JN, JG = '/tmp/j39c_n', '/tmp/j39c_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Uma Crewpath', 'staff', '5861'), ('Vic Crewpath', 'manager', '5862'), ('Wes Crewpath', 'staff', '5863'), ('Xan Crewpath', 'staff', '5864')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    for who, pin in [('uma', '5861'), ('vic', '5862'), ('wes', '5863'), ('xan', '5864')]:
        JAR[(lab, who)] = f'/tmp/j39c_{lab}_{who}'; login(base, pin, JAR[(lab, who)])

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
DAY = re.compile(r'^\d{4}-\d{2}-\d{2}$')
IDS = ('id', 'userId', 'user_id', 'traineeId', 'trainerId', 'referrerId', 'hireId', 'applicantId', 'kitId', 'suggestedKitId', 'advance_id')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v

GETS = ['/api/staff/pay-advances', '/api/staff/referral-bonuses', '/api/staff/pay-adjustments', '/api/staff/shadow-plans', '/api/staff/interview-kits',
        '/api/staff/interview-compare', '/api/staff/me/pay-advances', '/api/staff/me/referrals', '/api/staff/me/shadow']
for p in GETS: same_get(p, JN, JG)

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    uj, vj, wj, xj = (JAR[(lab, k)] for k in ('uma', 'vic', 'wes', 'xan'))
    uid = {k: q(lab, f"SELECT id FROM users WHERE name = '{k} Crewpath'") for k in ('Uma', 'Vic', 'Wes', 'Xan')}
    today = C('GET', '/mod?days=1')[1]['days'][0]['day']
    day = lambda n: (datetime.date.fromisoformat(today) + datetime.timedelta(days=n)).isoformat()

    # ---- pay advances
    r.append(S('POST', '/pay-advances', {'userId': uid['Uma'], 'amountCents': 20000}))
    C('PUT', '/settings', {'pay_advance_max_cents': 30000})
    r.append(S('POST', '/pay-advances', {'userId': uid['Uma'], 'amountCents': 20000}, j=vj)[0])
    r.append(S('POST', '/pay-advances', {'userId': uid['Uma'], 'amountCents': 40000}))
    r.append(S('POST', '/pay-advances', {'userId': uid['Uma'], 'amountCents': 50}))
    r.append(S('POST', '/pay-advances', {'userId': 99999999, 'amountCents': 5000}))
    r.append(S('POST', '/pay-advances', {'userId': uid['Uma'], 'amountCents': 5000, 'periods': 7}))
    adv = C('POST', '/pay-advances', {'userId': uid['Uma'], 'amountCents': 25000, 'periods': 3, 'reason': 'Car repair'})[1]['id']
    r.append(S('POST', '/pay-advances', {'userId': uid['Uma'], 'amountCents': 5000}))
    own(lab, "UPDATE cash_sessions SET closed_at = opened_at, counted_cents = 0, expected_cents = 0 WHERE closed_at IS NULL")
    r.append(S('POST', '/pay-advances', {'userId': uid['Wes'], 'amountCents': 6000, 'fromDrawer': True}))
    C('POST', '/cash/open', {'openingCents': 20000})
    adv2 = C('POST', '/pay-advances', {'userId': uid['Wes'], 'amountCents': 6000, 'fromDrawer': True})[1]['id']
    r.append(q(lab, "SELECT kind || ':' || amount_cents || ':' || reason FROM cash_moves WHERE reason = 'Pay advance: Wes Crewpath'"))
    r.append(S('DELETE', f'/pay-advances/{adv2}'))
    r.append(S('GET', '/pay-advances'))
    r.append(S('GET', '/me/pay-advances', j=uj))
    r.append(S('POST', f'/pay-advances/{adv}/repay', {'cents': 30000}))
    r.append(S('POST', f'/pay-advances/{adv}/repay', {'cents': 1000, 'note': 'Cash back'}))
    r.append(S('DELETE', f'/pay-advances/{adv}'))
    r.append(S('POST', f'/pay-advances/{adv2}/forgive', {'note': ''}))
    r.append(S('POST', f'/pay-advances/{adv2}/forgive', {'note': 'Hardship'}))
    r.append(S('POST', f'/pay-advances/{adv2}/repay', {'cents': 100}))
    adv3 = C('POST', '/pay-advances', {'userId': uid['Xan'], 'amountCents': 1000})[1]['id']
    r.append(S('DELETE', f'/pay-advances/{adv3}'))
    r.append(q(lab, f'SELECT COUNT(*) FROM pay_advances WHERE id = {adv3}'))

    # ---- staff referral bonuses (from the hiring pipeline)
    a1 = C('POST', '/applicants', {'name': 'Yan Crewpath', 'position': 'CP Server', 'source': 'referral', 'referredBy': uid['Wes']})[1]['id']
    r.append(S('POST', f'/applicants/{a1}/hire', {'pin': '5865'}))
    r.append(q(lab, 'SELECT COUNT(*) FROM referral_bonuses WHERE applicant_id = ' + str(a1)))
    C('PUT', '/settings', {'staff_referral_bonus_cents': 15000, 'staff_referral_days': 30})
    a2 = C('POST', '/applicants', {'name': 'Zed Crewpath', 'position': 'CP Server', 'source': 'referral', 'referredBy': uid['Wes']})[1]['id']
    a3 = C('POST', '/applicants', {'name': 'Ada Crewpath', 'position': 'CP Server', 'source': 'referral', 'referredBy': uid['Xan']})[1]['id']
    a4 = C('POST', '/applicants', {'name': 'Bo Crewpath', 'position': 'CP Server', 'source': 'walk_in'})[1]['id']
    for a, pin in ((a2, '5866'), (a3, '5867'), (a4, '5868')): C('POST', f'/applicants/{a}/hire', {'pin': pin})
    r.append(q(lab, "SELECT COUNT(*) FROM referral_bonuses WHERE cents = 15000"))
    r.append(q(lab, f"SELECT due_on FROM referral_bonuses WHERE applicant_id = {a2}") == day(30))
    b2 = q(lab, f'SELECT id FROM referral_bonuses WHERE applicant_id = {a2}')
    b3 = q(lab, f'SELECT id FROM referral_bonuses WHERE applicant_id = {a3}')
    r.append(S('GET', '/referral-bonuses'))
    r.append(S('GET', '/referral-bonuses', j=wj)[0])
    r.append(S('POST', f'/referral-bonuses/{b2}/paid', {}))
    own(lab, f"UPDATE referral_bonuses SET due_on = '{day(-1)}', hired_on = '{day(-31)}' WHERE id IN ({b2}, {b3})")
    r.append(S('POST', f'/referral-bonuses/{b2}/paid', {}, j=vj)[0])
    r.append(S('POST', f'/referral-bonuses/{b3}/void', {}))
    own(lab, "UPDATE users SET active = 0 WHERE name = 'Ada Crewpath'")
    r.append([b['status'] for b in C('GET', '/referral-bonuses')[1]['bonuses'] if b['referrer'] in ('Wes Crewpath', 'Xan Crewpath')])
    r.append(S('POST', f'/referral-bonuses/{b3}/paid', {}))
    r.append(S('POST', f'/referral-bonuses/{b3}/void', {'note': 'Left after a week'}))
    r.append(S('GET', '/me/referrals', j=wj))

    # ---- pay adjustments for a payroll run
    p_from, p_to = day(-13), today
    r.append(S('GET', f'/pay-adjustments?from={p_from}&to={p_to}'))
    r.append(S('GET', '/pay-adjustments', j=vj)[0])
    r.append(S('POST', '/pay-adjustments/record', {'from': p_to, 'to': p_from}))
    r.append(S('POST', '/pay-adjustments/record', {'from': p_from, 'to': p_to}))
    r.append(S('POST', '/pay-adjustments/record', {'from': p_from, 'to': p_to}))
    r.append(S('GET', f'/pay-adjustments?from={p_from}&to={p_to}'))
    r.append(strip([a for a in C('GET', '/pay-advances')[1]['open']]))
    r.append(S('POST', '/pay-adjustments/record', {'from': day(1), 'to': day(14)}))
    r.append(S('POST', '/pay-adjustments/record', {'from': day(15), 'to': day(28)}))
    r.append(strip(C('GET', '/pay-advances')[1]['closed'][0]))

    # ---- trainee shadow shifts
    own(lab, "UPDATE training_modules SET active = 0 WHERE title NOT LIKE 'CP %'")
    C('POST', '/training', {'title': 'CP Register', 'roles': ['staff'], 'required': True})
    C('POST', '/training', {'title': 'CP Wine list', 'roles': ['staff'], 'required': True})
    C('POST', '/training', {'title': 'CP Extra', 'roles': ['staff'], 'required': False})
    mods = {m['title']: m['id'] for m in C('GET', '/shadow-plans')[1]['modules']}
    bo = q(lab, "SELECT id FROM users WHERE name = 'Bo Crewpath'")
    r.append(S('POST', '/shadow-plans', {'traineeId': bo, 'trainerId': bo}))
    r.append(S('POST', '/shadow-plans', {'traineeId': bo, 'trainerId': uid['Wes']}, j=wj)[0])
    r.append(S('POST', '/shadow-plans', {'traineeId': q(lab, "SELECT id FROM users WHERE role = 'owner' ORDER BY id LIMIT 1"), 'trainerId': uid['Wes']}))
    sp = C('POST', '/shadow-plans', {'traineeId': bo, 'trainerId': uid['Wes'], 'shiftsNeeded': 2, 'note': 'Bar side'}, vj)[1]['id']
    r.append(S('POST', '/shadow-plans', {'traineeId': bo, 'trainerId': uid['Uma']}))
    r.append(S('POST', f'/shadow-plans/{sp}/shifts', {'day': day(-1), 'start': '16:00', 'end': '22:00'}))
    r.append(S('POST', f'/shadow-plans/{sp}/shifts', {'day': day(1), 'start': '22:00', 'end': '16:00'}))
    r.append(S('POST', f'/shadow-plans/{sp}/shifts', {'day': day(1), 'start': '4pm', 'end': '22:00'}))
    s1 = C('POST', f'/shadow-plans/{sp}/shifts', {'day': today, 'start': '16:00', 'end': '22:00'})[1]['id']
    r.append(S('POST', f'/shadow-plans/{sp}/shifts', {'day': today, 'start': '10:00', 'end': '14:00'}))
    s2 = C('POST', f'/shadow-plans/{sp}/shifts', {'day': day(2), 'start': '16:00', 'end': '22:00', 'trainerId': uid['Uma']})[1]['id']
    s3 = C('POST', f'/shadow-plans/{sp}/shifts', {'day': day(3), 'start': '16:00', 'end': '22:00'})[1]['id']
    r.append(q(lab, f"SELECT start_local || '|' || end_local || '|' || role_note FROM schedule WHERE id = (SELECT schedule_id FROM shadow_shifts WHERE id = {s2})") == f'{day(2)} 16:00|{day(2)} 22:00|Shadow: Uma Crewpath')
    r.append(S('DELETE', f'/shadow-shifts/{s3}'))
    r.append(q(lab, f'SELECT COUNT(*) FROM shadow_shifts WHERE plan_id = {sp}'))
    r.append(S('POST', f'/shadow-shifts/{s1}/review', {'rating': 4}, j=xj)[0])
    bj = f'/tmp/j39c_{lab}_bo'; login(base, '5868', bj)
    r.append(S('POST', f'/shadow-shifts/{s1}/review', {'rating': 4}, j=bj)[0])
    r.append(S('POST', f'/shadow-shifts/{s2}/review', {'rating': 4}, j=uj))
    r.append(S('POST', f'/shadow-shifts/{s1}/review', {'rating': 6}, j=wj))
    r.append(S('POST', f'/shadow-shifts/{s1}/review', {'rating': 4, 'skills': [99999999]}, j=wj))
    r.append(S('POST', f'/shadow-shifts/{s1}/review', {'rating': 4, 'notes': 'Good with guests', 'skills': [mods['CP Register'], mods['CP Register']]}, j=wj))
    r.append(S('DELETE', f'/shadow-shifts/{s1}'))
    r.append(S('POST', f'/shadow-plans/{sp}/clear', {}))
    r.append(S('GET', '/me/shadow', j=bj))
    r.append(S('GET', '/me/shadow', j=uj))
    own(lab, f"UPDATE shadow_shifts SET day = '{day(-1)}' WHERE id = {s2}")
    C('POST', f'/shadow-shifts/{s2}/review', {'rating': 5, 'skills': [mods['CP Extra']]}, uj)
    r.append(S('POST', f'/shadow-plans/{sp}/clear', {}))
    C('POST', f'/training/{mods["CP Wine list"]}/signoff', {'userId': bo})
    r.append(S('GET', '/shadow-plans')[1]['open'])
    r.append(S('POST', f'/shadow-plans/{sp}/clear', {}, j=bj)[0])
    r.append(S('POST', f'/shadow-plans/{sp}/clear', {}, j=vj))
    r.append(S('POST', f'/shadow-plans/{sp}/clear', {}))
    r.append(S('DELETE', f'/shadow-plans/{sp}'))
    r.append(len(C('GET', '/shadow-plans')[1]['cleared']))
    sp2 = C('POST', '/shadow-plans', {'traineeId': uid['Xan'], 'trainerId': uid['Uma'], 'shiftsNeeded': 1})[1]['id']
    s4 = C('POST', f'/shadow-plans/{sp2}/shifts', {'day': day(4), 'start': '11:00', 'end': '15:00'})[1]['id']
    r.append(S('POST', f'/shadow-shifts/{s4}/review', {'rating': 3}, j=uj))
    sched = q(lab, f'SELECT schedule_id FROM shadow_shifts WHERE id = {s4}')
    r.append(S('DELETE', f'/shadow-plans/{sp2}'))
    r.append((q(lab, f'SELECT COUNT(*) FROM schedule WHERE id = {sched}'), q(lab, f'SELECT COUNT(*) FROM shadow_plans WHERE id = {sp2}')))

    # ---- interview scorecards
    r.append(S('POST', '/interview-kits', {'position': 'CP Server', 'questions': []}))
    r.append(S('POST', '/interview-kits', {'position': '', 'questions': ['Why us?']}))
    r.append(S('POST', '/interview-kits', {'position': 'CP Server', 'questions': ['Q'] * 13}))
    r.append(S('POST', '/interview-kits', {'position': 'CP Server', 'questions': ['Why us?']}, j=wj)[0])
    kit = C('POST', '/interview-kits', {'position': 'CP Server', 'questions': ['Tell me about a busy night', 'How do you handle a complaint?', 'Wine knowledge']})[1]['id']
    r.append(S('POST', '/interview-kits', {'position': 'cp server', 'questions': ['Again']}))
    k2 = C('POST', '/interview-kits', {'position': 'CP Cook', 'questions': ['Knife skills']})[1]['id']
    a5 = C('POST', '/applicants', {'name': 'Cy Crewpath', 'position': 'CP Server'})[1]['id']
    a6 = C('POST', '/applicants', {'name': 'Di Crewpath', 'position': 'cp server'})[1]['id']
    r.append(S('GET', f'/applicants/{a5}/scorecards'))
    r.append(C('GET', f'/applicants/{a5}/scorecards')[1]['suggestedKitId'] == kit)
    r.append(S('POST', f'/applicants/{a5}/scorecards', {'kitId': kit, 'answers': [{'score': 4}, {'score': 3}]}))
    r.append(S('POST', f'/applicants/{a5}/scorecards', {'kitId': kit, 'answers': [{'score': 4}, {'score': 3}, {'score': 0}]}))
    r.append(S('POST', f'/applicants/{a5}/scorecards', {'kitId': kit, 'answers': [{'score': 4, 'note': 'Calm'}, {'score': 3}, {'score': 5}]}))
    r.append(S('POST', f'/applicants/{a5}/scorecards', {'kitId': kit, 'answers': [{'score': 4}, {'score': 4}, {'score': 5}]}))
    r.append(S('POST', f'/applicants/{a5}/scorecards', {'kitId': kit, 'answers': [{'score': 2}, {'score': 3}, {'score': 3}]}, j=vj))
    r.append(S('POST', f'/applicants/{a6}/scorecards', {'kitId': kit, 'answers': [{'score': 5}, {'score': 5}, {'score': 4}]}, j=vj))
    r.append(S('POST', f'/applicants/99999999/scorecards', {'kitId': kit, 'answers': [{'score': 5}]})[0])
    r.append(S('GET', f'/applicants/{a5}/scorecards'))
    r.append(S('GET', '/interview-compare?position=CP%20Server'))
    r.append(S('GET', '/interview-compare?position=Nobody'))
    r.append(S('PUT', f'/interview-kits/{kit}', {'position': 'CP Server', 'questions': ['One']}))
    r.append(S('PUT', f'/interview-kits/{kit}', {'position': 'CP Cook', 'questions': ['A', 'B', 'C']}))
    r.append(S('PUT', f'/interview-kits/{kit}', {'position': 'CP Server', 'questions': ['Busy night', 'Complaint', 'Wine'], 'active': False}))
    r.append(S('POST', f'/applicants/{a6}/scorecards', {'kitId': kit, 'answers': [{'score': 5}, {'score': 5}, {'score': 4}]}))
    r.append(S('DELETE', f'/interview-kits/{kit}'))
    r.append(S('DELETE', f'/interview-kits/{k2}'))
    r.append(S('GET', '/interview-kits'))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
