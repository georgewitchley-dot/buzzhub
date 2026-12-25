import subprocess, uuid
from contractlib import *
JN, JG, CJ = '/tmp/j6_n', '/tmp/j6_g', '/tmp/j6_c'
subprocess.run(['rm', '-f', jarpath(CJ)])
email = f'club-{uuid.uuid4().hex[:8]}@example.com'
c, d = call(N, 'POST', '/api/c/register', {'name': 'Club Tester', 'email': email, 'password': 'Correct-Horse-42', 'phone': '(555) 010-7788'}, jar=CJ)
check('register customer on node', c == 200, (c, d)); cid = d['customer']['id']
# copy Node's data (now with that customer) into the Go database. Env: NODE_DATA, PGDB, NODE_SERVER (Node checkout with node_modules)
NODE_DATA = os.environ.get('NODE_DATA', '/tmp/bhm'); PGDB = os.environ.get('PGDB', 'merged')
MIGR = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'backend', 'migrations')
r = subprocess.run(['node', 'scripts/export-to-postgres.js', '--data', NODE_DATA, '--migrations', MIGR, '--replace'], cwd=os.environ.get('NODE_SERVER', os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'server')),
                   env={**os.environ, 'DATABASE_URL': f'postgres://buzzhub@localhost:54329/{PGDB}?host=/tmp'}, capture_output=True, text=True)
check('sync data to Postgres', r.returncode == 0, r.stderr[-300:])
login(N, '8642', JN); login(G, '8642', JG)
# online payment belongs to the payments module (not in this port): switch pay handles off on both so
# h.onlinePayEnabled answers false on Node too, and restore at the end
_, sn = call(N, 'GET', '/api/staff/settings', jar=JN); handles0 = sn.get('pay_handles_enabled', '0')
for base, jar in [(N, JN), (G, JG)]:
    c, d = call(base, 'PUT', '/api/staff/settings', {'pay_handles_enabled': '0'}, jar=jar)
    check(f'{base}: pay handles off', c == 200, (c, d))
c, invs = call(N, 'GET', '/api/staff/invoices', jar=JN)
tok = next((i['token'] for i in invs['invoices'] if i['status'] != 'draft'), 'x' * 20)
for p in ['/api/staff/memberships', '/api/staff/invoices', '/api/staff/wallet/status', '/api/staff/customer-search?q=Club', '/api/staff/customer-search?q=5550107',
          '/api/staff/customer-search?q=a', '/api/staff/customer-search?q=BH-C-nonexistenttoken00', f'/api/i/{tok}', '/api/i/short', '/api/i/' + 'z' * 20,
          '/api/w/short', '/api/w/' + 'z' * 20, '/api/w/' + 'z' * 20 + '/pass.pkpass', '/api/staff/giftcards/1/wallet']:
    same_get(p, JN, JG)
for p in ['/api/staff/memberships', f'/api/i/{tok}', '/api/staff/customer-search?q=Club']:
    a, b = call(N, 'GET', p, jar=JN), call(G, 'GET', p, jar=JG)
    if isinstance(a[1], list): a, b = (a[0], sorted(a[1], key=lambda x: x['id'])), (b[0], sorted(b[1], key=lambda x: x['id']))  # ties on visits
    check(f'{p}: values identical', a == b, (a, b))
a, b = call(N, 'GET', '/api/staff/invoices', jar=JN), call(G, 'GET', '/api/staff/invoices', jar=JG)
strip = lambda v: [{k: x for k, x in i.items() if k != 'link'} for i in v['invoices']]
check('invoices values identical (link host aside)', strip(a[1]) == strip(b[1]), (a, b))
for p in ['/api/c/plans', '/api/c/wallet']:
    same_get(p, CJ, CJ)
