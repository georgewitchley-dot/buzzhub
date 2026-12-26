"""Round 61, lane C: supplier delivery days and the supplier order as a spreadsheet (supdelivery.js / supdelivery.go,
back.js / back.go, backbar.js / backbar.go), and the weekly report by email (weeklymail.js / weeklymail.go), each against
its Go port.

This file runs a fake mail server on 127.0.0.1:$FAKE_MAIL_PORT (default 18422). Both servers must be started with the
TEST-ONLY mail override:
  BUZZHUB_TEST_PROVIDERS=1 MAIL_API_KEY=mk_test_fake MAIL_API_BASE=http://127.0.0.1:18422
(tests/run_all.sh does this for lane_c19).

1. Suppliers take deliveryDays / leadDays (checked); supplier answers add deliveryDays, leadDays, nextDelivery,
   attachCsv; an order made or sent without an expected day gets the next delivery day; standing orders show arrivesOn.
2. The supplier order email carries order-<id>.csv (Item, Supplier code, Quantity, Unit, Price) and one extra line,
   unless the supplier's attachCsv is off.
3. Weekly report by email: settings (owners only, up to 5 addresses), the job on Monday to Wednesday (POST
   /weekly-report/email/check {asOf}), failed sends tried again at most 3 times, send now, the status, the audit."""
import base64, datetime, json, os, re, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from contractlib import *

PORT = int(os.environ.get('FAKE_MAIL_PORT', '18422'))
LOG = []; FAIL = set(); LOCK = threading.Lock()

class Fake(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def reply(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0)
        raw_ = self.rfile.read(n).decode() if n else ''
        with LOCK:
            LOG.append({'path': self.path, 'body': json.loads(raw_) if raw_.strip() else None})
        if self.path != '/send': return self.reply(404, {'error': 'no route'})
        if 'mail' in FAIL: return self.reply(500, {'error': 'fake mail server is down'})
        return self.reply(200, {'id': f'msg{len(LOG)}'})

srv = ThreadingHTTPServer(('127.0.0.1', PORT), Fake)
threading.Thread(target=srv.serve_forever, daemon=True).start()

JN, JG = '/tmp/jc19_n', '/tmp/jc19_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '7482'}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro', 'pay_handles_enabled': '0'}, jar=jar)

TODAY = call(N, 'GET', '/api/staff/catering-holds', jar=JN)[1]['today']
D = lambda s: datetime.date.fromisoformat(s)
iso = lambda d: d.isoformat()
jsdow = lambda d: (d.weekday() + 1) % 7
def next_delivery(day, days, lead):
    start = D(day) + datetime.timedelta(days=lead)
    for i in range(7):
        d = start + datetime.timedelta(days=i)
        if jsdow(d) in days: return iso(d)
    return None
T = D(TODAY)
MON = T - datetime.timedelta(days=T.weekday() + 7)   # Monday of last week (so the whole week is before today)
plus = lambda d, n: iso(d + datetime.timedelta(days=n))

TS = re.compile(r'^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?Z?$')
IDS = ('id', 'supplier_id', 'supplierId', 'ingredient_id', 'ingredientId', 'po_id', 'created_by', 'userId', 'at', 'created_at', 'sent_at', 'received_at', 'poId')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    if isinstance(v, str): return re.sub(r'https?://(localhost|127\.0\.0\.1):\d+', 'BASE', v)
    return v

# round 62: the order email carries the supplier's own confirm link (random, on each server's address)
LINK = lambda t: re.sub(r'https?://(localhost|127\.0\.0\.1):\d+/supplier-order/[A-Za-z0-9_-]+', 'BASE/supplier-order/TOKEN', t or '')

