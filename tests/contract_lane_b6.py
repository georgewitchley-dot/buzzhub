"""caterhold.js + plus.js + promoresults.js vs caterhold.go + plus.go + promoresults.go:
- no deposit yet before a catering event (events in the next catering_deposit_days days with a price and no payment:
  Needs you, one alert per event through POST /catering-holds/deposit-check and the "catering deposits" job);
- supplier cost went up (Price watch: supplier, whether the alert went out, the dishes it affects);
- promo code results (GET /promos/results?days=N: orders, sales, discount, average check, new guests, came back)."""
import re, datetime
from zoneinfo import ZoneInfo
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jb6l2_n', '/tmp/jb6l2_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Ann Sample', 'staff', '6971'), ('Pat Example', 'manager', '6972')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago'}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    for who, pin in [('ann', '6971'), ('pat', '6972')]:
        JAR[(lab, who)] = f'/tmp/jb6l2_{lab}_{who}'; login(base, pin, JAR[(lab, who)])

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'holdId', 'createdAt', 'doneAt', 'userId', 'at', 'promoId', 'ingredientId')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v

TZ = ZoneInfo('America/Chicago')
def utc(day, hm):
    d = datetime.datetime.fromisoformat(f'{day}T{hm}:00').replace(tzinfo=TZ)
    return d.astimezone(datetime.timezone.utc).strftime('%Y-%m-%d %H:%M:%S')

