"""autopilot.js vs autopilot.go: Settings > Business > Automations. The owner of a location turns the account jobs
(reminders, alerts, clean-ups) on or off for that location; managers and staff can't see or change them; the Command
Center can no longer switch or run them (409)."""
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jau_n', '/tmp/jau_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Lee Auto', 'role': 'manager', 'pin': '5942'}, jar=jar)
MN, MG = '/tmp/jau_mn', '/tmp/jau_mg'
login(N, '5942', MN); login(G, '5942', MG)
SN, SG = '/tmp/jau_sn', '/tmp/jau_sg'
login(N, '5791', SN); login(G, '5791', SG)

same_get('/api/staff/automations', JN, JG)
same_get('/api/staff/automations', MN, MG, 'manager list')
same_get('/api/staff/automations', SN, SG, 'staff list')
a, b = call(N, 'GET', '/api/staff/automations'), call(G, 'GET', '/api/staff/automations')
check(f'signed out: {a[0]}', a[0] == b[0] == 401, (a, b))

res = {}
for base, jar, mjar, lab in [(N, JN, MN, 'node'), (G, JG, MG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    r.append(C('GET', '/automations'))
    r.append(C('PUT', '/automations/auto-vip', {'enabled': False}))
    r.append(C('PUT', '/automations/auto-vip', {'enabled': False}))
    r.append(C('PUT', '/automations/check-backs', {'enabled': False}))
    r.append(C('PUT', '/automations/device-cleanup', {'enabled': False}))
    r.append(C('PUT', '/automations/no-such-job', {'enabled': False}))
    r.append(C('PUT', '/automations/auto-vip', {})[0])
    r.append(C('PUT', '/automations/auto-vip', {'enabled': 'no'})[0])
    r.append(C('PUT', '/automations/auto-vip', {'enabled': True}, j=mjar))
    r.append(C('PUT', '/automations/auto-vip', {'enabled': True}))
    r.append(C('GET', '/automations'))
    r.append(C('POST', '/command/jobs/check-backs', {'enabled': True}))
    r.append(C('POST', '/command/jobs/check-backs', {'run': True}))
    r.append(C('POST', '/command/jobs/no-such-job', {'enabled': True}))
    st, ap = C('GET', '/command/autopilot')
    r.append((st, sorted((j['key'], j.get('scope'), j.get('accountsOff'), j['enabled']) for j in ap.get('jobs', []))))
    st, au = C('GET', '/audit')
    r.append((st, [x['detail'] for x in (au if isinstance(au, list) else []) if x.get('action') == 'automation.switch']))
for i, (x, y) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}', x == y, (x, y))
check('same number of steps', len(res['node']) == len(res['go']))
done()
