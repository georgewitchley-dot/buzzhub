"""owner.js vs owner.go: order again, tip-outs, calories, log book, equipment, auto reorder, loyalty tiers,
call server, weekly report, languages, supplier bills. Needs NODE_DB / PG like contract_growth.py."""
import os, sqlite3, subprocess, base64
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
def same_value(label, a, b, drop=()):
    x, y = strip(a, set(drop)), strip(b, set(drop))
    check(label, x == y, (x, y))

jn, jg = '/tmp/j3o_n', '/tmp/j3o_g'
login(N, '8642', jn); login(G, '8642', jg)
sn, sg = '/tmp/j3os_n', '/tmp/j3os_g'
login(N, '5791', sn); login(G, '5791', sg)
# keep both sides on the same data for things these tests create
both_sql("DELETE FROM owner_alerts")

gets = ['/api/c/orders', '/api/staff/tipouts', '/api/staff/tipouts?from=2026-10-01&to=2026-11-30', '/api/staff/tipouts?from=bad', '/api/staff/nutrition',
        '/api/staff/logbook', '/api/staff/logbook?days=3.5', '/api/staff/logbook?days=x', '/api/staff/logbook/unread', '/api/staff/logbook/1/readers',
        '/api/staff/logbook/x/readers', '/api/staff/equipment', '/api/staff/equipment/1', '/api/staff/equipment/999', '/api/c/tier', '/api/staff/customers/1/tier',
        '/api/staff/customers/999/tier', '/api/staff/table-calls', '/api/staff/weekly-report', '/api/staff/weekly-report?week=2026-11-16',
        '/api/staff/weekly-report?week=2026-10-05', '/api/public/langs', '/api/staff/supplier-bills', '/api/staff/supplier-bills?status=all',
        '/api/staff/supplier-bills?status=paid', '/api/staff/menu']
for p in gets:
    a, b = same_get(p, jn, jg)
    if a[0] >= 400: check(f'{p}: same error', a == b, (a, b))
    elif p != '/api/staff/menu': same_value(f'{p}: same values', a[1], b[1], drop=('reads',) if 'logbook' in p else ('photo', 'photo_version', 'created_at', 'paid_at', 'at') if 'bills' in p else ())
a, b = same_get('/api/staff/menu', jn, jg)
cal = lambda m: sorted((i['id'], i.get('calories')) for i in m)
check('menu calories the same', cal(a[1]) == cal(b[1]), (cal(a[1]), cal(b[1])))
for p in ['/api/staff/weekly-report', '/api/staff/supplier-bills', '/api/staff/supplier-bills.csv', '/api/staff/supplier-bills/1/photo', '/api/staff/tipouts', '/api/staff/logbook']:
    a, b = call(N, 'GET', p, jar=sn), call(G, 'GET', p, jar=sg)
    check(f'{p} as staff: same answer', a == b, (a, b))
a, b = call(N, 'GET', '/api/staff/supplier-bills.csv', jar=jn), call(G, 'GET', '/api/staff/supplier-bills.csv', jar=jg)
check('bills csv identical', a == b, (a, b))
a, b = call(N, 'GET', '/api/staff/supplier-bills/1/photo', jar=jn), call(G, 'GET', '/api/staff/supplier-bills/1/photo', jar=jg)
check('bill photo same status', a[0] == b[0], (a[0], b[0]))

def run_both(steps):
    """steps: list of (label, method, path, body, as_staff). Returns per-step (node, go) answers."""
    out = []
    for label, m, p, body, staff in steps:
        a = call(N, m, p, body, jar=sn if staff else jn); b = call(G, m, p, body, jar=sg if staff else jg)
        out.append((label, a, b))
    return out
def same_answers(steps, loose=()):
    for label, a, b in run_both(steps):
        if label in loose: check(f'{label}: same status/fields', a[0] == b[0] and not diff(shape(a[1]), shape(b[1])), (a, b))
        else: check(f'{label}: same answer', a == b, (a, b))