a, b = call(N, 'GET', '/api/c/plans'), call(G, 'GET', '/api/c/plans')
check('plans need sign-in', a == b, (a, b))
res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    r.append(call(base, 'POST', '/api/staff/membership-plans', {'name': '', 'priceCents': 50, 'period': 'week'}, jar=jar))
    c, d = call(base, 'POST', '/api/staff/membership-plans', {'name': 'CT Gold', 'priceCents': 12000, 'period': 'year', 'discountPct': 15, 'perkName': 'Free dessert', 'perkQty': 1}, jar=jar)
    check(f'{lab}: create plan', c == 200 and d.get('id'), (c, d)); pid = d['id']
    r.append(call(base, 'PUT', f'/api/staff/membership-plans/{pid}', {'name': 'CT Gold+', 'priceCents': 12000, 'period': 'year', 'discountPct': 15, 'perkName': 'Free dessert', 'perkQty': 1, 'active': True}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/memberships', {'customerId': cid, 'planId': 99999, 'method': 'cash'}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/memberships', {'customerId': 99999, 'planId': pid, 'method': 'cash'}, jar=jar))
    c, m = call(base, 'POST', '/api/staff/memberships', {'customerId': cid, 'planId': pid, 'method': 'cash'}, jar=jar)
    check(f'{lab}: sell membership', c == 200 and m and m.get('good') is True, (c, m)); mid = m['id']
    r.append((c, {k: m.get(k) for k in ['plan_name', 'status', 'perksLeft', 'good', 'discount_pct', 'current_until', 'perks_used']}))
    globals()[f'mem_{lab}'] = m
    r.append(call(base, 'POST', f'/api/staff/memberships/{mid}/perk', {}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/memberships/{mid}/perk', {}, jar=jar))
    c, d = call(base, 'GET', '/api/staff/customer-search?q=Club%20Tester', jar=jar); r.append((c, sorted(d, key=lambda x: x['id'])))
    # member pricing at the register
    c, menu = call(base, 'GET', '/api/staff/menu', jar=jar); item = next(x for x in menu if x['active'] and not x.get('mods'))
    c, o = call(base, 'POST', '/api/staff/orders', {'items': [{'itemId': item['id'], 'qty': 2}], 'customerId': cid, 'customerName': 'Club'}, jar=jar)
    if c == 200:
        c2, orders = call(base, 'GET', '/api/staff/orders', jar=jar)
        od = next((x for x in orders if x['id'] == o['id']), {})
        r.append(('member discount', od.get('discount_cents'), od.get('subtotal_cents')))
        call(base, 'POST', f'/api/staff/orders/{o["id"]}/void', {'reason': 'contract test'}, jar=jar)
    c, d = call(base, 'GET', '/api/c/plans', jar=CJ)
    r.append((c, d['payOnline'], d['membership'] and d['membership']['plan_name'], len(d['plans'])))
    r.append(call(base, 'POST', '/api/c/memberships', {'planId': pid}, jar=CJ))
    r.append(call(base, 'POST', '/api/c/memberships', {'planId': 99999}, jar=CJ))
    r.append(call(base, 'POST', '/api/c/memberships/cancel', {}, jar=CJ))
    r.append(call(base, 'POST', f'/api/staff/memberships/{mid}/cancel', {}, jar=jar))
    r.append(call(base, 'POST', '/api/c/memberships/cancel', {}, jar=CJ))
    # wallet card
    c, w = call(base, 'GET', '/api/c/wallet', jar=CJ)
    r.append((c, sorted(w), w['google'], w['apple'], len(w['token'])))
    c, card = call(base, 'GET', f'/api/w/{w["token"]}')
    r.append((c, card.get('kind'), card.get('name'), card.get('fields'), card.get('google'), card.get('apple'), card['qr'] == f'BH-C-{w["token"]}', card['svg'].startswith('<svg') if c == 200 else None))
    globals()[f'card_{lab}'] = card
    r.append(call(base, 'GET', f'/api/w/{w["token"]}/pass.pkpass'))
    c, d = call(base, 'GET', f'/api/staff/customer-search?q=BH-C-{w["token"]}', jar=jar); r.append((c, [x['name'] for x in d]))
    c, g = call(base, 'GET', '/api/staff/giftcards/1/wallet', jar=jar)
    gt = g['url'].split('/w/')[1].split('?')[0]
    c, card = call(base, 'GET', f'/api/w/{gt}')
    r.append((c, card.get('kind'), card.get('name'), card.get('fields'), card.get('title')))
    # invoices
    r.append(call(base, 'POST', '/api/staff/invoices', {'title': 'x', 'customerName': 'y', 'email': 'bad', 'lines': [], 'taxRate': 40, 'depositPct': 10}, jar=jar))
    body = {'title': 'CT catering', 'customerName': 'Pat', 'email': 'pat@example.com', 'eventDate': '2026-12-24', 'eventNotes': '40 people', 'dueDate': '',
            'lines': [{'name': 'Platter', 'qty': 2.5, 'cents': 4999}, {'name': 'Drinks', 'qty': 40, 'cents': 250}], 'taxRate': 8.25, 'depositPct': 25, 'feeCents': 1500}
    c, inv = call(base, 'POST', '/api/staff/invoices', body, jar=jar)
    check(f'{lab}: create invoice', c == 200 and inv.get('token'), (c, inv)); iid, itok = inv['id'], inv['token']
    globals()[f'inv_{lab}'] = inv
    r.append((c, {k: v for k, v in inv.items() if k not in ('token', 'link', 'id', 'created_at', 'created_by')}))
    r.append(call(base, 'GET', f'/api/i/{itok}'))
    r.append(call(base, 'PUT', f'/api/staff/invoices/{iid}', {**body, 'feeCents': 0}, jar=jar))
    c, d = call(base, 'POST', f'/api/staff/invoices/{iid}/send', {}, jar=jar); r.append((c, d['ok'], d['emailed'], d['link'].split('/i/')[1] == itok))
    c, d = call(base, 'GET', f'/api/i/{itok}'); r.append((c, {k: v for k, v in d.items() if k != 'acceptedAt'}))
    r.append(call(base, 'POST', f'/api/i/{itok}/accept', {'name': 'P'}))
    r.append(call(base, 'POST', f'/api/i/{itok}/accept', {'name': 'Pat Q'}))
    r.append(call(base, 'POST', f'/api/i/{itok}/pay', {'part': 'deposit'}))
    r.append(call(base, 'POST', f'/api/staff/invoices/{iid}/payment', {'cents': 5000, 'method': 'check', 'note': 'deposit'}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/invoices/{iid}/payment', {'cents': 0, 'method': 'gold'}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/invoices/{iid}/payment', {'cents': 100000, 'method': 'cash'}, jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/invoices/{iid}', body, jar=jar))
    r.append(call(base, 'POST', f'/api/i/{itok}/pay', {'part': 'balance'}))
    c, d = call(base, 'GET', f'/api/i/{itok}'); r.append((c, {k: v for k, v in d.items() if k != 'acceptedAt'}))
    r.append(call(base, 'POST', f'/api/staff/invoices/{iid}/cancel', {}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/invoices/99999/send', {}, jar=jar))
    c, d = call(base, 'GET', '/api/staff/audit', jar=jar)
    rows = d if isinstance(d, list) else d.get('entries', d.get('rows', []))
    r.append([(x.get('action'), x.get('detail')) for x in rows[:12]] if isinstance(rows, list) else rows)
for i, (x, y) in enumerate(zip(res['node'], res['go'])):
    check(f'write step {i} identical', x == y, (x, y))
check('membership same shape', not diff(shape(mem_node), shape(mem_go)), diff(shape(mem_node), shape(mem_go)))
check('wallet card same shape', not diff(shape(card_node), shape(card_go)), diff(shape(card_node), shape(card_go)))
check('invoice view same shape', not diff(shape(inv_node), shape(inv_go)), diff(shape(inv_node), shape(inv_go)))
SN, SG = '/tmp/j6_sn', '/tmp/j6_sg'
login(N, '5791', SN); login(G, '5791', SG)
for p in ['/api/staff/memberships', '/api/staff/invoices', '/api/staff/wallet/status', '/api/staff/customer-search?q=Club']:
    same_get(p, SN, SG, 'staff: ' + p)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'PUT', '/api/staff/settings', {'pay_handles_enabled': handles0}, jar=jar)
done()
