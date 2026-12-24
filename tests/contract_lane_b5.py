"""soldearly.js + tiphours.js + caterhold.js vs soldearly.go + tiphours.go + caterhold.go:
- "Raise par" in one tap on Sold out too early (POST /eighty-six/too-early/:itemId/raise-par: same update as the par
  editor, 404 for a missing dish, 409 when the new par isn't higher, audited);
- tips per hour worked (GET /tips/per-hour?weeks=N: per person and by weekday; tip pool off = tips on the orders each
  person took, tip pool on = their share of the pool like a payout);
- catering event money (price, deposit and payments, balance owed; past events with a balance owed in Needs you)."""
import re, datetime, json
from zoneinfo import ZoneInfo
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jb5l2_n', '/tmp/jb5l2_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Ann Sample', 'staff', '6961'), ('Pat Example', 'manager', '6962'), ('Lee Tester', 'staff', '6963')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago'}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    for who, pin in [('ann', '6961'), ('pat', '6962')]:
        JAR[(lab, who)] = f'/tmp/jb5l2_{lab}_{who}'; login(base, pin, JAR[(lab, who)])

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'holdId', 'createdAt', 'doneAt', 'userId', 'itemId')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v

TZ = ZoneInfo('America/Chicago')
def utc(day, hm):
    d = datetime.datetime.fromisoformat(f'{day}T{hm}:00').replace(tzinfo=TZ)
    return d.astimezone(datetime.timezone.utc).strftime('%Y-%m-%d %H:%M:%S')

