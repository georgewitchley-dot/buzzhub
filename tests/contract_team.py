"""team.js: promo codes, marketing opt-in + campaigns, tip pool + payouts, staffing forecast."""
import uuid
from contractlib import *
JN, JG = '/tmp/j9_team_n', '/tmp/j9_team_g'
login(N, '8642', JN); login(G, '8642', JG)
for p in ['/api/staff/promos', '/api/staff/campaigns', '/api/staff/tips', '/api/staff/tips?from=2026-10-01&to=2026-11-20', '/api/staff/tips/mine',
          '/api/staff/forecast', '/api/public/promo?code=NOPE&subtotal=1000']:
    same_get(p, JN, JG)
a, b = same_get('/api/staff/tips?from=2026-11-20&to=2026-11-01', JN, JG, 'tips: end before start')
check('tips: end before start same error', a == b, (a, b))
# same values for the read-only reports (both databases hold the same data)
for p in ['/api/staff/tips?from=2026-10-01&to=2026-11-20', '/api/staff/forecast', '/api/staff/promos']:
    a, b = call(N, 'GET', p, jar=JN), call(G, 'GET', p, jar=JG)
    check(f'{p}: same values', a == b, (a, b))

code = 'CT' + uuid.uuid4().hex[:6].upper()
email = f'ct{uuid.uuid4().hex[:8]}@example.com'
res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    r['bad'] = call(base, 'POST', '/api/staff/promos', {'code': 'a', 'kind': 'pct', 'value': 500}, jar=jar)
    r['pct'] = call(base, 'POST', '/api/staff/promos', {'code': 'abc', 'kind': 'pct', 'value': 500}, jar=jar)
    c, d = call(base, 'POST', '/api/staff/promos', {'code': code.lower(), 'kind': 'amount', 'value': '250', 'min_cents': 1000, 'note': ' test '}, jar=jar)
    check(f'{lab}: create promo', c == 200 and d['code'] == code and d['uses'] == 0, (c, d))
    r['create'] = {k: v for k, v in d.items() if k not in ('id', 'created_at')} if c == 200 else d
    r['dup'] = call(base, 'POST', '/api/staff/promos', {'code': code, 'kind': 'pct', 'value': 5}, jar=jar)
    r['small'] = call(base, 'GET', f'/api/public/promo?code={code}&subtotal=500')
    r['ok'] = call(base, 'GET', f'/api/public/promo?code={code.lower()}&subtotal=5000')
    pid = d.get('id')
    r['off'] = call(base, 'POST', f'/api/staff/promos/{pid}/active', {'active': False}, jar=jar)
    r['offcheck'] = call(base, 'GET', f'/api/public/promo?code={code}&subtotal=5000')
    r['badbool'] = call(base, 'POST', f'/api/staff/promos/{pid}/active', {'active': 'yes'}, jar=jar)
    call(base, 'POST', f'/api/staff/promos/{pid}/active', {'active': True}, jar=jar)
    # customers + offers
    cj = jar + '_c'
    subprocess.run(['rm', '-f', jarpath(cj)])
    c, d = call(base, 'POST', '/api/c/register', {'name': 'Offer Fan', 'email': email, 'password': 'longpassword1'}, jar=cj)
    check(f'{lab}: customer register', c == 200, (c, d))
    r['m0'] = call(base, 'GET', '/api/c/marketing', jar=cj)
    r['m1'] = call(base, 'PUT', '/api/c/marketing', {'optIn': True}, jar=cj)
    r['m2'] = call(base, 'GET', '/api/c/marketing', jar=cj)
    r['mnone'] = call(base, 'GET', '/api/c/marketing')
    r['cbad'] = call(base, 'POST', '/api/staff/campaigns', {'title': '', 'message': 'x', 'audience': 'everyone'}, jar=jar)
    r['coff'] = call(base, 'POST', '/api/staff/campaigns', {'title': 'Hi', 'message': 'Deal', 'audience': 'all', 'promoId': 999999}, jar=jar)
    c, d = call(base, 'POST', '/api/staff/campaigns', {'title': 'Hi', 'message': 'Deal today', 'audience': 'all', 'promoId': pid}, jar=jar, headers={'X-Confirm-Repeat': '1'})
    check(f'{lab}: send campaign', c == 200 and d['promo']['code'] == code and d['sent_at'], (c, d))
    r['camp'] = sorted(d) if c == 200 else d
    r['again'] = call(base, 'POST', '/api/staff/campaigns', {'title': 'Hi', 'message': 'Deal', 'audience': 'all'}, jar=jar)
    r['unsub'] = call(base, 'GET', '/api/unsub/main/1/notarealsignature000')
    r['unsub2'] = call(base, 'GET', '/api/unsub/other/x/abc')
    # tips
    r['pts'] = call(base, 'PUT', '/api/staff/tips/points', {'userId': 2, 'points': 1.5}, jar=jar)
    r['ptsbad'] = call(base, 'PUT', '/api/staff/tips/points', {'userId': 2, 'points': 11}, jar=jar)
    r['future'] = call(base, 'POST', '/api/staff/tips/payout', {'from': '2026-11-01', 'to': '2099-01-01', 'method': 'cash'}, jar=jar)
    r['badpay'] = call(base, 'POST', '/api/staff/tips/payout', {'from': 'x', 'to': '2026-01-01', 'method': 'venmo'}, jar=jar)
    r['empty'] = call(base, 'POST', '/api/staff/tips/payout', {'from': '2001-01-01', 'to': '2001-01-02', 'method': 'payroll'}, jar=jar)
    hist = call(base, 'GET', '/api/staff/tips', jar=jar)[1]['history']
    if hist:
        r['clash'] = call(base, 'POST', '/api/staff/tips/payout', {'from': hist[0]['period_from'], 'to': hist[0]['period_to'], 'method': 'payroll'}, jar=jar)
    r['tips'] = call(base, 'GET', '/api/staff/tips', jar=jar)
    r['staffpromos'] = call(base, 'GET', '/api/staff/promos')
n, g = res['node'], res['go']
for k in n:
    if k == 'unsub' or k == 'unsub2':
        check(f'same answer: {k}', n[k][0] == g[k][0] and ('expired' in str(n[k][1])) == ('expired' in str(g[k][1])), (n[k], g[k]))
    else:
        check(f'same answer: {k}', n[k] == g[k], (n[k], g[k]))
login(N, '5791', JN); login(G, '5791', JG)
same_get('/api/staff/promos', JN, JG, 'staff cannot list promos')
same_get('/api/staff/tips/mine', JN, JG, 'staff tips/mine')
done()
