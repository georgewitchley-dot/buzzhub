"""sidework.js vs sidework.go (round 29): breakage and glassware par, linen counts, the chemical safety binder,
fryer oil, meal-break compliance, staff tastings, bar bottles by weight, incident reports, sidework rotation
(and its lock-screen side), and valet / coat check tickets with the guest link."""
import re, datetime
from contractlib import *
from tablekit import *

JN, JG, SN, SG, TN, TG = '/tmp/j29_n', '/tmp/j29_g', '/tmp/j29_sn', '/tmp/j29_sg', '/tmp/j29_tn', '/tmp/j29_tg'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Ana Server', 'role': 'staff', 'pin': '5795'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Ben Busser', 'role': 'staff', 'pin': '5796'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Cal Cook', 'role': 'staff', 'pin': '5797'}, jar=jar)
login(N, '5795', SN); login(G, '5795', SG); login(N, '5796', TN); login(G, '5796', TG)

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'at', 'userId', 'wareId', 'typeId', 'bottleId', 'taskId', 'shiftId', 'guestId', 'updatedAt', 'closedAt', 'requestedAt', 'readyAt', 'outAt',
       'from', 'to', 'lastChange', 'lastTestAt', 'doneAt', 'equipmentId', 'itemId', 'photoIds', 'link', 'svg')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
def S(r): return (r[0], strip(r[1]))
# One fixed "now" for both servers. The two runs are seconds apart, and the break report shows clock-in and clock-out
# times to the minute: with a fresh now per run, a minute ticking over between the Node run and the Go run made steps
# 79-80 differ (start/end) although both servers were right.
BASE = datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)
def ts(delta_min):
    return (BASE + datetime.timedelta(minutes=delta_min)).strftime('%Y-%m-%d %H:%M:%S')

PNG = 'data:image/png;base64,iVBORw0KGgo='
PDF = 'data:application/pdf;base64,JVBERi0xLjQK'

GETS = ['/api/staff/ware', '/api/staff/breakage', '/api/staff/breakage?days=400', '/api/staff/linens', '/api/staff/chemicals', '/api/public/sds', '/api/staff/oil', '/api/staff/oil?days=0',
        '/api/staff/breaks/compliance', '/api/staff/tastings', '/api/staff/bar/bottles', '/api/staff/bar/counts', '/api/staff/bar/report', '/api/staff/incidents',
        '/api/staff/incidents?status=all', '/api/staff/claims', '/api/staff/chemicals/99999/sheet', '/api/staff/incidents/99999', '/api/c/zzz', '/api/c/' + 'a' * 24]
for p in GETS: same_get(p, JN, JG)
for p in ['/api/staff/ware', '/api/staff/breakage', '/api/staff/linens', '/api/staff/chemicals', '/api/staff/oil', '/api/staff/breaks/compliance', '/api/staff/tastings', '/api/staff/bar/bottles', '/api/staff/incidents', '/api/staff/claims']:
    same_get(p, SN, SG, f'staff {p}')

