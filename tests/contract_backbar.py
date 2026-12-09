"""backbar.js vs backbar.go (round 30): the wine cellar, draft kegs, CO2 and propane tanks, rules for staff under 18,
standing supplier orders, event order sheets, and the manager on duty (and both on the lineup)."""
import re, datetime
from contractlib import *
from tablekit import *

JN, JG, SN, SG, MN, MG = '/tmp/j30_n', '/tmp/j30_g', '/tmp/j30_sn', '/tmp/j30_sg', '/tmp/j30_mn', '/tmp/j30_mg'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Ana Server', 'role': 'staff', 'pin': '5795'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Kid Host', 'role': 'staff', 'pin': '5796'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Mo Manager', 'role': 'manager', 'pin': '5797'}, jar=jar)
login(N, '5795', SN); login(G, '5795', SG); login(N, '5797', MN); login(G, '5797', MG)

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'at', 'userId', 'wineId', 'beerId', 'itemId', 'supplierId', 'ingredientId', 'roomBookingId', 'poId', 'updatedAt', 'openedAt', 'tappedAt', 'emptiedAt', 'lastSwap', 'levelAt')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
def S(r): return (r[0], strip(r[1]))
def ts(delta_min):
    return (datetime.datetime.utcnow() + datetime.timedelta(minutes=delta_min)).strftime('%Y-%m-%d %H:%M:%S')

GETS = ['/api/staff/wines', '/api/staff/wines-open', '/api/staff/kegs', '/api/staff/tanks', '/api/staff/minors', '/api/staff/standing-orders', '/api/staff/event-sheets',
        '/api/staff/event-sheets?all=1', '/api/staff/event-sheets/99999', '/api/staff/mod?from=2026-03-01&days=3', '/api/staff/mod?days=99', '/api/staff/wines/99999/moves']
for p in GETS: same_get(p, JN, JG)
for p in ['/api/staff/wines', '/api/staff/kegs', '/api/staff/tanks', '/api/staff/minors', '/api/staff/standing-orders', '/api/staff/event-sheets', '/api/staff/mod?from=2026-03-01&days=2']:
    same_get(p, SN, SG, f'staff {p}')

