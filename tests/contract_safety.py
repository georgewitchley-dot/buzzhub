"""safety.js vs safety.go (round 31): fire and safety gear checks with due dates and expiry, and delivery app
payouts (imported order reports, payouts, what's short, overcharged commission, unpaid orders)."""
import re, datetime
from contractlib import *
from tablekit import *

JN, JG, SN, SG = '/tmp/j31_n', '/tmp/j31_g', '/tmp/j31_sn', '/tmp/j31_sg'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Ana Server', 'role': 'staff', 'pin': '5795'}, jar=jar)
login(N, '5795', SN); login(G, '5795', SG)

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'at', 'appId')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
def S(r): return (r[0], strip(r[1]))
def ts(delta_min):
    return (datetime.datetime.utcnow() + datetime.timedelta(minutes=delta_min)).strftime('%Y-%m-%d %H:%M:%S')

GETS = ['/api/staff/safety-gear', '/api/staff/safety-gear/99999/checks', '/api/staff/delivery-apps', '/api/staff/delivery-apps?days=999', '/api/staff/delivery-payouts',
        '/api/staff/delivery-payouts?appId=99999', '/api/staff/delivery-apps/99999/orders']
for p in GETS: same_get(p, JN, JG)
same_get('/api/staff/safety-gear', SN, SG, 'staff safety gear')

