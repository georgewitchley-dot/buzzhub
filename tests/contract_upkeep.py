"""upkeep.js vs upkeep.go (round 28): staff birthdays and anniversaries, equipment downtime that 86s linked dishes,
quoted versus actual waits, delivery check-in problems and supplier credits, lost and found photos,
missed temperature checks, and the lineup additions."""
import re, datetime
from contractlib import *
from tablekit import *

JN, JG, SN, SG = '/tmp/j28_n', '/tmp/j28_g', '/tmp/j28_sn', '/tmp/j28_sg'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Cy Cook', 'role': 'staff', 'pin': '5793'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Bo Host', 'role': 'staff', 'pin': '5794'}, jar=jar)
login(N, '5793', SN); login(G, '5793', SG)

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql_node, sql_go=None):
    """Change only this backend's database (NODE_VS_NODE=1 runs the Node SQL on both)."""
    if lab == 'node': sqlite(sql_node)
    else: pg(sql_node if os.environ.get('NODE_VS_NODE') else (sql_go or sql_node))

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'at', 'since', 'userId', 'poId', 'creditId', 'resolvedAt', 'downAt', 'upAt', 'guestId', 'updatedAt')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
def S(r): return (r[0], strip(r[1]))

today = datetime.date.today()
md = lambda d: d.strftime('%m-%d')
PNG = 'data:image/png;base64,iVBORw0KGgo='

GETS = ['/api/staff/celebrations', '/api/staff/celebrations?days=0', '/api/staff/celebrations?days=60', '/api/staff/equipment-down', '/api/staff/equipment/99999/downtime',
        '/api/staff/wait-accuracy', '/api/staff/wait-accuracy?days=500', '/api/staff/delivery-issues', '/api/staff/delivery-issues?status=all',
        '/api/staff/purchase-orders/99999/issues', '/api/staff/office/lost-photos', '/api/staff/temps/overdue']
for p in GETS: same_get(p, JN, JG)
for p in ['/api/staff/celebrations', '/api/staff/equipment-down', '/api/staff/wait-accuracy', '/api/staff/delivery-issues', '/api/staff/temps/overdue']:
    same_get(p, SN, SG, f'staff {p}')