def mails():
    """Emails the fake got since the last call: (to, subject, text, [(filename, contentType, content)])."""
    with LOCK:
        out = [dict(x) for x in LOG]; LOG.clear()
    b = lambda x: x['body'] or {}
    return [(b(x).get('to'), b(x).get('subject'), b(x).get('text'),
             [(a.get('filename'), a.get('contentType'), base64.b64decode(a.get('content') or '').decode()) for a in (b(x).get('attachments') or [])]) for x in out]

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    MJ = f'/tmp/jc19_{lab}_pat'; login(base, '7482', MJ)
    mails(); FAIL.clear()

    # ================= 1. supplier delivery days =================
    r['sup_bad'] = [S('POST', '/suppliers', dict({'name': 'Nope Supply'}, **x)) for x in (
        {'deliveryDays': [7]}, {'deliveryDays': [1, 'x']}, {'deliveryDays': 'mon'}, {'deliveryDays': 3}, {'deliveryDays': [0, 1, 2, 3, 4, 5, 6, 1]},
        {'leadDays': 15}, {'leadDays': -1}, {'leadDays': 1.5}, {'leadDays': '2'}, {'attachCsv': 'yes'})]
    fresh = C('POST', '/suppliers', {'name': 'Fresh Farms', 'email': 'orders@example.com', 'deliveryDays': [4, 1], 'leadDays': 1})[1]['id']
    plain = C('POST', '/suppliers', {'name': 'Plain Supply', 'email': 'plain@example.com'})[1]['id']
    late = C('POST', '/suppliers', {'name': 'Slow Goods', 'deliveryDays': '5', 'leadDays': 0, 'attachCsv': False})[1]['id']
    r['sup_put_keep'] = S('PUT', f'/suppliers/{late}', {'name': 'Slow Goods', 'notes': 'Fridays'})
    r['sup_put_days'] = S('PUT', f'/suppliers/{late}', {'name': 'Slow Goods', 'deliveryDays': '5, 2,2', 'leadDays': 3})
    r['sup_put_bad'] = S('PUT', f'/suppliers/{late}', {'name': 'Slow Goods', 'leadDays': 20})
    ing = C('GET', '/ingredients')[1]
    r['suppliers'] = strip(ing['suppliers'])
    sups = {s['name']: s for s in ing['suppliers']}
    r['next_ok'] = (sups['Fresh Farms']['nextDelivery'] == next_delivery(TODAY, {1, 4}, 1), sups['Plain Supply']['nextDelivery'] is None,
                    sups['Slow Goods']['nextDelivery'] == next_delivery(TODAY, {2, 5}, 3))

    tom = C('POST', '/ingredients', {'name': 'Tomatoes', 'unit': 'kg', 'costCents': 450, 'supplierId': fresh, 'supplierCode': ' TOM-01 '})[1]['id']
    basil = C('POST', '/ingredients', {'name': 'Basil, fresh', 'unit': 'bunch', 'costCents': 199.6, 'supplierId': fresh})[1]['id']
    oil = C('POST', '/ingredients', {'name': 'Olive oil', 'unit': 'L', 'costCents': 1200, 'supplierId': fresh, 'supplierCode': 'OIL-9'})[1]['id']
    r['ing_code_bad'] = S('PUT', f'/ingredients/{oil}', {'supplierCode': 'x' * 41})[0]
    r['ing_code_clear'] = S('PUT', f'/ingredients/{oil}', {'supplierCode': ''})
    r['ing_code_keep'] = S('PUT', f'/ingredients/{tom}', {'costCents': 460})
    r['ingredients'] = sorted((g['name'], g.get('supplier_code')) for g in C('GET', '/ingredients')[1]['ingredients'])

    lines = [{'ingredientId': tom, 'qty': 12.5}, {'ingredientId': basil, 'qty': 3}, {'ingredientId': oil, 'qty': 2}]
    po1 = C('POST', '/purchase-orders', {'supplierId': fresh, 'lines': lines})[1]
    r['po_default'] = (po1.get('expectedOn'), strip(po1.get('supplier')))
    r['po_default_ok'] = po1.get('expectedOn') == next_delivery(TODAY, {1, 4}, 1)
    po2 = C('POST', '/purchase-orders', {'supplierId': fresh, 'lines': lines[:1], 'expectedOn': plus(T, 20)})[1]
    r['po_given'] = po2.get('expectedOn')
    po3 = C('POST', '/purchase-orders', {'supplierId': plain, 'lines': lines[:1]})[1]
    r['po_none'] = po3.get('expectedOn')
    # Plain Supply starts delivering on Wednesdays: sending without a date gives it the next one; an explicit null keeps none
    C('PUT', f'/suppliers/{plain}', {'name': 'Plain Supply', 'email': 'plain@example.com', 'deliveryDays': [3], 'leadDays': 2})
    po4 = C('POST', '/purchase-orders', {'supplierId': plain, 'lines': lines[:2], 'expectedOn': None})[1]
    r['po4_made'] = po4.get('expectedOn') == next_delivery(TODAY, {3}, 2)
    C('PUT', f"/purchase-orders/{po4['id']}/expected", {'expectedOn': None})
    r['send_null'] = S('POST', f"/purchase-orders/{po4['id']}/send", {'expectedOn': None})
    r['send_default'] = S('POST', f"/purchase-orders/{po3['id']}/send", {'email': True})
    m = mails()
    r['mail_plain'] = [(x[0], re.sub(r'Order \d+', 'Order N', x[1]), re.sub(r'Order \d+', 'Order N', LINK(x[2])), [(re.sub(r'\d+', 'N', f[0]), f[1], f[2]) for f in x[3]]) for x in m]
    r['mail_plain_ok'] = len(m) == 1 and 'Please deliver by' in m[0][2] and 'The order is attached as a spreadsheet.' in m[0][2] and m[0][3][0][0] == f"order-{po3['id']}.csv"
    pos = {p['id']: p for p in C('GET', '/purchase-orders')[1]['orders']}
    r['sent_dates'] = (pos[po3['id']]['expectedOn'] == next_delivery(TODAY, {3}, 2), pos[po4['id']]['expectedOn'])
    r['send_fresh'] = S('POST', f"/purchase-orders/{po1['id']}/send", {'email': True})
    m = mails()
    r['mail_fresh'] = [(x[0], re.sub(r'Order \d+', 'Order N', x[1]), re.sub(r'Order \d+', 'Order N', LINK(x[2])), [(re.sub(r'\d+', 'N', f[0]), f[1], f[2]) for f in x[3]]) for x in m]
    r['csv'] = m[0][3][0][2] if m and m[0][3] else None
    # attachCsv off: no file, no extra line
    C('PUT', f'/suppliers/{fresh}', {'name': 'Fresh Farms', 'email': 'orders@example.com', 'attachCsv': False})
    r['send_nocsv'] = S('POST', f"/purchase-orders/{po2['id']}/send", {'email': True})
    m = mails()
    r['mail_nocsv'] = [(x[0], re.sub(r'Order \d+', 'Order N', x[1]), re.sub(r'Order \d+', 'Order N', LINK(x[2])), x[3]) for x in m]

    # standing orders show the delivery day they arrive
    C('PUT', f'/suppliers/{fresh}', {'name': 'Fresh Farms', 'email': 'orders@example.com', 'attachCsv': True})
    C('POST', '/standing-orders', {'supplierId': fresh, 'name': 'Veg order', 'dow': 3, 'lines': [{'ingredientId': tom, 'qty': 5}]})
    C('POST', '/standing-orders', {'supplierId': plain, 'name': 'Dry goods', 'dow': 0, 'lines': [{'ingredientId': basil, 'qty': 1}]})
    so = C('GET', '/standing-orders')[1]
    r['standing'] = [(x['name'], x['nextRun'], x['arrivesOn']) for x in so]
    r['standing_ok'] = all(x['arrivesOn'] == next_delivery(x['nextRun'], {1, 4} if x['name'] == 'Veg order' else {3}, 1 if x['name'] == 'Veg order' else 2) for x in so)
    vo = [x for x in so if x['name'] == 'Veg order'][0]
    run = C('POST', f"/standing-orders/{vo['id']}/run", {})[1]
    r['standing_run'] = [p['expectedOn'] for p in C('GET', '/purchase-orders')[1]['orders'] if p['id'] == run.get('poId')]

    # ================= 3. weekly report by email =================
    r['wr_mgr'] = S('PUT', '/settings', {'weekly_report_emails': 'boss@example.com'}, MJ)
    r['wr_mgr_mail'] = S('PUT', '/settings', {'weekly_report_mail': '1'}, MJ)
    r['wr_bad'] = [S('PUT', '/settings', {'weekly_report_emails': v})[0] for v in ('boss@example', 'a@b.co,,c@d.co', ','.join(f'p{i}@example.com' for i in range(6)))]
    r['wr_bad_flag'] = S('PUT', '/settings', {'weekly_report_mail': '2'})[0]
    r['status_off'] = S('GET', '/weekly-report/email')
    r['check_off'] = S('POST', '/weekly-report/email/check', {'asOf': iso(MON)})
    r['send_none'] = S('POST', '/weekly-report/email/send-now', {})
    ok_ = C('PUT', '/settings', {'weekly_report_emails': ' boss@example.com, books@example.com,BOSS@example.com ', 'weekly_report_mail': '1'})
    r['wr_saved'] = (ok_[0], ok_[1].get('weekly_report_emails'), ok_[1].get('weekly_report_mail'))
    r['status_on'] = S('GET', '/weekly-report/email')
    r['check_future'] = S('POST', '/weekly-report/email/check', {'asOf': plus(T, 1)})
    r['check_bad'] = S('POST', '/weekly-report/email/check', {'asOf': 'monday'})
    r['check_thu'] = S('POST', '/weekly-report/email/check', {'asOf': plus(MON, 3)})
    r['check_sun'] = S('POST', '/weekly-report/email/check', {'asOf': plus(MON, -1)})
    mails()
    FAIL.add('mail')
    r['check_fail1'] = S('POST', '/weekly-report/email/check', {'asOf': iso(MON)})
    r['check_fail2'] = S('POST', '/weekly-report/email/check', {'asOf': plus(MON, 1)})
    r['fail_mails'] = len(mails())
    FAIL.discard('mail')
    r['check_ok'] = S('POST', '/weekly-report/email/check', {'asOf': plus(MON, 2)})
    m = mails()
    r['wr_mail'] = m
    r['wr_mail_ok'] = len(m) == 2 and all(x[3] and x[3][0][0] == f'weekly-report-{plus(MON, -7)}.csv' and x[3][0][2].startswith('Measure,This week,Week before') for x in m) and 'The full report is attached as a spreadsheet.' in m[0][2]
    r['check_again'] = S('POST', '/weekly-report/email/check', {'asOf': plus(MON, 2)})
    # the week before: three failed tries, then it stops
    FAIL.add('mail')
    r['tries'] = [S('POST', '/weekly-report/email/check', {'asOf': plus(MON, -7 + i % 3)}) for i in range(4)]
    FAIL.discard('mail')
    mails()
    # send now
    r['send_now'] = S('POST', '/weekly-report/email/send-now', {'week': plus(MON, -21)})
    r['send_now_mail'] = [(x[0], x[1], [f[0] for f in x[3]]) for x in mails()]
    r['send_now_bad'] = S('POST', '/weekly-report/email/send-now', {'week': 'last'})
    FAIL.add('mail')
    r['send_now_fail'] = S('POST', '/weekly-report/email/send-now', {})
    FAIL.discard('mail')
    mails()
    r['status_after'] = S('GET', '/weekly-report/email')
    r['audit'] = sorted(a['detail'] for a in C('GET', '/audit')[1] if a['action'] == 'report.weekly_email')
    r['email_log'] = sorted((e['kind'], e['status'], e['to'], [a['filename'] for a in e.get('attachments') or []]) for e in C('GET', '/emails?kind=weekly-report')[1]['emails'])
    r['mgr_status'] = S('GET', '/weekly-report/email', j=MJ)[0]
    r['mgr_send'] = S('POST', '/weekly-report/email/send-now', {}, MJ)[0]

