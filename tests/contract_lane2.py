"""Required service visits (hood cleaning, grease trap, fire suppression) with the vendor's certificate on each visit,
and keys, fobs and alarm codes: what people who left still hold (owner.js/office.js vs owner.go/servicekeys.go)."""
import re, base64, datetime
from contractlib import *

JN, JG = '/tmp/jl2_n', '/tmp/jl2_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Kim Keys', 'staff', '6871'), ('Lou Keys', 'manager', '6872'), ('Ned Leaving', 'staff', '6873'), ('Ora Other', 'staff', '6874')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    for who, pin in [('kim', '6871'), ('lou', '6872')]:
        JAR[(lab, who)] = f'/tmp/jl2_{lab}_{who}'; login(base, pin, JAR[(lab, who)])

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'eventId', 'gearId', 'userId', 'user_id', 'equipment_id', 'loanId', 'hours')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v

JPEG = 'data:image/jpeg;base64,' + base64.b64encode(b'\xff\xd8\xff\xe0' + bytes(range(40))).decode()
GETS = ['/api/staff/required-services', '/api/staff/office/gear/collect', '/api/staff/equipment', '/api/staff/office/gear']
for p in GETS: same_get(p, JN, JG)

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    kj, lj = JAR[(lab, 'kim')], JAR[(lab, 'lou')]
    today = C('GET', '/mod?days=1')[1]['days'][0]['day']
    D = lambda n: (datetime.date.fromisoformat(today) + datetime.timedelta(days=n)).isoformat()
    users = {u['name']: u['id'] for u in C('GET', '/users')[1]}

    # ---- required services
    r.append(S('GET', '/required-services'))
    r.append(S('POST', '/required-services/setup', {}, kj))
    r.append(S('POST', '/required-services/setup', {}, lj))
    r.append(S('POST', '/required-services/setup', {}))
    r.append(S('POST', '/required-services', {'kind': 'hood'}))
    r.append(S('POST', '/required-services', {'kind': 'bogus'}))
    r.append(S('POST', '/required-services', {'kind': 'other', 'lastVisit': 'soon'}))
    r.append(S('POST', '/required-services', {'kind': 'other', 'everyDays': 0}))
    r.append(S('POST', '/required-services', {'kind': 'other', 'name': 'x' * 61}))
    r.append(S('POST', '/required-services', {'kind': 'other'}, kj)[0])
    bf = C('POST', '/required-services', {'kind': 'other', 'name': 'Backflow test', 'vendor': 'AquaCheck', 'vendorPhone': '555-0101', 'everyDays': 365, 'lastVisit': D(-370)})[1]['id']
    pest = C('POST', '/required-services', {'kind': 'other', 'name': 'Pest control', 'lastVisit': ''}, lj)[1]['id']
    d = C('GET', '/required-services')[1]
    r.append(strip(d))
    ids = {s['kind'] if s['kind'] != 'other' else s['name']: s['id'] for s in d['services']}
    r.append(S('PUT', f"/equipment/{ids['hood']}", {'name': 'Hood cleaning', 'vendor': 'HoodPro', 'vendorPhone': '555-0102', 'serviceEveryDays': 90, 'lastService': D(-85)}))
    gt = ids['grease_trap']
    r.append(S('POST', f'/equipment/{gt}/events', {'kind': 'service', 'notes': 'Pumped', 'photo': 'data:image/png;base64,AAAA'}))
    r.append(S('POST', f'/equipment/{gt}/events', {'kind': 'service', 'photo': 'data:image/jpeg;base64,AAAA'}))
    r.append(S('POST', f'/equipment/{gt}/events', {'kind': 'service', 'certNumber': 'c' * 61}))
    r.append(S('POST', '/equipment/99999999/events', {'kind': 'service', 'photo': JPEG}))
    r.append(S('POST', f'/equipment/{gt}/events', {'kind': 'service', 'notes': 'Pumped 400 gal', 'costCents': 32000, 'certNumber': ' GT-2231 ', 'photo': JPEG}))
    ev = C('GET', f'/equipment/{gt}')[1]
    r.append(strip(ev))
    evid = ev['events'][0]['id']
    r.append(C('GET', f'/equipment-events/{evid}/photo', j=kj))
    r.append(C('GET', '/equipment-events/99999999/photo')[0])
    r.append(S('POST', f'/equipment/{gt}/events', {'kind': 'service', 'notes': 'Quick check', 'costCents': 500}, kj))
    r.append(S('POST', f"/equipment/{ids['fire_suppression']}/events", {'kind': 'service', 'certNumber': 'FS-77', 'photo': ''}))
    r.append(S('POST', f"/equipment/{ids['fire_suppression']}/events", {'kind': 'note', 'certNumber': 'not-a-visit'}))
    r.append(S('GET', '/required-services', j=kj))
    r.append(S('GET', f'/equipment/{gt}')[1]['events'])
    r.append(S('DELETE', f'/equipment/{bf}'))
    r.append(S('DELETE', f"/equipment/{ids['hood']}"))
    r.append(S('GET', '/required-services')[1]['missing'])
    r.append(S('POST', '/required-services/setup', {}))
    r.append(S('POST', '/required-services', {'kind': 'hood'}))
    d = C('GET', '/required-services')[1]
    r.append([(s['kind'], s['name'], s['status'], s['daysLeft'], s['overdue'], s['lastCertificate'] and s['lastCertificate']['number']) for s in d['services']])
    r.append([(e['name'], e['required_kind'], e['dueInDays']) for e in C('GET', '/equipment')[1]])

    # ---- keys, fobs and alarm codes
    r.append(S('POST', '/office/gear', {'name': 'Alarm', 'kind': 'alarm_code', 'notes': 'code is 1234'}))
    r.append(S('POST', '/office/gear', {'name': 'Front door panel', 'kind': 'alarm_code', 'tag': '55667'}))
    r.append(S('POST', '/office/gear', {'name': 'Door 12345', 'kind': 'key'})[0])
    r.append(S('POST', '/office/gear', {'name': 'Thing', 'kind': 'badge'}))
    k1 = C('POST', '/office/gear', {'name': 'Front door key', 'kind': 'key', 'tag': 'K-1'})[1]['id']
    f1 = C('POST', '/office/gear', {'name': 'Back door fob', 'kind': 'fob', 'tag': 'F-2'})[1]['id']
    a1 = C('POST', '/office/gear', {'name': 'Front door panel', 'kind': 'alarm_code', 'tag': 'user slot 4'})[1]['id']
    k2 = C('POST', '/office/gear', {'name': 'Office key', 'kind': 'key'})[1]['id']
    r.append(S('POST', '/office/gear', {'name': 'Spare fob', 'kind': 'fob'}, kj)[0])
    ned, kim, ora = users['Ned Leaving'], users['Kim Keys'], users['Ora Other']
    for g, u in [(k1, ned), (a1, ned), (f1, kim), (k2, ora)]:
        r.append(S('POST', f'/office/gear/{g}/out', {'userId': u}))
    r.append(S('GET', '/office/gear'))
    r.append(S('GET', '/office/gear/collect'))
    r.append(S('GET', '/office/gear/collect', j=kj)[0])
    r.append(S('PUT', f'/users/{ned}', {'active': False}))
    r.append(S('PUT', f'/users/{ned}', {'active': False}))
    r.append(S('PUT', f'/users/{ora}', {'name': 'Ora Other'}))
    r.append(S('PUT', f'/users/{ora}', {'active': False}, lj))
    r.append(S('GET', '/office/gear/collect'))
    r.append(S('POST', f'/office/gear/{k1}/back', {}))
    r.append(S('GET', '/office/gear/collect', j=lj))
    r.append(S('PUT', f'/users/{ned}', {'active': True}))
    r.append(S('GET', '/office/gear/collect'))
    r.append(S('POST', f'/office/gear/{a1}/back', {}))
    r.append(S('PUT', f'/users/{ned}', {'active': False}))
    r.append(S('PUT', f'/users/{kim}', {'active': False}))
    r.append(S('GET', '/office/gear/collect'))
    r.append(S('GET', '/office/gear'))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