res = {}
for base, jar, sj, mj, lab in [(N, JN, SN, MN, 'node'), (G, JG, SG, MG, 'go')]:
    r = res[lab] = []
    ana = q(lab, "SELECT id FROM users WHERE name = 'Ana Server'"); kid = q(lab, "SELECT id FROM users WHERE name = 'Kid Host'"); mo = q(lab, "SELECT id FROM users WHERE name = 'Mo Manager'")
    today = call(base, 'GET', '/api/staff/mod?days=1', jar=jar)[1]['days'][0]['day']
    D = lambda n: (datetime.date.fromisoformat(today) + datetime.timedelta(days=n)).isoformat()
    # ---- wine cellar
    WN = lambda body, j=jar: S(call(base, 'POST', '/api/staff/wines', body, jar=j))
    r.append(WN({'name': 'Rioja'}, sj)); r.append(WN({'name': ''})); r.append(WN({'name': 'X', 'color': 'blue'})); r.append(WN({'name': 'X', 'vintage': 1800}))
    r.append(WN({'bin': ' A12 ', 'name': ' Rioja Reserva ', 'producer': 'Muga', 'vintage': 2018, 'region': 'Rioja', 'color': 'red', 'costCents': 2200, 'priceCents': 7800, 'glassPriceCents': 1600, 'onHand': 6, 'par': 4}))
    r.append(WN({'bin': 'B1', 'name': 'Sancerre', 'vintage': 2022, 'color': 'white', 'costCents': 1800, 'priceCents': 6400, 'onHand': 2, 'par': 3}))
    r.append(WN({'bin': 'C3', 'name': 'Cava', 'color': 'sparkling', 'sizeMl': 1500, 'costCents': 900, 'priceCents': 0}))
    rio = q(lab, "SELECT id FROM wines WHERE bin = 'A12'"); san = q(lab, "SELECT id FROM wines WHERE name = 'Sancerre'"); cava = q(lab, "SELECT id FROM wines WHERE name = 'Cava'")
    r.append(S(call(base, 'GET', '/api/staff/wines', jar=jar))); r.append(S(call(base, 'GET', '/api/staff/wines', jar=sj)))
    M = lambda wid, body, j=sj: S(call(base, 'POST', f'/api/staff/wines/{wid}/move', body, jar=j))
    r.append(M(rio, {'kind': 'sold', 'qty': 1})); r.append(M(rio, {'kind': 'sold', 'qty': 0})); r.append(M(rio, {'kind': 'sold', 'qty': 9})); r.append(M(rio, {'kind': 'received', 'qty': 3}))
    r.append(M(rio, {'kind': 'broken', 'qty': 1, 'note': ' dropped '})); r.append(M(rio, {'kind': 'sold', 'qty': 1})); r.append(M(rio, {'kind': 'eaten', 'qty': 1}))
    r.append(M(rio, {'kind': 'received', 'qty': 12}, jar)); r.append(M(rio, {'kind': 'count', 'qty': 10}, jar)); r.append(M(rio, {'kind': 'count', 'qty': 0}, mj)); r.append(M(99999, {'kind': 'sold', 'qty': 1}))
    r.append(M(rio, {'kind': 'count', 'qty': 5}, jar)); r.append(M(san, {'kind': 'comp', 'qty': 1}, jar)); r.append(M(san, {'kind': 'comp', 'qty': 5}, jar))
    r.append(S(call(base, 'GET', f'/api/staff/wines/{rio}/moves', jar=jar))); r.append(call(base, 'GET', f'/api/staff/wines/{rio}/moves', jar=sj)[0])
    r.append(S(call(base, 'POST', f'/api/staff/wines/{rio}/open', {}, jar=sj))); r.append(S(call(base, 'POST', f'/api/staff/wines/{cava}/open', {}, jar=sj)))
    own(lab, f"UPDATE wine_open SET opened_at = '{ts(-3 * 1440 - 5)}' WHERE wine_id = {rio}")
    r.append(S(call(base, 'GET', '/api/staff/wines-open', jar=sj)))
    wo = q(lab, f'SELECT id FROM wine_open WHERE wine_id = {rio}')
    r.append(call(base, 'POST', f'/api/staff/wines-open/{wo}/finish', {}, jar=sj)); r.append(call(base, 'POST', f'/api/staff/wines-open/{wo}/finish', {}, jar=sj)); r.append(call(base, 'POST', '/api/staff/wines-open/99999/finish', {}, jar=sj))
    r.append(call(base, 'PUT', f'/api/staff/wines/{san}', {'bin': 'B2', 'name': 'Sancerre', 'vintage': 2023, 'color': 'white', 'costCents': 1900, 'priceCents': 6600, 'par': 1}, jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/wines/{san}', {'name': 'Sancerre'}, jar=sj)[0])
    r.append(call(base, 'DELETE', f'/api/staff/wines/{cava}', jar=jar)); r.append(call(base, 'DELETE', f'/api/staff/wines/{cava}', jar=jar)); r.append(call(base, 'POST', f'/api/staff/wines/{cava}/open', {}, jar=sj))
    r.append(S(call(base, 'GET', '/api/staff/wines', jar=jar))); r.append(S(call(base, 'GET', '/api/staff/wines-open', jar=jar)))
    # ---- kegs
    call(base, 'POST', '/api/staff/menu', {'name': 'Pint of IPA', 'category': 'Beer', 'price_cents': 700}, jar=jar)
    ipa_item = q(lab, "SELECT id FROM menu_items WHERE name = 'Pint of IPA'")
    K = lambda body, j=jar: S(call(base, 'POST', '/api/staff/kegs', body, jar=j))
    r.append(K({'name': 'IPA', 'sizeL': 58.7}, sj)); r.append(K({'name': 'IPA', 'sizeL': 1})); r.append(K({'name': 'IPA', 'sizeL': 58.7, 'itemId': 99999}))
    r.append(K({'name': ' Hazy IPA ', 'style': 'IPA', 'sizeL': 19.5, 'costCents': 16000, 'pourMl': 473, 'itemId': ipa_item, 'fullOnHand': 2, 'par': 2}))
    r.append(K({'name': 'Pilsner', 'sizeL': 58.7, 'costCents': 18000, 'fullOnHand': 0}))
    ipa = q(lab, "SELECT id FROM keg_beers WHERE style = 'IPA'"); pil = q(lab, "SELECT id FROM keg_beers WHERE name = 'Pilsner'")
    T = lambda bid, body, j=sj: S(call(base, 'POST', f'/api/staff/kegs/{bid}/tap', body, jar=j))
    r.append(T(ipa, {'line': ' '})); r.append(T(pil, {'line': '2'})); r.append(T(99999, {'line': '1'})); r.append(T(ipa, {'line': '1'}))
    own(lab, f"UPDATE keg_taps SET tapped_at = '{ts(-120)}' WHERE beer_id = {ipa}")
    own(lab, f"INSERT INTO orders (id, number, status, paid_at) VALUES (930001, 930001, 'paid', '{ts(-60)}'), (930002, 930002, 'void', '{ts(-50)}'), (930003, 930003, 'paid', '{ts(-500)}')")
    own(lab, f"INSERT INTO order_items (order_id, item_id, name, qty, price_cents) VALUES (930001, {ipa_item}, 'Pint of IPA', 12, 700), (930002, {ipa_item}, 'Pint of IPA', 5, 700), (930003, {ipa_item}, 'Pint of IPA', 9, 700)")
    r.append(S(call(base, 'GET', '/api/staff/kegs', jar=jar))); r.append(S(call(base, 'GET', '/api/staff/kegs', jar=sj)))
    r.append(call(base, 'POST', f'/api/staff/kegs/{pil}/received', {'qty': 3}, jar=sj)[0]); r.append(call(base, 'POST', f'/api/staff/kegs/{pil}/received', {'qty': 0}, jar=jar)[0])
    r.append(call(base, 'POST', f'/api/staff/kegs/{pil}/received', {'qty': 3}, jar=jar))
    r.append(T(pil, {'line': '2'})); r.append(T(ipa, {'line': '1'}))
    tap = q(lab, f'SELECT id FROM keg_taps WHERE emptied_at IS NULL AND beer_id = {pil}')
    r.append(call(base, 'DELETE', f'/api/staff/kegs/{pil}', jar=jar)); r.append(call(base, 'POST', f'/api/staff/kegs/taps/{tap}/empty', {}, jar=sj)); r.append(call(base, 'POST', f'/api/staff/kegs/taps/{tap}/empty', {}, jar=sj))
    r.append(call(base, 'POST', '/api/staff/kegs/taps/99999/empty', {}, jar=sj))
    r.append(call(base, 'PUT', f'/api/staff/kegs/{pil}', {'name': 'Pils', 'sizeL': 50, 'pourMl': 400, 'par': 1}, jar=jar))
    r.append(T(ipa, {'line': '1'}))
    r.append(S(call(base, 'GET', '/api/staff/kegs', jar=jar)))
    r.append(call(base, 'DELETE', f'/api/staff/kegs/{pil}', jar=jar))
    # ---- tanks
    TK = lambda body, j=jar: S(call(base, 'POST', '/api/staff/tanks', body, jar=j))
    r.append(TK({'name': 'CO2', 'kind': 'co2'}, sj)); r.append(TK({'name': 'CO2', 'kind': 'helium'})); r.append(TK({'name': ' ', 'kind': 'co2'}))
    r.append(TK({'name': 'Bar CO2', 'kind': 'co2', 'location': 'Keg room', 'fullOnHand': 2, 'par': 2})); r.append(TK({'name': 'Patio propane', 'kind': 'propane', 'fullOnHand': 0, 'par': 1}))
    co2 = q(lab, "SELECT id FROM tanks WHERE kind = 'co2'"); pro = q(lab, "SELECT id FROM tanks WHERE kind = 'propane'")
    r.append(S(call(base, 'POST', f'/api/staff/tanks/{pro}/swap', {}, jar=sj))); r.append(S(call(base, 'POST', f'/api/staff/tanks/{co2}/swap', {}, jar=sj)))
    own(lab, f"UPDATE tank_swaps SET at = '{ts(-20 * 1440)}' WHERE tank_id = {co2}")
    r.append(S(call(base, 'POST', f'/api/staff/tanks/{co2}/swap', {}, jar=sj))); r.append(S(call(base, 'POST', f'/api/staff/tanks/{co2}/swap', {}, jar=sj)))
    own(lab, f"UPDATE tank_swaps SET at = '{ts(-6 * 1440)}' WHERE tank_id = {co2} AND at > '{ts(-1440)}'")
    r.append(call(base, 'POST', f'/api/staff/tanks/{co2}/level', {'pct': 101}, jar=sj)); r.append(call(base, 'POST', f'/api/staff/tanks/{co2}/level', {'pct': 35}, jar=sj))
    r.append(call(base, 'POST', f'/api/staff/tanks/{pro}/received', {'qty': 2}, jar=sj)[0]); r.append(call(base, 'POST', f'/api/staff/tanks/{pro}/received', {'qty': 2}, jar=jar))
    r.append(S(call(base, 'GET', '/api/staff/tanks', jar=sj)))
    r.append(call(base, 'PUT', f'/api/staff/tanks/{pro}', {'name': 'Patio heaters', 'kind': 'propane', 'par': 3}, jar=jar)); r.append(call(base, 'DELETE', '/api/staff/tanks/99999', jar=jar))
    r.append(call(base, 'DELETE', f'/api/staff/tanks/{pro}', jar=jar)); r.append(S(call(base, 'GET', '/api/staff/tanks', jar=jar)))
    # ---- staff under 18
    y = int(today[:4])
    P = lambda uid, body, j=jar: call(base, 'PUT', f'/api/staff/minors/{uid}', body, jar=j)
    r.append(P(kid, {'birthDate': f'{y - 16}-01-01'}, sj)[0]); r.append(P(kid, {'birthDate': f'{y - 16}-02-30'})); r.append(P(kid, {'birthDate': f'{y - 30}-01-01'})); r.append(P(kid, {'birthDate': f'{y - 5}-01-01'}))
    r.append(P(99999, {'birthDate': f'{y - 16}-01-01'})); r.append(P(kid, {'birthDate': f'{y - 16}-01-01'})); r.append(P(ana, {'birthDate': f'{y - 17}-01-01'})); r.append(P(ana, {'birthDate': None}))
    call(base, 'PUT', '/api/staff/settings', {'minor_day_hours': '6', 'minor_week_hours': '10', 'minor_latest_end': '21:00'}, jar=jar)
    r.append(call(base, 'PUT', '/api/staff/settings', {'minor_latest_end': '25:00'}, jar=jar)[0])
    SC = lambda uid, d, s, e: call(base, 'POST', '/api/staff/schedule', {'userId': uid, 'date': d, 'start': s, 'end': e}, jar=jar)
    r.append(SC(kid, D(1), '14:00', '22:00')); r.append(SC(kid, D(2), '10:00', '13:00')); r.append(SC(ana, D(1), '14:00', '23:30'))
    r.append(S(call(base, 'GET', '/api/staff/minors', jar=jar))); r.append(call(base, 'GET', '/api/staff/minors', jar=sj)[0])
    # ---- standing orders
    sup = call(base, 'POST', '/api/staff/suppliers', {'name': 'Farm Co'}, jar=jar)[1]['id']
    call(base, 'POST', '/api/staff/ingredients', {'name': 'Lemons', 'unit': 'ea', 'costCents': 40}, jar=jar); call(base, 'POST', '/api/staff/ingredients', {'name': 'Limes', 'unit': 'ea', 'costCents': 30}, jar=jar)
    lem = q(lab, "SELECT id FROM ingredients WHERE name = 'Lemons'"); lim = q(lab, "SELECT id FROM ingredients WHERE name = 'Limes'")
    call(base, 'PUT', f'/api/staff/ingredients/{lem}', {'par': 50}, jar=jar); call(base, 'POST', f'/api/staff/ingredients/{lem}/count', {'qty': 20, 'mode': 'set'}, jar=jar)
    call(base, 'PUT', f'/api/staff/ingredients/{lim}', {'par': 10}, jar=jar); call(base, 'POST', f'/api/staff/ingredients/{lim}/count', {'qty': 30, 'mode': 'set'}, jar=jar)
    dow = datetime.date.fromisoformat(today).isoweekday() % 7
    SO = lambda body, j=jar: S(call(base, 'POST', '/api/staff/standing-orders', body, jar=j))
    r.append(SO({'supplierId': sup, 'name': 'Citrus', 'dow': dow, 'lines': [{'ingredientId': lem, 'qty': 40}]}, sj))
    r.append(SO({'supplierId': 99999, 'name': 'Citrus', 'dow': dow, 'lines': [{'ingredientId': lem, 'qty': 40}]})); r.append(SO({'supplierId': sup, 'name': 'Citrus', 'dow': 7, 'lines': [{'ingredientId': lem, 'qty': 40}]}))
    r.append(SO({'supplierId': sup, 'name': 'Citrus', 'dow': dow, 'lines': []})); r.append(SO({'supplierId': sup, 'name': 'Citrus', 'dow': dow, 'lines': [{'ingredientId': lem, 'qty': 1}, {'ingredientId': lem, 'qty': 2}]}))
    r.append(SO({'supplierId': sup, 'name': 'Citrus', 'dow': dow, 'lines': [{'ingredientId': 99999, 'qty': 1}]}))
    r.append(SO({'supplierId': sup, 'name': ' Citrus ', 'dow': dow, 'mode': 'fixed', 'lines': [{'ingredientId': lem, 'qty': 40}, {'ingredientId': lim, 'qty': 0}], 'notes': 'Back door'}))
    r.append(SO({'supplierId': sup, 'name': 'Top up', 'dow': (dow + 1) % 7, 'mode': 'par', 'lines': [{'ingredientId': lem, 'qty': 0}, {'ingredientId': lim, 'qty': 0}]}))
    cit = q(lab, "SELECT id FROM standing_orders WHERE name = 'Citrus'"); top = q(lab, "SELECT id FROM standing_orders WHERE name = 'Top up'")
    r.append(S(call(base, 'GET', '/api/staff/standing-orders', jar=jar)))
    r.append(S(call(base, 'POST', f'/api/staff/standing-orders/{cit}/run', {}, jar=jar))); r.append(S(call(base, 'POST', f'/api/staff/standing-orders/{top}/run', {}, jar=jar)))
    r.append(S(call(base, 'GET', '/api/staff/purchase-orders', jar=jar)))
    call(base, 'POST', f'/api/staff/ingredients/{lem}/count', {'qty': 80, 'mode': 'set'}, jar=jar)
    r.append(S(call(base, 'POST', f'/api/staff/standing-orders/{top}/run', {}, jar=jar))); r.append(call(base, 'POST', '/api/staff/standing-orders/99999/run', {}, jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/standing-orders/{top}', {'supplierId': sup, 'name': 'Top up', 'dow': 3, 'mode': 'fixed', 'lines': [{'ingredientId': lim, 'qty': 6}]}, jar=jar))
    r.append(S(call(base, 'GET', '/api/staff/standing-orders', jar=jar)))
    r.append(call(base, 'DELETE', f'/api/staff/standing-orders/{top}', jar=jar)); r.append(call(base, 'DELETE', f'/api/staff/standing-orders/{top}', jar=jar))
    # ---- event sheets
    own(lab, "INSERT INTO rooms (id, name) VALUES (930001, 'Loft')")
    own(lab, f"INSERT INTO room_bookings (id, room_id, token, name, phone, date, start_time, end_time, guests, occasion, notes, status) VALUES (930001, 930001, 'tok930001', 'Lee Party', '555-0100', '{D(2)}', '18:00', '22:00', 30, 'Retirement', 'Two vegans', 'confirmed')")
    E = lambda body, j=jar: S(call(base, 'POST', '/api/staff/event-sheets', body, jar=j))
    r.append(E({'title': 'X', 'date': today}, sj)); r.append(E({'title': '', 'date': today})); r.append(E({'title': 'X', 'date': '2026-02-30'})); r.append(E({'title': 'X', 'date': today, 'startTime': '7pm'}))
    r.append(E({'roomBookingId': 99999})); r.append(E({'title': 'X', 'date': today, 'timeline': [{'time': '25:00', 'what': 'x'}]}))
    r.append(E({'roomBookingId': 930001, 'menu': [{'course': 'Starter', 'item': 'Bruschetta', 'qty': 30}], 'timeline': [{'time': '19:00', 'what': 'Dinner'}, {'time': '18:00', 'what': 'Guests arrive'}], 'allergies': 'Two vegan'}))
    r.append(E({'roomBookingId': 930001}))
    r.append(E({'title': ' Wine dinner ', 'date': today, 'startTime': '19:00', 'endTime': '22:00', 'guests': 24, 'menu': [{'item': 'Five courses', 'note': 'paired'}], 'bar': 'Wine pairing only'}))
    r.append(E({'title': 'Old lunch', 'date': D(-3)}))
    ev = q(lab, 'SELECT id FROM event_sheets WHERE room_booking_id = 930001'); wd = q(lab, "SELECT id FROM event_sheets WHERE title = 'Wine dinner'")
    r.append(S(call(base, 'GET', '/api/staff/event-sheets', jar=sj))); r.append(S(call(base, 'GET', '/api/staff/event-sheets?all=1', jar=jar))); r.append(S(call(base, 'GET', f'/api/staff/event-sheets/{ev}', jar=sj)))
    r.append(call(base, 'PUT', f'/api/staff/event-sheets/{ev}', {'title': 'Lee retirement', 'date': D(2), 'startTime': '18:00', 'guests': 32, 'timeline': [{'time': '21:00', 'what': 'Cake'}]}, jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/event-sheets/{ev}', {'title': 'x', 'date': D(2)}, jar=sj)[0])
    r.append(call(base, 'POST', f'/api/staff/event-sheets/{ev}/status', {'status': 'done'}, jar=jar)); r.append(call(base, 'POST', f'/api/staff/event-sheets/{ev}/status', {'status': 'final'}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/event-sheets/{wd}/status', {'status': 'final'}, jar=jar))
    r.append(S(call(base, 'GET', f'/api/staff/event-sheets/{ev}', jar=jar)))
    old = q(lab, "SELECT id FROM event_sheets WHERE title = 'Old lunch'")
    r.append(call(base, 'DELETE', f'/api/staff/event-sheets/{old}', jar=jar)); r.append(call(base, 'DELETE', f'/api/staff/event-sheets/{old}', jar=jar))
    # ---- manager on duty
    r.append(S(call(base, 'GET', f'/api/staff/mod?from={D(1)}&days=2', jar=sj)))
    own(lab, f"INSERT INTO schedule (user_id, start_local, end_local) VALUES ({mo}, '{D(1)} 09:00', '{D(1)} 17:00'), (1, '{D(1)} 12:00', '{D(1)} 23:00'), ({mo}, '{D(2)} 16:00', '{D(2)} 23:00')")
    r.append(S(call(base, 'GET', f'/api/staff/mod?from={D(1)}&days=2', jar=sj)))
    r.append(S(call(base, 'PUT', f'/api/staff/mod/{D(2)}', {'open': mo}, jar=sj))); r.append(S(call(base, 'PUT', '/api/staff/mod/2026-02-30', {'open': mo}, jar=jar)))
    r.append(S(call(base, 'PUT', f'/api/staff/mod/{D(2)}', {'open': 99999}, jar=jar))); r.append(S(call(base, 'PUT', f'/api/staff/mod/{D(2)}', {'open': mo, 'close': 1}, jar=jar)))
    r.append(S(call(base, 'PUT', f'/api/staff/mod/{D(2)}', {'close': None}, jar=jar)))
    call(base, 'PUT', '/api/staff/settings', {'mod_split': '18:00'}, jar=jar)
    r.append(S(call(base, 'GET', f'/api/staff/mod?from={D(1)}&days=2', jar=jar)))
    c, d = call(base, 'GET', f'/api/staff/huddle/lineup?day={D(2)}', jar=sj); r.append((c, strip(d.get('mod')), strip(d.get('events'))))
    c, d = call(base, 'GET', f'/api/staff/huddle/lineup?day={today}', jar=sj); r.append((c, strip(d.get('mod')), strip(d.get('events'))))
    c, d = call(base, 'GET', '/api/staff/settings', jar=jar); r.append([d.get(k) for k in ('minor_day_hours', 'minor_week_hours', 'minor_latest_end', 'mod_split')])

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
