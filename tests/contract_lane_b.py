"""binder.js + keycheck.js vs binder.go + keycheck.go (round 43): the inspector binder (required services, permits,
safety gear, temperature logs, staff certificates for N days) and the key check-in every 3 months (ask everyone
holding keys to confirm, answers on the lock screen or in the app, "not anymore" flags, manager view)."""
import re, datetime
from contractlib import *
from tablekit import *

JN, JG = '/tmp/j43b_n', '/tmp/j43b_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Ann Sample', 'staff', '5931'), ('Pat Example', 'manager', '5932')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    for who, pin in [('ann', '5931'), ('pat', '5932')]:
        JAR[(lab, who)] = f'/tmp/j43b_{lab}_{who}'; login(base, pin, JAR[(lab, who)])

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'eventId', 'loanId', 'gearId', 'userId', 'photo')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
ago = lambda days: (datetime.datetime.now(datetime.UTC).replace(tzinfo=None) - datetime.timedelta(days=days)).strftime('%Y-%m-%d %H:%M:%S')

GETS = ['/api/staff/inspector-binder', '/api/staff/inspector-binder?days=7', '/api/staff/office/gear/checkin', '/api/staff/office/gear/checkin/mine']
for p in GETS: same_get(p, JN, JG)

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    aj, pj = JAR[(lab, 'ann')], JAR[(lab, 'pat')]
    ann = q(lab, "SELECT id FROM users WHERE name = 'Ann Sample'"); pat = q(lab, "SELECT id FROM users WHERE name = 'Pat Example'")
    today = C('GET', '/inspector-binder')[1]['to']
    D = lambda n: (datetime.date.fromisoformat(today) + datetime.timedelta(days=n)).isoformat()

    # ---- inspector binder
    r.append(S('GET', '/inspector-binder', j=aj)[0])
    r.append(S('GET', '/inspector-binder', j=pj))
    C('POST', '/required-services/setup', {})
    hood = q(lab, "SELECT id FROM equipment WHERE required_kind = 'hood'")
    C('POST', f'/equipment/{hood}/events', {'kind': 'service', 'notes': 'Hood cleaned', 'certNumber': 'HC-2291'})
    C('POST', '/required-services', {'kind': 'other', 'name': 'Backflow test', 'everyDays': 365, 'lastVisit': D(-400)})
    C('POST', '/office/permits', {'name': 'Health permit', 'kind': 'permit', 'number': 'HP-77', 'issuer': 'County health', 'expiresOn': D(120)})
    C('POST', '/office/permits', {'name': 'Liquor license', 'kind': 'license', 'expiresOn': D(-3)})
    C('POST', '/office/permits', {'name': 'Sign permit', 'kind': 'permit'})
    g1 = C('POST', '/safety-gear', {'name': 'Kitchen extinguisher', 'kind': 'extinguisher', 'location': 'Kitchen', 'expires': D(200)})[1]['id']
    C('POST', '/safety-gear', {'name': 'First aid kit', 'kind': 'first_aid', 'location': 'Office'})
    C('POST', f'/safety-gear/{g1}/check', {'ok': True})
    C('POST', '/temp-units', {'name': 'Line fridge', 'min': 33, 'max': 41, 'scale': 'F'})
    C('POST', '/temp-units', {'name': 'Dessert freezer', 'min': -10, 'max': 0, 'scale': 'F'})
    u1 = q(lab, "SELECT id FROM temp_units WHERE name = 'Line fridge'"); u2 = q(lab, "SELECT id FROM temp_units WHERE name = 'Dessert freezer'")
    C('POST', f'/temps/{u1}', {'value': 38})
    C('POST', f'/temps/{u1}', {'value': 45.5, 'corrective': 'Moved food to the walk-in and called the repair company'}, aj)
    C('POST', f'/temps/{u2}', {'value': -4, 'note': 'Morning'}, aj)
    own(lab, f"INSERT INTO temp_logs (unit_id, value, ok, note, corrective, user_id, at) VALUES ({u2}, 12, 0, NULL, NULL, {ann}, '{ago(10)}')")
    own(lab, f"INSERT INTO temp_logs (unit_id, value, ok, user_id, at) VALUES ({u1}, 40, 1, {pat}, '{ago(45)}')")
    C('POST', '/certificates', {'userId': ann, 'kind': 'Food handler', 'number': 'FH-1', 'issued': D(-300), 'expires': D(400)})
    C('POST', '/certificates', {'userId': pat, 'kind': 'Food protection manager', 'number': 'FPM-9', 'expires': D(-1)})
    C('POST', '/certificates', {'userId': pat, 'kind': 'Alcohol server', 'expires': D(20)})
    C('POST', '/certificates', {'kind': 'Allergen awareness'}, aj)
    for qs in ['', '?days=7', '?days=60', '?days=1', '?days=abc', '?days=0', '?days=400', '?days=9999999', '?days=-5', '?days=7.5']:
        r.append(S('GET', '/inspector-binder' + qs))
    d = C('GET', '/inspector-binder?days=60')[1]
    r.append((d['summary'], [(u['name'], u['readings'], u['outOfRange']) for u in d['temps']['units']], [(x['unit'], x['value'], x['ok'], x['corrective']) for x in d['temps']['readings']]))
    r.append([(s['name'], s['status'], (s['lastCertificate'] or {}).get('number')) for s in d['services']])
    r.append([(p['name'], p['status'], p['days_left']) for p in d['permits']])
    r.append([(c['name'], c['kind'], c['status'], c['daysLeft'], c['verified']) for c in d['certificates']])

    # ---- key check-in
    k1 = C('POST', '/office/gear', {'name': 'Front door key', 'kind': 'key', 'tag': 'K-1'})[1]['id']
    k2 = C('POST', '/office/gear', {'name': 'Walk-in fob', 'kind': 'fob'})[1]['id']
    k3 = C('POST', '/office/gear', {'name': 'Back door key', 'kind': 'key'})[1]['id']
    k4 = C('POST', '/office/gear', {'name': 'Front panel', 'kind': 'alarm_code', 'tag': 'Slot 4'})[1]['id']
    for g, u in [(k1, ann), (k2, ann), (k3, pat), (k4, pat)]: C('POST', f'/office/gear/{g}/out', {'userId': u})
    r.append(S('GET', '/office/gear/checkin'))
    r.append(S('GET', '/office/gear/checkin', j=aj)[0])
    r.append(S('GET', '/office/gear/checkin/mine', j=aj))
    r.append(S('POST', '/office/gear/checkin', {}, aj)[0])
    r.append(S('POST', '/office/gear/checkin', {}))
    r.append(S('POST', '/office/gear/checkin', {}))
    r.append(S('GET', '/office/gear/checkin/mine', j=aj))
    tc = call(base, 'POST', '/api/auth/timecard', {'pin': '5931'})
    r.append((tc[0], strip(tc[1]['extra']['gearCheck'])))
    loans = {x['name']: x['loanId'] for x in tc[1]['extra']['gearCheck']}
    REQ = lambda body: (lambda x: (x[0], strip(x[1])))(call(base, 'POST', '/api/auth/timecard/request', {'pin': '5931', 'kind': 'gear_check', **body}))
    r.append(REQ({'id': loans['Front door key']}))
    r.append(REQ({'have': True}))
    r.append(REQ({'id': 99999999, 'have': True}))
    r.append(REQ({'id': loans['Front door key'], 'have': True}))
    r.append(REQ({'id': loans['Front door key'], 'have': True}))
    r.append((lambda x: (x[0], strip(x[1])))(call(base, 'POST', '/api/auth/timecard/request', {'pin': '5931', 'kind': 'gear_chek', 'id': 1})))
    r.append(S('POST', f"/office/gear/loans/{loans['Walk-in fob']}/answer", {'have': False}, pj))
    r.append(S('POST', f"/office/gear/loans/{loans['Walk-in fob']}/answer", {'have': 'no'}, aj))
    r.append(S('POST', f"/office/gear/loans/{loans['Walk-in fob']}/answer", {}, aj))
    r.append(S('POST', '/office/gear/loans/abc/answer', {'have': False}, aj))
    r.append(S('POST', f"/office/gear/loans/{loans['Walk-in fob']}/answer", {'have': False}, aj))
    r.append(S('POST', f"/office/gear/loans/{loans['Walk-in fob']}/answer", {'have': True}, aj))
    r.append(S('GET', '/office/gear/checkin/mine', j=aj))
    pl = {x['name']: x['loanId'] for x in C('GET', '/office/gear/checkin/mine', j=pj)[1]}
    r.append(S('POST', f"/office/gear/loans/{pl['Front panel']}/answer", {'have': False}, pj))
    own(lab, f"UPDATE gear_loans SET check_asked_at = '{ago(8.2)}' WHERE id = {pl['Back door key']}")
    d = C('GET', '/office/gear/checkin')[1]
    r.append(strip(d))
    r.append((d['counts'], [(x['name'], x['userName'], x['state'], x['daysWaiting']) for x in d['items']]))
    r.append([q(lab, f"SELECT COUNT(*) FROM audit WHERE action = '{a}'") for a in ('gear.checkin_round', 'gear.checkin_yes', 'gear.checkin_gone')])
    fob = loans['Walk-in fob']
    r.append(S('POST', f'/office/gear/loans/{fob}/clear', {}, aj)[0])
    r.append(S('POST', f'/office/gear/loans/{fob}/clear', {}, pj))
    r.append(S('POST', f'/office/gear/loans/{fob}/clear', {}))
    r.append(S('POST', '/office/gear/loans/99999999/clear', {}))
    r.append(S('POST', f"/office/gear/loans/{loans['Front door key']}/clear", {}))
    r.append(S('POST', '/office/gear/checkin', {}, pj))
    r.append(S('GET', '/office/gear/checkin'))
    C('POST', f'/office/gear/{k1}/back', {}, aj)
    r.append(S('GET', '/office/gear/checkin/mine', j=aj))
    r.append(S('PUT', '/settings', {'gear_checkin': '2'})[0])
    r.append(S('PUT', '/settings', {'gear_checkin': '0'})[1]['gear_checkin'])
    d = C('GET', '/office/gear/checkin')[1]
    r.append((d['on'], d['nextRound'], d['lastRound']['asked'], d['lastRound']['by']))
    C('PUT', '/settings', {'gear_checkin': '1'})
    d = C('GET', '/office/gear/checkin')[1]
    r.append((d['on'], d['nextRound'] == D(90), d['lastRound']['reminded']))
    tc = call(base, 'POST', '/api/auth/timecard', {'pin': '5932'})
    r.append((tc[0], strip(tc[1]['extra']['gearCheck']), strip(tc[1]['extra']['gear'])))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