res = {}
for base, jar, sj, lab in [(N, JN, SN, 'node'), (G, JG, SG, 'go')]:
    r = res[lab] = []
    today = call(base, 'GET', '/api/staff/mod?days=1', jar=jar)[1]['days'][0]['day']
    D = lambda n: (datetime.date.fromisoformat(today) + datetime.timedelta(days=n)).isoformat()
    # ---- fire and safety gear
    GA = lambda body, j=jar: S(call(base, 'POST', '/api/staff/safety-gear', body, jar=j))
    r.append(GA({'name': 'X', 'kind': 'extinguisher'}, sj)); r.append(GA({'name': ' ', 'kind': 'extinguisher'})); r.append(GA({'name': 'X', 'kind': 'hose'}))
    r.append(GA({'name': 'X', 'kind': 'aed', 'expires': '2026-02-30'})); r.append(GA({'name': 'X', 'kind': 'aed', 'everyDays': 0}))
    r.append(GA({'name': ' Kitchen extinguisher ', 'kind': 'extinguisher', 'location': 'Line', 'expires': D(200)}))
    r.append(GA({'name': 'First-aid kit', 'kind': 'first_aid', 'location': 'Office', 'notes': 'Restock burn gel'}))
    r.append(GA({'name': 'AED', 'kind': 'aed', 'location': 'Host stand', 'expires': D(10)}))
    r.append(GA({'name': 'Eyewash', 'kind': 'eyewash', 'location': 'Dish', 'everyDays': 14}))
    r.append(GA({'name': 'Old pads', 'kind': 'other', 'expires': D(-2)}))
    ext = q(lab, "SELECT id FROM safety_gear WHERE kind = 'extinguisher'"); kit = q(lab, "SELECT id FROM safety_gear WHERE kind = 'first_aid'")
    aed = q(lab, "SELECT id FROM safety_gear WHERE kind = 'aed'"); eye = q(lab, "SELECT id FROM safety_gear WHERE kind = 'eyewash'")
    r.append(S(call(base, 'GET', '/api/staff/safety-gear', jar=sj)))
    C = lambda gid, body, j=sj: S(call(base, 'POST', f'/api/staff/safety-gear/{gid}/check', body, jar=j))
    r.append(C(ext, {})); r.append(C(kit, {'ok': False})); r.append(C(kit, {'ok': False, 'note': ' Out of bandages '})); r.append(C(99999, {}))
    r.append(C(eye, {'ok': True, 'note': 'Flushed'}))
    own(lab, f"UPDATE safety_checks SET at = '{ts(-20 * 1440)}' WHERE gear_id = {eye}")
    r.append(C(aed, {}))
    own(lab, f"UPDATE safety_checks SET at = '{ts(-28 * 1440)}' WHERE gear_id = {aed}")
    r.append(S(call(base, 'GET', '/api/staff/safety-gear', jar=sj)))
    r.append(S(call(base, 'GET', f'/api/staff/safety-gear/{kit}/checks', jar=sj)))
    r.append(C(kit, {'note': 'Restocked'}))
    r.append(call(base, 'PUT', f'/api/staff/safety-gear/{eye}', {'name': 'Eyewash station', 'kind': 'eyewash', 'location': 'Dish pit', 'expires': None}, jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/safety-gear/{eye}', {'name': 'x', 'kind': 'eyewash'}, jar=sj)[0])
    r.append(call(base, 'DELETE', f'/api/staff/safety-gear/{aed}', jar=jar)); r.append(call(base, 'DELETE', f'/api/staff/safety-gear/{aed}', jar=jar)); r.append(C(aed, {}))
    r.append(S(call(base, 'GET', '/api/staff/safety-gear', jar=jar)))
    # ---- delivery app payouts
    A = lambda body, j=jar: S(call(base, 'POST', '/api/staff/delivery-apps', body, jar=j))
    r.append(A({'name': 'DoorDash'}, sj)); r.append(A({'name': ''})); r.append(A({'name': 'X', 'commissionPct': 60}))
    r.append(A({'name': ' DoorDash ', 'commissionPct': 15})); r.append(A({'name': 'doordash'})); r.append(A({'name': 'Uber Eats', 'commissionPct': 30})); r.append(A({'name': 'Grubhub', 'commissionPct': 20.5}))
    dd = q(lab, "SELECT id FROM delivery_apps WHERE name = 'DoorDash'"); ue = q(lab, "SELECT id FROM delivery_apps WHERE name = 'Uber Eats'"); gh = q(lab, "SELECT id FROM delivery_apps WHERE name = 'Grubhub'")
    I = lambda aid, rows, j=jar: S(call(base, 'POST', f'/api/staff/delivery-apps/{aid}/orders', {'rows': rows}, jar=j))
    r.append(I(dd, [])); r.append(I(dd, [{'ref': 'A1', 'day': D(-1)}])); r.append(I(dd, [{'ref': '', 'day': D(-1), 'subtotalCents': 100}])); r.append(I(dd, [{'ref': 'A1', 'day': 'yesterday', 'subtotalCents': 100}]))
    r.append(I(dd, [{'ref': 'A1', 'day': D(-1), 'subtotalCents': 100}], sj)); r.append(I(99999, [{'ref': 'A1', 'day': D(-1), 'subtotalCents': 100}]))
    rows = [{'ref': 'A1', 'day': D(-3), 'subtotalCents': 4000, 'taxCents': 320, 'tipCents': 500, 'commissionCents': 600, 'feesCents': 30},
            {'ref': 'A2', 'day': D(-2), 'subtotalCents': 2500, 'taxCents': 200, 'commissionCents': 500, 'feesCents': 30},
            {'ref': 'A3', 'day': D(-2), 'subtotalCents': 1800, 'taxCents': 144, 'tipCents': 300, 'commissionCents': 270, 'adjustCents': -900},
            {'ref': 'A1', 'day': D(-3), 'subtotalCents': 1, 'taxCents': 0},
            {'ref': 'A9', 'day': D(-40), 'subtotalCents': 1000, 'commissionCents': 150},
            {'ref': 'A10', 'day': D(-20), 'subtotalCents': 3000, 'commissionCents': 450, 'tipCents': 200}]
    r.append(I(dd, rows)); r.append(I(dd, rows[:2]))
    r.append(I(ue, [{'ref': 'U1', 'day': D(-1), 'subtotalCents': 3333, 'commissionCents': 1000}, {'ref': 'U2', 'day': D(0), 'subtotalCents': 1234, 'taxCents': 99, 'commissionCents': 370, 'feesCents': 199}]))
    r.append(S(call(base, 'GET', '/api/staff/delivery-apps', jar=jar))); r.append(S(call(base, 'GET', '/api/staff/delivery-apps?days=60', jar=jar))); r.append(call(base, 'GET', '/api/staff/delivery-apps', jar=sj)[0])
    r.append(S(call(base, 'GET', f'/api/staff/delivery-apps/{dd}/orders', jar=jar))); r.append(S(call(base, 'GET', f'/api/staff/delivery-apps/{dd}/orders?from={D(-60)}&to={D(-10)}', jar=jar)))
    P = lambda aid, body: S(call(base, 'POST', f'/api/staff/delivery-apps/{aid}/payouts', body, jar=jar))
    r.append(P(dd, {'from': D(-1), 'to': D(-3), 'amountCents': 1})); r.append(P(dd, {'from': D(-100), 'to': D(-3), 'amountCents': 1})); r.append(P(dd, {'from': '2026-02-30', 'to': D(-3), 'amountCents': 1}))
    r.append(P(dd, {'from': D(-7), 'to': D(-1), 'amountCents': 6894, 'receivedOn': D(0), 'ref': ' PO-77 ', 'note': 'Weekly'}))
    r.append(P(dd, {'from': D(-1), 'to': D(3), 'amountCents': 1}))
    r.append(P(dd, {'from': D(-21), 'to': D(-15), 'amountCents': 2750}))
    r.append(P(ue, {'from': D(-1), 'to': D(0), 'amountCents': 2400}))
    r.append(P(gh, {'from': D(-7), 'to': D(-1), 'amountCents': 0}))
    r.append(S(call(base, 'GET', '/api/staff/delivery-payouts', jar=jar))); r.append(S(call(base, 'GET', f'/api/staff/delivery-payouts?appId={ue}', jar=jar)))
    r.append(S(call(base, 'GET', '/api/staff/delivery-apps', jar=jar)))
    a3 = q(lab, f"SELECT id FROM app_orders WHERE ref = 'A3' AND app_id = {dd}")
    r.append(call(base, 'DELETE', f'/api/staff/delivery-apps/{ue}/orders/{a3}', jar=jar)); r.append(call(base, 'DELETE', f'/api/staff/delivery-apps/{dd}/orders/{a3}', jar=jar))
    r.append(S(call(base, 'GET', f'/api/staff/delivery-payouts?appId={dd}', jar=jar)))
    gp = q(lab, f'SELECT id FROM app_payouts WHERE app_id = {gh}')
    r.append(call(base, 'DELETE', f'/api/staff/delivery-payouts/{gp}', jar=jar)); r.append(call(base, 'DELETE', f'/api/staff/delivery-payouts/{gp}', jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/delivery-apps/{ue}', {'name': 'DoorDash', 'commissionPct': 30}, jar=jar)); r.append(call(base, 'PUT', f'/api/staff/delivery-apps/{ue}', {'name': 'Uber Eats', 'commissionPct': 25}, jar=jar))
    r.append(call(base, 'DELETE', f'/api/staff/delivery-apps/{gh}', jar=jar)); r.append(call(base, 'DELETE', f'/api/staff/delivery-apps/{gh}', jar=jar))
    r.append(S(call(base, 'GET', '/api/staff/delivery-apps', jar=jar))); r.append(S(call(base, 'GET', f'/api/staff/delivery-apps/{ue}/orders', jar=jar)))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
