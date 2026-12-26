"""Round 64, lane D: the accountant month pack (monthpack.js / monthpack.go), against its Go port.

Runs a fake mail server on 127.0.0.1:$FAKE_MAIL_PORT (default 18902). Both servers must be started with the TEST-ONLY
mail override:  BUZZHUB_TEST_PROVIDERS=1 MAIL_API_KEY=mk_test_fake MAIL_API_BASE=http://127.0.0.1:18902
(tests/run_all.sh does this for lane_d22).

1. GET /books/month-pack (owner; accountants read it): six files (sales tax, supplier bills, bank deposits, close
   checklist, invoice payments, paid-outs) with rows and sizes, recipients, the text; refusals.
2. POST /books/month-pack/send {month, to?}: 409 "Close <Month> first." while open, 409 with nobody to send to, 400 for a
   bad address; sends to every active accountant with an email (else the accountant_email setting), or only to `to`;
   six CSV attachments (more than the usual 3, for this kind only), same names and contents on both servers; sent_at
   kept; 502 when the mail fails (kept as lastError); audited books.month_pack; the sent emails log lists the files.
3. Setting month_pack_auto: POST /books/close sends it and answers pack {sent, text}; a failed send never fails the
   close ("Pack not sent: ...")."""
import base64, json, os, re, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from contractlib import *
from tablekit import sqlite, pg

PORT = int(os.environ.get('FAKE_MAIL_PORT', '18902'))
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

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?Z?$')
IDS = ('id', 'at', 'closedAt', 'reopenedAt', 'ts', 'created_at', 'retryOf', 'root', 'userId')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    if isinstance(v, str): return re.sub(r'https?://(localhost|127\.0\.0\.1):\d+', 'BASE', v)
    return v

def mails():
    """The emails the fake got since the last call: (to, subject, text, [(filename, contentType, content)])."""
    with LOCK:
        out = [dict(x) for x in LOG]; LOG.clear()
    b = lambda x: x['body'] or {}
    return [(b(x).get('to'), b(x).get('subject'), strip(b(x).get('text')),
             [(a.get('filename'), a.get('contentType'), base64.b64decode(a.get('content') or '').decode()) for a in (b(x).get('attachments') or [])]) for x in out]

def addm(m, n):
    k = int(m[:4]) * 12 + int(m[5:7]) - 1 + n
    return f'{k // 12}-{k % 12 + 1:02d}'

