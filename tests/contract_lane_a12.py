"""Lane A round 12, Node vs Go:
1. Break rule for staff under 18: settings minor_break_after_hours (default 5, 0 = off, 0-12, decimals) and minor_break_min
   (default 30, 10-120). GET /staff/breaks/compliance checks someone who is under 18 on the shift date against that rule
   (reason "Under 18: needs a 30-minute break after 5 hours"); adults keep the adult rule.
2. Unusual supplier orders: a draft order line more than 3x the middle of that item's last 6 sent orders (at least 3), or a
   total more than 2x the middle of the supplier's last 6 sent order totals (at least 3), is listed in `unusual` on the
   create answer and on draft orders in the list. Sending is never blocked; sending one anyway is written to the audit."""
import re, datetime
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jla12_n', '/tmp/jla12_g'
login(N, '8642', JN); login(G, '8642', JG)
STAFF = [('Ann Sample', 'staff', '7881'), ('Pat Example', 'staff', '7882'), ('Kim Example', 'staff', '7883'), ('Lee Example', 'staff', '7884')]
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in STAFF:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'UTC', 'break_after_hours': 6, 'break_minutes_planned': '30'}, jar=jar)
SJN, SJG = '/tmp/jla12_sn', '/tmp/jla12_sg'
login(N, '7882', SJN); login(G, '7882', SJG)

def own(lab, sql):
    if lab == 'node': return sqlite(sql)
    return pg(sql)
def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'shiftId', 'userId', 'from', 'to', 'created_at', 'sent_at', 'received_at', 'created_by', 'supplier_id', 'po_id', 'ingredient_id', 'ingredientId', 'supplier')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
def S(r): return (r[0], strip(r[1]))

# One fixed "now" for both servers: the break report shows clock times to the minute.
BASE = datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None, second=0, microsecond=0)
TODAY = BASE.date()
def ts(delta_min):
    return (BASE + datetime.timedelta(minutes=delta_min)).strftime('%Y-%m-%d %H:%M:%S')
def years_ago(n, plus_days=0):
    d = TODAY + datetime.timedelta(days=plus_days)
    try: return d.replace(year=d.year - n).isoformat()
    except ValueError: return d.replace(year=d.year - n, day=28).isoformat()

