"""locations.js: list, add (with team / menu / brand copies + demo seed), switch, and the all-locations view."""
from contractlib import *
JN, JG, AN, AG = '/tmp/j9_loc_n', '/tmp/j9_loc_g', '/tmp/j9_loc_an', '/tmp/j9_loc_ag'
login(N, '8642', JN); login(G, '8642', JG); login(N, '5791', AN); login(G, '5791', AG)
for p in ['/api/staff/locations', '/api/public/locations']:
    same_get(p, JN, JG)
    a, b = call(N, 'GET', p, jar=JN), call(G, 'GET', p, jar=JG)
    check(f'{p}: same values', a == b, (a, b))
same_get('/api/staff/locations', AN, AG, 'staff: locations forbidden')

res = {}
for base, jar, aj, lab in [(N, JN, AN, 'node'), (G, JG, AG, 'go')]:
    r = res[lab] = {}
    r['bad'] = call(base, 'POST', '/api/staff/locations', {'name': '', 'type': 'bar'}, jar=jar)
    r['staff'] = call(base, 'POST', '/api/staff/locations', {'name': 'X', 'type': 'cafe'}, jar=aj)
    c, d = call(base, 'POST', '/api/staff/locations', {'name': '  Café  Nord_West ', 'type': 'cafe', 'copyTeam': True, 'copyMenu': True, 'copyBrand': True}, jar=jar)
    r['add'] = (c, d)
    slug = d.get('slug')
    c, d2 = call(base, 'POST', '/api/staff/locations', {'name': 'Shop', 'type': 'service'}, jar=jar)
    r['add2'] = (c, d2)
    pub = call(base, 'GET', '/api/public/locations')[1]
    r['public'] = pub
    locs = call(base, 'GET', '/api/staff/locations', jar=jar)[1]
    r['locs'] = locs
    r['switch_bad'] = call(base, 'POST', '/api/staff/locations/switch', {'slug': 'nowhere'}, jar=jar)
    sj = jar + '_sw'
    subprocess.run(['cp', jarpath(jar), jarpath(sj)])
    r['switch'] = call(base, 'POST', '/api/staff/locations/switch', {'slug': slug}, jar=sj)
    r['cookie'] = 'bh_loc\t' + slug in open(jarpath(sj)).read()
    st = call(base, 'GET', '/api/staff/settings', jar=sj)[1]
    r['settings'] = {k: st.get(k) for k in ('business_name', 'business_type', 'unit_label', 'timezone', 'currency', 'tax_rate', 'accent', 'booking_enabled', 'preorder_enabled', 'review_url')} | {'logo': st.get('logo_version') != '0'}
    r['tables'] = len(call(base, 'GET', '/api/staff/tables', jar=sj)[1])
    menu = call(base, 'GET', '/api/staff/menu', jar=sj)[1]
    r['menu'] = sorted((m['name'], m['price_cents'], m['category']) for m in menu)
    r['users'] = sorted((u['name'], u['role']) for u in call(base, 'GET', '/api/staff/users', jar=sj)[1])
    r['audit'] = [(x['action'], x['user_name'], x['detail']) for x in call(base, 'GET', '/api/staff/audit', jar=sj)[1]][:3] if isinstance(call(base, 'GET', '/api/staff/audit', jar=sj)[1], list) else None
    r['locs_there'] = call(base, 'GET', '/api/staff/locations', jar=sj)
    sj2 = jar + '_sw2'
    subprocess.run(['cp', jarpath(jar), jarpath(sj2)])
    call(base, 'POST', '/api/staff/locations/switch', {'slug': d2.get('slug')}, jar=sj2)
    r['menu2'] = sorted((m['name'], m['price_cents'], m['guest_orderable']) for m in call(base, 'GET', '/api/staff/menu', jar=sj2)[1])
    r['tables2'] = sorted((t['label'], t['seats'], t['zone']) for t in call(base, 'GET', '/api/staff/tables', jar=sj2)[1])
    r['back'] = call(base, 'POST', '/api/staff/locations/switch', {'slug': 'main'}, jar=sj2)
    r['ana_there'] = login(base, '5791', jar + '_ana')[0]
n, g = res['node'], res['go']
for k in n:
    check(f'same answer: {k}', n[k] == g[k], (n[k], g[k]))
done()