DENY = 'Accountants can only look at reports.'
res = {}
for base, lab in [(N, 'node'), (G, 'go')]:
    r = res[lab] = {}
    mails()
    OJ, MJ, AJ = f'/tmp/jd22_{lab}_o', f'/tmp/jd22_{lab}_m', f'/tmp/jd22_{lab}_a'
    login(base, '8642', OJ)
    C = lambda m, p, b=None, j=OJ: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=OJ: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    C('PUT', '/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro', 'accountant_email': ''})
    C('POST', '/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '7382'})
    for name, pin in (('Kim Example', '7392'), ('Ann Sample', '7391'), ('Lee Example', '7393')):
        C('POST', '/users', {'name': name, 'role': 'accountant', 'pin': pin})
    login(base, '7382', MJ); login(base, '7391', AJ)
    users = {u['name']: u['id'] for u in C('GET', '/users')[1]}
    owner_id = users['Owner']
    PM1 = C('GET', '/books/closed')[1]['lastMonth']; CM = addm(PM1, 1); PM2 = addm(PM1, -1)

    # ---- last month's books ----
    C('POST', '/menu', {'name': 'Burger', 'category': 'Mains', 'price_cents': 1500})
    item = q(lab, "SELECT id FROM menu_items WHERE name = 'Burger'")
    def sale(day, method, cents, tax):
        oid = C('POST', '/orders', {'items': [{'itemId': item, 'qty': 1}], 'customerName': 'Ann Sample'})[1]['id']
        ts = f'{day} 18:00:00'
        own(lab, f"UPDATE orders SET status = 'paid', created_at = '{ts}', paid_at = '{ts}', payment_method = '{method}', subtotal_cents = {cents}, discount_cents = 0, tax_cents = {tax}, tip_cents = 0, total_cents = {cents + tax} WHERE id = {oid}")
    sale(f'{PM1}-03', 'card', 10000, 800); sale(f'{PM1}-03', 'cash', 5000, 400)
    C('POST', '/deposits', {'source': 'card', 'amountCents': 10500, 'depositDate': f'{PM1}-05', 'coverFrom': f'{PM1}-03', 'coverTo': f'{PM1}-03', 'reference': 'Batch "7"'})
    C('POST', '/suppliers', {'name': 'Pat Example Produce'})
    sup = q(lab, "SELECT id FROM suppliers WHERE name = 'Pat Example Produce'")
    C('POST', '/supplier-bills', {'supplierId': sup, 'number': 'B7', 'billDate': f'{PM1}-05', 'dueDate': f'{CM}-05', 'amountCents': 12000, 'category': 'food'})
    C('POST', '/supplier-bills', {'supplierId': sup, 'number': 'B8, late', 'billDate': f'{PM1}-20', 'dueDate': f'{CM}-20', 'amountCents': 4550, 'category': 'supplies'})
    C('POST', '/supplier-bills', {'supplierId': sup, 'number': 'B6', 'billDate': f'{PM2}-20', 'dueDate': f'{PM2}-28', 'amountCents': 999, 'category': 'food'})
    b7 = q(lab, "SELECT id FROM supplier_bills WHERE number = 'B7'")
    C('POST', f'/supplier-bills/{b7}/pay', {'amountCents': 2000, 'method': 'check', 'paidOn': f'{PM1}-25'})
    own(lab, f"INSERT INTO invoices (token, title, customer_name, status, sent_at) VALUES ('d22tok1', 'Office lunch', 'Ann Sample', 'sent', '{PM1}-08 15:00:00')")
    inv = q(lab, "SELECT id FROM invoices WHERE token = 'd22tok1'")
    own(lab, f"INSERT INTO invoice_payments (invoice_id, amount_cents, method, note, at) VALUES ({inv}, 5000, 'card', 'Deposit, thanks', '{PM1}-09 18:00:00')")
    own(lab, f"INSERT INTO invoice_payments (invoice_id, amount_cents, method, note, at) VALUES ({inv}, 700, 'cash', NULL, '{CM}-01 18:00:00')")
    own(lab, f"INSERT INTO cash_sessions (opened_by, opened_at, opening_cents) VALUES ({owner_id}, '{PM1}-02 14:00:00', 10000)")
    cs = q(lab, 'SELECT MAX(id) FROM cash_sessions')
    own(lab, f"INSERT INTO cash_moves (session_id, kind, amount_cents, reason, user_id, at) VALUES ({cs}, 'out', 2500, 'Ice for the bar', {users['Pat Example']}, '{PM1}-07 16:00:00')")
    mv = q(lab, 'SELECT MAX(id) FROM cash_moves')
    own(lab, f"INSERT INTO paidout_info (move_id, category, vendor) VALUES ({mv}, 'supplies', 'Pat Example Ice')")
    own(lab, f"INSERT INTO cash_moves (session_id, kind, amount_cents, reason, user_id, at) VALUES ({cs}, 'out', 1200, 'Window cleaner', {owner_id}, '{PM1}-21 16:00:00')")
    own(lab, f"INSERT INTO cash_moves (session_id, kind, amount_cents, reason, user_id, at) VALUES ({cs}, 'in', 900, 'Change', {owner_id}, '{PM1}-21 17:00:00')")

    # ---- 1. the view ----
    r['view_open'] = S('GET', '/books/month-pack')
    r['view_same'] = S('GET', f'/books/month-pack?month={PM1}') == r['view_open']
    r['view_bad'] = [S('GET', f'/books/month-pack?month={m}') for m in ('2026-13', 'abc', addm(CM, 1))]
    r['view_mgr'] = S('GET', f'/books/month-pack?month={PM1}', j=MJ)[0]
    r['view_acc'] = S('GET', f'/books/month-pack?month={PM1}', j=AJ) == r['view_open']

    # ---- 2. sending ----
    r['send_bad'] = [S('POST', '/books/month-pack/send', b) for b in ({}, {'month': '2026-1'}, {'month': PM1, 'to': 'nope'}, {'month': PM1, 'to': 'a@b.co,c@d.co'}, {'month': PM1, 'to': 5},
                                                                     {'month': PM1, 'to': 'x' * 195 + '@b.com'})]
    r['send_open'] = S('POST', '/books/month-pack/send', {'month': PM1})
    r['send_mgr'] = S('POST', '/books/month-pack/send', {'month': PM1}, MJ)[0]
    r['send_acc'] = S('POST', '/books/month-pack/send', {'month': PM1}, AJ)
    r['close'] = (lambda x: (x[0], 'pack' in x[1]))(S('POST', '/books/close', {'month': PM1, 'force': True}))
    r['send_nobody'] = S('POST', '/books/month-pack/send', {'month': PM1})
    r['mails_none'] = mails()
    C('PUT', '/settings', {'accountant_email': 'books@example.com'})
    r['view_setting'] = (lambda v: (v['recipients'], v['text'], v['canSend']))(C('GET', f'/books/month-pack?month={PM1}')[1])
    for name, mail_ in (('Ann Sample', 'ann@example.com'), ('Kim Example', 'kim@example.com'), ('Lee Example', 'lee@example.com')):
        own(lab, f"UPDATE users SET login_email = '{mail_}' WHERE id = {users[name]}")
    own(lab, f"UPDATE users SET active = 0 WHERE id = {users['Lee Example']}")
    r['view_closed'] = S('GET', f'/books/month-pack?month={PM1}')
    r['send'] = S('POST', '/books/month-pack/send', {'month': PM1})
    r['mails'] = mails()
    r['send_to'] = S('POST', '/books/month-pack/send', {'month': PM1, 'to': '  pat@example.com '})
    r['mails_to'] = [(m[0], m[1], [a[0] for a in m[3]]) for m in mails()]
    FAIL.add('mail')
    r['send_fail'] = S('POST', '/books/month-pack/send', {'month': PM1})
    FAIL.discard('mail')
    mails()
    r['view_after'] = (lambda v: (strip(v['sent']), v['lastError'], v['text']))(C('GET', f'/books/month-pack?month={PM1}')[1])
    r['emails_log'] = [(e['to'], e['subject'], e['status'], [(a['filename'], a['size']) for a in e.get('attachments') or []])
                       for e in C('GET', '/emails?kind=accountant-month-pack')[1].get('emails', [])]

    # ---- 3. sent when a month is closed ----
    r['auto_mgr'] = S('PUT', '/settings', {'month_pack_auto': '1'}, MJ)
    r['auto_bad'] = S('PUT', '/settings', {'month_pack_auto': 'yes'})[0]
    r['auto_on'] = S('PUT', '/settings', {'month_pack_auto': '1'})[0]
    r['close_auto'] = (lambda x: (x[0], x[1].get('pack'), [m['month'] for m in x[1].get('months', [])]))(S('POST', '/books/close', {'month': PM2}))
    r['mails_auto'] = [(m[0], m[1], [a[0] for a in m[3]], m[3][1][2]) for m in mails()]
    r['view_auto'] = (lambda v: strip(v['sent']))(C('GET', f'/books/month-pack?month={PM2}')[1])
    C('POST', '/books/reopen', {'month': PM2, 'reason': 'Late bill'})
    FAIL.add('mail')
    r['close_auto_fail'] = (lambda x: (x[0], x[1].get('pack'), [m['month'] for m in x[1].get('months', [])]))(S('POST', '/books/close', {'month': PM2}))
    FAIL.discard('mail')
    mails()
    C('POST', '/books/reopen', {'month': PM2, 'reason': 'Again'})
    own(lab, "UPDATE users SET login_email = NULL WHERE role = 'accountant'")
    C('PUT', '/settings', {'accountant_email': ''})
    r['close_auto_nobody'] = (lambda x: (x[0], x[1].get('pack')))(S('POST', '/books/close', {'month': PM2}))
    r['audit'] = [(a['action'], a['detail']) for a in C('GET', '/audit')[1] if a['action'] in ('books.month_pack', 'books.close')]

n, g = res['node'], res['go']
def same(key, label=None, want=None):
    try: ok_ = n[key] == g[key] and (want is None or want(n[key]))
    except Exception as e: ok_ = False
    check(label or key, ok_, f'node={n[key]!r}\n      go  ={g[key]!r}')

v0 = n['view_open'][1]
LBL = v0.get('label', '?')
PM1 = v0.get('month', '?')
FILES = [f'sales-tax-{PM1}.csv', f'supplier-bills-{PM1}.csv', f'bank-deposits-{PM1}.csv', f'close-checklist-{PM1}.csv', f'invoice-payments-{PM1}.csv', f'paid-outs-{PM1}.csv']
same('view_open', 'view: six files, not closed, nobody to send to', lambda v: v[0] == 200 and [f['filename'] for f in v[1]['files']] == FILES
     and [f['rows'] for f in v[1]['files']] == [1, 2, 1, 5, 1, 2] and v[1]['closed'] is False and v[1]['recipients'] == [] and v[1]['canSend'] is False
     and v[1]['text'] == f'Close {LBL} first. The pack goes out once the month is closed.' and v[1]['sent'] is None
     and v[1]['totals']['billsCents'] == 16550 and v[1]['totals']['invoicePaymentsCents'] == 5000 and v[1]['totals']['paidOutsCents'] == 3700 and v[1]['totals']['depositedCents'] == 10500)
same('view_same', 'view: no month = last month', lambda v: v is True)
same('view_bad', 'view: bad and future months', lambda v: [x[1].get('error') for x in v] == ['Pick a month', 'Pick a month', 'That month has not started yet.'])
same('view_mgr', 'view: owners only', lambda v: v == 403)
same('view_acc', 'view: accountants read it', lambda v: v is True)
same('send_bad', 'send: refusals', lambda v: [x[1].get('error') for x in v] == ['Pick a month', 'Pick a month'] + ['Enter one email address'] * 4)
same('send_open', 'send: month must be closed', lambda v: v == (409, {'error': f'Close {LBL} first.'}))
same('send_mgr', 'send: owners only', lambda v: v == 403)
same('send_acc', 'send: accountants cannot', lambda v: v == (403, {'error': DENY}))
same('close', 'close: no pack while the setting is off', lambda v: v == (200, False))
same('send_nobody', 'send: nobody to send to', lambda v: v == (409, {'error': 'Add an email address for your accountant first.'}))
same('mails_none', 'nothing sent yet', lambda v: v == [])
same('view_setting', 'recipients: the monthly summary email when no accountant has one', lambda v: v == ([{'name': 'Your accountant', 'email': 'books@example.com', 'from': 'setting'}], 'Ready to send to books@example.com.', True))
same('view_closed', 'recipients: every active accountant with an email', lambda v: v[0] == 200 and v[1]['recipients'] == [{'name': 'Ann Sample', 'email': 'ann@example.com', 'from': 'accountant'}, {'name': 'Kim Example', 'email': 'kim@example.com', 'from': 'accountant'}]
     and v[1]['closed'] is True and v[1]['text'] == 'Ready to send to ann@example.com, kim@example.com.')
same('send', 'send: to both accountants', lambda v: v[0] == 200 and v[1]['sentTo'] == ['ann@example.com', 'kim@example.com'] and v[1]['failed'] == []
     and v[1]['text'] == 'Sent to ann@example.com, kim@example.com.' and v[1]['sent']['to'] == ['ann@example.com', 'kim@example.com'] and v[1]['sent']['by'] == 'Owner'
     and v[1]['sent']['times'] == 1 and v[1]['sent']['auto'] is False)
def files_ok(v):
    if len(v) != 2 or [m[0] for m in v] != ['ann@example.com', 'kim@example.com']: return False
    m = v[0]; f = {a[0]: a[2] for a in m[3]}
    return (m[1] == f'Sample Bistro: Books for {LBL}' and [a[0] for a in m[3]] == FILES and all(a[1] == 'text/csv' for a in m[3]) and m[3] == v[1][3]
            and f[FILES[0]].startswith('Month,Orders,') and f'\n{PM1},2,' in f[FILES[0]]
            and f'"Pat Example Produce","B8, late",{PM1}-20' in f[FILES[1]] and f[FILES[1]].endswith('Total,,,,,165.50,20.00,145.50,')
            and '"Batch ""7"""' in f[FILES[2]] and 'Card,' in f[FILES[2]]
            and f[FILES[3]].count('\n') >= 1 and f[FILES[4]].split('\n')[1].startswith(f'{PM1}-09,') and '"Deposit, thanks"' in f[FILES[4]] and f[FILES[4]].endswith('Total,,,,,50.00,')
            and f'{PM1}-07,25.00,supplies,"Pat Example Ice","Ice for the bar","Pat Example",No' in f[FILES[5]] and f[FILES[5]].endswith('Total,37.00,,,,,')
            and 'Paid-outs from the cash drawer: 2 paid-outs, $37.00' in m[2] and 'Attached as 6 spreadsheets (CSV):' in m[2])
same('mails', 'mails: one per accountant, six CSV files, same contents', files_ok)
same('send_to', 'send: only to the address given', lambda v: v[0] == 200 and v[1]['sentTo'] == ['pat@example.com'] and v[1]['sent']['times'] == 2 and v[1]['sent']['to'] == ['pat@example.com'])
same('mails_to', 'mails: one to the address given', lambda v: v == [('pat@example.com', f'Sample Bistro: Books for {LBL}', FILES)])
same('send_fail', 'send: 502 when no email went out', lambda v: v[0] == 502 and v[1]['error'].startswith('The email could not be sent (') and v[1]['error'].endswith('It is listed in Sent emails, where you can try again.'))
same('view_after', 'view: last sent kept, failure shown', lambda v: v[0]['to'] == ['pat@example.com'] and v[0]['times'] == 2 and v[1].startswith('ann@example.com: ') and v[2] == 'Sent to pat@example.com.')
same('emails_log', 'sent emails log: kind and the six files', lambda v: len(v) == 5 and sum(1 for e in v if e[2] == 'sent') == 3 and all([a[0] for a in e[3]] == FILES for e in v if e[2] == 'sent'))
same('auto_mgr', 'setting: owners only', lambda v: v == (403, {'error': 'Only the owner can change the accountant summary'}))
same('auto_bad', 'setting: 0 or 1', lambda v: v == 400)
same('auto_on', 'setting: on', lambda v: v == 200)
PM2 = addm(PM1, -1)
same('close_auto', 'close: the pack goes out with it', lambda v: v[0] == 200 and v[1] == {'sent': True, 'text': 'Pack sent to ann@example.com, kim@example.com.'} and PM2 in v[2])
same('mails_auto', 'mails: the closed month, both accountants', lambda v: [m[0] for m in v] == ['ann@example.com', 'kim@example.com'] and len(v[0][2]) == 6 and v[0][2][0] == f'sales-tax-{PM2}.csv'
     and f'"Pat Example Produce","B6",{PM2}-20' in v[0][3])
same('view_auto', 'view: sent when closed', lambda v: v['auto'] is True and v['to'] == ['ann@example.com', 'kim@example.com'] and v['times'] == 1)
same('close_auto_fail', 'close: a failed pack does not fail the close', lambda v: v[0] == 200 and v[1]['sent'] is False and v[1]['text'].startswith('Pack not sent: ') and PM2 in v[2])
same('close_auto_nobody', 'close: nobody to send to', lambda v: v == (200, {'sent': False, 'text': 'Pack not sent: Add an email address for your accountant first.'}))
same('audit', 'audited', lambda v: ('books.month_pack', f'{LBL} month pack emailed to ann@example.com, kim@example.com') in v
     and ('books.month_pack', f'{LBL} month pack emailed to pat@example.com') in v
     and any(a == 'books.month_pack' and d.startswith(f'{LBL} month pack to ann@example.com could not be sent (') for a, d in v)
     and any(a == 'books.month_pack' and d.endswith('(sent when the month was closed)') and 'emailed to' in d for a, d in v))
srv.shutdown()
done()
