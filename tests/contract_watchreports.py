"""watchreports.js vs watchreports.go: discounts, comps, voids and refunds by employee (with flags), and the guest
return rate by month of first visit (/watch-reports)."""
import re, datetime, uuid
from contractlib import *
from tablekit import *

JN, JG = '/tmp/j_wr_n', '/tmp/j_wr_g'
login(N, '8642', JN); login(G, '8642', JG)
STAFF = [('Ava Watch', 'staff', '5921'), ('Ben Watch', 'manager', '5922'), ('Cal Watch', 'manager', '5923'), ('Dee Watch', 'staff', '5924')]
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in STAFF:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

IDS = ('id', 'userId', 'from', 'to', 'today')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    return v
tag = uuid.uuid4().hex[:8]

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    J = {}
    for name, role, pin in STAFF:
        J[name.split()[0]] = f'/tmp/j_wr_{lab}_{pin}'; login(base, pin, J[name.split()[0]])
    # start from a clean slate (the demo data has no staff on its orders, but be sure)
    for sql in ("UPDATE orders SET created_by = NULL, customer_id = NULL", "DELETE FROM void_log", "DELETE FROM refunds", "DELETE FROM bookings"):
        own(lab, sql)

    # who may look
    r.append(C('GET', '/watch-reports/staff', j=J['Ava'])[0])
    r.append(C('GET', '/watch-reports/returns', j=J['Dee'])[0])
    r.append(S('GET', '/watch-reports/staff'))
    r.append(S('GET', '/watch-reports/returns', j=J['Ben']))

    C('POST', '/menu', {'name': f'Watch Plate {tag}', 'category': 'Watch', 'price_cents': 1000})
    item = q(lab, f"SELECT id FROM menu_items WHERE name = 'Watch Plate {tag}'")
    O = lambda j, extra=None: C('POST', '/orders', {'items': [{'itemId': item, 'qty': 2}], 'customerName': 'WR', **(extra or {})}, j)[1]['id']

    # Ava rings six checks with 10% off each
    ava = [O(J['Ava'], {'discountPct': 10}) for _ in range(6)]
    # Ben rings six plain checks; Cal rings six and comps three of them, then is paid and refunds three
    ben = [O(J['Ben']) for _ in range(6)]
    cal = [O(J['Cal']) for _ in range(6)]
    for o in cal[:3]: r.append(C('POST', f'/orders/{o}/comp', {'amountCents': 500, 'reason': 'quality'}, J['Cal'])[0])
    for o in cal[3:]:
        r.append(C('POST', f'/orders/{o}/pay', {'method': 'cash'}, J['Cal'])[0])
        r.append(C('POST', f'/orders/{o}/refund', {'amountCents': 400, 'reason': 'Cold food'}, J['Cal'])[0])
    # Dee rings ten; Ben voids three of them, the owner voids one of Ben's and refunds one of Dee's
    dee = [O(J['Dee']) for _ in range(10)]
    for o in dee[:3]: r.append(C('POST', f'/orders/{o}/void', {'reason': 'mistake'}, J['Ben'])[0])
    r.append(C('POST', f'/orders/{ben[0]}/void', {'reason': 'duplicate'})[0])
    r.append(C('POST', f'/orders/{dee[9]}/pay', {'method': 'card'}, J['Dee'])[0])
    r.append(C('POST', f'/orders/{dee[9]}/refund', {'amountCents': 300, 'reason': 'Wrong side'})[0])
    # one of Dee's older checks, 40 days back, only shows in a longer period
    now = datetime.datetime.now(datetime.UTC).replace(tzinfo=None)
    old = (now - datetime.timedelta(days=40)).strftime('%Y-%m-%d %H:%M:%S')
    own(lab, f"UPDATE orders SET created_at = '{old}' WHERE id = {dee[8]}")

    st, d = C('GET', '/watch-reports/staff')
    r.append((st, strip(d)))
    mine = [p for p in d['people'] if p['name'].endswith('Watch')]
    r.append([(p['name'], p['flags'], [k for k in ('discount', 'comp', 'void', 'refund') if p[k]['flag']]) for p in mine])
    r.append(S('GET', '/watch-reports/staff?days=60'))
    for qs in ('days=5', 'days=abc', 'days=200', 'days=7.9', 'days=0', 'days=-3'):
        r.append(C('GET', f'/watch-reports/staff?{qs}')[1]['days'])

    # ---- guests coming back
    def D(n): return (now + datetime.timedelta(days=n)).strftime('%Y-%m-%d')
    def at(n): return (now + datetime.timedelta(days=n)).strftime('%Y-%m-%d') + ' 16:00:00'
    custs = {}
    for k in ('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'):
        call(base, 'POST', '/api/c/register', {'name': f'Guest {k.upper()}', 'email': f'wr-{k}-{lab}-{tag}@example.com', 'password': 'Correct-Horse-42'}, jar=f'/tmp/j_wr_c_{lab}')
        custs[k] = q(lab, f"SELECT id FROM customers WHERE email = 'wr-{k}-{lab}-{tag}@example.com'")
    def visit(k, n, void=False):
        o = O(jar, {'customerId': custs[k]})
        own(lab, f"UPDATE orders SET created_at = '{at(n)}'{', status = ' + chr(39) + 'void' + chr(39) if void else ''} WHERE id = {o}")
    bid = [0]
    def booking(k, n, status='done'):
        bid[0] += 1
        own(lab, f"INSERT INTO bookings (id, customer_id, start_local, party_size, status) VALUES ({951000 + bid[0]}, {custs[k]}, '{D(n)} 19:00', 2, '{status}')")
    visit('a', -100); visit('a', -80)                       # back within 30
    visit('b', -100); booking('b', -45)                     # back within 60
    visit('c', -95); visit('c', -20)                        # back within 90
    visit('d', -100); visit('d', -90, void=True)            # a void check is not a visit
    visit('e', -12); visit('e', -5)                         # this month or last: windows not over yet
    visit('f', -200); visit('f', -190)                      # only in a 12-month view
    visit('g', -60); visit('g', -60)                        # two checks on the same day are one visit
    booking('h', -70); booking('h', -65, 'noshow'); booking('h', -50, 'checked_in')   # visits by booking only
    booking('h', 5, 'checked_in')                           # a future day never counts
    r.append(S('GET', '/watch-reports/returns'))
    r.append(S('GET', '/watch-reports/returns?months=12'))
    r.append(S('GET', '/watch-reports/returns?months=3'))
    for qs in ('months=1', 'months=50', 'months=x', 'months=4.5'):
        r.append(C('GET', f'/watch-reports/returns?{qs}')[1]['months'])
    d = C('GET', '/watch-reports/returns?months=12')[1]
    r.append((len(d['cohorts']), d['cohorts'][-1]['back30'], d['overall']['newGuests'] >= 7))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
done()
