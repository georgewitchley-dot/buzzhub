"""guestdesk.js vs guestdesk.go (round 35): house accounts (charge an order to a business tab, limits, payments, monthly
statement), the do-not-seat list, check-back reminders after food is ready, and the "tell me if a time opens" list."""
import re, datetime, time
from contractlib import *
from tablekit import *

JN, JG, SN, SG = '/tmp/j35g_n', '/tmp/j35g_g', '/tmp/j35g_sn', '/tmp/j35g_sg'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, pin in [('Rae Desk', '5781'), ('Sol Desk', '5782')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': 'staff', 'pin': pin}, jar=jar)
login(N, '5781', SN); login(G, '5781', SG)

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'userId', 'orderId', 'dnsId')
LIVE = ('pushed', 'overdueMinutes', 'due')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS and k not in LIVE}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
utc = lambda mins: (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(minutes=mins)).strftime('%Y-%m-%d %H:%M:%S')

GETS = ['/api/staff/house-accounts', '/api/staff/dns', '/api/staff/dns/today', '/api/staff/dns/check?name=x', '/api/staff/checkbacks', '/api/staff/checkbacks/report',
        '/api/staff/checkbacks/report?from=2026-13-01', '/api/staff/checkbacks/report?from=2020-01-01', '/api/staff/booking-wishes', '/api/staff/house-accounts/99999999']
for p in GETS: same_get(p, JN, JG)

