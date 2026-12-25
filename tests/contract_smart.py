"""smart.js vs smart.go: pay by bank, dish photos, catering, auto schedule, barcodes, cook timers, price comparison,
review themes, safe log. Needs NODE_DB / PG like contract_growth.py."""
import os, sqlite3, subprocess, time
from contractlib import *
import freshkit; freshkit.ensure()  # fresh_data.py history, when the servers only had first-run setup
NODE_DB = os.environ.get('NODE_DB', os.environ.get('DATA', '/tmp/bhm') + '/buzzhub.db')  # DATA / PGDB as in tablekit.py
PG = os.environ.get('PG', '-h /tmp -p 54329 -U buzzhub -d ' + os.environ.get('PGDB', 'merged')).split()
def node_sql(q):
    db = sqlite3.connect(NODE_DB, timeout=10); rows = db.execute(q).fetchall(); db.commit(); db.close(); return rows
def pg_sql(q):
    return [r.split('|') for r in subprocess.run(['psql', *PG, '-tAc', q], capture_output=True, text=True).stdout.split('\n') if r]
def both_sql(q): node_sql(q); pg_sql(q)
def same_rows(label, q):
    a = [[('' if v is None else str(v)) for v in r] for r in node_sql(q)]; b = pg_sql(q)
    check(label, a == b, (a, b))
def strip(v, drop):
    if isinstance(v, dict): return {k: strip(x, drop) for k, x in v.items() if k not in drop}
    if isinstance(v, list): return [strip(x, drop) for x in v]
    return v
def setting(k, v): both_sql(f"INSERT INTO settings (key, value) VALUES ('{k}', '{v}') ON CONFLICT(key) DO UPDATE SET value = excluded.value")

jn, jg = '/tmp/j3m_n', '/tmp/j3m_g'
login(N, '8642', jn); login(G, '8642', jg)
sn, sg = '/tmp/j3ms_n', '/tmp/j3ms_g'
login(N, '5791', sn); login(G, '5791', sg)

setting('safe_two_person', '0')
both_sql("UPDATE payments SET pay_token = 'payTOKpayTOKpayTOKpay1' WHERE id = 1")

gets = ['/api/staff/bank-payments', '/api/public/item-photo/1', '/api/public/item-photo/x', '/api/staff/catering-packages', '/api/public/catering',
        '/api/staff/schedule/auto', '/api/staff/schedule/auto?week=2026-11-30', '/api/staff/schedule/auto?week=2026-11-23', '/api/staff/ingredients/by-barcode/ab%20c!d',
        '/api/staff/count-list', '/api/staff/cook-times', '/api/staff/price-compare', '/api/staff/review-themes', '/api/staff/review-themes?days=3',
        '/api/staff/review-themes?days=400', '/api/staff/safe', '/api/staff/menu']
for p in gets:
    a, b = same_get(p, jn, jg)
    if a[0] >= 400 or p.startswith('/api/public/item-photo'): check(f'{p}: same error', a == b, (a[0], b[0], a[1], b[1]))
    elif p != '/api/staff/menu':
        x, y = strip(a[1], {'at', 'created_at'}), strip(b[1], {'at', 'created_at'})
        check(f'{p}: same values', x == y, (x, y))
for p in ['/api/staff/menu']:
    a, b = call(N, 'GET', p, jar=jn), call(G, 'GET', p, jar=jg)
    if a[0] == b[0] == 200:
        ph = lambda m: sorted((i['id'], i.get('photo')) for i in (m if isinstance(m, list) else m.get('items', [])) if isinstance(i, dict) and 'id' in i)
        check(f'{p}: same photos', ph(a[1]) == ph(b[1]), (ph(a[1]), ph(b[1])))
for p in ['/api/staff/safe', '/api/staff/price-compare', '/api/staff/schedule/auto', '/api/staff/catering-packages']:
    a, b = call(N, 'GET', p, jar=sn), call(G, 'GET', p, jar=sg)
    check(f'{p} as staff: same answer', a == b, (a, b))
a, b = call(N, 'GET', '/api/staff/cook-times', jar=sn), call(G, 'GET', '/api/staff/cook-times', jar=sg)
check('cook times as staff: same', a == b, (a, b))

def same_answers(steps, loose=()):
    for label, m, p, body, staff in steps:
        a = call(N, m, p, body, jar=sn if staff else jn); b = call(G, m, p, body, jar=sg if staff else jg)
        if label in loose: check(f'{label}: same status/fields', a[0] == b[0] and not diff(shape(a[1]), shape(b[1])), (a, b))
        else: check(f'{label}: same answer', a == b, (a, b))

