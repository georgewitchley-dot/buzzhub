"""extras.js contract: lobby screen, smart add-ons, referrals, recovery list, menu sync."""
import uuid
from contractlib import *
JN, JG = '/tmp/j4e_n', '/tmp/j4e_g'
login(N, '8642', JN); login(G, '8642', JG)
SN, SG = '/tmp/j4e_sn', '/tmp/j4e_sg'
login(N, '5791', SN); login(G, '5791', SG)
BOTH = [(N, JN, SN, 'node'), (G, JG, SG, 'go')]

def same(label, a, b, fields=True):
    check(f'{label}: status {a[0]}', a[0] == b[0], (a, b))
    if fields and a[0] == b[0] == 200:
        d = diff(shape(a[1]), shape(b[1])); check(f'{label}: same shape', not d, d)
    elif a[0] == b[0] and a[0] >= 400:
        check(f'{label}: same error', a[1] == b[1], (a[1], b[1]))

def both(method, path, body=None, staff=False, headers=None, jars=None):
    return [call(base, method, path, body, jar=(jars[i] if jars else (s if staff else j)), headers=headers) for i, (base, j, s, _) in enumerate(BOTH)]

for p in ['/api/staff/referrals', '/api/staff/recoveries', '/api/public/pairs', '/api/c/referral']:
    same_get(p, JN, JG)
same('staff blocked from referrals', *both('GET', '/api/staff/referrals', staff=True))

# lobby screen
same('screen signed out', *both('GET', '/api/screen'))
same('screen bad token', *both('GET', '/api/screen', headers={'X-Screen': 'abc.def.ghi'}))
scr = {}
for base, j, s, lab in BOTH:
    c, d = call(base, 'POST', '/api/staff/screen/start', {}, jar=j)
    check(f'{lab}: screen start', c == 200 and d.get('token') and d.get('loc') == 'main', (c, d))
    scr[lab] = d['token']
a = call(N, 'GET', '/api/screen', headers={'X-Screen': scr['node']}); b = call(G, 'GET', '/api/screen', headers={'X-Screen': scr['go']})
same('screen data', a, b)
if a[0] == b[0] == 200:
    check('screen counts same', (len(a[1]['preparing']), len(a[1]['ready']), a[1]['waitlist']['count'], a[1]['waitlist']['minutes'], a[1]['specials']) ==
          (len(b[1]['preparing']), len(b[1]['ready']), b[1]['waitlist']['count'], b[1]['waitlist']['minutes'], b[1]['specials']), (a[1], b[1]))
# a node token works on go too (same secret)
c, d = call(G, 'GET', '/api/screen', headers={'X-Screen': scr['node']})
check('node screen token accepted by go', c == 200, (c, d))
same('screen start blocked for staff', *both('POST', '/api/staff/screen/start', {}, staff=True))
for base, j, s, lab in BOTH:
    c, d = call(base, 'POST', '/api/staff/screen/signout-all', {}, jar=j)
    check(f'{lab}: screen signout-all', c == 200, (c, d))
    c, d = call(base, 'GET', '/api/screen', headers={'X-Screen': scr[lab]})
    check(f'{lab}: screen signed out', c == 401, (c, d))

# smart add-ons
for base, j, s, lab in BOTH:
    c, d = call(base, 'PUT', '/api/staff/settings', {'upsell_enabled': '1', 'referral_enabled': '1'}, jar=j)
    check(f'{lab}: enable upsell + referrals', c == 200, (c, d))
a, b = call(N, 'GET', '/api/public/pairs'), call(G, 'GET', '/api/public/pairs')
check('pairs same', a == b, (a, b))

# referrals: customer A gets a code, customer B joins with it
tag = uuid.uuid4().hex[:6]
cj = {'node': ('/tmp/j4e_cn', '/tmp/j4e_cn2'), 'go': ('/tmp/j4e_cg', '/tmp/j4e_cg2')}
refs = {}
for base, j, s, lab in BOTH:
    j1, j2 = cj[lab]
    subprocess.run(['rm', '-f', jarpath(j1), jarpath(j2)])
    c, d = call(base, 'POST', '/api/c/register', {'name': "Ref O'Giver", 'email': f'ref-{lab}-{tag}@example.com', 'password': 'correct horse 42'}, jar=j1)
    check(f'{lab}: register A', c == 200, (c, d))
    c, d = call(base, 'GET', '/api/c/referral', jar=j1)
    check(f'{lab}: referral info', c == 200 and d.get('enabled') and d['code'].startswith('REFOGI'), (c, d))
    refs[lab] = d
    c, d2 = call(base, 'GET', '/api/c/referral', jar=j1)
    check(f'{lab}: code is stable', d2.get('code') == d.get('code'), (d, d2))
    c, d = call(base, 'POST', '/api/c/register', {'name': 'Friend', 'email': f'friend-{lab}-{tag}@example.com', 'password': 'correct horse 42', 'ref': refs[lab]['code'].lower()}, jar=j2)
    check(f'{lab}: register B with ref', c == 200, (c, d))
    c, d = call(base, 'GET', '/api/c/referral', jar=j1)
    check(f'{lab}: A sees one joined', c == 200 and d.get('joined') == 1 and d.get('rewarded') == 0, (c, d))
check('referral fields same', not diff(shape(refs['node']), shape(refs['go'])), diff(shape(refs['node']), shape(refs['go'])))
same('referral signed out', *both('GET', '/api/c/referral', jars=['/tmp/none-n', '/tmp/none-g']))
a, b = both('GET', '/api/staff/referrals')
same('referrals list', a, b)
check('referral rows/top same', (len(a[1]['rows']) > 0) == (len(b[1]['rows']) > 0) and a[1]['enabled'] == b[1]['enabled'], (a[1], b[1]))
a, b = both('POST', '/api/staff/referrals/run', {})
check('referrals run same', a == b, (a, b))
for base, j, s, lab in BOTH:
    c, d = call(base, 'PUT', '/api/staff/settings', {'upsell_enabled': '0', 'referral_enabled': '0'}, jar=j)
same_get('/api/c/referral', cj['node'][0], cj['go'][0], 'referral when disabled')
a, b = call(N, 'GET', '/api/c/referral', jar=cj['node'][0]), call(G, 'GET', '/api/c/referral', jar=cj['go'][0])
check('referral disabled same', a == b, (a, b))

# menu sync
same('sync: owner only', *both('POST', '/api/staff/menu/sync', {'targets': ['uptown']}, staff=True))
same('sync: bad', *both('POST', '/api/staff/menu/sync', {'targets': []}))
same('sync: no items', *both('POST', '/api/staff/menu/sync', {'targets': ['uptown'], 'itemIds': [999999]}))
c, menu = call(N, 'GET', '/api/staff/menu', jar=JN)
ids = [m['id'] for m in menu if m['active']][:3]
a, b = both('POST', '/api/staff/menu/sync', {'targets': ['uptown', 'main', 'nowhere'], 'itemIds': ids, 'availability': True})
check('sync same answer', a == b, (a, b))
a, b = both('POST', '/api/staff/menu/sync', {'targets': ['uptown'], 'itemIds': ids})
check('sync again same answer', a == b, (a, b))
done()