GETS = ['/api/staff/catering-holds', '/api/staff/promos/results', '/api/staff/promos/results?days=90', '/api/staff/price-watch']
for p in GETS: same_get(p, JN, JG)

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    aj, pj = JAR[(lab, 'ann')], JAR[(lab, 'pat')]
    today = C('GET', '/catering-holds')[1]['today']
    D = lambda n: (datetime.date.fromisoformat(today) + datetime.timedelta(days=n)).isoformat()

    # ================= no deposit yet =================
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents, stock, low) VALUES (966501, 'B6 Rice', 'g', 0.3, 9000, 0)")
    mk = lambda name, day: C('POST', '/catering-holds', {'name': name, 'eventDate': day, 'lines': [{'ingredientId': 966501, 'qty': 100}]})[1]['id']
    h1 = mk('Ann Sample wedding', D(1)); h2 = mk('Pat Example lunch', D(2)); h3 = mk('Office party', D(5))
    h4 = mk('Team breakfast', D(0)); h5 = mk('Called off', D(3)); h6 = mk('Today dinner', D(0))
    PR = lambda h, c: C('PUT', f'/catering-holds/{h}/price', {'priceCents': c})
    PR(h1, 120000); PR(h2, 50000); PR(h3, 80000); PR(h5, 30000); PR(h6, 45050)
    C('POST', f'/catering-holds/{h2}/payments', {'amountCents': 10000, 'method': 'Card'})
    C('POST', f'/catering-holds/{h5}/release', {})
    NEED = lambda: [(x['severity'], x['title'], x['detail']) for x in C('GET', '/command/autopilot')[1].get('needs', []) if ':catering-deposit-' in x['id']]
    LIST = lambda: [(h['name'], h['noDeposit'], h['depositWarnedAt'] is not None) for h in C('GET', '/catering-holds')[1]['holds']]
    r.append(C('GET', '/catering-holds')[1]['depositDays'])
    r.append(NEED()); r.append(LIST())
    r.append(S('POST', '/catering-holds/deposit-check', {}, aj))
    chk = C('POST', '/catering-holds/deposit-check', {}, pj)
    r.append((chk[0], chk[1].get('warned'), chk[1].get('depositDays')))
    r.append(LIST())
    r.append(C('POST', '/catering-holds/deposit-check', {})[1]['warned'])
    r.append([q(lab, f"SELECT detail FROM audit WHERE action = 'catering.no_deposit' ORDER BY id LIMIT 1 OFFSET {k}") for k in range(3)])
    r.append(NEED())
    # settings: bad values, wider window, off
    for v in [-1, 31, 'x', 2.5]:
        x = C('PUT', '/settings', {'catering_deposit_days': v}); r.append(x[0])
    r.append(C('PUT', '/settings', {'catering_deposit_days': 7})[0])
    r.append(NEED())
    r.append(C('POST', '/catering-holds/deposit-check', {})[1]['warned'])
    r.append(LIST())
    C('POST', f'/catering-holds/{h1}/payments', {'amountCents': 20000, 'method': 'Check'})
    r.append(NEED()); r.append(LIST())
    r.append(C('PUT', '/settings', {'catering_deposit_days': 0})[0])
    r.append(NEED()); r.append(LIST())
    r.append(S('POST', '/catering-holds/deposit-check', {}))
    r.append(C('PUT', '/settings', {'catering_deposit_days': '3'})[0])
    own(lab, f"UPDATE catering_holds SET deposit_warned_at = NULL WHERE id = {h6}")
    r.append(C('POST', '/catering-holds/deposit-check', {})[1]['warned'])
    r.append(q(lab, "SELECT detail FROM audit WHERE action = 'catering.no_deposit' ORDER BY id DESC LIMIT 1"))
    r.append(S('GET', '/catering-holds'))

    # ================= supplier cost went up =================
    own(lab, "INSERT INTO suppliers (id, name) VALUES (966601, 'Pat Example Farms')")
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents, stock, low, supplier_id) VALUES (966602, 'B6 Chicken thighs', 'lb', 310, 50, 0, 966601), (966603, 'B6 Buns', 'each', 40, 100, 0, NULL), (966604, 'B6 Salt', 'g', 0.1, NULL, 0, NULL)")
    own(lab, "INSERT INTO menu_items (id, name, category, price_cents) VALUES (966701, 'B6 Wings', 'B6 Mains', 1400), (966702, 'B6 Chicken sandwich', 'B6 Mains', 1200), (966703, 'B6 Fries', 'B6 Sides', 500)")
    own(lab, "INSERT INTO item_recipes (item_id, ingredient_id, qty) VALUES (966701, 966602, 0.75), (966702, 966602, 0.5), (966702, 966603, 1), (966703, 966604, 3)")
    PW = lambda: [x for x in S('GET', '/price-watch')[1]['changes'] if x['name'].startswith('B6')]
    r.append(PW())
    r.append(C('PUT', '/ingredients/966602', {'costCents': 347})[0])
    r.append(C('PUT', '/ingredients/966603', {'costCents': 41})[0])   # 2.5%: below the alert line
    r.append(C('PUT', '/ingredients/966604', {'costCents': 0.08})[0])  # went down
    r.append(PW())
    r.append(S('GET', '/price-watch', None, aj)[0])
    r.append(C('PUT', '/settings', {'price_watch_pct': 2})[0])
    r.append(C('PUT', '/ingredients/966603', {'costCents': 42})[0])   # 2.4% again, now over the line
    r.append(PW())
    r.append(q(lab, "SELECT COUNT(*) FROM ingredient_costs WHERE ingredient_id IN (966602, 966603, 966604) AND alerted = 1 AND old_cents IS NOT NULL"))
    r.append(C('PUT', '/settings', {'price_watch_pct': 5})[0])

    # ================= promo code results =================
    for code, kind, value in [('B6SPRING', 'pct', 10), ('B6FALL', 'amount', 500), ('B6IDLE', 'pct', 5)]:
        C('POST', '/promos', {'code': code, 'kind': kind, 'value': value, 'note': 'Lane test'})
    own(lab, "INSERT INTO customers (id, name, email, pw_hash) VALUES (966801, 'Ann Sample', 'ann.b6@example.com', 'x'), (966802, 'Pat Example', 'pat.b6@example.com', 'x'), (966803, 'Lee Tester', 'lee.b6@example.com', 'x'), (966804, 'Sam Example', 'sam.b6@example.com', 'x')")
    ords = []; n = [966900]
    def order(day, hm, cust, code, total, disc, status='paid'):
        n[0] += 1
        ords.append(f"({n[0]}, {n[0] - 966000}, '{status}', {total + disc}, {total}, {disc}, {cust if cust else 'NULL'}, {repr(code) if code else 'NULL'}, '{utc(day, hm)}', '{utc(day, hm)}')")
    order(D(-10), '12:00', 966801, 'B6SPRING', 2700, 300)      # Ann: first order ever, with the code
    order(D(-5), '18:00', 966801, None, 2000, 0)               # ... and came back
    order(D(-60), '12:00', 966802, None, 1500, 0)              # Pat: an older order first
    order(D(-3), '12:00', 966802, 'b6spring', 1800, 200)       # code typed in lowercase
    order(D(-40), '12:00', 966803, 'B6FALL', 3000, 500)        # Lee: first order with the fall code, 40 days ago
    order(D(-20), '12:00', 966803, 'B6FALL', 2500, 500)        # came back with the same code
    order(D(-2), '11:00', 966804, 'B6SPRING', 900, 100)        # Sam: new, then came back the next day
    order(D(-1), '13:00', 966804, None, 1200, 0)
    order(D(-4), '12:00', None, 'B6SPRING', 1000, 100)         # nobody attached
    order(D(-4), '13:00', 966801, 'B6SPRING', 5000, 500, 'void')  # void: not counted
    order(D(-6), '12:00', None, 'B6GONE', 4000, 400)           # a code that isn't on the list
    order(D(-400), '12:00', 966803, 'B6FALL', 100, 10)         # outside every period
    own(lab, "INSERT INTO orders (id, number, status, subtotal_cents, total_cents, discount_cents, customer_id, promo_code, created_at, paid_at) VALUES " + ', '.join(ords))
    PRR = lambda qs='', j=jar: S('GET', '/promos/results' + qs, None, j)
    for qs in ['', '?days=7', '?days=60', '?days=365', '?days=abc', '?days=3', '?days=1000', '?days=-5', '?days=30.5', '?days=']:
        r.append(PRR(qs))
    r.append(PRR('', aj)[0]); r.append(PRR('', pj)[0])
    r.append(C('POST', '/promos/966999/active', {'active': False})[0])
    pid = [p['id'] for p in C('GET', '/promos')[1] if p['code'] == 'B6FALL'][0]
    C('POST', f'/promos/{pid}/active', {'active': False})
    r.append(PRR('?days=60'))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
e = res['node']
check('deposit: default 3 days', e[0] == 3, e[0])
check('deposit: staff blocked', e[3][0] == 403, e[3])
check('deposit: two events warned (wedding + today dinner)', e[4][1] == 2, e[4])
check('deposit: warned once', e[6] == 0, e[6])
check('deposit: bad settings refused', e[9:13] == [400, 400, 400, 400], e[9:13])
pr = [x for x in e if isinstance(x, tuple) and isinstance(x[1], dict) and 'codes' in x[1]]
spring = [c for c in pr[0][1]['codes'] if c['code'] == 'B6SPRING']
check('promo: spring numbers', spring and spring[0]['orders'] == 4 and spring[0]['newGuests'] == 2 and spring[0]['repeatGuests'] == 2 and spring[0]['unknownOrders'] == 1, spring)
check('promo: default 30 days, clamps', pr[0][1]['days'] == 30 and pr[5][1]['days'] == 7 and pr[6][1]['days'] == 365 and pr[7][1]['days'] == 30, [p[1]['days'] for p in pr])
for p in GETS: same_get(p, JN, JG)
done()
