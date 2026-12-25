from contractlib import *
JN, JG, CN, CG = '/tmp/j8_n', '/tmp/j8_g', '/tmp/j8_cn', '/tmp/j8_cg'
login(N, '8642', JN); login(G, '8642', JG)
a, b = same_get('/api/staff/terminal/readers', JN, JG)
check('readers same answer', a == b, (a, b))
for p in ['/api/r/not-a-token', '/api/r/aaaaaaaaaaaaaaaaaaaaaa']:
    check(f'{p} same answer', call(N, 'GET', p) == call(G, 'GET', p), (call(N, 'GET', p), call(G, 'GET', p)))
r = {}
uniq = uuid.uuid4().hex[:8]
for base, jar, cjar, lab in [(N, JN, CN, 'node'), (G, JG, CG, 'go')]:
    o = r[lab] = {}
    o['addReader'] = call(base, 'POST', '/api/staff/terminal/readers', {'code': 'simulated-wpe', 'label': 'Front'}, jar=jar)
    o['delReader'] = call(base, 'DELETE', '/api/staff/terminal/readers/tmr_abc', jar=jar)
    o['chargeBad'] = call(base, 'POST', '/api/staff/terminal/charge', {'readerId': 'bad', 'split': 'even', 'tipCents': -5}, jar=jar)
    o['chargeItems'] = call(base, 'POST', '/api/staff/terminal/charge', {'readerId': 'tmr_abc', 'split': 'items'}, jar=jar)
    o['charge'] = call(base, 'POST', '/api/staff/terminal/charge', {'readerId': 'tmr_abc', 'orderId': 1}, jar=jar)
    o['chargeGet'] = call(base, 'GET', '/api/staff/terminal/charge/999999', jar=jar)
    o['chargeGetBad'] = call(base, 'GET', '/api/staff/terminal/charge/abc', jar=jar)
    o['cancel'] = call(base, 'POST', '/api/staff/terminal/charge/999999/cancel', {}, jar=jar)
    o['simulate'] = call(base, 'POST', '/api/staff/terminal/charge/999999/simulate', {}, jar=jar)
    c, menu = call(base, 'GET', '/api/staff/menu', jar=jar)
    for item in [m for m in menu if m['active'] and (m.get('stock') is None or m['stock'] > 5)]:
        c, d = call(base, 'POST', '/api/staff/orders', {'items': [{'itemId': item['id'], 'qty': 2, 'note': 'extra'}], 'customerName': 'CT Receipt'}, jar=jar)
        if c == 200: break
    oid = d['id']
    call(base, 'POST', f'/api/staff/orders/{oid}/pay', {'method': 'cash', 'tenderedCents': 100000}, jar=jar)
    c, rc = call(base, 'GET', f'/api/staff/orders/{oid}/receipt', jar=jar); o['receipt'] = (c, rc)
    o['receiptVals'] = {k: rc.get(k) for k in ['name', 'paid', 'method', 'status', 'subtotalCents', 'taxCents', 'totalCents', 'items', 'email', 'emailEnabled', 'proof', 'fulfillment']}
    c2, rc2 = call(base, 'GET', f'/api/staff/orders/{oid}/receipt', jar=jar)
    o['sameToken'] = rc2.get('token') == rc.get('token') and len(rc['token']) == 20 and rc['link'].endswith('/r/' + rc['token'])
    c, pub = call(base, 'GET', f'/api/r/{rc["token"]}'); o['public'] = (c, pub)
    o['publicVals'] = {k: pub.get(k) for k in ['name', 'paid', 'items', 'payments', 'business']}
    o['receipt404'] = call(base, 'GET', '/api/staff/orders/999999/receipt', jar=jar)
    o['emailBad'] = call(base, 'POST', f'/api/staff/orders/{oid}/receipt/email', {'email': 'nope'}, jar=jar)
    o['emailOff'] = call(base, 'POST', f'/api/staff/orders/{oid}/receipt/email', {'email': 'ct@example.com'}, jar=jar)
    o['email404'] = call(base, 'POST', '/api/staff/orders/999999/receipt/email', {'email': 'ct@example.com'}, jar=jar)
    # deposits (customer side)
    o['depNoCustomer'] = call(base, 'POST', '/api/c/bookings/1/deposit', {})
    o['confirmNoCustomer'] = call(base, 'POST', '/api/c/deposit/confirm', {})
    subprocess.run(['rm', '-f', jarpath(cjar)])
    c, d = call(base, 'POST', '/api/c/register', {'name': 'CT Cust', 'email': f'ct-{lab}-{uniq}@example.com', 'password': 'correct horse battery 9'}, jar=cjar)
    check(f'{lab}: customer signs up', c == 200, (c, d))
    o['dep'] = call(base, 'POST', '/api/c/bookings/1/deposit', {}, jar=cjar)
    o['depBadId'] = call(base, 'POST', '/api/c/bookings/x/deposit', {}, jar=cjar)
    o['confirm'] = call(base, 'POST', '/api/c/deposit/confirm', {'sessionId': 'aaaaaaaaaaaaaaaaaaaaaaa'}, jar=cjar)
    o['confirmBad'] = call(base, 'POST', '/api/c/deposit/confirm', {'sessionId': 'x'}, jar=cjar)
n, g = r['node'], r['go']
for k in n:
    if k in ('receipt', 'public'):
        d = diff(shape(n[k]), shape(g[k])); check(f'same shape: {k}', not d, d)
    else:
        check(f'same answer: {k}', n[k] == g[k], (n[k], g[k]))
done()
