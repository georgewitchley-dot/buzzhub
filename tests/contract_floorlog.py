"""floorlog.js vs floorlog.go (round 33): the two-stage food cooling log, the online review tracker, high chairs and
accessibility needs on bookings and the waitlist, and the 86 history with lost sales."""
import re, datetime
from contractlib import *
from tablekit import *

JN, JG, SN, SG = '/tmp/j33f_n', '/tmp/j33f_g', '/tmp/j33f_sn', '/tmp/j33f_sg'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Dee Cook', 'role': 'staff', 'pin': '5781'}, jar=jar)
login(N, '5781', SN); login(G, '5781', SG)

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'ids', 'itemId', 'time', 'elapsedMin', 'minutesLeft', 'minutes', 'usualHour')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
def S(r): return (r[0], strip(r[1]))
utc = lambda mins: (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(minutes=mins)).strftime('%Y-%m-%d %H:%M:%S')

GETS = ['/api/staff/cooling', '/api/staff/cooling?days=500', '/api/staff/reviews', '/api/staff/reviews?source=nope', '/api/staff/needs', '/api/staff/needs?date=2026-13-40',
        '/api/staff/eighty-six', '/api/staff/eighty-six?days=-3']
for p in GETS: same_get(p, JN, JG)
for p in ['/api/staff/cooling', '/api/staff/needs']: same_get(p, SN, SG, f'staff {p}')