n, g = res['node'], res['go']
def same(key, label=None, want=None):
    ok_ = n[key] == g[key] and (want is None or want(n[key]))
    check(label or key, ok_, f'node={n[key]!r}\n      go  ={g[key]!r}')

DAYS = (400, {'error': 'Pick delivery days from Sunday to Saturday'}); LEAD = (400, {'error': 'Lead time is 0 to 14 days'})
same('sup_bad', 'suppliers: delivery days and lead time are checked', lambda v: v[:5] == [DAYS] * 5 and v[5:9] == [LEAD] * 4 and v[9][0] == 400)
same('sup_put_keep', 'suppliers: a change without the new fields keeps them', lambda v: v == (200, {'ok': True}))
same('sup_put_days', 'suppliers: days given as text, sorted, each once', lambda v: v[0] == 200)
same('sup_put_bad', 'suppliers: a bad lead time on a change', lambda v: v == LEAD)
same('suppliers', 'suppliers: answers add deliveryDays, leadDays, nextDelivery, attachCsv',
     lambda v: [(s['name'], s['deliveryDays'], s['leadDays'], s['attachCsv'], s['delivery_days']) for s in v] == [('Fresh Farms', [1, 4], 1, True, '1,4'), ('Plain Supply', [], 1, True, ''), ('Slow Goods', [2, 5], 3, False, '2,5')])