res = {}
for base, jar, sj, lab in [(N, JN, SJN, 'node'), (G, JG, SJG, 'go')]:
    r = res[lab] = []
    ann = q(lab, "SELECT id FROM users WHERE name = 'Ann Sample'"); pat = q(lab, "SELECT id FROM users WHERE name = 'Pat Example'")
    kim = q(lab, "SELECT id FROM users WHERE name = 'Kim Example'"); lee = q(lab, "SELECT id FROM users WHERE name = 'Lee Example'")
    # ---- settings: defaults and limits
    c, d = call(base, 'GET', '/api/staff/settings', jar=jar); r.append((d.get('minor_break_after_hours'), d.get('minor_break_min')))
    for body in [{'minor_break_after_hours': 13}, {'minor_break_after_hours': -1}, {'minor_break_after_hours': 'x'}, {'minor_break_min': 9}, {'minor_break_min': 121}, {'minor_break_min': 30.5}]:
        r.append(call(base, 'PUT', '/api/staff/settings', body, jar=jar)[0])
    # ---- who is under 18: Ann is 16; Kim turns 18 tomorrow (still 17 today); Lee turned 18 three days ago (saved directly,
    # as the screen only takes people under 18 today)
    r.append(call(base, 'PUT', f'/api/staff/minors/{ann}', {'birthDate': years_ago(16)}, jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/minors/{kim}', {'birthDate': years_ago(18, 1)}, jar=jar))
    own(lab, f"INSERT INTO minor_staff (user_id, birth_date) VALUES ({lee}, '{years_ago(18, -3)}')")
    D = 1440
    shifts = [  # (user, start minutes from now, length in minutes, break minutes)
        (ann, -1 * D - 600, 330, 0),    # 5.5 h, no break: under-18 rule missed
        (ann, -2 * D - 600, 330, 30),   # 5.5 h, full break: fine
        (ann, -3 * D - 600, 330, 20),   # 5.5 h, short break: missed
        (ann, -4 * D - 600, 270, 0),    # 4.5 h: not long for anyone
        (pat, -1 * D - 600, 330, 0),    # adult 5.5 h: not long under the adult rule
        (pat, -2 * D - 600, 420, 0),    # adult 7 h, no break: adult rule missed
        (pat, -3 * D - 600, 420, 45),   # adult 7 h, break: fine
        (kim, -2 * D - 600, 360, 10),   # 17 years old: under-18 rule, short
        (lee, -6 * D - 600, 330, 0),    # 17 on that day: under-18 rule missed
        (lee, -1 * D - 600, 330, 0),    # 18 now: adult rule, not long
        (lee, -1 * D - 1200, 400, 0),   # 18 now, 6.7 h: adult rule missed
    ]
    for uid, start, mins, brk in shifts:
        own(lab, f"INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) VALUES ({uid}, '{ts(start)}', '{ts(start + mins)}', {brk})")
    C = lambda path='/api/staff/breaks/compliance', j=jar: S(call(base, 'GET', path, jar=j))
    r.append(C())
    r.append(C('/api/staff/breaks/compliance?weeks=1'))
    r.append(call(base, 'GET', '/api/staff/breaks/compliance', jar=sj)[0])
    r.append(call(base, 'PUT', '/api/staff/settings', {'minor_break_after_hours': 5.25, 'minor_break_min': 45}, jar=jar))
    r.append(C())
    r.append(call(base, 'PUT', '/api/staff/settings', {'minor_break_after_hours': 0}, jar=jar))
    r.append(C())  # off: under-18s follow the adult rule
    r.append(call(base, 'PUT', '/api/staff/settings', {'minor_break_after_hours': '5', 'minor_break_min': '30'}, jar=jar))
    c, d = call(base, 'GET', '/api/staff/settings', jar=jar); r.append((d.get('minor_break_after_hours'), d.get('minor_break_min')))
    d = call(base, 'GET', '/api/staff/breaks/compliance', jar=jar)[1]
    r.append(sorted((x['name'], x['minor'], x['reason']) for x in d['missed']))
    # ---- unusual supplier orders
    sup = call(base, 'POST', '/api/staff/suppliers', {'name': 'Harbor Fish'}, jar=jar)[1]['id']
    sup2 = call(base, 'POST', '/api/staff/suppliers', {'name': 'Green Farm'}, jar=jar)[1]['id']
    I = lambda name, unit, cost, sid: call(base, 'POST', '/api/staff/ingredients', {'name': name, 'unit': unit, 'costCents': cost, 'supplierId': sid}, jar=jar)[1]['id']
    salmon = I('Salmon', 'lb', 1000, sup); cod = I('Cod', 'lb', 800, sup); lemon = I('Lemons', 'each', 50, sup2)
    PO = lambda sid, lines: S(call(base, 'POST', '/api/staff/purchase-orders', {'supplierId': sid, 'lines': [{'ingredientId': i, 'qty': q_} for i, q_ in lines]}, jar=jar))
    SEND = lambda pid: call(base, 'POST', f'/api/staff/purchase-orders/{pid}/send', {}, jar=jar)
    def made(x): return q(lab, 'SELECT MAX(id) FROM purchase_orders')
    # nothing to compare with yet
    r.append(PO(sup, [(salmon, 60)]))
    first = made(0); r.append(call(base, 'POST', f'/api/staff/purchase-orders/{first}/cancel', {}, jar=jar))
    # salmon history: 15, 14, 16 (two lines in one order count as one order), 15.5 sent; one cancelled 100 does not count
    for lines in [[(salmon, 15)], [(salmon, 10), (salmon, 4)], [(salmon, 16), (cod, 5)], [(salmon, 15.5)]]:
        r.append(PO(sup, lines)); r.append(SEND(made(0)))
    r.append(PO(sup, [(salmon, 100)])); r.append(call(base, 'POST', f'/api/staff/purchase-orders/{made(0)}/cancel', {}, jar=jar))
    r.append(PO(sup, [(salmon, 46)]))           # 46 > 3 x 15.25: unusual; the total 46000 > 2 x 15250 too
    big = made(0)
    r.append(PO(sup, [(salmon, 45.75)]))        # under 3x the usual 15.3 lb: not unusual by quantity; the total is still over 2x
    r.append(PO(sup, [(salmon, 20), (cod, 30)]))  # cod has one past order: no quantity check; total 44000 > 30500
    r.append(PO(sup, [(salmon, 20)]))           # nothing unusual
    r.append(PO(sup2, [(lemon, 500)]))          # no history for this supplier
    r.append(PO(sup, [(salmon, 0.5)]))
    r.append(S(call(base, 'GET', '/api/staff/purchase-orders', jar=jar)))
    r.append(call(base, 'POST', '/api/staff/purchase-orders/99999/send', {}, jar=jar))
    r.append(SEND(big))  # sent anyway: not blocked
    r.append(SEND(big))
    r.append(q(lab, "SELECT COUNT(*) FROM audit WHERE action = 'po.send_unusual'"))
    r.append(q(lab, "SELECT detail FROM audit WHERE action = 'po.send_unusual' ORDER BY id DESC LIMIT 1"))
    r.append(call(base, 'GET', '/api/staff/purchase-orders', jar=sj)[0])
    # Later orders now compare with the 46 lb one as well (median of 15, 14, 16, 15.5, 46 = 15.5)
    r.append(PO(sup, [(salmon, 47)]))
    r.append(S(call(base, 'GET', '/api/staff/purchase-orders', jar=jar))[1]['orders'][0]['unusual'])

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
n = res['node']
check('defaults 5 hours and 30 minutes', n[0] == ('5', '30'), n[0])
check('setting limits refused', n[1:7] == [400] * 6, n[1:7])
reasons = [x for x in res['node'] if isinstance(x, list) and x and isinstance(x[0], tuple) and len(x[0]) == 3]
check('under-18 reasons present', bool(reasons) and ('Ann Sample', True, 'Under 18: needs a 30-minute break after 5 hours') in reasons[0], reasons)
check('adult rule kept', bool(reasons) and ('Pat Example', False, 'Needs a 30-minute break after 6 hours') in reasons[0] and not any(x[0] == 'Lee Example' and x[1] and 'after 5' not in x[2] for x in reasons[0]), reasons)
done()