res = {}
for base, jar, sj, lab in [(N, JN, SN, 'node'), (G, JG, SG, 'go')]:
    r = res[lab] = []
    today = call(base, 'GET', '/api/staff/mod?days=1', jar=jar)[1]['days'][0]['day']
    D = lambda n: (datetime.date.fromisoformat(today) + datetime.timedelta(days=n)).isoformat()
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)

    # ---- cooling log
    r.append(C('POST', '/cooling', {'item': '', 'temp': 160}))
    r.append(C('POST', '/cooling', {'item': 'Chili', 'temp': 120}))
    r.append(C('POST', '/cooling', {'item': 'Chili', 'temp': '160'}))
    r.append(C('POST', '/cooling', {'item': 'Chili', 'temp': 300}))
    c1 = C('POST', '/cooling', {'item': 'Chili', 'amount': '4 gal', 'temp': 160}, j=sj)[1]['id']
    c2 = C('POST', '/cooling', {'item': 'Rice', 'temp': 140})[1]['id']
    c3 = C('POST', '/cooling', {'item': 'Stock', 'amount': '10 qt', 'temp': 180})[1]['id']
    c4 = C('POST', '/cooling', {'item': 'Gravy', 'temp': 150})[1]['id']
    own(lab, f"UPDATE cooling_batches SET start_at = '{utc(-50)}' WHERE id = {c1}")
    own(lab, f"UPDATE cooling_batches SET start_at = '{utc(-130)}' WHERE id = {c2}")
    own(lab, f"UPDATE cooling_batches SET start_at = '{utc(-100)}' WHERE id = {c3}")
    r.append(S(C('POST', f'/cooling/{c1}/temp', {'temp': 95}, j=sj)))
    r.append(S(C('POST', f'/cooling/{c1}/temp', {'temp': 68})))
    r.append(S(C('POST', f'/cooling/{c1}/temp', {'temp': 40})))
    r.append(C('POST', f'/cooling/{c1}/temp', {'temp': 38}))
    r.append(C('POST', f'/cooling/{c2}/temp', {'temp': 60}))
    r.append(C('POST', f'/cooling/{c3}/temp', {'temp': 'x'}))
    r.append(C('POST', '/cooling/99999/temp', {'temp': 50}))
    r.append(S(C('POST', f'/cooling/{c3}/temp', {'temp': 72})))
    own(lab, f"UPDATE cooling_batches SET start_at = '{utc(-300)}', stage1_at = '{utc(-250)}' WHERE id = {c4}")
    r.append(S(C('GET', '/cooling')))
    own(lab, f"UPDATE cooling_batches SET start_at = '{utc(-400)}', stage1_at = '{utc(-300)}' WHERE id = {c4}")
    r.append(S(C('GET', '/cooling', j=sj)))
    r.append(C('POST', f'/cooling/{c4}/temp', {'temp': 45}))
    r.append(C('POST', f'/cooling/{c1}/action', {'action': 'reheated'}))
    r.append(C('POST', f'/cooling/{c2}/action', {'action': 'eaten'}))
    r.append(C('POST', f'/cooling/{c2}/action', {'action': 'discarded', 'note': ' Missed stage one '}))
    r.append(C('POST', f'/cooling/{c2}/action', {'action': 'reheated'}))
    r.append(C('POST', f'/cooling/{c4}/action', {'action': 'reheated', 'note': 'To 165 and re-cooled'}, j=sj))
    r.append(S(C('GET', '/cooling?days=1')))
    r.append(q(lab, "SELECT COUNT(*) FROM audit WHERE action LIKE 'cooling.%'"))

    # ---- reviews
    r.append(C('GET', '/reviews', j=sj)[0])
    r.append(C('POST', '/reviews', {'source': 'google', 'rating': 0, 'day': today}))
    r.append(C('POST', '/reviews', {'source': 'google', 'rating': 6, 'day': today}))
    r.append(C('POST', '/reviews', {'source': 'myspace', 'rating': 4, 'day': today}))
    r.append(C('POST', '/reviews', {'source': 'yelp', 'rating': 4, 'day': D(1)}))
    r.append(C('POST', '/reviews', {'source': 'yelp', 'rating': 4, 'day': '2026-02-30'}))
    r.append(C('POST', '/reviews', {'source': 'yelp', 'rating': 4.5, 'day': today}))
    ids = []
    for src, rt, au, body, d in [('google', 5, 'Jo', 'Loved the brisket', 0), ('google', 4, 'Pat', '', -3), ('yelp', 2, ' Kim ', 'Slow service', -10), ('tripadvisor', 3, '', 'OK', -40),
                                 ('google', 1, 'Lee', 'Cold food', -100), ('facebook', 5, 'Ray', 'Great staff', -200)]:
        x = C('POST', '/reviews', {'source': src, 'rating': rt, 'author': au, 'body': body, 'day': D(d)})
        r.append(x[0]); ids.append(x[1].get('id'))
    r.append(C('POST', f'/reviews/{ids[2]}/reply', {'note': ' Sorry, we added a runner '}))
    r.append(C('POST', f'/reviews/{ids[0]}/reply', {}))
    r.append(C('POST', f'/reviews/{ids[0]}/reply', {'replied': False, 'note': 'ignored'}))
    r.append(C('POST', '/reviews/99999/reply', {}))
    r.append(C('PUT', f'/reviews/{ids[1]}', {'source': 'google', 'rating': 3, 'author': 'Pat', 'body': 'Changed to 3', 'day': D(-3)}))
    r.append(C('PUT', f'/reviews/{ids[1]}', {'source': 'google', 'rating': 3, 'day': D(2)}))
    r.append(S(C('GET', '/reviews')))
    r.append(S(C('GET', '/reviews?days=365&source=google')))
    r.append(S(C('GET', '/reviews?days=30')))
    r.append(C('DELETE', f'/reviews/{ids[5]}')); r.append(C('DELETE', f'/reviews/{ids[5]}'))
    r.append(S(C('GET', '/reviews?days=730')))

    # ---- high chairs and accessibility
    cust = q(lab, 'SELECT MIN(id) FROM customers')
    if not cust:
        own(lab, "INSERT INTO customers (name, email, pw_hash) VALUES ('Fam Guest', 'fam33@example.com', 'x')"); cust = q(lab, 'SELECT MIN(id) FROM customers')
    for i, (t, n) in enumerate([('18:00', 4), ('18:30', 5), ('19:00', 3), ('21:00', 2), ('18:15', 6)]):
        own(lab, f"INSERT INTO bookings (id, customer_id, start_local, party_size, status) VALUES ({933001 + i}, {cust}, '{D(1)} {t}', {n}, '{'cancelled' if i == 4 else 'booked'}')")
    r.append(C('PUT', '/needs/booking/933001', {'highChairs': 2, 'boosters': 1}, j=sj))
    r.append(C('PUT', '/needs/booking/933002', {'highChairs': 1, 'wheelchair': True, 'note': ' Step-free table '}))
    r.append(C('PUT', '/needs/booking/933003', {'highChairs': 1}))
    r.append(C('PUT', '/needs/booking/933004', {'boosters': 2}))
    r.append(C('PUT', '/needs/booking/933005', {'highChairs': 3}))
    r.append(C('PUT', '/needs/booking/99999', {'highChairs': 1}))
    r.append(C('PUT', '/needs/booking/933001', {'highChairs': 11}))
    r.append(C('PUT', '/needs/booking/933001', {'highChairs': -1}))
    r.append(S(C('GET', f'/needs?date={D(1)}')))
    C('PUT', '/settings', {'high_chairs': 3, 'boosters': 4})
    r.append(S(C('GET', f'/needs?date={D(1)}', j=sj)))
    r.append(C('PUT', '/needs/booking/933003', {}))
    r.append(q(lab, "SELECT COUNT(*) FROM guest_needs WHERE kind = 'booking'"))
    r.append(S(C('GET', f'/needs?date={D(1)}')))
    g1 = C('POST', '/guests', {'name': 'Walk Fam', 'partySize': 4})[1]
    gid = g1.get('id') or g1.get('guest', {}).get('id')
    r.append(C('PUT', f'/needs/guest/{gid}', {'highChairs': 1, 'note': 'Allergy-free crayons'}))
    r.append(C('PUT', '/needs/guest/99999', {'highChairs': 1}))
    nd = C('GET', '/needs')[1]
    r.append([strip(x) for x in nd['list'] if x['kind'] == 'guest' and x['name'] == 'Walk Fam'])
    r.append((nd['date'] == today, nd['withNeeds'], nd['have']))
    C('PUT', '/settings', {'high_chairs': 0, 'boosters': 0})
    r.append(C('PUT', '/settings', {'high_chairs': 51})[0])

    # ---- 86 history
    C('POST', '/menu', {'name': 'Short Rib', 'category': 'Mains', 'price_cents': 2800})
    C('POST', '/menu', {'name': 'Key Lime Pie', 'category': 'Dessert', 'price_cents': 900})
    rib = q(lab, "SELECT id FROM menu_items WHERE name = 'Short Rib'"); pie = q(lab, "SELECT id FROM menu_items WHERE name = 'Key Lime Pie'")
    r.append(C('GET', '/eighty-six', j=sj)[0])
    r.append(S(C('GET', '/eighty-six')))
    own(lab, f'UPDATE menu_items SET stock = 0 WHERE id IN ({rib}, {pie})')
    r.append(S(C('GET', '/eighty-six')))
    own(lab, f"UPDATE eightysix_log SET out_at = '{utc(-180)}' WHERE item_id = {rib}")
    own(lab, f"UPDATE eightysix_log SET out_at = '{utc(-150)}' WHERE item_id = {pie}")
    for k, wk in enumerate([7, 14, 21, 28]):
        oid = 934001 + k
        own(lab, f"INSERT INTO orders (id, number, status, created_at) VALUES ({oid}, {9000 + k}, 'paid', '{utc(-wk * 1440 - 120)}')")
        own(lab, f"INSERT INTO order_items (order_id, item_id, name, qty, price_cents) VALUES ({oid}, {rib}, 'Short Rib', {k + 1}, 2800), ({oid}, {pie}, 'Key Lime Pie', 2, 900)")
    own(lab, f"INSERT INTO orders (id, number, status, created_at) VALUES (934009, 9009, 'void', '{utc(-7 * 1440 - 100)}')")
    own(lab, f"INSERT INTO order_items (order_id, item_id, name, qty, price_cents) VALUES (934009, {rib}, 'Short Rib', 50, 2800)")
    own(lab, f'UPDATE menu_items SET stock = NULL WHERE id = {rib}')
    r.append(S(C('GET', '/eighty-six')))
    own(lab, f'UPDATE menu_items SET stock = 3 WHERE id = {pie}')
    r.append(S(C('GET', '/eighty-six?days=7')))
    own(lab, f'UPDATE menu_items SET stock = -1 WHERE id = {rib}')
    r.append(S(C('GET', '/eighty-six')))
    r.append(q(lab, 'SELECT COUNT(*) FROM eightysix_log'))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