future = time.strftime('%Y-%m-%d', time.gmtime(time.time() + 10 * 86400))
same_answers([
    ('bank bad token', 'POST', '/api/pay/nope/bank', {}, False),
    ('bank unknown token', 'POST', '/api/pay/payTOKpayTOKpayTOKpay9/bank', {}, False),
    ('bank paid', 'POST', '/api/pay/payTOKpayTOKpayTOKpay1/bank', {}, False),
    ('show photo bad', 'PUT', '/api/staff/menu/1/show-photo', {'show': 'yes'}, False),
    ('show photo', 'PUT', '/api/staff/menu/1/show-photo', {'show': False}, False),
    ('show photo staff', 'PUT', '/api/staff/menu/1/show-photo', {'show': True}, True),
    ('pkg bad', 'POST', '/api/staff/catering-packages', {'name': '', 'priceCents': -1, 'unit': 'tray'}, False),
    ('pkg add', 'POST', '/api/staff/catering-packages', {'name': ' Taco bar ', 'priceCents': 1500, 'unit': 'person', 'minQty': 10, 'serves': None}, False),
    ('pkg edit', 'PUT', '/api/staff/catering-packages/1', {'name': 'Burger tray', 'priceCents': 9000, 'unit': 'each', 'active': True}, False),
    ('cater invalid', 'POST', '/api/public/catering', {'name': 'A', 'email': 'nope', 'phone': '1', 'when': 'soon', 'fulfillment': 'boat', 'items': []}, False),
    ('cater too soon', 'POST', '/api/public/catering', {'name': 'Ann Lee', 'email': 'ann@example.com', 'phone': '5550001111', 'when': '2026-01-01 12:00', 'fulfillment': 'pickup', 'items': [{'id': 1, 'qty': 1}]}, False),
    ('cater no address', 'POST', '/api/public/catering', {'name': 'Ann Lee', 'email': 'ann@example.com', 'phone': '5550001111', 'when': f'{future} 12:00', 'fulfillment': 'delivery', 'address': 'x', 'items': [{'id': 1, 'qty': 1}]}, False),
    ('cater gone pkg', 'POST', '/api/public/catering', {'name': 'Ann Lee', 'email': 'ann@example.com', 'phone': '5550001111', 'when': f'{future} 12:00', 'fulfillment': 'pickup', 'items': [{'id': 999, 'qty': 1}]}, False),
    ('barcode bad', 'PUT', '/api/staff/ingredients/1/barcode', {'code': 'a b'}, False),
    ('barcode set', 'PUT', '/api/staff/ingredients/1/barcode', {'code': ' 0123456789 '}, False),
    ('barcode dup', 'PUT', '/api/staff/ingredients/2/barcode', {'code': '0123456789'}, False),
    ('barcode lookup', 'GET', '/api/staff/ingredients/by-barcode/0123456789', None, False),
    ('cook bad', 'PUT', '/api/staff/menu/1/cook', {'minutes': 999}, False),
    ('cook set', 'PUT', '/api/staff/menu/1/cook', {'minutes': 12}, False),
    ('cook times', 'GET', '/api/staff/cook-times', None, True),
    ('quote bad', 'POST', '/api/staff/price-compare/quote', {'ingredientId': 1, 'supplierId': 2, 'cents': -5}, False),
    ('quote', 'POST', '/api/staff/price-compare/quote', {'ingredientId': 1, 'supplierId': 2, 'cents': 175.5}, False),
    ('switch', 'POST', '/api/staff/price-compare/switch', {'ingredientId': 2, 'supplierId': 2}, False),
    ('safe bad', 'POST', '/api/staff/safe', {'kind': 'steal', 'amountCents': 1.5}, False),
    ('safe negative', 'POST', '/api/staff/safe', {'kind': 'drop', 'amountCents': -100}, False),
    ('safe adjust no note', 'POST', '/api/staff/safe', {'kind': 'adjust', 'amountCents': -100}, False),
    ('safe drop', 'POST', '/api/staff/safe', {'kind': 'drop', 'amountCents': 20000}, False),
    ('safe adjust', 'POST', '/api/staff/safe', {'kind': 'adjust', 'amountCents': -500, 'note': 'coins'}, False),
    ('safe count', 'POST', '/api/staff/safe', {'kind': 'count', 'amountCents': 12345}, False),
    ('safe staff', 'POST', '/api/staff/safe', {'kind': 'count', 'amountCents': 1}, True),
    ('schedule bad', 'POST', '/api/staff/schedule/auto', {'shifts': []}, False),
    ('schedule add', 'POST', '/api/staff/schedule/auto', {'shifts': [{'userId': 2, 'date': '2026-12-07', 'start': '10:00', 'end': '16:00'}, {'userId': 2, 'date': '2026-12-08', 'start': '16:00', 'end': '10:00'}, {'userId': 999, 'date': '2026-12-08', 'start': '10:00', 'end': '12:00', 'area': 'Bar'}]}, False),
    ('schedule week', 'GET', '/api/staff/schedule/auto?week=2026-12-07', None, False),
], loose=())
cater = {'name': 'Ann Lee', 'email': 'ann@example.com', 'phone': '5550001111', 'when': f'{future} 18:30', 'fulfillment': 'delivery', 'address': '12 Long Street', 'notes': 'Ring twice', 'items': [{'id': 1, 'qty': 2}]}
a, b = call(N, 'POST', '/api/public/catering', cater), call(G, 'POST', '/api/public/catering', cater)
check('catering order: both ok', a[0] == b[0] and set(a[1]) == set(b[1]), (a, b))
same_rows('catering invoice the same', "SELECT title, customer_name, email, phone, event_date, substr(event_notes, 1, 33), substr(event_notes, 35), length(event_notes), lines, CAST(tax_rate * 1000 AS INTEGER), CAST(deposit_pct AS INTEGER), fee_cents, status, source, due_date FROM invoices ORDER BY id DESC LIMIT 1")
same_rows('packages the same', "SELECT name, description, price_cents, unit, min_qty, serves, active FROM catering_packages ORDER BY id")
same_rows('safe log the same', "SELECT kind, amount_cents, expected_cents, note, user_id, witness_id FROM safe_log ORDER BY id")
same_rows('prices the same', "SELECT ingredient_id, supplier_id, CAST(cost_cents * 10 AS INTEGER), source FROM ingredient_prices ORDER BY ingredient_id, supplier_id")
same_rows('ingredients the same', "SELECT id, supplier_id, CAST(cost_cents * 10 AS INTEGER), barcode FROM ingredients ORDER BY id")
same_rows('schedule the same', "SELECT user_id, start_local, end_local, role_note FROM schedule ORDER BY id DESC LIMIT 3")
same_rows('menu flags the same', "SELECT id, show_photo, cook_minutes FROM menu_items ORDER BY id")
for act in ['catering.package', 'catering.online', 'price.quote', 'price.switch', 'safe.drop', 'safe.adjust', 'safe.count', 'schedule.auto']:
    same_rows(f'audit {act} the same', f"SELECT user_name, detail FROM audit WHERE action = '{act}' ORDER BY id DESC LIMIT 2")