same_answers([
    ('tip role bad', 'PUT', '/api/staff/users/2/tip-role', {'tipRole': 'chef'}, False),
    ('tip role', 'PUT', '/api/staff/users/2/tip-role', {'tipRole': 'server'}, False),
    ('tip role as staff', 'PUT', '/api/staff/users/2/tip-role', {'tipRole': 'server'}, True),
    ('kcal', 'PUT', '/api/staff/ingredients/2/kcal', {'kcal': 150.5}, False),
    ('kcal bad', 'PUT', '/api/staff/ingredients/2/kcal', {'kcal': -1}, False),
    ('calories', 'PUT', '/api/staff/menu/1/calories', {'calories': 640}, False),
    ('calories bad', 'PUT', '/api/staff/menu/1/calories', {'calories': 1.5}, False),
    ('calories null', 'PUT', '/api/staff/menu/2/calories', {'calories': None}, False),
    ('log add', 'POST', '/api/staff/logbook', {'kind': 'incident', 'body': '  Walk-in cooler door sticks  ', 'mustRead': True}, False),
    ('log add staff', 'POST', '/api/staff/logbook', {'kind': 'note', 'body': 'Staff note', 'mustRead': True, 'audience': 'managers'}, True),
    ('log add bad', 'POST', '/api/staff/logbook', {'kind': 'gossip', 'body': ''}, False),
    ('eq add', 'POST', '/api/staff/equipment', {'name': 'Fryer 2', 'vendor': 'FryCo', 'vendorPhone': '555-0100', 'serviceEveryDays': 30, 'lastService': '2026-10-20', 'warrantyUntil': ''}, False),
    ('eq add bad', 'POST', '/api/staff/equipment', {'name': '', 'warrantyUntil': '2026/01/01', 'serviceEveryDays': 0}, False),
    ('eq add as staff', 'POST', '/api/staff/equipment', {'name': 'X'}, True),
    ('auto reorder', 'POST', '/api/staff/purchase-orders/auto', {}, False),
    ('bill add bad', 'POST', '/api/staff/supplier-bills', {'supplierId': 1, 'billDate': '2026-11-20', 'dueDate': '2026-11-10', 'amountCents': 5000}, False),
    ('bill add no supplier', 'POST', '/api/staff/supplier-bills', {'supplierId': 99, 'billDate': '2026-11-01', 'dueDate': '2026-11-10', 'amountCents': 5000}, False),
    ('bill add invalid', 'POST', '/api/staff/supplier-bills', {'supplierId': 'x', 'amountCents': 0, 'category': 'toys'}, False),
    ('bill add', 'POST', '/api/staff/supplier-bills', {'supplierId': 2, 'number': 'INV-77', 'billDate': '2026-10-01', 'dueDate': '2026-10-15', 'amountCents': 12345, 'category': 'supplies', 'note': 'napkins'}, False),
    ('bill add dup', 'POST', '/api/staff/supplier-bills', {'supplierId': 2, 'number': 'INV-77', 'billDate': '2026-10-01', 'dueDate': '2026-10-15', 'amountCents': 12345}, False),
    ('terms', 'PUT', '/api/staff/suppliers/2/terms', {'days': 45}, False),
    ('terms bad', 'PUT', '/api/staff/suppliers/2/terms', {'days': 999}, False),
], loose=('auto reorder',))
same_rows('log entries the same', "SELECT day, kind, body, must_read, audience, user_id FROM log_entries ORDER BY id")
same_rows('equipment the same', "SELECT name, vendor, vendor_phone, warranty_until, service_every_days, last_service FROM equipment ORDER BY id")
same_rows('purchase orders the same', "SELECT supplier_id, notes, created_by, auto, status FROM purchase_orders ORDER BY id")
same_rows('po lines the same', "SELECT po_id, ingredient_id, CAST(qty * 100 AS INTEGER), CAST(cost_cents * 100 AS INTEGER) FROM po_lines ORDER BY id")
same_rows('bills the same', "SELECT supplier_id, number, bill_date, due_date, amount_cents, category, note, status FROM supplier_bills ORDER BY id")

