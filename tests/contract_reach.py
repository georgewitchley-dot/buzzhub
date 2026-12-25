import subprocess
from contractlib import *
JN, JG = '/tmp/j6_n', '/tmp/j6_g'
login(N, '8642', JN); login(G, '8642', JG)
for p in ['/api/staff/menu/details', '/api/staff/accounting', '/api/staff/accounting?from=2026-01-01&to=2026-12-31',
          '/api/staff/accounting?from=2026-05-02&to=2026-05-01', '/api/staff/accounting?from=2024-01-01&to=2026-01-01',
          '/api/public/links', '/api/public/links?l=uptown', '/api/staff/links', '/api/staff/links?days=500']:
    same_get(p, JN, JG)
def raw(base, path, jar=None):
    cmd = ['curl', '-s', '-D', '-', base + path] + (['-b', jarpath(jar)] if jar else [])
    # bytes, not text=True: text mode turns \r\n into \n and the body would never be split off
    out = subprocess.run(cmd, capture_output=True).stdout.decode('utf-8', 'replace')
    head, _, body = out.partition('\r\n\r\n')
    hs = {l.split(':', 1)[0].lower(): l.split(':', 1)[1].strip() for l in head.split('\r\n')[1:] if ':' in l}
    return head.split(' ')[1], hs.get('content-type'), hs.get('content-disposition'), body
for f in ['csv', 'quickbooks', 'xero']:
    q = f'/api/staff/accounting?from=2026-01-01&to=2026-12-31&format={f}'
    a, b = raw(N, q, JN), raw(G, q, JG)
    check(f'accounting {f} export identical', a == b, (a[:3], b[:3], a[3][:300], b[3][:300]))
a, b = call(N, 'GET', '/api/staff/accounting?from=2026-01-01&to=2026-12-31', jar=JN), call(G, 'GET', '/api/staff/accounting?from=2026-01-01&to=2026-12-31', jar=JG)
check('accounting values identical', a == b, (a, b))
a, b = call(N, 'GET', '/api/staff/links', jar=JN), call(G, 'GET', '/api/staff/links', jar=JG)
check('link stats identical', sorted(a[1]['stats'], key=lambda x: x['src']) == sorted(b[1]['stats'], key=lambda x: x['src']), (a[1]['stats'], b[1]['stats']))
a, b = call(N, 'GET', '/api/public/links', jar=JN), call(G, 'GET', '/api/public/links', jar=JG)
check('public links identical', a == b, (a, b))
na, ga = raw(N, '/go'), raw(G, '/go')
nport, gport = N.rsplit(':', 1)[1], G.rsplit(':', 1)[1]
check('/go page identical', na[0] == ga[0] and na[3].replace(nport, 'PORT') == ga[3].replace(gport, 'PORT'), (na[0], ga[0], na[3][-700:], ga[3][-700:]))
res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    c, menu = call(base, 'GET', '/api/staff/menu', jar=jar); item = next(m for m in menu if m['active'])
    r.append(call(base, 'PUT', f'/api/staff/menu/{item["id"]}/details', {'allergens': ['milk', 'gluten'], 'diet': []}, jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/menu/{item["id"]}/details', {'diet': []}, jar=jar))
    r.append(call(base, 'PUT', '/api/staff/menu/99999/details', {'allergens': [], 'diet': []}, jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/menu/{item["id"]}/details', {'description': ' Fresh ', 'allergens': ['milk', 'eggs'], 'diet': ['vegan'], 'es': {'name': 'Hola', 'description': ''}, 'fr': {}}, jar=jar))
    c, d = call(base, 'GET', '/api/staff/menu/details', jar=jar)
    r.append(next(x for x in d['items'] if x['id'] == item['id']))
    r.append(call(base, 'PUT', f'/api/staff/menu/{item["id"]}/details', {'allergens': [], 'diet': []}, jar=jar))
    r.append(call(base, 'POST', '/api/public/hit', {'src': 'instagram', 'target': 'Order-1'}))
    r.append(call(base, 'POST', '/api/public/hit', {'src': 'myspace', 'target': '123'}))
    r.append(call(base, 'POST', '/api/public/hit', {'src': 5}))
    r.append(call(base, 'POST', '/api/public/hit', None))
    c, d = call(base, 'GET', '/api/staff/links', jar=jar)
    r.append(sorted(d['stats'], key=lambda x: x['src']))
for i, (x, y) in enumerate(zip(res['node'], res['go'])):
    check(f'write step {i} identical', x == y, (x, y))
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'PUT', '/api/staff/settings', {'business_name': 'Pat & Ann <Cafe> "Uptown"', 'welcome_message': 'Hi </script> & welcome'}, jar=jar)
na, ga = raw(N, '/go'), raw(G, '/go')
check('/go page identical with <, & and quotes in the name', na[0] == ga[0] and na[3].replace(nport, 'PORT') == ga[3].replace(gport, 'PORT'), (na[0], ga[0], na[3][-700:], ga[3][-700:]))
check('/go page escapes < inside the data block', '\\u003cCafe>' in na[3] and '\\u003cCafe>' in ga[3] and '</script> &' not in na[3], na[3][-500:])
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'PUT', '/api/staff/settings', {'business_name': 'Test', 'welcome_message': ''}, jar=jar)
done()