same('next_ok', 'suppliers: next delivery is the first delivery day at least lead days away', lambda v: all(v))
same('ing_code_bad', 'ingredients: supplier code at most 40 characters', lambda v: v == 400)
same('ing_code_clear', 'ingredients: supplier code cleared', lambda v: v[0] == 200)
same('ing_code_keep', 'ingredients: supplier code kept on a change without it', lambda v: v[0] == 200)
same('ingredients', 'ingredients: supplier codes', lambda v: v == [('Basil, fresh', None), ('Olive oil', None), ('Tomatoes', 'TOM-01')])
same('po_default', 'orders: made without a date, it gets the next delivery day', lambda v: v[0] is not None and v[1]['nextDelivery'] == v[0])
same('po_default_ok', 'orders: the right day', lambda v: v is True)
same('po_given', 'orders: a date given is kept', lambda v: v == plus(T, 20))
same('po_none', 'orders: no delivery days, no date', lambda v: v is None)
same('po4_made', 'orders: a supplier that starts delivering on Wednesdays', lambda v: v is True)
same('send_null', 'send: an explicit "no date" keeps none', lambda v: v[0] == 200)
same('send_default', 'send: without a date it gets the next delivery day', lambda v: v == (200, {'ok': True, 'emailed': True, 'unusual': 0}))
same('mail_plain', 'send: the email says when and has the order attached')
same('mail_plain_ok', 'send: deliver-by line, the extra line and order-<id>.csv', lambda v: v is True)
same('sent_dates', 'send: dates on the orders', lambda v: v == (True, None))
same('send_fresh', 'send: Fresh Farms order', lambda v: v[0] == 200)
same('mail_fresh', 'send: the Fresh Farms email and file')
same('csv', 'send: the spreadsheet (item, supplier code, quantity, unit, price)',
     lambda v: v == 'Item,Supplier code,Quantity,Unit,Price\nTomatoes,TOM-01,12.5,kg,4.60\n"Basil, fresh",,3,bunch,2.00\nOlive oil,,2,L,12.00')