eq = node_sql("SELECT MAX(id) FROM equipment")[0][0]
bill = node_sql("SELECT MAX(id) FROM supplier_bills")[0][0]
log = node_sql("SELECT MAX(id) FROM log_entries")[0][0]
png = 'data:image/png;base64,' + base64.b64encode(b'\x89PNG\r\n\x1a\n' + b'0' * 40).decode()
same_answers([
    ('eq edit', 'PUT', f'/api/staff/equipment/{eq}', {'name': 'Fryer Two', 'serviceEveryDays': 14, 'lastService': '2026-11-01', 'notes': 'left side'}, False),
    ('eq issue', 'POST', f'/api/staff/equipment/{eq}/events', {'kind': 'issue', 'notes': 'Oil smells', 'costCents': 500}, True),
    ('eq issue bad', 'POST', f'/api/staff/equipment/{eq}/events', {'kind': 'boom'}, True),
    ('eq event missing', 'POST', '/api/staff/equipment/999/events', {'kind': 'note'}, True),
    ('eq view', 'GET', f'/api/staff/equipment/{eq}', None, False),
    ('eq service', 'POST', f'/api/staff/equipment/{eq}/events', {'kind': 'service', 'costCents': 9900}, False),
    ('log read', 'POST', f'/api/staff/logbook/{log}/read', {}, True),
    ('log read again', 'POST', f'/api/staff/logbook/{log}/read', {}, True),
    ('unread', 'GET', '/api/staff/logbook/unread', None, True),
    ('bill pay too much', 'POST', f'/api/staff/supplier-bills/{bill}/pay', {'amountCents': 99999, 'method': 'ach', 'paidOn': '2026-11-20'}, False),
    ('bill pay bad', 'POST', f'/api/staff/supplier-bills/{bill}/pay', {'amountCents': 5, 'method': 'gold', 'paidOn': 'x'}, False),
    ('bill pay part', 'POST', f'/api/staff/supplier-bills/{bill}/pay', {'amountCents': 345, 'method': 'cash', 'reference': 'r1', 'paidOn': '2026-11-20'}, False),
    ('bill void with payment', 'POST', f'/api/staff/supplier-bills/{bill}/void', {}, False),
    ('bill pay rest', 'POST', f'/api/staff/supplier-bills/{bill}/pay', {'amountCents': 12000, 'method': 'check', 'paidOn': '2026-11-21'}, False),
    ('bill pay closed', 'POST', f'/api/staff/supplier-bills/{bill}/pay', {'amountCents': 1, 'method': 'check', 'paidOn': '2026-11-21'}, False),
    ('bill photo bad', 'PUT', f'/api/staff/supplier-bills/{bill}/photo', {'dataUrl': 'data:image/gif;base64,AAAA'}, False),
    ('bill photo wrong sig', 'PUT', f'/api/staff/supplier-bills/{bill}/photo', {'dataUrl': 'data:image/jpeg;base64,AAAA'}, False),
    ('bill photo', 'PUT', f'/api/staff/supplier-bills/{bill}/photo', {'dataUrl': png}, False),
    ('bill edit', 'PUT', f'/api/staff/supplier-bills/{bill}', {'supplierId': 2, 'number': 'INV-77b', 'billDate': '2026-10-01', 'dueDate': '2026-10-20', 'amountCents': 12345}, False),
    ('bill void missing', 'POST', '/api/staff/supplier-bills/999/void', {}, False),
    ('bills all', 'GET', '/api/staff/supplier-bills?status=all', None, False),
    ('eq delete', 'DELETE', f'/api/staff/equipment/{eq}', None, False),
], loose=('eq view', 'bills all'))
a, b = call(N, 'GET', f'/api/staff/supplier-bills/{bill}/photo', jar=jn), call(G, 'GET', f'/api/staff/supplier-bills/{bill}/photo', jar=jg)
check('bill photo served the same', a == b, (a[0], b[0]))
a, b = call(N, 'GET', '/api/staff/supplier-bills?status=all', jar=jn), call(G, 'GET', '/api/staff/supplier-bills?status=all', jar=jg)
same_value('bills after payments: same values', a[1], b[1], drop=('photo', 'photo_version', 'at', 'created_at', 'paid_at', 'id', 'bill_id'))
same_rows('payments the same', "SELECT bill_id, amount_cents, method, reference, paid_on, user_id FROM bill_payments ORDER BY id")
same_rows('equipment events the same', "SELECT equipment_id, kind, notes, cost_cents, status, user_id FROM equipment_events ORDER BY id")
same_rows('cash moves the same', "SELECT kind, amount_cents, reason FROM cash_moves ORDER BY id DESC LIMIT 3")
for act in ['tips.role', 'log.add', 'equipment.add', 'equipment.issue', 'equipment.service', 'po.auto', 'bill.add', 'bill.pay', 'bill.void']:
    same_rows(f'audit {act} the same', f"SELECT user_name, detail FROM audit WHERE action = '{act}' ORDER BY id DESC LIMIT 2")