tag = str(int(time.time()))
res = {}
for base, jar, sj, lab in [(N, JN, SN, 'node'), (G, JG, SG, 'go')]:
    r = res[lab] = []
    R = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    C = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(R(m, p, b, j))
    today = R('GET', '/mod?days=1')[1]['days'][0]['day']
    D = lambda n: (datetime.date.fromisoformat(today) + datetime.timedelta(days=n)).isoformat()
    uid = lambda n: q(lab, f"SELECT id FROM users WHERE name = '{n}'")
    rae, sol = uid('Rae Desk'), uid('Sol Desk')
    t = [q(lab, f'SELECT id FROM tables ORDER BY id LIMIT 1 OFFSET {i}') for i in range(3)]

    # ---- house accounts
    r.append(C('GET', '/house-accounts', j=sj))
    r.append(C('POST', '/house-accounts', {'name': 'Acme Corp'}, j=sj)[0])
    r.append(C('POST', '/house-accounts', {'name': ''}))
    r.append(C('POST', '/house-accounts', {'name': 'Acme Corp', 'email': 'nope'}))
    r.append(C('POST', '/house-accounts', {'name': 'Acme Corp', 'limitCents': -1}))
    acme = R('POST', '/house-accounts', {'name': 'Acme Corp', 'contact': 'Dana Ruiz', 'email': 'AP@Acme.example', 'phone': '(555) 010-2000', 'limitCents': 5000, 'note': 'Net 30'})[1]['id']
    r.append(C('GET', f'/house-accounts/{acme}'))
    r.append(C('POST', '/house-accounts', {'name': 'acme corp'}))
    city = R('POST', '/house-accounts', {'name': 'City Hall'})[1]['id']
    for oid, st, sub, tax, tb in [(935401, 'sent', 2000, 160, t[0]), (935402, 'ready', 3000, 240, t[1]), (935403, 'paid', 1000, 80, None), (935404, 'void', 1000, 80, None), (935405, 'ready', 9000, 0, None)]:
        own(lab, f"INSERT INTO orders (id, number, status, table_id, subtotal_cents, tax_cents, total_cents, created_by, created_at{', paid_at' if st == 'paid' else ''}) VALUES ({oid}, {oid - 935000 + 7000}, '{st}', {tb or 'NULL'}, {sub}, {tax}, {sub + tax}, 1, '{utc(-30)}'{f", '{utc(-20)}'" if st == 'paid' else ''})")
    r.append(C('POST', f'/house-accounts/{acme}/charge', {'orderId': 935401, 'tipCents': 300, 'note': 'Team lunch'}, j=sj))
    r.append(q(lab, 'SELECT status FROM orders WHERE id = 935401'))
    r.append(q(lab, 'SELECT payment_method FROM orders WHERE id = 935401'))
    r.append(q(lab, 'SELECT total_cents FROM orders WHERE id = 935401'))
    r.append(C('POST', f'/house-accounts/{acme}/charge', {'orderId': 935401}))
    r.append(C('POST', f'/house-accounts/{acme}/charge', {'orderId': 935403}))
    r.append(C('POST', f'/house-accounts/{acme}/charge', {'orderId': 935404}))
    r.append(C('POST', f'/house-accounts/{acme}/charge', {'orderId': 99999999}))
    r.append(C('POST', f'/house-accounts/{acme}/charge', {'orderId': 935405}))
    r.append(C('POST', f'/house-accounts/{acme}/charge', {'orderId': 935402}))
    r.append(q(lab, 'SELECT status FROM orders WHERE id = 935402'))
    r.append(C('POST', f'/house-accounts/{city}/charge', {'orderId': 935405}))
    r.append(C('POST', '/house-accounts/99999999/charge', {'orderId': 935405})[0])
    r.append(C('PUT', f'/house-accounts/{city}', {'active': False}))
    own(lab, f"INSERT INTO orders (id, number, status, subtotal_cents, tax_cents, total_cents, created_at) VALUES (935406, 7406, 'ready', 500, 0, 500, '{utc(-5)}')")
    r.append(C('POST', f'/house-accounts/{city}/charge', {'orderId': 935406}))
    r.append(C('PUT', f'/house-accounts/{city}', {'name': 'Acme Corp'}))
    r.append(C('PUT', f'/house-accounts/{acme}', {'limitCents': 0, 'note': ''}, j=sj)[0])
    r.append(C('PUT', f'/house-accounts/{acme}', {'limitCents': 0}))
    r.append(C('POST', f'/house-accounts/{acme}/payments', {'amountCents': 0, 'method': 'cash'}))
    r.append(C('POST', f'/house-accounts/{acme}/payments', {'amountCents': 100, 'method': 'bitcoin'}))
    r.append(C('POST', f'/house-accounts/{acme}/payments', {'amountCents': 2000, 'method': 'check', 'reference': '#1042'}))
    r.append(C('POST', f'/house-accounts/{acme}/payments', {'amountCents': 500, 'method': 'cash'}, j=sj)[0])
    pay2 = R('POST', f'/house-accounts/{acme}/payments', {'amountCents': 700, 'method': 'transfer'})[1]['id']
    r.append(C('DELETE', f'/house-accounts/payments/{pay2}'))
    r.append(C('DELETE', f'/house-accounts/payments/{pay2}')[0])
    r.append(C('GET', f'/house-accounts/{acme}'))
    r.append(C('GET', f'/house-accounts/{acme}?month={today[:7]}'))
    r.append(C('GET', f'/house-accounts/{acme}?month=2020-01'))
    r.append(C('GET', f'/house-accounts/{acme}?month=2020-13'))
    r.append(C('GET', f'/house-accounts/{acme}', j=sj)[0])
    r.append(C('GET', '/house-accounts'))
    r.append(C('POST', f'/house-accounts/{city}/send', {}))
    r.append(C('POST', f'/house-accounts/{acme}/send', {'month': 'May'}))
    r.append(C('POST', f'/house-accounts/{acme}/send', {}))

    # ---- do-not-seat
    r.append(C('GET', '/dns', j=sj)[0])
    r.append(C('POST', '/dns', {'name': 'Bad Guest', 'reason': ''}))
    r.append(C('POST', '/dns', {'reason': 'Rude'}))
    r.append(C('POST', '/dns', {'phone': '12-34', 'reason': 'Rude'}))
    r.append(C('POST', '/dns', {'email': 'x', 'reason': 'Rude'}))
    d1 = R('POST', '/dns', {'name': 'Vic Trouble', 'phone': '+1 (555) 222-3344', 'reason': 'Threatened staff'})[1]['id']
    r.append(C('POST', '/dns', {'name': 'Walt Skip', 'email': 'Walt@Example.com', 'reason': 'Dine and dash twice'}))
    r.append(C('POST', '/dns', {'name': 'Nope', 'reason': 'x'}, j=sj)[0])
    for qs in ['?phone=555.222.3344', '?phone=2223344', '?name=vic%20trouble', '?name=VIC%20TROUBLE&phone=999', '?email=walt@example.COM', '?name=Vic', '?phone=3344', '']:
        r.append(C('GET', '/dns/check' + qs, j=sj))
    own(lab, f"INSERT INTO guests (kind, name, phone, party_size, status, token) VALUES ('table', 'Victor T', '555-222-3344', 3, 'waiting', 'dnstok1{lab}'), ('table', 'walt skip', NULL, 2, 'buzzed', 'dnstok2{lab}'), ('table', 'Vic Trouble', NULL, 2, 'seated', 'dnstok3{lab}')")
    r.append(C('GET', '/dns/today', j=sj))
    r.append(C('PUT', f'/dns/{d1}', {'active': False}))
    r.append(C('PUT', f'/dns/{d1}', {'name': '', 'phone': ''}))
    r.append(C('PUT', '/dns/99999999', {'active': True})[0])
    r.append(C('GET', '/dns/today'))
    r.append(C('GET', '/dns'))
    r.append(C('DELETE', f'/dns/{d1}'))
    r.append(C('DELETE', f'/dns/{d1}')[0])

    # ---- check-backs
    own(lab, f'UPDATE tables SET server_id = {rae} WHERE id = {t[0]}')
    own(lab, f'UPDATE tables SET server_id = NULL WHERE id IN ({t[1]}, {t[2]})')
    for oid, st, tb, by, ready in [(935501, 'ready', t[0], 1, -5), (935502, 'ready', t[1], sol, -1), (935503, 'paid', t[2], rae, -20), (935504, 'void', t[0], 1, -5), (935505, 'ready', None, rae, -5), (935506, 'ready', t[0], 1, -60 * 4)]:
        own(lab, f"INSERT INTO orders (id, number, status, table_id, subtotal_cents, created_by, created_at, ready_at) VALUES ({oid}, {oid - 935000 + 7000}, '{st}', {tb or 'NULL'}, 1000, {by}, '{utc(ready - 20)}', '{utc(ready)}')")
    r.append(C('GET', '/checkbacks', j=sj))
    r.append(C('GET', '/checkbacks'))
    r.append(C('GET', '/checkbacks?mine=1'))
    r.append(C('POST', '/checkbacks/935501/done', {}, j=sj))
    r.append(C('POST', '/checkbacks/935501/done', {}, j=sj))
    r.append(C('POST', '/checkbacks/935505/done', {})[0])
    r.append(C('POST', '/checkbacks/abc/done', {})[0])
    r.append(C('POST', '/checkbacks/935503/done', {}))
    own(lab, f"UPDATE checkbacks SET done_at = '{utc(-2)}' WHERE order_id = 935501")
    own(lab, f"UPDATE checkbacks SET done_at = '{utc(-6)}' WHERE order_id = 935503")
    r.append(C('GET', '/checkbacks'))
    r.append(C('GET', '/checkbacks/report'))
    r.append(C('GET', '/checkbacks/report', j=sj)[0])
    r.append(C('GET', f'/checkbacks/report?from={D(1)}&to={D(0)}'))
    r.append(C('GET', f'/checkbacks/report?to={D(1)}'))
    r.append(C('GET', f'/checkbacks/report?from={D(-200)}'))
    r.append(C('GET', f'/checkbacks/report?from={D(-1)}&to={D(-1)}'))
    r.append(C('PUT', '/settings', {'checkback_minutes': 31})[0])
    r.append(C('PUT', '/settings', {'checkback_minutes': 0})[0])
    own(lab, f"INSERT INTO orders (id, number, status, table_id, subtotal_cents, created_by, created_at, ready_at) VALUES (935507, 7507, 'ready', {t[0]}, 1000, 1, '{utc(-10)}', '{utc(-3)}')")
    r.append(C('GET', '/checkbacks'))
    r.append(q(lab, 'SELECT COUNT(*) FROM checkbacks WHERE order_id = 935507'))
    r.append(C('PUT', '/settings', {'checkback_minutes': 10})[0])
    r.append(C('GET', '/checkbacks'))

    # ---- booking wishes
    CJ1, CJ2 = f'/tmp/j35g_c1_{lab}', f'/tmp/j35g_c2_{lab}'
    call(base, 'POST', '/api/c/register', {'name': 'Wanda Wish', 'email': f'wanda-{tag}@example.com', 'password': 'Correct-Horse-42', 'phone': '555-777-1000'}, jar=CJ1)
    call(base, 'POST', '/api/c/register', {'name': 'Bo Booker', 'email': f'bo-{tag}@example.com', 'password': 'Correct-Horse-42'}, jar=CJ2)
    W = lambda m, p, b=None, j=CJ1: (lambda x: (x[0], strip(x[1])))(call(base, m, '/api/c' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/c' + p, jar=j))
    r.append(W('POST', '/bookings/wishes', {'date': D(1), 'from': '18:00', 'to': '19:00'}))
    r.append(C('PUT', '/settings', {'booking_enabled': '1', 'booking_days': '1111111', 'booking_open': '18:00', 'booking_close': '19:00', 'booking_capacity': 1, 'booking_slot_minutes': 30})[0])
    r.append(W('POST', '/bookings/wishes', {'date': D(1), 'from': '18:00', 'to': '18:30'}))
    b1 = call(base, 'POST', '/api/c/bookings', {'date': D(1), 'time': '18:00'}, jar=CJ2)[1].get('id')
    b2 = call(base, 'POST', '/api/c/bookings', {'date': D(1), 'time': '18:30'}, jar=CJ2)[1].get('id')
    call(base, 'POST', '/api/c/bookings', {'date': D(2), 'time': '18:00'}, jar=CJ2)
    for bad in [{'date': D(-1), 'from': '18:00', 'to': '19:00'}, {'date': D(30), 'from': '18:00', 'to': '19:00'}, {'date': D(1), 'from': '19:00', 'to': '18:00'}, {'date': 'soon', 'from': '18:00', 'to': '19:00'},
                {'date': D(1), 'from': '6pm', 'to': '19:00'}, {'date': D(1), 'from': '18:00', 'to': '19:00', 'partySize': 0}, {'date': D(2), 'from': '18:00', 'to': '19:00'}]:
        r.append(W('POST', '/bookings/wishes', bad))
    r.append(W('POST', '/bookings/wishes', {'date': D(1), 'from': '18:00', 'to': '19:00', 'partySize': 4}))
    r.append(W('POST', '/bookings/wishes', {'date': D(1), 'from': '18:00', 'to': '18:30'}))
    r.append(W('POST', '/bookings/wishes', {'date': D(2), 'from': '18:00', 'to': '18:00'}))
    r.append(call(base, 'GET', '/api/c/bookings/wishes')[0])
    r.append(W('GET', '/bookings/wishes'))
    r.append(C('GET', '/booking-wishes'))
    r.append(C('GET', '/booking-wishes', j=sj)[0])
    call(base, 'POST', f'/api/c/bookings/{b2}/cancel', {}, jar=CJ2)
    time.sleep(0.5)
    r.append(C('GET', '/booking-wishes'))
    r.append(W('GET', '/bookings/wishes'))
    wid = q(lab, f"SELECT id FROM booking_wishes WHERE day = '{D(2)}'")
    r.append(W('DELETE', f'/bookings/wishes/{wid}'))
    r.append(W('DELETE', f'/bookings/wishes/{wid}', j=CJ2)[0])
    r.append(W('DELETE', '/bookings/wishes/99999999')[0])
    r.append(W('GET', '/bookings/wishes'))
    own(lab, f"INSERT INTO booking_wishes (customer_id, day, from_time, to_time, party_size, status, created_at) SELECT id, '{D(-1)}', '18:00', '19:00', 2, 'active', '{utc(-3000)}' FROM customers WHERE email = 'wanda-{tag}@example.com'")
    r.append(C('GET', '/booking-wishes'))
    r.append(q(lab, "SELECT status FROM booking_wishes ORDER BY id DESC LIMIT 1"))
    r.append(C('PUT', '/settings', {'booking_enabled': '0'})[0])
    r.append(W('POST', '/bookings/wishes', {'date': D(3), 'from': '18:00', 'to': '19:00'}))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