GETS = ['/api/staff/catering-holds', '/api/staff/eighty-six/too-early', '/api/staff/tips/per-hour', '/api/staff/prep-pars']
for p in GETS: same_get(p, JN, JG)

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    aj, pj = JAR[(lab, 'ann')], JAR[(lab, 'pat')]
    today = C('GET', '/catering-holds')[1]['today']
    D = lambda n: (datetime.date.fromisoformat(today) + datetime.timedelta(days=n)).isoformat()
    uid = lambda name: q(lab, f"SELECT id FROM users WHERE name = '{name}'")
    ANN, PAT, LEE = uid('Ann Sample'), uid('Pat Example'), uid('Lee Tester')

    # ================= raise par =================
    own(lab, "INSERT INTO menu_items (id, name, category, price_cents, prep_par) VALUES (955001, 'B5 Ribs', 'B5 Mains', 1500, 10), (955002, 'B5 Tart', 'B5 Sweets', 800, NULL)")
    RP = lambda item, body, j=jar: S('POST', f'/eighty-six/too-early/{item}/raise-par', body, j)
    r.append(RP(955001, {'par': 14}, aj))
    for body in [{}, {'par': 'x'}, {'par': 0}, {'par': 1000}, {'par': 2.5}, {'par': None}]:
        r.append(RP(955001, body))
    r.append(RP(99999999, {'par': 5})); r.append(RP('abc', {'par': 5})); r.append(RP(0, {'par': 5}))
    r.append(RP(955001, {'par': 10})); r.append(RP(955001, {'par': 8}))
    r.append(RP(955001, {'par': 14}, pj))
    r.append(RP(955002, {'par': 3}))
    r.append(RP(955001, {'par': 14}))
    r.append([x for x in C('GET', '/prep-pars')[1] if x['name'].startswith('B5')])
    r.append([q(lab, f"SELECT detail FROM audit WHERE action = 'prep.par_raised' ORDER BY id LIMIT 1 OFFSET {k}") for k in range(3)])
    # the par editor still works the same way (shared update)
    r.append(C('PUT', '/menu/955002/prep-par', {'par': 0}))
    r.append(C('PUT', '/menu/955002/prep-par', {'par': 6}))
    r.append([x['prep_par'] for x in C('GET', '/prep-pars')[1] if x['name'].startswith('B5')])
    r.append(q(lab, "SELECT detail FROM audit WHERE action = 'prep.par' ORDER BY id DESC LIMIT 1"))
    r.append(S('GET', '/eighty-six/too-early'))

    # ================= tips per hour =================
    T = lambda qs='', j=jar: S('GET', '/tips/per-hour' + qs, None, j)
    r.append(T('', aj)); r.append(T('', pj)[0])
    for qs in ['?weeks=0', '?weeks=13', '?weeks=x', '?weeks=2.5', '?weeks=-1']:
        r.append(T(qs))
    r.append(T()); r.append(T('?weeks='))
    shifts = []; ords = []; oid = 955100
    for n, who, a, b, brk in [(1, ANN, '11:00', '19:00', 30), (1, LEE, '16:00', '22:30', 0), (2, ANN, '17:00', '23:30', 15), (2, PAT, '09:00', '17:00', 60),
                              (3, LEE, '22:00', '23:59', 0), (6, ANN, '10:00', '14:00', 0), (9, LEE, '18:00', '22:00', 0), (12, PAT, '18:00', '22:00', 0),
                              (20, ANN, '12:00', '20:00', 30), (40, LEE, '12:00', '20:00', 0)]:
        shifts.append(f"({who}, '{utc(D(-n), a)}', '{utc(D(-n), b)}', {brk})")
    # a shift that runs past midnight into the next day
    shifts.append(f"({PAT}, '{utc(D(-5), '20:00')}', '{utc(D(-4), '02:00')}', 10)")
    own(lab, "INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) VALUES " + ', '.join(shifts))
    for n, who, hm, tip, st in [(1, ANN, '12:30', 1500, 'paid'), (1, ANN, '18:00', 2250, 'paid'), (1, LEE, '19:00', 3100, 'paid'), (1, LEE, '20:00', 5000, 'void'),
                                (2, ANN, '20:00', 1999, 'paid'), (2, PAT, '12:00', 800, 'paid'), (2, None, '13:00', 700, 'paid'), (3, LEE, '23:00', 450, 'paid'),
                                (6, ANN, '12:00', 333, 'paid'), (9, LEE, '19:30', 1234, 'paid'), (12, PAT, '19:00', 0, 'paid'), (20, ANN, '13:00', 2600, 'paid'),
                                (20, None, '14:00', 900, 'paid'), (40, LEE, '13:00', 9999, 'paid'), (4, PAT, '00:30', 640, 'paid'), (7, 1, '12:00', 500, 'paid')]:
        oid += 1; at = utc(D(-n), hm); cb = 'NULL' if who is None else who
        ords.append(f"({oid}, {oid}, '{st}', 5000, {tip}, {5000 + tip}, {cb}, '{at}', '{at}')")
    own(lab, "INSERT INTO orders (id, number, status, subtotal_cents, tip_cents, total_cents, created_by, created_at, paid_at) VALUES " + ', '.join(ords))
    r.append(T()); r.append(T('?weeks=1')); r.append(T('?weeks=12')); r.append(T('?weeks=3'))
    r.append(T('?weeks=4', aj)[0])
    # tip pool on: each person's share of the pool, like a payout
    r.append(C('PUT', '/settings', {'tip_pool_enabled': '1'})[0])
    r.append(T()); r.append(T('?weeks=1')); r.append(T('?weeks=12'))
    r.append(C('PUT', '/tips/points', {'userId': LEE, 'points': 2})[0])
    r.append(T())
    r.append(C('PUT', '/settings', {'tip_pool_managers': '1'})[0])
    r.append(T()); r.append(T('?weeks=2'))
    r.append(C('PUT', '/settings', {'tip_pool_enabled': '0', 'tip_pool_managers': '0'})[0])

    # ================= catering money =================
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents, stock, low) VALUES (955501, 'B5 Flour', 'g', 0.2, 9000, 0)")
    mk = lambda name, day: C('POST', '/catering-holds', {'name': name, 'eventDate': day, 'lines': [{'ingredientId': 955501, 'qty': 100}]})[1]['id']
    h1 = mk('Pat Example wedding', D(1)); h2 = mk('Ann Sample lunch', D(0)); h3 = mk('Office party', D(2))
    PR = lambda h, body, j=jar: S('PUT', f'/catering-holds/{h}/price', body, j)
    PAY = lambda h, body, j=jar: S('POST', f'/catering-holds/{h}/payments', body, j)
    r.append(PR(h1, {'priceCents': 100000}, aj))
    for body in [{}, {'priceCents': -1}, {'priceCents': 'x'}, {'priceCents': 100000001}, {'priceCents': 1.5}]:
        r.append(PR(h1, body))
    r.append(PR(99999999, {'priceCents': 100})); r.append(PR('abc', {'priceCents': 100}))
    r.append(PAY(h1, {'amountCents': 20000}))          # no price yet
    r.append(PR(h1, {'priceCents': 100000}))
    r.append(PAY(h1, {'amountCents': 20000}, aj))
    for body in [{}, {'amountCents': 0}, {'amountCents': 'x'}, {'amountCents': 1.5}, {'amountCents': 100, 'paidOn': 'nope'}, {'amountCents': 100, 'paidOn': '2026-02-30'},
                 {'amountCents': 100, 'paidOn': D(1)}, {'amountCents': 100, 'method': 'x' * 41}, {'amountCents': 100, 'method': 5}, {'amountCents': 100001}]:
        r.append(PAY(h1, body))
    r.append(PAY(99999999, {'amountCents': 100}))
    r.append(PAY(h1, {'amountCents': 20000, 'paidOn': D(-3), 'method': '  Card  '}))
    r.append(PAY(h1, {'amountCents': 30000}))
    r.append(PAY(h1, {'amountCents': 5000, 'paidOn': D(-5), 'method': 'Cash'}))   # earlier day: becomes the deposit
    r.append(PR(h1, {'priceCents': 40000})); r.append(PR(h1, {'priceCents': None})); r.append(PR(h1, {'priceCents': 0}))
    r.append(PR(h1, {'priceCents': 55000}))
    r.append(PAY(h1, {'amountCents': 1}))
    r.append(PR(h1, {'priceCents': 120000}))
    pays = [h for h in C('GET', '/catering-holds')[1]['holds'] if h['id'] == h1][0]['payments']
    r.append(S('DELETE', f'/catering-holds/{h1}/payments/{pays[1]["id"]}', None, aj))
    r.append(S('DELETE', f'/catering-holds/{h1}/payments/99999999'))
    r.append(S('DELETE', f'/catering-holds/{h1}/payments/abc'))
    r.append(S('DELETE', f'/catering-holds/{h2}/payments/{pays[1]["id"]}'))
    r.append(S('DELETE', f'/catering-holds/{h1}/payments/{pays[1]["id"]}'))
    r.append(S('DELETE', f'/catering-holds/{h1}/payments/{pays[1]["id"]}'))
    r.append(PR(h2, {'priceCents': 25000})); r.append(PAY(h2, {'amountCents': 25000, 'method': 'Check'}))
    r.append(PR(h3, {'priceCents': 9900})); r.append(PAY(h3, {'amountCents': 1000}))
    r.append(S('GET', '/catering-holds'))
    # Needs you: events whose day has passed with a balance owed
    NEED = lambda: [(x['severity'], x['title'], x['detail']) for x in C('GET', '/command/autopilot')[1].get('needs', []) if ':catering-owed-' in x['id']]
    r.append(NEED())
    own(lab, f"UPDATE catering_holds SET event_date = '{D(-2)}' WHERE id IN ({h1}, {h2})")
    own(lab, f"UPDATE catering_holds SET event_date = '{D(-1)}', status = 'used' WHERE id = {h3}")
    r.append(NEED())
    r.append(S('GET', '/catering-holds'))
    r.append(PAY(h3, {'amountCents': 8900, 'paidOn': D(-1), 'method': 'Card'}))
    r.append(NEED())
    r.append([q(lab, f"SELECT action || ': ' || detail FROM audit WHERE action LIKE 'catering.p%' ORDER BY id LIMIT 1 OFFSET {k}") for k in range(14)])

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
e = res['node']
check('raise par: 409 when not higher', e[10][0] == 409 and e[11][0] == 409 and e[14][0] == 409, (e[10], e[11], e[14]))
check('raise par: ok', e[12][0] == 200 and e[12][1].get('par') == 14 and e[12][1].get('from') == 10, e[12])
reps = [x for x in e if isinstance(x, tuple) and isinstance(x[1], dict) and 'weekdays' in x[1]]
check('tips per hour: people listed', len(reps) > 2 and len(reps[2][1]['people']) >= 3, reps[2] if len(reps) > 2 else reps)
money = [x for x in e if isinstance(x, tuple) and isinstance(x[1], dict) and 'owedCents' in x[1]]
check('catering: deposit + balance', any(m[1].get('depositCents') == 5000 and m[1].get('owedCents') == 45000 for m in money), money[-1] if money else None)
for p in GETS: same_get(p, JN, JG)
done()