res = {}
for base, jar, sj, lab in [(N, JN, SN, 'node'), (G, JG, SG, 'go')]:
    r = res[lab] = []
    cy = q(lab, "SELECT id FROM users WHERE name = 'Cy Cook'"); bo = q(lab, "SELECT id FROM users WHERE name = 'Bo Host'")
    # ---- birthdays and anniversaries
    C = lambda uid, body, j=jar: call(base, 'PUT', f'/api/staff/celebrations/{uid}', body, jar=j)
    r.append(C(cy, {'birthday': md(today), 'hiredOn': None}, sj))
    r.append(C(cy, {'birthday': '02-30', 'hiredOn': None}))
    r.append(C(cy, {'birthday': '13-01', 'hiredOn': None}))
    r.append(C(cy, {'birthday': None, 'hiredOn': '2020-02-30'}))
    r.append(C(cy, {'birthday': None, 'hiredOn': (today + datetime.timedelta(days=3)).isoformat()}))
    r.append(C(cy, {'birthday': None}))
    r.append(C(99999, {'birthday': None, 'hiredOn': None}))
    r.append(C('abc', {'birthday': None, 'hiredOn': None}))
    r.append(C(cy, {'birthday': md(today), 'hiredOn': today.replace(year=today.year - 3).isoformat()}))
    r.append(C(bo, {'birthday': md(today + datetime.timedelta(days=5)), 'hiredOn': (today - datetime.timedelta(days=200)).isoformat()}))
    r.append(C(1, {'birthday': '02-29', 'hiredOn': None}))
    r.append(S(call(base, 'GET', '/api/staff/celebrations', jar=jar)))
    r.append(S(call(base, 'GET', '/api/staff/celebrations?days=3', jar=sj)))
    r.append(S(call(base, 'GET', '/api/staff/celebrations?days=60', jar=jar)))
    # ---- equipment downtime
    for nm in ['Fryer', 'Grill']: call(base, 'POST', '/api/staff/equipment', {'name': nm, 'location': 'Line'}, jar=jar)
    fry = q(lab, "SELECT id FROM equipment WHERE name = 'Fryer'"); gri = q(lab, "SELECT id FROM equipment WHERE name = 'Grill'")
    i1, i2, i3 = [q(lab, f'SELECT id FROM menu_items ORDER BY id LIMIT 1 OFFSET {i}') for i in range(3)]
    own(lab, f'UPDATE menu_items SET stock = 12 WHERE id = {i1}')
    own(lab, f'UPDATE menu_items SET stock = 0 WHERE id = {i3}')
    r.append(call(base, 'PUT', f'/api/staff/equipment/{fry}/items', {'itemIds': [i1, i2]}, jar=sj))
    r.append(S(call(base, 'PUT', f'/api/staff/equipment/{fry}/items', {'itemIds': [i1, i2, i3, 99999]}, jar=jar)))
    r.append(S(call(base, 'PUT', f'/api/staff/equipment/{gri}/items', {'itemIds': [i2]}, jar=jar)))
    r.append(call(base, 'PUT', '/api/staff/equipment/99999/items', {'itemIds': []}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/equipment/{fry}/up', {}, jar=sj))
    r.append(S(call(base, 'POST', f'/api/staff/equipment/{fry}/down', {'note': ' Thermostat '}, jar=sj)))
    r.append(call(base, 'POST', f'/api/staff/equipment/{fry}/down', {}, jar=sj))
    r.append(S(call(base, 'POST', f'/api/staff/equipment/{gri}/down', {}, jar=jar)))
    r.append([q(lab, f'SELECT COALESCE(stock, -1) FROM menu_items WHERE id = {i}') for i in (i1, i2, i3)])
    r.append(q(lab, f"SELECT COUNT(*) FROM equipment_events WHERE equipment_id = {fry} AND status = 'open'"))
    r.append(S(call(base, 'GET', '/api/staff/equipment-down', jar=sj)))
    c, d = call(base, 'GET', '/api/staff/huddle/lineup', jar=jar); r.append((c, strip({k: d.get(k) for k in ('eightySixed', 'celebrations', 'equipmentDown')})))
    c, d = call(base, 'POST', '/api/auth/timecard', {'pin': '5793'}, ip='10.28.0.1'); r.append((c, strip((d.get('extra') or {}).get('lineup'))))
    own(lab, f"UPDATE equipment_downtime SET down_at = datetime('now', '-95 minutes') WHERE equipment_id = {fry}",
        f"UPDATE equipment_downtime SET down_at = now() - interval '95 minutes' WHERE equipment_id = {fry}")
    r.append(S(call(base, 'POST', f'/api/staff/equipment/{fry}/up', {'fixNote': 'New thermostat', 'costCents': 18500}, jar=sj)))
    r.append([q(lab, f'SELECT COALESCE(stock, -1) FROM menu_items WHERE id = {i}') for i in (i1, i2, i3)])
    r.append(q(lab, f'SELECT COUNT(*) FROM equipment_holds WHERE equipment_id = {gri}'))
    r.append(S(call(base, 'POST', f'/api/staff/equipment/{gri}/up', {'fixNote': 'Igniter', 'costCents': 4000}, jar=jar)))
    r.append([q(lab, f'SELECT COALESCE(stock, -1) FROM menu_items WHERE id = {i}') for i in (i1, i2, i3)])
    r.append(S(call(base, 'GET', f'/api/staff/equipment/{fry}/downtime', jar=sj)))
    r.append(S(call(base, 'GET', f'/api/staff/equipment/{gri}/downtime', jar=jar)))
    r.append(call(base, 'POST', '/api/staff/equipment/99999/down', {}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/equipment/{fry}/up', {}, jar=jar))
    r.append(q(lab, f"SELECT COUNT(*) FROM equipment_events WHERE equipment_id = {fry} AND status = 'open'"))
    # ---- quoted versus actual waits
    gids = []
    for nm, size in [('Lee', 2), ('Kim', 4), ('Ray', 7), ('Ada', 3)]:
        c, d = call(base, 'POST', '/api/staff/guests', {'name': nm, 'partySize': size}, jar=jar if nm != 'Kim' else sj); gids.append(d['guest']['id'])
    r.append(call(base, 'POST', f'/api/staff/guests/{gids[0]}/quote', {'minutes': 241}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/guests/{gids[0]}/quote', {'minutes': 'ten'}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/guests/99999/quote', {'minutes': 10}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/guests/{gids[0]}/quote', {'minutes': 10}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/guests/{gids[0]}/quote', {'minutes': 15}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/guests/{gids[1]}/quote', {'minutes': 20}, jar=sj))
    r.append(call(base, 'POST', f'/api/staff/guests/{gids[2]}/quote', {'minutes': 30}, jar=jar))
    for gid, mins in [(gids[0], 25), (gids[1], 18), (gids[2], 31), (gids[3], 12)]:
        own(lab, f"UPDATE guests SET status = 'seated', created_at = datetime('now', '-3 hours'), seated_at = datetime('now', '-3 hours', '+{mins} minutes') WHERE id = {gid}",
            f"UPDATE guests SET status = 'seated', created_at = date_trunc('second', now()) - interval '3 hours', seated_at = date_trunc('second', now()) - interval '3 hours' + interval '{mins} minutes' WHERE id = {gid}")
    r.append(call(base, 'POST', f'/api/staff/guests/{gids[3]}/quote', {'minutes': 10}, jar=jar))
    r.append(S(call(base, 'GET', '/api/staff/wait-accuracy', jar=jar)))
    r.append(S(call(base, 'GET', '/api/staff/wait-accuracy?days=1', jar=jar)))
    r.append(call(base, 'GET', '/api/staff/wait-accuracy', jar=sj)[0])
    # ---- delivery problems and credits
    call(base, 'POST', '/api/staff/suppliers', {'name': 'Fresh Co', 'email': 'orders@fresh.example'}, jar=jar)
    sup = q(lab, "SELECT id FROM suppliers WHERE name = 'Fresh Co'")
    call(base, 'POST', '/api/staff/ingredients', {'name': 'Halibut', 'unit': 'lb', 'costCents': 1450, 'supplierId': sup}, jar=jar)
    ing = q(lab, "SELECT id FROM ingredients WHERE name = 'Halibut'")
    c, po = call(base, 'POST', '/api/staff/purchase-orders', {'supplierId': sup, 'lines': [{'ingredientId': ing, 'qty': 10, 'costCents': 1450}]}, jar=jar); poid = po.get('id')
    line = q(lab, f'SELECT id FROM po_lines WHERE po_id = {poid}')
    I = lambda body, j=jar: S(call(base, 'POST', f'/api/staff/purchase-orders/{poid}/issues', body, jar=j))
    r.append(I({'lineId': line, 'kind': 'short', 'qty': 1}, sj))
    r.append(I({'lineId': 99999, 'kind': 'short', 'qty': 1}))
    r.append(I({'lineId': line, 'kind': 'lost', 'qty': 1}))
    r.append(I({'lineId': line, 'kind': 'short', 'qty': 0}))
    r.append(I({'lineId': line, 'kind': 'damaged', 'qty': 1.5, 'note': ' Crushed box ', 'photo': PNG}))
    r.append(I({'lineId': line, 'kind': 'wrong', 'qty': 2, 'photo': 'not a picture'}))
    r.append(I({'lineId': line, 'kind': 'wrong', 'qty': 2}))
    r.append(I({'lineId': line, 'kind': 'quality', 'qty': 0.333}))
    r.append(call(base, 'POST', '/api/staff/purchase-orders/99999/issues', {'lineId': line, 'kind': 'short', 'qty': 1}, jar=jar))
    r.append(S(call(base, 'GET', f'/api/staff/purchase-orders/{poid}/issues', jar=jar)))
    r.append(S(call(base, 'GET', '/api/staff/delivery-issues', jar=jar)))
    iss = [q(lab, f'SELECT id FROM po_issues ORDER BY id LIMIT 1 OFFSET {i}') for i in range(3)]
    R = lambda i, body, j=jar: call(base, 'POST', f'/api/staff/delivery-issues/{i}/resolve', body, jar=j)
    r.append(R(iss[0], {'status': 'credited'}, sj))
    r.append(R(iss[0], {'status': 'maybe'}))
    r.append(S(R(iss[0], {'status': 'credited', 'note': 'Maria agreed', 'creditCents': 2000})))
    r.append(R(iss[0], {'status': 'declined'}))
    r.append(S(R(iss[1], {'status': 'credited'})))
    r.append(S(R(iss[2], {'status': 'declined', 'note': 'Not their fault', 'creditCents': 1})))
    r.append(R(99999, {'status': 'declined'}))
    r.append(q(lab, 'SELECT COUNT(*) FROM supplier_credits'))
    r.append([q(lab, f"SELECT amount_cents || ' ' || reason || ' ' || status FROM supplier_credits ORDER BY id LIMIT 1 OFFSET {i}") for i in range(2)])
    r.append(S(call(base, 'GET', '/api/staff/delivery-issues?status=all', jar=jar)))
    r.append(raw(base, f'/api/staff/delivery-issues/{iss[0]}/photo', jar=jar)[0])
    r.append(raw(base, f'/api/staff/delivery-issues/{iss[1]}/photo', jar=jar))
    own(lab, f"UPDATE purchase_orders SET status = 'cancelled' WHERE id = {poid}")
    r.append(I({'lineId': line, 'kind': 'short', 'qty': 1}))
    # ---- lost and found photos
    c, d = call(base, 'POST', '/api/staff/office/lost', {'description': 'Black umbrella', 'foundWhere': 'Table 4'}, jar=sj); lid = d.get('id')
    r.append(call(base, 'PUT', f'/api/staff/office/lost/{lid}/photo', {'image': 'nope'}, jar=sj))
    r.append(call(base, 'PUT', '/api/staff/office/lost/99999/photo', {'image': PNG}, jar=sj))
    r.append(call(base, 'PUT', f'/api/staff/office/lost/{lid}/photo', {'image': PNG}, jar=sj))
    r.append(call(base, 'PUT', f'/api/staff/office/lost/{lid}/photo', {'image': PNG}, jar=sj))
    r.append(len(call(base, 'GET', '/api/staff/office/lost-photos', jar=sj)[1]))
    r.append(raw(base, f'/api/staff/office/lost/{lid}/photo', jar=sj))
    r.append(call(base, 'DELETE', f'/api/staff/office/lost/{lid}/photo', jar=sj))
    r.append(call(base, 'DELETE', f'/api/staff/office/lost/{lid}/photo', jar=sj))
    # ---- missed temperature checks
    for nm in ['Walk-in', 'Freezer']: call(base, 'POST', '/api/staff/temp-units', {'name': nm, 'min': 33, 'max': 41, 'scale': 'F'}, jar=jar)
    r.append(S(call(base, 'GET', '/api/staff/temps/overdue', jar=sj)))
    r.append(call(base, 'PUT', '/api/staff/settings', {'temp_check_hours': 25}, jar=jar)[0])
    r.append(call(base, 'PUT', '/api/staff/settings', {'temp_check_hours': 4, 'celebrate_lineup': '2'}, jar=jar)[0])
    r.append(call(base, 'PUT', '/api/staff/settings', {'temp_check_hours': 4}, jar=jar)[0])
    wi = q(lab, "SELECT id FROM temp_units WHERE name = 'Walk-in'")
    r.append(call(base, 'POST', f'/api/staff/temps/{wi}', {'value': 38}, jar=sj))
    r.append(S(call(base, 'GET', '/api/staff/temps/overdue', jar=sj)))
    own(lab, f"UPDATE temp_logs SET at = datetime('now', '-5 hours', '-30 minutes') WHERE unit_id = {wi}",
        f"UPDATE temp_logs SET at = now() - interval '5 hours 30 minutes' WHERE unit_id = {wi}")
    r.append(S(call(base, 'GET', '/api/staff/temps/overdue', jar=sj)))
    # ---- the guest card on the floor
    t1 = q(lab, 'SELECT id FROM tables ORDER BY id LIMIT 1')
    r.append(call(base, 'GET', '/api/staff/tables/99999/guest', jar=sj))
    r.append(call(base, 'GET', f'/api/staff/tables/{t1}/guest', jar=sj))
    own(lab, f"UPDATE guests SET customer_id = NULL, table_id = {t1} WHERE id = {gids[0]}")
    own(lab, f"UPDATE tables SET guest_id = {gids[0]}, status = 'seated' WHERE id = {t1}")
    c, d = call(base, 'GET', f'/api/staff/tables/{t1}/guest', jar=sj); r.append((c, d.get('customerId'), d.get('guestId') == gids[0]))
    # ---- lineup with celebrations switched off
    r.append(call(base, 'PUT', '/api/staff/settings', {'celebrate_lineup': '0'}, jar=jar)[0])
    c, d = call(base, 'GET', '/api/staff/huddle/lineup', jar=jar); r.append((c, d.get('celebrations')))
    c, d = call(base, 'GET', '/api/staff/settings', jar=jar); r.append((d.get('celebrate_lineup'), d.get('temp_check_hours')))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