a, b = call(N, 'GET', '/api/staff/safe', jar=jn), call(G, 'GET', '/api/staff/safe', jar=jg)
check('safe after moves: same values', strip(a[1], {'at'}) == strip(b[1], {'at'}), (a, b))
a, b = call(N, 'GET', '/api/staff/price-compare', jar=jn), call(G, 'GET', '/api/staff/price-compare', jar=jg)
check('price compare after quote: same values', strip(a[1], {'at'}) == strip(b[1], {'at'}), (a, b))

# two-person safe
setting('safe_two_person', '1')
same_answers([
    ('witness missing', 'POST', '/api/staff/safe', {'kind': 'drop', 'amountCents': 100}, False),
    ('witness wrong', 'POST', '/api/staff/safe', {'kind': 'drop', 'amountCents': 100, 'witnessPin': '0000'}, False),
    ('witness self', 'POST', '/api/staff/safe', {'kind': 'drop', 'amountCents': 100, 'witnessPin': '8642'}, False),
    ('witness ok', 'POST', '/api/staff/safe', {'kind': 'count', 'amountCents': 100, 'witnessPin': '5791'}, False),
    ('safe needs witness', 'GET', '/api/staff/safe', None, False),
], loose=('safe needs witness',))
same_rows('audit safe.count witness the same', "SELECT user_name, detail FROM audit WHERE action = 'safe.count' ORDER BY id DESC LIMIT 1")
setting('safe_two_person', '0')
setting('safe_log_enabled', '0')
same_answers([('safe off', 'GET', '/api/staff/safe', None, False), ('safe off post', 'POST', '/api/staff/safe', {'kind': 'count', 'amountCents': 1}, False)])
setting('safe_log_enabled', '1')
setting('catering_online', '0')
a, b = call(N, 'POST', '/api/public/catering', cater), call(G, 'POST', '/api/public/catering', cater)
check('catering closed: same answer', a == b, (a, b))
setting('catering_online', '1')
setting('schedule_by_area', '1')
done()
