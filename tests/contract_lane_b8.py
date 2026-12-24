"""plus.js + caterhold.js vs plus.go + caterhold.go:
- Price watch: for each dish whose plate cost went up, the menu price that brings its margin back to what it was
  (rounded up to the next 25 cents) and the change in dollars (suggestCents, suggestUpCents), and scheduling it
  through the existing POST /price-schedule;
- Book a catering event again: POST /catering-holds/:id/copy {eventDate, name?} and "Booked N times" (timesBooked)."""
import re, datetime
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jb8l2_n', '/tmp/jb8l2_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Ann Sample', 'staff', '6981'), ('Pat Example', 'manager', '6982')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago'}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    for who, pin in [('ann', '6981'), ('pat', '6982')]:
        JAR[(lab, who)] = f'/tmp/jb8l2_{lab}_{who}'; login(base, pin, JAR[(lab, who)])

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'holdId', 'createdAt', 'doneAt', 'userId', 'at', 'ingredientId')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v

GETS = ['/api/staff/catering-holds', '/api/staff/price-watch', '/api/staff/price-schedule']
for p in GETS: same_get(p, JN, JG)

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    aj, pj = JAR[(lab, 'ann')], JAR[(lab, 'pat')]
    today = C('GET', '/catering-holds')[1]['today']
    D = lambda n: (datetime.date.fromisoformat(today) + datetime.timedelta(days=n)).isoformat()

    # ================= price to keep the margin =================
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents, stock, low) VALUES (968001, 'B8 Beef', 'lb', 200, 40, 0), (968002, 'B8 Bun', 'each', 50, 100, 0), (968003, 'B8 Cheese', 'slice', 30, NULL, 0)")
    own(lab, "INSERT INTO menu_items (id, name, category, price_cents) VALUES (968101, 'B8 Burger', 'B8 Mains', 1400), (968102, 'B8 Free taste', 'B8 Mains', 0), (968103, 'B8 Loss leader', 'B8 Mains', 300), (968104, 'B8 Cheeseburger', 'B8 Mains', 1550)")
    own(lab, "INSERT INTO item_recipes (item_id, ingredient_id, qty) VALUES (968101, 968001, 2), (968101, 968002, 1), (968102, 968001, 0.25), (968103, 968001, 2), (968104, 968001, 2), (968104, 968002, 1), (968104, 968003, 2)")
    PW = lambda j=jar: [x for x in S('GET', '/price-watch', None, j)[1]['changes'] if x['name'].startswith('B8')]
    r.append(PW())
    r.append(C('PUT', '/ingredients/968001', {'costCents': 250})[0])
    r.append(C('PUT', '/ingredients/968003', {'costCents': 25})[0])  # went down: no suggestion
    r.append(PW())
    r.append(PW(pj))
    r.append(S('GET', '/price-watch', None, aj)[0])
    r.append(C('PUT', '/ingredients/968002', {'costCents': 50.4})[0])  # tiny rise, under the alert line
    r.append(PW())
    # schedule the suggestion through the existing planned price change (owner only)
    burger = [d for x in PW() if x['name'] == 'B8 Beef' for d in x['dishes'] if d['name'] == 'B8 Burger'][0]
    sp = {'itemId': 968101, 'newCents': burger['suggestCents'], 'date': D(2), 'time': '06:00'}
    r.append(S('POST', '/price-schedule', sp, pj)[0])
    r.append(S('POST', '/price-schedule', sp))
    r.append(S('POST', '/price-schedule', sp)[0])  # already planned
    r.append(q(lab, "SELECT detail FROM audit WHERE action = 'menu.price_schedule' ORDER BY id DESC LIMIT 1"))

    # ================= book a catering event again =================
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents, stock, low, active) VALUES (968201, 'B8 Rice', 'g', 0.3, 9000, 0, 1), (968202, 'B8 Beans', 'g', 0.4, 5000, 0, 1), (968203, 'B8 Herbs', 'bunch', 100, NULL, 0, 1)")
    h1 = C('POST', '/catering-holds', {'name': 'Ann Sample wedding', 'eventDate': D(3), 'prepDayBefore': True,
        'lines': [{'ingredientId': 968201, 'qty': 1200}, {'ingredientId': 968202, 'qty': 800.5}, {'ingredientId': 968203, 'qty': 3}]})[1]['id']
    C('PUT', f'/catering-holds/{h1}/price', {'priceCents': 150000})
    C('POST', f'/catering-holds/{h1}/payments', {'amountCents': 30000, 'method': 'Card'})
    CP = lambda h, b, j=jar: S('POST', f'/catering-holds/{h}/copy', b, j)
    r.append(CP(h1, {'eventDate': D(10)}, aj)[0])                    # staff can't
    r.append(CP(9689999, {'eventDate': D(10)}))                         # not found
    r.append(CP(h1, {}))                                                 # no date
    r.append(CP(h1, {'eventDate': 'tomorrow'}))
    r.append(CP(h1, {'eventDate': '2026-02-30'}))
    r.append(CP(h1, {'eventDate': D(-1)}))
    r.append(CP(h1, {'eventDate': D(400)}))
    r.append(CP(h1, {'eventDate': D(10), 'name': 'x' * 81}))
    r.append(CP(h1, {'eventDate': D(10), 'name': 5}))
    a = CP(h1, {'eventDate': D(10)}, pj); r.append(a)                  # default name, manager can
    r.append(CP(h1, {'eventDate': D(0), 'name': '  Pat Example retirement  '}))
    again = [h['id'] for h in C('GET', '/catering-holds')[1]['holds'] if h['name'] == 'Ann Sample wedding (again)'][0]
    r.append(CP(again, {'eventDate': D(20), 'name': ''}))              # copy of a copy keeps one "(again)"
    r.append(q(lab, f"SELECT COUNT(*) FROM catering_hold_payments WHERE hold_id <> {h1}"))
    r.append([q(lab, f"SELECT detail FROM audit WHERE action = 'catering.hold_copy' ORDER BY id LIMIT 1 OFFSET {k}") for k in range(3)])
    # an ingredient taken off the list is left out of the copy
    own(lab, "UPDATE ingredients SET active = 0 WHERE id = 968203")
    r.append(CP(h1, {'eventDate': D(30)}))
    # a released past event can be booked again too
    h2 = C('POST', '/catering-holds', {'name': 'Office party', 'eventDate': D(1), 'lines': [{'ingredientId': 968203, 'qty': 0}, {'ingredientId': 968202, 'qty': 10}]})
    r.append(h2[0])
    h2 = h2[1].get('id')
    C('POST', f'/catering-holds/{h2}/release', {})
    r.append(CP(h2, {'eventDate': D(8)}))
    own(lab, "UPDATE ingredients SET active = 0 WHERE id = 968202")
    r.append(CP(h2, {'eventDate': D(9)}))                               # nothing left to set aside
    own(lab, "UPDATE ingredients SET active = 1 WHERE id IN (968202, 968203)")
    lst = C('GET', '/catering-holds')[1]
    r.append(sorted((h['name'], h['eventDate'] == D(0), h['timesBooked']) for h in lst['holds'] + lst['done']))
    r.append(strip(lst))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