# call-server button
# The table's QR token: the same on both after fresh.sh's copy, one per server when each made its own (freshkit).
TOKQ = "SELECT qr_token FROM tables WHERE qr_token IS NOT NULL ORDER BY id LIMIT 1"
both_sql("UPDATE table_calls SET ack_at = datetime('now') WHERE ack_at IS NULL")
res = {}
for base, jar, lab in [(N, jn, 'node'), (G, jg, 'go')]:
    tok = (node_sql(TOKQ) if lab == 'node' else pg_sql(TOKQ))[0][0]
    r = [call(base, 'POST', f'/api/t/{tok}/call', {'kind': 'dance'}), call(base, 'POST', '/api/t/AAAAAAAAAAAAAAAA/call', {'kind': 'water'}),
         call(base, 'POST', '/api/t/short/call', {'kind': 'water'}), call(base, 'POST', f'/api/t/{tok}/call', {'kind': 'water'}),
         call(base, 'POST', f'/api/t/{tok}/call', {'kind': 'water'}), call(base, 'POST', f'/api/t/{tok}/call', {'kind': 'check'})]
    tc = call(base, 'GET', '/api/staff/table-calls', jar=jar)
    r.append((tc[0], [(x['kind'], x['label']) for x in tc[1]]))
    r.append(call(base, 'POST', f"/api/staff/table-calls/{tc[1][0]['id']}/ack", {}, jar=jar))
    r.append((lambda t: (t[0], len(t[1])))(call(base, 'GET', '/api/staff/table-calls', jar=jar)))
    res[lab] = r
for i, (a, b) in enumerate(zip(res['node'], res['go'])): check(f'table call #{i}: same answer', a == b, (a, b))
both_sql("UPDATE settings SET value = '0' WHERE key = 'table_calls'")
a, b = call(N, 'POST', f'/api/t/{node_sql(TOKQ)[0][0]}/call', {'kind': 'help'}), call(G, 'POST', f'/api/t/{pg_sql(TOKQ)[0][0]}/call', {'kind': 'help'})
check('table calls off: same answer', a == b, (a, b))
both_sql("UPDATE settings SET value = '1' WHERE key = 'table_calls'")

# weekly report send + tiers
a, b = call(N, 'POST', '/api/staff/weekly-report/send', {'week': '2026-11-16'}, jar=jn), call(G, 'POST', '/api/staff/weekly-report/send', {'week': '2026-11-16'}, jar=jg)
check('weekly report send: same answer', a == b, (a, b))
a, b = call(N, 'POST', '/api/staff/weekly-report/send', None, jar=jn), call(G, 'POST', '/api/staff/weekly-report/send', None, jar=jg)
check('weekly report send default week: same answer', a == b, (a, b))
same_rows('audit report.weekly the same', "SELECT user_name, detail FROM audit WHERE action = 'report.weekly' ORDER BY id DESC LIMIT 2")
for cid in node_sql("SELECT id FROM customers ORDER BY id"):
    a, b = call(N, 'GET', f'/api/staff/customers/{cid[0]}/tier', jar=jn), call(G, 'GET', f'/api/staff/customers/{cid[0]}/tier', jar=jg)
    check(f'tier for customer {cid[0]}: same answer', a == b, (a, b))
done()
