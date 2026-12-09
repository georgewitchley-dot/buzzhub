from contractlib import *
import sqlite3
DATA = os.environ.get('DATA') or os.environ.get('NODE_DATA') or os.environ.get('NODE_DB', '/tmp/bhm/buzzhub.db').rsplit('/', 1)[0]; PGDB = os.environ.get('PGDB', 'merged')
JN, JG, SN, SG = '/tmp/j8_n', '/tmp/j8_g', '/tmp/j8_sn', '/tmp/j8_sg'
login(N, '8642', JN); login(G, '8642', JG); login(N, '5791', SN); login(G, '5791', SG)
same_get('/api/staff/deliveries', JN, JG)
same_get('/api/staff/deliveries', SN, SG, 'deliveries (staff)')

def sql(lab, q):
    if lab == 'node':
        db = sqlite3.connect(f'{DATA}/buzzhub.db', timeout=10); db.execute(q); db.commit(); db.close()
    else:
        subprocess.run(['psql', '-h', '/tmp', '-p', '54329', '-U', 'buzzhub', '-d', PGDB, '-qc', q], check=True)

# needsSignature comes from flow.js (another module): switch it off on both sides for this test
sig = (sqlite3.connect(f'{DATA}/buzzhub.db').execute("SELECT value FROM settings WHERE key = 'delivery_signature_cents'").fetchone() or ['0'])[0]
for lab in ('node', 'go'): sql(lab, "UPDATE settings SET value = '0' WHERE key = 'delivery_signature_cents'")
r = {}
for base, jar, sjar, lab in [(N, JN, SN, 'node'), (G, JG, SG, 'go')]:
    o = r[lab] = {}
    c, users = call(base, 'GET', '/api/staff/users', jar=jar)
    ana = next(u for u in users if u['name'].startswith('Ana'))['id']
    o['driverOn'] = call(base, 'PUT', f'/api/staff/users/{ana}/driver', {'driver': True}, jar=jar)
    o['driverBad'] = call(base, 'PUT', f'/api/staff/users/{ana}/driver', {'driver': 'yes'}, jar=jar)
    o['driverStaff'] = call(base, 'PUT', f'/api/staff/users/{ana}/driver', {'driver': True}, jar=sjar)[0]
    c, menu = call(base, 'GET', '/api/staff/menu', jar=jar)
    for item in [m for m in menu if m['active'] and (m.get('stock') is None or m['stock'] > 5)]:
        c, d = call(base, 'POST', '/api/staff/orders', {'items': [{'itemId': item['id'], 'qty': 2}], 'customerName': 'CT Delivery'}, jar=jar)
        if c == 200: break
    oid = d['id']; o['itemId'] = item['id']
    c, gd = call(base, 'POST', '/api/staff/guests', {'name': 'CT Delivery', 'partySize': 1}, jar=jar)
    gid, tok = gd['guest']['id'], gd['guest']['token']
    sql(lab, f"UPDATE orders SET fulfillment = 'delivery', guest_id = {gid}, delivery_address = NULL WHERE id = {oid}")
    sql(lab, f"UPDATE guests SET kind = 'order', order_id = {oid} WHERE id = {gid}")
    o['view0'] = call(base, 'GET', f'/api/g/{tok}')[1].get('delivery')
    o['assignBad'] = call(base, 'POST', f'/api/staff/orders/{oid}/assign', {'driverId': 999999}, jar=jar)
    o['assignStaff'] = call(base, 'POST', f'/api/staff/orders/{oid}/assign', {'driverId': ana}, jar=sjar)[0]
    o['assign'] = call(base, 'POST', f'/api/staff/orders/{oid}/assign', {'driverId': ana}, jar=jar)
    o['view1'] = call(base, 'GET', f'/api/g/{tok}')[1].get('delivery')
    c, dl = call(base, 'GET', '/api/staff/deliveries', jar=sjar)
    o['mine'] = (c, len(dl['mine']), dl['isDriver'], dl['canDispatch']); o['mineShape'] = dl
    o['loc0'] = call(base, 'POST', '/api/staff/driver/location', {'lat': 40.7, 'lng': -74.0}, jar=sjar)
    o['locBad'] = call(base, 'POST', '/api/staff/driver/location', {'lat': 100, 'lng': -74.0}, jar=sjar)
    o['out'] = call(base, 'POST', f'/api/staff/orders/{oid}/out', {}, jar=sjar)
    v = call(base, 'GET', f'/api/g/{tok}')[1].get('delivery'); o['view2'] = v
    o['loc1'] = call(base, 'POST', '/api/staff/driver/location', {'lat': 40.71, 'lng': -74.01}, jar=sjar)
    o['deliveredNoMethod'] = call(base, 'POST', f'/api/staff/orders/{oid}/delivered', {}, jar=sjar)
    o['deliveredBad'] = call(base, 'POST', f'/api/staff/orders/{oid}/delivered', {'method': 'iou', 'tipCents': -1}, jar=sjar)
    o['delivered'] = call(base, 'POST', f'/api/staff/orders/{oid}/delivered', {'method': 'cash', 'tipCents': 200}, jar=sjar)
    o['deliveredAgain'] = call(base, 'POST', f'/api/staff/orders/{oid}/delivered', {'method': 'cash'}, jar=sjar)
    o['outAgain'] = call(base, 'POST', f'/api/staff/orders/{oid}/out', {}, jar=sjar)
    o['assignClosed'] = call(base, 'POST', f'/api/staff/orders/{oid}/assign', {'driverId': None}, jar=jar)
    c, gv = call(base, 'GET', f'/api/g/{tok}'); o['view3'] = (gv.get('status'), gv.get('delivery'))
    c, od = call(base, 'GET', '/api/staff/orders?scope=paid', jar=jar)
    mine = next((x for x in od if x['id'] == oid), {}) if c == 200 else {}
    o['paidRow'] = (mine.get('status'), mine.get('payment_method'), mine.get('tip_cents'))
    o['out404'] = call(base, 'POST', '/api/staff/orders/999999/out', {}, jar=sjar)
    o['driverOff'] = call(base, 'PUT', f'/api/staff/users/{ana}/driver', {'driver': False}, jar=jar)
    # kiosk
    o['kStartStaff'] = call(base, 'POST', '/api/staff/kiosk/start', {}, jar=sjar)[0]
    o['kStartBad'] = call(base, 'POST', '/api/staff/kiosk/start', {'name': 'x' * 40}, jar=jar)
    c, k = call(base, 'POST', '/api/staff/kiosk/start', {'name': 'CT Kiosk'}, jar=jar)
    check(f'{lab}: kiosk start', c == 200 and k.get('token'), (c, k)); K = {'X-Kiosk': k['token']}
    o['kNoToken'] = call(base, 'GET', '/api/k/menu')
    c, km = call(base, 'GET', '/api/k/menu', headers=K); o['kMenu'] = (c, km); o['kMenuName'] = km.get('name')
    o['kOrderBad'] = call(base, 'POST', '/api/k/order', {'items': [], 'name': '', 'pay': 'cash'}, headers=K)
    o['kOrderCard'] = call(base, 'POST', '/api/k/order', {'items': [{'itemId': item['id'], 'qty': 1}], 'name': 'Kio', 'pay': 'card'}, headers=K)
    c, ko = call(base, 'POST', '/api/k/order', {'items': [{'itemId': item['id'], 'qty': 1}], 'name': 'Kio', 'where': 'here', 'pay': 'counter'}, headers=K)
    o['kOrder'] = (c, sorted(ko), ko.get('totalCents'), ko.get('charge'), str(ko.get('svg', ''))[:4], '/b/' in str(ko.get('buzzer')))
    o['kCharge'] = call(base, 'GET', '/api/k/charge/999999', headers=K)
    o['kExitBadPin'] = call(base, 'POST', '/api/k/exit', {'pin': '12'}, headers=K)
    o['kExitStaff'] = call(base, 'POST', '/api/k/exit', {'pin': '5791'}, headers=K)
    o['kExit'] = call(base, 'POST', '/api/k/exit', {'pin': '8642'}, headers=K)
    login(base, '8642', jar)  # clears the wrong-PIN count
    o['kSignout'] = call(base, 'POST', '/api/staff/kiosk/signout-all', {}, jar=jar)
    o['kAfter'] = call(base, 'GET', '/api/k/menu', headers=K)
    c, au = call(base, 'GET', '/api/staff/audit', jar=jar)
    o['audit'] = [(x['action'], x['detail'].split('#')[0] if x['action'] in ('delivery.assign', 'delivery.out', 'delivery.done', 'kiosk.order') else x['detail']) for x in au if x['action'].startswith(('delivery.', 'driver.', 'kiosk.'))][:9]
for lab in ('node', 'go'): sql(lab, f"UPDATE settings SET value = '{sig}' WHERE key = 'delivery_signature_cents'")
n, g = r['node'], r['go']
for k in n:
    if k in ('mineShape', 'kMenu'):
        d = diff(shape(n[k]), shape(g[k])); check(f'same shape: {k}', not d, d)
    else:
        check(f'same answer: {k}', n[k] == g[k], (n[k], g[k]))
done()
