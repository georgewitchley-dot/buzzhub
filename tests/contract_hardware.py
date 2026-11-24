from contractlib import *
JN, JG, SN, SG = '/tmp/j8_n', '/tmp/j8_g', '/tmp/j8_sn', '/tmp/j8_sg'
login(N, '8642', JN); login(G, '8642', JG); login(N, '5791', SN); login(G, '5791', SG)
for p in ['/api/print/status', '/api/print/status?kinds=ticket,receipt&area=Kitchen', '/api/print/status?kinds=report', '/api/staff/drawer/no-sales',
          '/api/staff/scan', '/api/staff/scan?code=nothing-here', '/api/staff/scan?code=1234%205678%209012%203456', '/api/staff/scan?code=BH-C-aaaaaaaaaaaaaaaaaaaa']:
    a, b = same_get(p, JN, JG)
    if a[0] == 200 and p.startswith('/api/staff/scan'): check(f'{p}: same answer', a == b, (a, b))
check('print status signed out', call(N, 'GET', '/api/print/status') == call(G, 'GET', '/api/print/status'))
check('no-sales is manager only', call(N, 'GET', '/api/staff/drawer/no-sales', jar=SN)[0] == call(G, 'GET', '/api/staff/drawer/no-sales', jar=SG)[0] == 403)
r = {}
for base, jar, sjar, lab in [(N, JN, SN, 'node'), (G, JG, SG, 'go')]:
    o = r[lab] = {}
    o['keysBad'] = call(base, 'PUT', '/api/staff/bumpbar-keys', {'next': 'x', 'select': 'all'}, jar=jar)
    o['keys'] = call(base, 'PUT', '/api/staff/bumpbar-keys', {'next': 'n', 'prev': 'p', 'bump': 'b', 'recall': 'r', 'allday': 'a', 'select': 'off'}, jar=jar)
    c, au = call(base, 'GET', '/api/staff/audit', jar=jar)
    o['keysAudit'] = next((x['detail'] for x in au if x['action'] == 'bumpbar.keys'), None) if c == 200 else c
    o['noSaleStaff'] = call(base, 'POST', '/api/staff/drawer/no-sale', {'reason': 'change'}, jar=sjar)
    o['noSale'] = call(base, 'POST', '/api/staff/drawer/no-sale', {'reason': 'change for a twenty'}, jar=jar)
    o['noSaleBad'] = call(base, 'POST', '/api/staff/drawer/no-sale', {'reason': 'x' * 90}, jar=jar)
    c, ns = call(base, 'GET', '/api/staff/drawer/no-sales', jar=jar); o['noSales'] = (c, ns[:1])
    c, e = call(base, 'POST', '/api/staff/eod/print', {'date': '2026-11-20'}, jar=jar)
    o['eod'] = (c, e.get('queued'), sorted((l.get('text'), l.get('right') or '') for l in e.get('lines', [])[:-1]))  # ties in best sellers come in any order
    c, e = call(base, 'POST', '/api/staff/eod/print', {}, jar=jar)
    o['eodToday'] = (c, e.get('queued'), [l.get('text') for l in e.get('lines', [])][:2])
    o['eodStaff'] = call(base, 'POST', '/api/staff/eod/print', {}, jar=sjar)[0]
    c, orders = call(base, 'GET', '/api/staff/orders?scope=paid', jar=jar)
    oid = orders[0]['id'] if c == 200 and orders else 999999
    o['sticker'] = call(base, 'POST', f'/api/staff/orders/{oid}/print-sticker', {}, jar=jar)
    o['sticker404'] = call(base, 'POST', '/api/staff/orders/999999/print-sticker', {}, jar=jar)
n, g = r['node'], r['go']
for k in n:
    check(f'same answer: {k}', n[k] == g[k], (n[k], g[k]))
done()