res = {}
for base, jar, sj, tj, lab in [(N, JN, SN, TN, 'node'), (G, JG, SG, TG, 'go')]:
    r = res[lab] = []
    ana = q(lab, "SELECT id FROM users WHERE name = 'Ana Server'"); ben = q(lab, "SELECT id FROM users WHERE name = 'Ben Busser'"); cal = q(lab, "SELECT id FROM users WHERE name = 'Cal Cook'")
    today = call(base, 'GET', '/api/staff/sidework', jar=jar)[1]['day']
    # ---- breakage and glassware par
    W = lambda body, j=jar: S(call(base, 'POST', '/api/staff/ware', body, jar=j))
    r.append(W({'name': 'Wine glass', 'category': 'glass', 'unitCostCents': 450, 'onHand': 60, 'par': 48}, sj))
    r.append(W({'name': 'Wine glass', 'category': 'cup', 'unitCostCents': 450, 'onHand': 60, 'par': 48}))
    r.append(W({'name': '', 'category': 'glass', 'unitCostCents': 450, 'onHand': 60, 'par': 48}))
    r.append(W({'name': ' Wine glass ', 'category': 'glass', 'unitCostCents': 450, 'onHand': 60, 'par': 48}))
    r.append(W({'name': 'wine GLASS', 'category': 'glass', 'unitCostCents': 1, 'onHand': 1, 'par': 1}))
    r.append(W({'name': 'Dinner plate', 'category': 'plate', 'unitCostCents': 900, 'onHand': 40, 'par': 0}))
    r.append(W({'name': 'Rocks glass', 'category': 'glass', 'unitCostCents': 300, 'onHand': 10, 'par': 24}))
    wg = q(lab, "SELECT id FROM ware_items WHERE name = 'Wine glass'"); dp = q(lab, "SELECT id FROM ware_items WHERE name = 'Dinner plate'"); rg = q(lab, "SELECT id FROM ware_items WHERE name = 'Rocks glass'")
    B = lambda wid, body, j=sj: call(base, 'POST', f'/api/staff/ware/{wid}/broke', body, jar=j)
    r.append(B(wg, {'qty': 0})); r.append(B(wg, {'qty': 501})); r.append(B(99999, {'qty': 1}))
    r.append(B(wg, {'qty': 6, 'note': ' Tray dropped '})); r.append(B(wg, {'qty': 7})); r.append(B(dp, {'qty': 2}, jar)); r.append(B(rg, {'qty': 40}))
    r.append(S(call(base, 'GET', '/api/staff/ware', jar=sj)))
    r.append(S(call(base, 'GET', '/api/staff/breakage', jar=jar)))
    r.append(call(base, 'PUT', f'/api/staff/ware/{dp}', {'name': 'Rocks glass', 'category': 'plate', 'unitCostCents': 900, 'onHand': 40, 'par': 0}, jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/ware/{dp}', {'name': 'Dinner plate', 'category': 'plate', 'unitCostCents': 950, 'onHand': 80, 'par': 60}, jar=jar))
    r.append(call(base, 'DELETE', f'/api/staff/ware/{rg}', jar=jar)); r.append(call(base, 'DELETE', f'/api/staff/ware/{rg}', jar=jar)); r.append(call(base, 'DELETE', f'/api/staff/ware/{dp}', jar=sj))
    r.append(S(call(base, 'GET', '/api/staff/ware', jar=jar)))
    r.append(S(call(base, 'GET', '/api/staff/breakage?days=1', jar=jar)))
    # ---- linens
    L = lambda body, j=jar: S(call(base, 'POST', '/api/staff/linens/types', body, jar=j))
    r.append(L({'name': 'Napkin', 'unitCostCents': 120, 'par': 300}, sj))
    r.append(L({'name': 'Napkin', 'unitCostCents': 120, 'par': 300})); r.append(L({'name': 'napkin', 'unitCostCents': 1, 'par': 1}))
    r.append(L({'name': 'Tablecloth', 'unitCostCents': 800, 'par': 40})); r.append(L({'name': 'Apron', 'unitCostCents': 500, 'par': 20}))
    nap = q(lab, "SELECT id FROM linen_types WHERE name = 'Napkin'"); tc = q(lab, "SELECT id FROM linen_types WHERE name = 'Tablecloth'"); ap = q(lab, "SELECT id FROM linen_types WHERE name = 'Apron'")
    D = lambda body: S(call(base, 'POST', '/api/staff/linens/drops', body, jar=jar))
    r.append(D({'lines': []})); r.append(D({'lines': [{'typeId': 99999, 'invoiced': 1, 'received': 1, 'soiled': 0}]}))
    r.append(D({'lines': [{'typeId': nap, 'invoiced': 1, 'received': 1, 'soiled': 0}, {'typeId': nap, 'invoiced': 2, 'received': 2, 'soiled': 0}]}))
    r.append(D({'lines': [{'typeId': nap, 'invoiced': -1, 'received': 1, 'soiled': 0}]}))
    r.append(D({'note': ' Tuesday ', 'lines': [{'typeId': nap, 'invoiced': 300, 'received': 288, 'soiled': 295}, {'typeId': tc, 'invoiced': 40, 'received': 41, 'soiled': 38}]}))
    r.append(D({'lines': [{'typeId': tc, 'invoiced': 40, 'received': 37, 'soiled': 40}, {'typeId': ap, 'invoiced': 20, 'received': 20, 'soiled': 19}]}))
    r.append(call(base, 'PUT', f'/api/staff/linens/types/{tc}', {'name': 'Tablecloth', 'unitCostCents': 1000, 'par': 40}, jar=jar))
    r.append(call(base, 'DELETE', f'/api/staff/linens/types/{ap}', jar=jar))
    r.append(S(call(base, 'POST', '/api/staff/linens/drops', {'lines': [{'typeId': ap, 'invoiced': 1, 'received': 1, 'soiled': 0}]}, jar=jar)))
    r.append(S(call(base, 'GET', '/api/staff/linens', jar=jar)))
    # ---- chemical safety binder
    CH = lambda body, j=jar: S(call(base, 'POST', '/api/staff/chemicals', body, jar=j))
    r.append(CH({'name': 'Degreaser'}, sj)); r.append(CH({'name': ''})); r.append(CH({'name': 'Bleach', 'hazard': 'spicy'}))
    r.append(CH({'name': 'Sanitizer', 'maker': ' Acme ', 'useFor': 'Surfaces', 'hazard': 'irritant', 'ppe': 'Gloves', 'firstAid': 'Rinse eyes for 15 minutes', 'location': 'Dish pit'}))
    r.append(CH({'name': 'Oven cleaner', 'hazard': 'corrosive'}))
    san = q(lab, "SELECT id FROM chemicals WHERE name = 'Sanitizer'"); ov = q(lab, "SELECT id FROM chemicals WHERE name = 'Oven cleaner'")
    r.append(call(base, 'PUT', f'/api/staff/chemicals/{san}/sheet', {'file': 'data:text/plain;base64,aGk='}, jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/chemicals/{san}/sheet', {'file': PDF}, jar=sj))
    r.append(call(base, 'PUT', f'/api/staff/chemicals/{san}/sheet', {'file': PDF}, jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/chemicals/{ov}/sheet', {'file': PNG}, jar=jar))
    r.append(call(base, 'PUT', '/api/staff/chemicals/99999/sheet', {'file': PNG}, jar=jar))
    r.append(raw(base, f'/api/staff/chemicals/{san}/sheet', jar=sj))
    r.append(raw(base, f'/api/public/sds/{ov}/sheet'))
    r.append(raw(base, '/api/public/sds/abc/sheet')[0])
    r.append(call(base, 'DELETE', f'/api/staff/chemicals/{ov}/sheet', jar=jar)); r.append(call(base, 'DELETE', f'/api/staff/chemicals/{ov}/sheet', jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/chemicals/{ov}', {'name': 'Oven cleaner', 'hazard': 'toxic', 'location': 'Mop closet'}, jar=jar))
    r.append(S(call(base, 'GET', '/api/staff/chemicals', jar=sj)))
    r.append(S(call(base, 'GET', '/api/public/sds')))
    c, d = call(base, 'GET', '/api/staff/chemicals-qr', jar=jar); r.append((c, d.get('link', '').endswith('/sds'), '<svg' in d.get('svg', '')))
    r.append(call(base, 'GET', '/api/staff/chemicals-qr', jar=sj)[0])
    r.append(call(base, 'DELETE', f'/api/staff/chemicals/{san}', jar=jar)); r.append(raw(base, f'/api/public/sds/{san}/sheet')[0])
    # ---- fryer oil
    for nm in ['Fryer 1', 'Flat top']: call(base, 'POST', '/api/staff/equipment', {'name': nm, 'location': 'Line'}, jar=jar)
    f1 = q(lab, "SELECT id FROM equipment WHERE name = 'Fryer 1'"); ft = q(lab, "SELECT id FROM equipment WHERE name = 'Flat top'")
    O = lambda body, j=sj: S(call(base, 'POST', '/api/staff/oil', body, jar=j))
    r.append(S(call(base, 'GET', '/api/staff/oil', jar=sj)))
    r.append(O({'equipmentId': 99999, 'kind': 'change'})); r.append(O({'equipmentId': f1, 'kind': 'boil'})); r.append(O({'equipmentId': f1, 'kind': 'test'})); r.append(O({'equipmentId': f1, 'kind': 'test', 'tpm': 61}))
    r.append(O({'equipmentId': f1, 'kind': 'test', 'tpm': 27}))
    r.append(S(call(base, 'GET', '/api/staff/oil', jar=sj)))
    r.append(O({'equipmentId': f1, 'kind': 'change', 'liters': 18, 'costCents': 6400, 'tpm': 5}))
    r.append(O({'equipmentId': f1, 'kind': 'change', 'liters': 18, 'costCents': 6400}, jar))
    r.append(O({'equipmentId': f1, 'kind': 'filter', 'liters': 3}))
    r.append(O({'equipmentId': f1, 'kind': 'test', 'tpm': 12.5}))
    r.append(O({'equipmentId': ft, 'kind': 'topup', 'liters': 2.25, 'note': ' odd but fine '}))
    own(lab, f"UPDATE oil_logs SET at = '{ts(-3 * 1440 - 30)}' WHERE kind = 'change' AND equipment_id = {f1}")
    r.append(S(call(base, 'GET', '/api/staff/oil', jar=jar)))
    r.append(call(base, 'PUT', '/api/staff/settings', {'oil_tpm_max': 9}, jar=jar)[0]); r.append(call(base, 'PUT', '/api/staff/settings', {'oil_tpm_max': 12}, jar=jar)[0])
    r.append(S(call(base, 'GET', '/api/staff/oil', jar=sj)))
    oid = q(lab, "SELECT id FROM oil_logs WHERE kind = 'filter'")
    r.append(call(base, 'DELETE', f'/api/staff/oil/{oid}', jar=sj)); r.append(call(base, 'DELETE', f'/api/staff/oil/{oid}', jar=jar)); r.append(call(base, 'DELETE', f'/api/staff/oil/{oid}', jar=jar))
    # ---- meal-break compliance
    for uid, start, mins, brk in [(ana, -2 * 1440, 7 * 60, 0), (ana, -1440, 8 * 60, 15), (ben, -1440, 9 * 60, 30), (cal, -1440, 5 * 60, 0), (ben, -3 * 1440, 6 * 60 + 30, 0), (cal, -40 * 1440, 9 * 60, 0)]:
        own(lab, f"INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) VALUES ({uid}, '{ts(start)}', '{ts(start + mins)}', {brk})")
    own(lab, f"INSERT INTO shifts (user_id, clock_in, break_minutes) VALUES ({cal}, '{ts(-60)}', 0)")
    r.append(S(call(base, 'GET', '/api/staff/breaks/compliance', jar=jar)))
    r.append(S(call(base, 'GET', '/api/staff/breaks/compliance?days=62', jar=jar)))
    r.append(call(base, 'GET', '/api/staff/breaks/compliance', jar=sj)[0])
    # ---- tastings
    T = lambda body, j=jar: S(call(base, 'POST', '/api/staff/tastings', body, jar=j))
    r.append(T({'name': 'Short rib'}, sj)); r.append(T({'name': ' '})); r.append(T({'name': 'Short rib tacos', 'notes': ' Braised 6 h ', 'priceCents': 1800})); r.append(T({'name': 'Yuzu tart', 'priceCents': None}))
    t1 = q(lab, "SELECT id FROM tastings WHERE name = 'Short rib tacos'"); t2 = q(lab, "SELECT id FROM tastings WHERE name = 'Yuzu tart'")
    V = lambda tid, body, j=sj: call(base, 'POST', f'/api/staff/tastings/{tid}/vote', body, jar=j)
    r.append(V(t1, {'taste': 6, 'look': 3, 'value': 3, 'wouldOrder': True})); r.append(V(t1, {'taste': 5, 'look': 3, 'value': 3})); r.append(V(99999, {'taste': 5, 'look': 3, 'value': 3, 'wouldOrder': True}))
    r.append(V(t1, {'taste': 5, 'look': 4, 'value': 3, 'wouldOrder': True, 'comment': ' Needs more lime '}))
    r.append(V(t1, {'taste': 4, 'look': 4, 'value': 2, 'wouldOrder': False}, tj))
    r.append(V(t1, {'taste': 5, 'look': 5, 'value': 4, 'wouldOrder': True, 'comment': 'Great'}, jar))
    r.append(V(t1, {'taste': 4, 'look': 4, 'value': 3, 'wouldOrder': True, 'comment': ' Needs more lime '}))
    r.append(S(call(base, 'GET', '/api/staff/tastings', jar=sj)))
    r.append(S(call(base, 'GET', '/api/staff/tastings', jar=jar)))
    r.append(call(base, 'POST', f'/api/staff/tastings/{t1}/close', {'decision': 'launch'}, jar=sj)); r.append(call(base, 'POST', f'/api/staff/tastings/{t1}/close', {'decision': 'maybe'}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/tastings/{t1}/close', {'decision': 'launch'}, jar=jar)); r.append(call(base, 'POST', f'/api/staff/tastings/{t1}/close', {'decision': 'drop'}, jar=jar))
    r.append(V(t1, {'taste': 1, 'look': 1, 'value': 1, 'wouldOrder': False}))
    r.append(S(call(base, 'GET', '/api/staff/tastings', jar=tj)))
    r.append(call(base, 'DELETE', f'/api/staff/tastings/{t2}', jar=jar)); r.append(call(base, 'DELETE', f'/api/staff/tastings/{t2}', jar=jar))
    # ---- bar bottles
    item = q(lab, 'SELECT id FROM menu_items ORDER BY id LIMIT 1')
    BT = lambda body, j=jar: S(call(base, 'POST', '/api/staff/bar/bottles', body, jar=j))
    vod = {'name': 'House vodka', 'sizeMl': 1000, 'fullG': 1900, 'emptyG': 600, 'costCents': 1800, 'pourMl': 44, 'itemId': item}
    r.append(BT(vod, sj)); r.append(BT({**vod, 'emptyG': 1900})); r.append(BT({**vod, 'itemId': 99999})); r.append(BT({**vod, 'sizeMl': 10}))
    r.append(BT(vod)); r.append(BT({'name': 'Gin', 'sizeMl': 750, 'fullG': 1250, 'emptyG': 500, 'costCents': 2400}))
    vb = q(lab, "SELECT id FROM bottles WHERE name = 'House vodka'"); gb = q(lab, "SELECT id FROM bottles WHERE name = 'Gin'")
    r.append(S(call(base, 'GET', '/api/staff/bar/bottles', jar=jar)))
    r.append(S(call(base, 'GET', '/api/staff/bar/report', jar=jar)))
    CN = lambda body: S(call(base, 'POST', '/api/staff/bar/counts', body, jar=jar))
    r.append(CN({'lines': []})); r.append(CN({'lines': [{'bottleId': 99999, 'full': 1}]})); r.append(CN({'lines': [{'bottleId': vb, 'full': 1}, {'bottleId': vb, 'full': 2}]}))
    r.append(CN({'note': 'Monday', 'lines': [{'bottleId': vb, 'full': 3, 'partialG': 1250}, {'bottleId': gb, 'full': 2, 'partialG': 300}]}))
    r.append(S(call(base, 'POST', '/api/staff/bar/received', {'bottleId': vb, 'qty': 6}, jar=jar))); r.append(call(base, 'POST', '/api/staff/bar/received', {'bottleId': 99999, 'qty': 1}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/bar/received', {'bottleId': vb, 'qty': 0}, jar=jar))
    r.append(S(call(base, 'GET', '/api/staff/bar/report', jar=jar)))
    r.append(CN({'lines': [{'bottleId': vb, 'full': 7, 'partialG': 925.5}, {'bottleId': gb, 'full': 1, 'partialG': 2000}]}))
    r.append(S(call(base, 'GET', '/api/staff/bar/report', jar=jar)))
    r.append(S(call(base, 'GET', '/api/staff/bar/counts', jar=jar)))
    r.append(call(base, 'PUT', f'/api/staff/bar/bottles/{gb}', {'name': 'Gin', 'sizeMl': 750, 'fullG': 1250, 'emptyG': 500, 'costCents': 2600, 'pourMl': 30, 'itemId': None}, jar=jar))
    r.append(call(base, 'DELETE', f'/api/staff/bar/bottles/{gb}', jar=jar)); r.append(call(base, 'DELETE', f'/api/staff/bar/bottles/{gb}', jar=jar))
    r.append(S(call(base, 'GET', '/api/staff/bar/bottles', jar=jar)))
    # ---- incidents
    I = lambda body, j=sj: S(call(base, 'POST', '/api/staff/incidents', body, jar=j))
    r.append(I({'kind': 'injury', 'happenedAt': 'yesterday', 'description': 'x'})); r.append(I({'kind': 'fire', 'happenedAt': f'{today}T10:00', 'description': 'x'}))
    r.append(I({'kind': 'injury', 'happenedAt': f'{today}T10:00', 'description': ' '})); r.append(I({'kind': 'injury', 'happenedAt': '2999-01-01T10:00', 'description': 'x'}))
    r.append(I({'kind': 'injury', 'happenedAt': f'{today}T10:15', 'place': ' Line ', 'description': 'Cut finger on mandoline', 'injured': 'Cal Cook', 'treatment': 'first_aid', 'witnesses': [{'name': 'Ana'}, {'name': 'Ben', 'phone': '555-0101'}]}))
    r.append(I({'kind': 'guest_injury', 'happenedAt': f'{today}T19:40', 'description': 'Slipped near the bar', 'injured': 'Guest', 'treatment': 'clinic'}, tj))
    r.append(I({'kind': 'property', 'happenedAt': f'{today}T08:00', 'description': 'Back door forced'}, jar))
    i1 = q(lab, "SELECT id FROM incidents WHERE kind = 'injury'"); i2 = q(lab, "SELECT id FROM incidents WHERE kind = 'guest_injury'")
    r.append(S(call(base, 'GET', '/api/staff/incidents', jar=sj))); r.append(S(call(base, 'GET', '/api/staff/incidents', jar=jar)))
    r.append(call(base, 'GET', f'/api/staff/incidents/{i2}', jar=sj)[0])
    r.append(call(base, 'POST', f'/api/staff/incidents/{i1}/photos', {'image': 'nope'}, jar=sj))
    for _ in range(6): r.append(call(base, 'POST', f'/api/staff/incidents/{i1}/photos', {'image': PNG}, jar=sj)[0])
    r.append(call(base, 'POST', f'/api/staff/incidents/{i1}/photos', {'image': PNG}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/incidents/{i2}/photos', {'image': PNG}, jar=sj)[0])
    pid = q(lab, f'SELECT id FROM incident_photos WHERE incident_id = {i1} ORDER BY id LIMIT 1')
    r.append(raw(base, f'/api/staff/incidents/{i1}/photos/{pid}', jar=sj)); r.append(raw(base, f'/api/staff/incidents/{i2}/photos/{pid}', jar=jar)[0]); r.append(raw(base, f'/api/staff/incidents/{i1}/photos/{pid}', jar=tj)[0])
    r.append(call(base, 'POST', f'/api/staff/incidents/{i1}/notes', {'body': 'x'}, jar=sj)[0]); r.append(S(call(base, 'POST', f'/api/staff/incidents/{i1}/notes', {'body': ' Called the insurer '}, jar=jar)))
    r.append(S(call(base, 'GET', f'/api/staff/incidents/{i1}', jar=sj)))
    r.append(call(base, 'POST', f'/api/staff/incidents/{i1}/close', {}, jar=sj)[0]); r.append(call(base, 'POST', f'/api/staff/incidents/{i1}/close', {'note': 'Back at work'}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/incidents/{i1}/close', {}, jar=jar))
    r.append(S(call(base, 'GET', '/api/staff/incidents', jar=jar))); r.append(S(call(base, 'GET', '/api/staff/incidents?status=all', jar=jar))); r.append(S(call(base, 'GET', '/api/staff/incidents?status=all', jar=sj)))
    r.append(S(call(base, 'GET', f'/api/staff/incidents/{i1}', jar=jar)))
    # ---- sidework rotation
    SW = lambda body, j=jar: S(call(base, 'POST', '/api/staff/sidework/tasks', body, jar=j))
    r.append(SW({'name': 'Roll silverware', 'shift': 'close'}, sj)); r.append(SW({'name': 'Roll silverware', 'shift': 'night'}))
    r.append(call(base, 'POST', '/api/staff/sidework/assign', {}, jar=jar))
    for nm, sh, ar in [('Roll silverware', 'close', 'Floor'), ('Stock ice', 'open', 'Bar'), ('Wipe menus', 'close', ''), ('Fill salt and pepper', 'mid', 'Floor'), ('Brew tea', 'open', '')]:
        r.append(SW({'name': nm, 'shift': sh, 'area': ar}))
    r.append(S(call(base, 'POST', '/api/staff/sidework/assign', {}, jar=jar)))
    for uid in (ana, ben):
        r.append(call(base, 'POST', '/api/staff/schedule', {'userId': uid, 'date': today, 'start': '10:00', 'end': '18:00'}, jar=jar)[0])
    own(lab, f"INSERT INTO schedule (user_id, start_local, end_local) VALUES ({ana}, '{today} 18:30', '{today} 22:00')")
    r.append(S(call(base, 'GET', '/api/staff/sidework', jar=sj)))
    r.append(S(call(base, 'POST', '/api/staff/sidework/assign', {}, jar=jar))); r.append(call(base, 'POST', '/api/staff/sidework/assign', {}, jar=sj)[0])
    r.append(S(call(base, 'GET', '/api/staff/sidework', jar=sj)))
    ice = q(lab, "SELECT id FROM sidework_tasks WHERE name = 'Stock ice'"); tea = q(lab, "SELECT id FROM sidework_tasks WHERE name = 'Brew tea'"); menus = q(lab, "SELECT id FROM sidework_tasks WHERE name = 'Wipe menus'")
    owner_of = lambda tid: q(lab, f"SELECT u.name FROM sidework_days d JOIN users u ON u.id = d.user_id WHERE d.day = '{today}' AND d.task_id = {tid}")
    anas = q(lab, f"SELECT task_id FROM sidework_days WHERE day = '{today}' AND user_id = {ana} ORDER BY task_id LIMIT 1")
    r.append(call(base, 'POST', f'/api/staff/sidework/{today}/{anas}/done', {}, jar=tj))
    r.append(call(base, 'POST', f'/api/staff/sidework/{today}/{anas}/done', {}, jar=sj))
    r.append(call(base, 'POST', f'/api/staff/sidework/{today}/{tea}/done', {'done': True}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/sidework/{today}/99999/done', {}, jar=jar)); r.append(call(base, 'POST', '/api/staff/sidework/2026-13-01/1/done', {}, jar=jar))
    r.append(S(call(base, 'POST', '/api/staff/sidework/assign', {'day': today}, jar=jar)))
    r.append(S(call(base, 'GET', f'/api/staff/sidework?day={today}', jar=jar)))
    r.append(call(base, 'PUT', f'/api/staff/sidework/{today}/{menus}', {'userId': cal}, jar=jar)); r.append(call(base, 'PUT', f'/api/staff/sidework/{today}/{menus}', {'userId': 99999}, jar=jar))
    c, d = call(base, 'POST', '/api/auth/timecard', {'pin': '5797'}, ip='10.29.0.1'); r.append((c, strip((d.get('extra') or {}).get('sidework'))))
    r.append(call(base, 'POST', '/api/auth/timecard/request', {'pin': '5797', 'kind': 'sidework_done', 'id': menus}, ip='10.29.0.1'))
    r.append(call(base, 'POST', '/api/auth/timecard/request', {'pin': '5797', 'kind': 'sidework_done', 'id': ice, 'done': False}, ip='10.29.0.1'))
    c, d = call(base, 'POST', '/api/auth/timecard', {'pin': '5797'}, ip='10.29.0.1'); r.append((c, strip((d.get('extra') or {}).get('sidework'))))
    r.append(call(base, 'POST', '/api/auth/timecard/request', {'pin': '5797', 'kind': 'sidework_done', 'id': menus, 'done': False}, ip='10.29.0.1'))
    r.append(call(base, 'PUT', f'/api/staff/sidework/{today}/{menus}', {'userId': None}, jar=jar))
    sp = q(lab, "SELECT id FROM sidework_tasks WHERE name = 'Fill salt and pepper'")
    r.append(call(base, 'DELETE', f'/api/staff/sidework/tasks/{sp}', jar=jar)); r.append(call(base, 'PUT', f'/api/staff/sidework/tasks/{tea}', {'name': 'Brew iced tea', 'shift': 'mid', 'area': 'Bar'}, jar=jar))
    r.append(S(call(base, 'GET', '/api/staff/sidework', jar=tj)))
    r.append(S(call(base, 'GET', '/api/staff/sidework?day=2026-02-30', jar=jar))); r.append(S(call(base, 'POST', '/api/staff/sidework/assign', {'day': '2001-01-01'}, jar=jar)))
    # ---- valet and coat check
    c, d = call(base, 'POST', '/api/staff/guests', {'name': 'Mia', 'partySize': 2, 'phone': '555-0199'}, jar=jar); gid = d['guest']['id']
    CL = lambda body, j=sj: S(call(base, 'POST', '/api/staff/claims', body, jar=j))
    r.append(CL({'kind': 'car', 'number': '12'})); r.append(CL({'kind': 'valet', 'number': ' '})); r.append(CL({'kind': 'valet', 'number': '12', 'guestId': 99999}))
    r.append(CL({'kind': 'valet', 'number': ' 12 ', 'guestId': gid, 'details': 'Blue Civic ABC123', 'spot': 'Lot B'}))
    r.append(CL({'kind': 'valet', 'number': '12'})); r.append(CL({'kind': 'coat', 'number': '12', 'name': 'Jo'})); r.append(CL({'kind': 'coat', 'number': '7'}))
    v12 = q(lab, "SELECT id FROM claim_tickets WHERE kind = 'valet'"); tok = q(lab, f'SELECT token FROM claim_tickets WHERE id = {v12}'); c7 = q(lab, "SELECT id FROM claim_tickets WHERE number = '7'")
    r.append(S(call(base, 'GET', '/api/staff/claims', jar=sj)))
    r.append(call(base, 'GET', f'/api/c/{tok}'))
    r.append(call(base, 'POST', f'/api/c/{tok}/request', {})); r.append(call(base, 'POST', f'/api/c/{tok}/request', {}))
    r.append(S(call(base, 'GET', f'/api/c/{tok}')))
    r.append(call(base, 'POST', f'/api/staff/claims/{v12}/status', {'status': 'gone'}, jar=sj))
    r.append(call(base, 'POST', f'/api/staff/claims/{v12}/status', {'status': 'ready', 'spot': 'Front'}, jar=sj))
    r.append(call(base, 'POST', f'/api/staff/claims/{c7}/status', {'status': 'out'}, jar=sj))
    r.append(call(base, 'POST', f'/api/staff/claims/{c7}/status', {'status': 'ready'}, jar=sj)); r.append(call(base, 'POST', '/api/staff/claims/99999/status', {'status': 'ready'}, jar=sj))
    r.append(S(call(base, 'GET', '/api/staff/claims', jar=jar)))
    c, d = call(base, 'GET', f'/api/staff/claims/{v12}/qr', jar=sj); r.append((c, f'/c/{tok}' in d.get('link', ''), '<svg' in d.get('svg', '')))
    r.append(call(base, 'POST', f'/api/staff/claims/{v12}/status', {'status': 'out'}, jar=sj))
    r.append(call(base, 'POST', f'/api/c/{tok}/request', {})); r.append(S(call(base, 'GET', f'/api/c/{tok}')))
    r.append(CL({'kind': 'valet', 'number': '12'}))
    r.append(S(call(base, 'GET', '/api/staff/claims', jar=sj)))
    c, d = call(base, 'GET', '/api/staff/settings', jar=jar); r.append(d.get('oil_tpm_max'))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