same('send_nocsv', 'attach off: sent', lambda v: v[0] == 200)
same('mail_nocsv', 'attach off: no file and no extra line', lambda v: len(v) == 1 and v[0][3] == [] and 'attached as a spreadsheet' not in v[0][2] and 'Please deliver by' in v[0][2])
same('standing', 'standing orders: the delivery day they arrive', lambda v: len(v) == 2)
same('standing_ok', 'standing orders: the right days', lambda v: v is True)
same('standing_run', 'standing orders: the order made gets an expected day', lambda v: len(v) == 1 and v[0] is not None)

OWN = (403, {'error': 'Only the owner can change the weekly report email'})
same('wr_mgr', 'weekly email: a manager cannot change the addresses', lambda v: v == OWN)
same('wr_mgr_mail', 'weekly email: or turn it on', lambda v: v == OWN)
same('wr_bad', 'weekly email: addresses checked (real, no blanks, at most 5)', lambda v: v == [400, 400, 400])
same('wr_bad_flag', 'weekly email: the switch is 0 or 1', lambda v: v == 400)
same('status_off', 'weekly email: status while off', lambda v: v[0] == 200 and v[1]['on'] is False and v[1]['nextOn'] is None and v[1]['sends'] == [])
same('check_off', 'weekly email: off, nothing sent', lambda v: v[0] == 200 and v[1]['sent'] == [])
same('send_none', 'weekly email: send now needs an address', lambda v: v == (409, {'error': 'Add an email address for the weekly report first.'}))
same('wr_saved', 'weekly email: saved by the owner', lambda v: v[0] == 200 and v[2] == '1')
same('status_on', 'weekly email: status while on (each address once)', lambda v: v[1]['emails'] == ['boss@example.com', 'books@example.com'] and v[1]['nextOn'] is not None)
same('check_future', 'weekly email: check refuses a day after today', lambda v: v == (400, {'error': 'Pick today or a day before it'}))
same('check_bad', 'weekly email: check needs a day', lambda v: v[0] == 400)
same('check_thu', 'weekly email: nothing on a Thursday', lambda v: v[1]['sent'] == [])
same('check_sun', 'weekly email: nothing on a Sunday', lambda v: v[1]['sent'] == [])
same('check_fail1', 'weekly email: Monday, the sends fail', lambda v: [(x['to'], x['status'], x['attempts']) for x in v[1]['sent']] == [('boss@example.com', 'failed', 1), ('books@example.com', 'failed', 1)])
same('check_fail2', 'weekly email: tried again on Tuesday', lambda v: [x['attempts'] for x in v[1]['sent']] == [2, 2])
same('fail_mails', 'weekly email: the failed tries reached the mail server', lambda v: v == 4)
same('check_ok', 'weekly email: Wednesday, sent', lambda v: [(x['status'], x['attempts'], x['weekFrom']) for x in v[1]['sent']] == [('sent', 3, plus(MON, -7))] * 2)
same('wr_mail', 'weekly email: the emails (text and spreadsheet)')
same('wr_mail_ok', 'weekly email: weekly-report-<from>.csv and the extra line', lambda v: v is True)
same('check_again', 'weekly email: once per week', lambda v: v[1]['sent'] == [])
same('tries', 'weekly email: at most 3 tries', lambda v: [len(x[1]['sent']) for x in v] == [2, 2, 2, 0] and v[2][1]['sent'][0]['attempts'] == 3)
same('send_now', 'send now: to every address', lambda v: v[0] == 200 and v[1]['sent'] == 2 and v[1]['week'] == {'from': plus(MON, -21), 'to': plus(MON, -15)})
same('send_now_mail', 'send now: the emails', lambda v: len(v) == 2 and v[0][2] == [f'weekly-report-{plus(MON, -21)}.csv'])
same('send_now_bad', 'send now: a bad week', lambda v: v[0] == 400)
same('send_now_fail', 'send now: all failed answers 502', lambda v: v == (502, {'error': 'The email could not be sent. It is listed in Sent emails, where you can try again.'}))
same('status_after', 'weekly email: status lists the sends', lambda v: v[0] == 200 and len(v[1]['sends']) == 8)
same('audit', 'weekly email: audited', lambda v: len(v) == 14)
same('email_log', 'weekly email: in the sent emails log with the file', lambda v: all(x[3] and x[3][0].startswith('weekly-report-') for x in v))
same('mgr_status', 'weekly email: owners only (status)', lambda v: v == 403)
same('mgr_send', 'weekly email: owners only (send now)', lambda v: v == 403)

done()