e = res['node']
beef = [x for x in e[3] if x['name'] == 'B8 Beef'][0]
dd = {d['name']: d for d in beef['dishes']}
# Burger: cost 450 -> 550 on a $14.00 price: 1400 * 550 / 450 = 1711.1 -> $17.25, up $3.25
check('burger suggestion', dd['B8 Burger']['suggestCents'] == 1725 and dd['B8 Burger']['suggestUpCents'] == 325, dd['B8 Burger'])
check('free dish: no suggestion', dd['B8 Free taste']['suggestCents'] is None and dd['B8 Free taste']['suggestUpCents'] is None, dd['B8 Free taste'])
check('no margin to keep: no suggestion', dd['B8 Loss leader']['suggestCents'] is None, dd['B8 Loss leader'])
cheese = [x for x in e[3] if x['name'] == 'B8 Cheese'][0]
check('cost went down: no dishes', cheese['dishes'] == [], cheese)
check('staff blocked from price watch', e[5] == 403, e[5])
check('manager can\'t schedule, owner can', e[8] == 403 and e[9][0] == 200 and e[10] == 409, (e[8], e[9][0], e[10]))
check('copy: staff blocked', e[12] == 403, e[12])
check('copy: not found', e[13][0] == 404, e[13])
check('copy: bad input refused', all(x[0] == 400 for x in e[14:21]), [x[0] for x in e[14:21]])
cp = e[21][1]
check('copy: default name, price, no payments, prep day before', cp['name'] == 'Ann Sample wedding (again)' and cp['priceCents'] == 150000 and cp['payments'] == [] and cp['paidCents'] == 0 and cp['prepDayBefore'] is True and cp['status'] == 'held' and len(cp['lines']) == 3 and cp['leftOut'] == [], cp)
check('copy: given name trimmed', e[22][1]['name'] == 'Pat Example retirement', e[22])
check('copy of copy keeps one (again)', e[23][1]['name'] == 'Ann Sample wedding (again)', e[23])
check('copy: no payments copied', e[24] == 0, e[24])
check('copy: left out inactive', e[26][1]['leftOut'] == ['B8 Herbs'] and len(e[26][1]['lines']) == 2, e[26])
check('copy: nothing left refused', e[29][0] == 400, e[29])
times = {n: t for n, _, t in e[30]}
check('booked 4 times', times.get('Ann Sample wedding') == 4 and times.get('Ann Sample wedding (again)') == 4 and times.get('Office party') == 2 and times.get('Pat Example retirement') == 1, e[30])
for p in GETS: same_get(p, JN, JG)
done()
