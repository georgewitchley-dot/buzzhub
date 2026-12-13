"""command.js vs command.go: Command Center sign-in with email and password (/command), set up from Security."""
import re, uuid
from contractlib import *
from tablekit import *

JN, JG = '/tmp/j41c_n', '/tmp/j41c_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Mia Command', 'manager', '5891'), ('Ned Command', 'staff', '5892')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
tag = uuid.uuid4().hex[:6]
TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in ('id', 'userId')}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    mj, sj, pj = f'/tmp/j41c_{lab}_m', f'/tmp/j41c_{lab}_s', f'/tmp/j41c_{lab}_p'
    login(base, '5891', mj); login(base, '5892', sj)
    C = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j))
    P = lambda b, j=pj: (lambda x: (x[0], strip(x[1])))(call(base, 'POST', '/api/auth/password', b, jar=j))
    oe, me = f'owner-{tag}@example.com', f'mia-{tag}@example.com'
    r.append(C('GET', '/me/login'))
    r.append(C('GET', '/me/login', j=sj)[0])
    r.append(C('PUT', '/me/login', {'email': 'nope', 'password': 'long-enough-pass', 'pin': '8642'}))
    r.append(C('PUT', '/me/login', {'email': oe, 'password': '', 'pin': '8642'}))
    r.append(C('PUT', '/me/login', {'email': oe, 'password': 'short', 'pin': '8642'}))
    r.append(C('PUT', '/me/login', {'email': oe, 'password': oe, 'pin': '8642'}))
    r.append(C('PUT', '/me/login', {'email': oe.upper(), 'password': 'Owner-pass-2026', 'pin': '8642'}))
    r.append(C('GET', '/me/login'))
    r.append(C('PUT', '/me/login', {'email': oe, 'password': 'Mia-pass-2026x', 'pin': '5891'}, j=mj))
    r.append(C('PUT', '/me/login', {'email': me, 'password': 'Mia-pass-2026x', 'pin': '5891'}, j=mj))
    r.append(C('PUT', '/me/login', {'email': me, 'pin': '5891'}, j=mj))
    r.append(P({'email': oe, 'password': 'wrong-password'}))
    r.append(P({'email': 'nobody@example.com', 'password': 'Owner-pass-2026'}))
    r.append(P({'email': oe.upper(), 'password': 'Owner-pass-2026'}))
    r.append(call(base, 'GET', '/api/auth/me', jar=pj)[1].get('user', {}).get('name'))
    r.append(C('GET', '/command-logins'))
    r.append(C('GET', '/command-logins', j=mj)[0])
    r.append(C('POST', '/command-logins/enabled', {'on': False}, j=mj)[0])
    r.append(C('POST', '/command-logins/enabled', {'on': False}))
    r.append(P({'email': me, 'password': 'Mia-pass-2026x'}, f'/tmp/j41c_{lab}_q'))
    r.append(C('GET', '/me/login', j=mj)[1]['enabled'])
    r.append(C('POST', '/command-logins/enabled', {'on': True}))
    r.append(P({'email': me, 'password': 'Mia-pass-2026x'}, f'/tmp/j41c_{lab}_q'))
    mid = [p for p in call(base, 'GET', '/api/staff/command-logins', jar=jar)[1] if p['name'] == 'Mia Command'][0]['userId']
    r.append(C('DELETE', f'/users/{mid}/login'))
    r.append(C('GET', '/me/login', j=mj)[0])
    r.append(P({'email': me, 'password': 'Mia-pass-2026x'}, f'/tmp/j41c_{lab}_q'))
    r.append(C('DELETE', '/users/99999999/login')[0])
    r.append(C('DELETE', '/me/login'))
    r.append(C('GET', '/me/login'))
    r.append(P({'email': oe, 'password': 'Owner-pass-2026'}, f'/tmp/j41c_{lab}_q'))
    # The overview: sales, products on and off, online ordering, best sellers, customers
    r.append(C('GET', '/command/overview', j=sj)[0])
    call(base, 'POST', '/api/staff/menu', {'name': f'Cmd Pie {tag}', 'category': 'Cmd', 'price_cents': 650}, jar=jar)
    pie = [x for x in call(base, 'GET', '/api/staff/menu', jar=jar)[1] if x['name'] == f'Cmd Pie {tag}'][0]['id']
    call(base, 'PUT', f'/api/staff/menu/{pie}', {'active': False}, jar=jar)
    st, ov = call(base, 'GET', '/api/staff/command/overview', jar=jar)
    r.append(st)
    r.append(sorted(ov.keys()))
    r.append(sorted(ov['sales'].keys()))
    r.append([len(ov['days']), ov['days'][-1]['d'] == ov['today'], sorted(ov['days'][0].keys())])
    r.append(sorted(ov['products'].keys()))
    r.append([strip(x) for x in ov['products']['offItems'] if x['name'] == f'Cmd Pie {tag}'])
    r.append(ov['products']['active'] + ov['products']['off'] == ov['products']['total'])
    r.append(sorted(ov['online'].keys()))
    r.append(sorted(ov['customers'].keys()))
    r.append(ov['sales']['month']['cents'] >= ov['sales']['week']['cents'] >= ov['sales']['today']['cents'])
    call(base, 'POST', '/api/staff/rush/pause', {'minutes': 30}, jar=jar)
    o = call(base, 'GET', '/api/staff/command/overview', jar=jar)[1]['online']
    r.append([o['level'], o['manual'], o['until'] is not None])
    call(base, 'POST', '/api/staff/rush/pause', {'minutes': 0}, jar=jar)
    r.append(call(base, 'GET', '/api/staff/command/overview', jar=jar)[1]['online']['manual'])

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
done()
