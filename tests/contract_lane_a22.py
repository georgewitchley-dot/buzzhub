"""Round 64, lane A: client account statements and unpaid invoice aging (invstatement.js / invstatement.go, with
club, invcredit, invplan and invlatefee), against the Go port.

This file runs a fake mail server on 127.0.0.1:$FAKE_MAIL_PORT (default 18802). Both servers must be started with the
TEST-ONLY overrides BUZZHUB_TEST_PROVIDERS=1 MAIL_API_KEY=mk_test_fake MAIL_API_BASE=http://127.0.0.1:18802
(tests/run_all.sh does this for lane_a22). Time: the test moves sent and payment times and due dates in the database
(like contract_lane_a21) and runs the monthly job with POST /invoices/statements-check.
1. Setting invoice_statements_monthly (0/1, default 0).
2. GET /invoices/aging: who, buckets, plan payments by their own due date (a late fee on a plan payment counts with
   that payment), per client rows, sort order.
3. GET /invoices/statement and /invoices/statement.csv: who, 400 / 404, client key (email, or name: when no email),
   opening balance, lines in order with the running balance, closing balance, open invoices, text.
4. POST /invoices/statement/send: who, no email, the email with its CSV and links, audit, sent emails log.
5. The monthly job: off, on (clients with something to show and an email), once per month."""
import base64, datetime, json, os, re, subprocess, threading, uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from contractlib import *
from tablekit import sqlite, pg

PORT = int(os.environ.get('FAKE_MAIL_PORT', '18802'))
LOG = []; LOCK = threading.Lock()

class Fake(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0)
        raw_ = self.rfile.read(n).decode() if n else ''
        if self.path == '/send':
            with LOCK: LOG.append(json.loads(raw_) if raw_.strip() else {})
            b = json.dumps({'id': 'msg'}).encode()
            self.send_response(200)
        else:
            b = json.dumps({'error': 'no route'}).encode()
            self.send_response(404)
        self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)

srv = ThreadingHTTPServer(('127.0.0.1', PORT), Fake)
threading.Thread(target=srv.serve_forever, daemon=True).start()

JN, JG = '/tmp/ja22_n', '/tmp/ja22_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '7482'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Sam Sample', 'role': 'staff', 'pin': '7481'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Ann Sample', 'role': 'accountant', 'pin': '7491'}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro'}, jar=jar)

TODAY = call(N, 'GET', '/api/staff/catering-holds', jar=JN)[1]['today']
def day(n): return (datetime.date.fromisoformat(TODAY) + datetime.timedelta(days=n)).isoformat()
THISM = TODAY[:7]
LASTM_DAY = (datetime.date.fromisoformat(TODAY).replace(day=1) - datetime.timedelta(days=10)).isoformat()
LASTM = LASTM_DAY[:7]
NEXTM = (datetime.date.fromisoformat(TODAY).replace(day=28) + datetime.timedelta(days=5)).isoformat()[:7]
MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
def mname(ym): return f'{MONTHS[int(ym[5:7]) - 1]} {ym[:4]}'

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?Z?$')
IDS = ('id', 'at', 'token', 'link', 'created_at', 'sent_at', 'paid_at', 'accepted_at', 'created_by', 'userId', 'user_id', 'url', 'invoiceId')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    if isinstance(v, str): return re.sub(r'(https?://(localhost|127\.0\.0\.1):\d+)?/(i|pay)/[A-Za-z0-9_-]+(\?l=[a-z0-9-]+)?', 'LINK', v)
    return v

def mails():
    with LOCK:
        out = [dict(x) for x in LOG]; LOG.clear()
    return sorted((x.get('to'), x.get('subject'), strip(x.get('text')), [(a.get('filename'), a.get('contentType'), base64.b64decode(a.get('content') or '').decode()) for a in (x.get('attachments') or [])]) for x in out)

def rawget(base, path, jar):
    """GET returning (status, content-type, content-disposition, body text)."""
    out = f'/tmp/c22-{uuid.uuid4().hex}'; hd = out + '.h'
    subprocess.run(['curl', '-s', '-o', out, '-D', hd, '-b', jarpath(jar), '-c', jarpath(jar), '-H', 'X-BuzzHub: 1', base + path], capture_output=True)
    body = open(out, 'rb').read().decode(); heads = open(hd).read(); os.remove(out); os.remove(hd)
    code = int(heads.split(' ', 2)[1]); h = {}
    for line in heads.splitlines()[1:]:
        if ':' in line: k, v = line.split(':', 1); h[k.strip().lower()] = v.strip()
    return code, h.get('content-type', '').replace(' ', ''), h.get('content-disposition', ''), body

DENY = 'Accountants can only look at reports.'
def inv(title, cust, email, cents, due=''):
    return {'title': title, 'customerName': cust, 'email': email, 'dueDate': due, 'eventDate': '', 'lines': [{'name': 'Buffet', 'qty': 1, 'cents': cents}], 'taxRate': 0, 'depositPct': 0, 'feeCents': 0}

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    MJ = f'/tmp/ja22_{lab}_pat'; login(base, '7482', MJ)
    SJ = f'/tmp/ja22_{lab}_sam'; login(base, '7481', SJ)
    AJ = f'/tmp/ja22_{lab}_ann'; login(base, '7491', AJ)
    mails()
    LAST = f'{LASTM_DAY} 18:00:00'

    # ================= 1. setting =================
    r['set_default'] = C('GET', '/settings')[1].get('invoice_statements_monthly')
    r['set_bad'] = C('PUT', '/settings', {'invoice_statements_monthly': '2'})[0]

    # ================= data =================
    ids = {}
    for key, body in [('I1', inv('Office lunch', 'Ann Sample', 'ann@example.com', 40000, due=day(-40))),
                      ('I2', inv('Board dinner', 'Ann  sample', 'ANN@example.com', 20000, due=day(10))),
                      ('I3', inv('Garden party', 'Pat Example', '', 30000, due=day(-75))),
                      ('I4', inv('Barn party', 'Kim Sample', 'kim@example.com', 60000, due=day(40))),
                      ('I5', inv('Picnic', 'Sky Example', 'sky@example.com', 15000, due=LASTM_DAY)),
                      ('I6', inv('Small lunch', 'Rae Example', 'rae@example.com', 1000, due=day(-3))),
                      ('I7', inv('Draft lunch', 'Lee Example', 'lee@example.com', 5000, due=day(-3))),
                      ('I8', inv('Cancelled lunch', 'Jo Example', 'jo@example.com', 5000, due=day(-30)))]:
        ids[key] = C('POST', '/invoices', body)[1]['id']
        if key != 'I7': C('POST', f"/invoices/{ids[key]}/send", {})
    I1, I2, I3, I4, I5, I6 = (ids[k] for k in ('I1', 'I2', 'I3', 'I4', 'I5', 'I6'))
    C('POST', f"/invoices/{ids['I8']}/cancel", {})
    # last month: Office lunch sent and part paid, Picnic sent and paid in full
    C('POST', f'/invoices/{I1}/payment', {'cents': 10000, 'method': 'cash'})
    C('POST', f'/invoices/{I5}/payment', {'cents': 15000, 'method': 'bank'})
    own(lab, f"UPDATE invoices SET sent_at = '{LAST}' WHERE id IN ({I1}, {I5})")
    own(lab, f"UPDATE invoice_payments SET at = '{LAST}' WHERE invoice_id IN ({I1}, {I5})")
    # this month: a check payment and a credit note on Office lunch
    C('POST', f'/invoices/{I1}/payment', {'cents': 5000, 'method': 'check'})
    r['credit'] = C('POST', f'/invoices/{I1}/credits', {'amountCents': 2000, 'reason': 'Cold coffee'})[0]
    # Barn party: a plan of 3 payments, then moved into the past; an online plan payment
    r['plan'] = C('PUT', f'/invoices/{I4}/plan', {'instalments': [{'dueOn': TODAY, 'amountCents': 20000}, {'dueOn': day(20), 'amountCents': 20000}, {'dueOn': day(40), 'amountCents': 20000}]})[0]
    own(lab, f"UPDATE invoice_plan_items SET due_on = '{day(-100)}' WHERE invoice_id = {I4} AND n = 1")
    own(lab, f"UPDATE invoice_plan_items SET due_on = '{day(-35)}' WHERE invoice_id = {I4} AND n = 2")
    own(lab, f"UPDATE invoice_plan_items SET due_on = '{day(20)}' WHERE invoice_id = {I4} AND n = 3")
    own(lab, f"INSERT INTO invoice_payments (invoice_id, amount_cents, method, note, payment_id) VALUES ({I4}, 5000, 'card', 'instalment', 999)")
    # late fees: Office lunch, Garden party and payment 1 of Barn party; Garden party's is waived
    C('PUT', '/settings', {'invoice_late_fee_days': '5', 'invoice_late_fee_max_count': '1'})
    r['fees'] = sorted((x['title'], x['instalment'], x['feeCents']) for x in C('POST', '/invoices/late-fee-check', {})[1]['added'])
    fee3 = [f for f in C('GET', '/invoices')[1]['invoices'] if f['id'] == I3][0]['lateFees'][0]['id']
    r['waive'] = C('DELETE', f'/invoices/{I3}/late-fees/{fee3}')[0]
    C('PUT', '/settings', {'invoice_late_fee_days': '0'})
    mails()

    # ================= 2. aging =================
    r['ag_staff'] = C('GET', '/invoices/aging', j=SJ)[0]
    r['ag_acc'] = S('GET', '/invoices/aging', j=AJ)
    r['ag'] = S('GET', '/invoices/aging', j=MJ)

    # ================= 3. statement =================
    r['st_staff'] = C('GET', '/invoices/statement?customer=ann%40example.com', j=SJ)[0]
    r['st_nocust'] = S('GET', '/invoices/statement')
    r['st_badmonth'] = S('GET', '/invoices/statement?customer=ann%40example.com&month=2026-13')
    r['st_emptymonth'] = S('GET', '/invoices/statement?customer=ann%40example.com&month=')
    r['st_future'] = S('GET', f'/invoices/statement?customer=ann%40example.com&month={NEXTM}')
    r['st_404'] = S('GET', '/invoices/statement?customer=nobody%40example.com')
    r['st_draft'] = S('GET', '/invoices/statement?customer=lee%40example.com')
    r['st_cancelled'] = S('GET', '/invoices/statement?customer=jo%40example.com')
    r['st_ann'] = S('GET', '/invoices/statement?customer=ann%40example.com')
    r['st_ann_caps'] = S('GET', f'/invoices/statement?customer=%20ANN%40Example.com&month={THISM}')
    r['st_ann_acc'] = S('GET', f'/invoices/statement?customer=ann%40example.com&month={LASTM}', j=AJ)
    r['st_ann_last'] = S('GET', f'/invoices/statement?customer=ann%40example.com&month={LASTM}')
    r['st_pat'] = S('GET', '/invoices/statement?customer=name%3Apat%20example')
    r['st_kim'] = S('GET', '/invoices/statement?customer=kim%40example.com')
    r['st_sky'] = S('GET', f'/invoices/statement?customer=sky%40example.com&month={LASTM}')
    r['csv'] = rawget(base, '/api/staff/invoices/statement.csv?customer=ann%40example.com', MJ)
    r['csv_acc'] = rawget(base, f'/api/staff/invoices/statement.csv?customer=ann%40example.com&month={LASTM}', AJ)
    r['csv_404'] = rawget(base, '/api/staff/invoices/statement.csv?customer=nobody%40example.com', MJ)[0]
    r['csv_staff'] = rawget(base, '/api/staff/invoices/statement.csv?customer=ann%40example.com', SJ)[0]

    # ================= 4. send =================
    r['send_staff'] = C('POST', '/invoices/statement/send', {'customer': 'ann@example.com'}, SJ)[0]
    r['send_acc'] = S('POST', '/invoices/statement/send', {'customer': 'ann@example.com'}, AJ)
    r['send_nocust'] = S('POST', '/invoices/statement/send', {})
    r['send_badmonth'] = S('POST', '/invoices/statement/send', {'customer': 'ann@example.com', 'month': 'May'})
    r['send_404'] = S('POST', '/invoices/statement/send', {'customer': 'nobody@example.com'})
    r['send_noemail'] = S('POST', '/invoices/statement/send', {'customer': 'name:pat example'})
    r['send_ok'] = S('POST', '/invoices/statement/send', {'customer': 'ann@example.com', 'month': THISM}, MJ)
    r['send_mail'] = mails()
    r['send_last'] = S('GET', '/invoices/statement?customer=ann%40example.com')[1]['lastSent']

    # ================= 5. monthly =================
    r['m_off'] = S('POST', '/invoices/statements-check', {})
    r['m_staff'] = C('POST', '/invoices/statements-check', {}, SJ)[0]
    r['m_acc'] = C('POST', '/invoices/statements-check', {}, AJ)[0]
    r['m_on'] = C('PUT', '/settings', {'invoice_statements_monthly': '1'}, MJ)[0]
    r['m_run'] = S('POST', '/invoices/statements-check', {})
    r['m_mail'] = mails()
    r['m_again'] = S('POST', '/invoices/statements-check', {})
    r['m_last'] = S('GET', f'/invoices/statement?customer=sky%40example.com&month={LASTM}')[1]['lastSent']
    C('PUT', '/settings', {'invoice_statements_monthly': '0'})
    r['log'] = sorted((m['to'], m['status']) for m in C('GET', '/emails?kind=invoice-statement')[1]['emails'])
    r['audit'] = sorted(a['detail'] for a in C('GET', '/audit')[1] if a['action'] == 'invoice.statement')
    r['jobs'] = [(j['key'], j['name']) for j in C('GET', '/command/autopilot')[1].get('jobs', []) if j.get('key') == 'invoice-statements']

n, g = res['node'], res['go']
def same(key, label=None, want=None):
    ok_ = n[key] == g[key] and (want is None or want(n[key]))
    check(label or key, ok_, f'node={n[key]!r}\n      go  ={g[key]!r}')

MN, LMN = mname(THISM), mname(LASTM)
same('set_default', 'setting: off by default', lambda v: v == '0')
same('set_bad', 'setting: only 0 or 1', lambda v: v == 400)
same('credit', 'data: credit note', lambda v: v == 200)
same('plan', 'data: payment plan', lambda v: v == 200)
same('fees', 'data: late fees added', lambda v: v == [('Barn party', 1, 2500), ('Garden party', None, 2500), ('Office lunch', None, 2500)])
same('waive', 'data: one waived', lambda v: v == 200)

# ---- aging ----
same('ag_staff', 'aging: staff cannot', lambda v: v == 403)
same('ag_acc', 'aging: an accountant can read it', lambda v: v[0] == 200)
same('ag', 'aging: the whole answer')
ag = n['ag'][1]
check('aging: buckets and labels', ag['buckets'] == [{'key': 'current', 'label': 'Not due yet', 'cents': 40000}, {'key': 'd1_30', 'label': '1–30 days late', 'cents': 1000},
      {'key': 'd31_60', 'label': '31–60 days late', 'cents': 45500}, {'key': 'd61_90', 'label': '61–90 days late', 'cents': 30000}, {'key': 'd90', 'label': 'Over 90 days late', 'cents': 17500}], ag.get('buckets'))
check('aging: totals', ag['owedCents'] == 134000 and ag['overdueCents'] == 94000 and ag['clientCount'] == 4 and ag['text'] == '$1340.00 is owed by 4 clients, $940.00 of it past due.', (ag['owedCents'], ag['overdueCents'], ag['text']))
check('aging: most overdue first', [(c['name'], c['daysLate']) for c in ag['clients']] == [('Kim Sample', 100), ('Pat Example', 75), ('Ann  sample', 40), ('Rae Example', 3)], [(c['name'], c['daysLate']) for c in ag['clients']])
kim = ag['clients'][0]
check('aging: plan payments by their own due date, the late fee with its payment', kim['buckets'] == {'current': 20000, 'd1_30': 0, 'd31_60': 20000, 'd61_90': 0, 'd90': 17500} and kim['owedCents'] == 57500 and kim['oldestDueOn'] == day(-100) and kim['invoices'][0]['plan'] is True, kim)
ann = ag['clients'][2]
check('aging: one client by email, both invoices', ann['customer'] == 'ann@example.com' and ann['email'] == 'ANN@example.com' and ann['buckets']['d31_60'] == 25500 and ann['buckets']['current'] == 20000 and [i['title'] for i in ann['invoices']] == ['Office lunch', 'Board dinner'], ann)
check('aging: client text', ann['text'] == 'Ann  sample owes $455.00, $255.00 of it past due (the oldest 40 days late)' and ag['clients'][1]['customer'] == 'name:pat example', (ann['text'], ag['clients'][1]['customer']))

# ---- statement ----
same('st_staff', 'statement: staff cannot', lambda v: v == 403)
same('st_nocust', 'statement: pick a client', lambda v: v == (400, {'error': 'Pick a client.'}))
same('st_badmonth', 'statement: bad month', lambda v: v == (400, {'error': 'Pick a month like 2026-01'}))
same('st_emptymonth', 'statement: empty month', lambda v: v == (400, {'error': 'Pick a month like 2026-01'}))
same('st_future', 'statement: a month not started', lambda v: v == (400, {'error': "That month hasn't started yet."}))
same('st_404', 'statement: unknown client', lambda v: v == (404, {'error': 'There are no invoices for this client.'}))
same('st_draft', 'statement: drafts left out', lambda v: v[0] == 404)
same('st_cancelled', 'statement: cancelled left out', lambda v: v[0] == 404)
same('st_ann', 'statement: this month')
st = n['st_ann'][1]
check('statement: balances', (st['openingCents'], st['chargesCents'], st['creditsCents'], st['closingCents'], st['owedNowCents']) == (30000, 22500, 7000, 45500, 45500), st)
check('statement: lines in order with the running balance', [(l['date'], l['kind'], l['text'], l['chargeCents'], l['creditCents'], l['balanceCents']) for l in st['lines']] == [
    (TODAY, 'invoice', 'Invoice: Board dinner', 20000, 0, 50000), (TODAY, 'late-fee', 'Late fee on Office lunch', 2500, 0, 52500),
    (TODAY, 'credit', 'Credit note CN-0001 on Office lunch: Cold coffee', 0, 2000, 50500), (TODAY, 'payment', 'Payment on Office lunch (check)', 0, 5000, 45500)], st['lines'])
check('statement: open invoices', [(o['title'], o['dueCents'], o['dueDate']) for o in st['openInvoices']] == [('Office lunch', 25500, day(-40)), ('Board dinner', 20000, day(10))], st['openInvoices'])
check('statement: the client', (st['customer'], st['name'], st['email'], st['month'], st['monthName'], st['from'], st['lastSent'], st['emailEnabled']) == ('ann@example.com', 'Ann  sample', 'ANN@example.com', THISM, MN, THISM + '-01', None, True), st)
check('statement: text', st['text'][:2] == [f'Statement for Ann  sample, {MN}', f'Balance at the start of {MN}: $300.00'] and st['text'][-3] == f'Balance at the end of {MN}: $455.00' and st['text'][3].endswith('Late fee on Office lunch, $25.00 charged. Balance $525.00') and st['text'][-2].startswith('Still open: Office lunch, $255.00 owed (due '), st['text'])
same('st_ann_caps', 'statement: the key ignores case and spaces', lambda v: v == n['st_ann'])
same('st_ann_acc', 'statement: an accountant can read it', lambda v: v[0] == 200)
same('st_ann_last', 'statement: last month', lambda v: v[0] == 200 and (v[1]['openingCents'], v[1]['closingCents']) == (0, 30000) and [(l['kind'], l['text'], l['balanceCents']) for l in v[1]['lines']] == [('invoice', 'Invoice: Office lunch', 40000), ('payment', 'Payment on Office lunch (cash)', 30000)])
same('st_pat', 'statement: a client without email, by name; a waived fee', lambda v: v[0] == 200 and v[1]['email'] is None and [(l['kind'], l['text'], l['balanceCents']) for l in v[1]['lines']] == [('invoice', 'Invoice: Garden party', 30000), ('late-fee', 'Late fee on Garden party', 32500), ('late-fee-waived', 'Late fee on Garden party waived', 30000)])
same('st_kim', 'statement: plan fee and an online plan payment', lambda v: v[0] == 200 and [(l['kind'], l['text']) for l in v[1]['lines']] == [('invoice', 'Invoice: Barn party'), ('late-fee', 'Late fee on Barn party (payment 1)'), ('payment', 'Online payment on Barn party (plan payment)')] and v[1]['closingCents'] == 57500)
same('st_sky', 'statement: paid in full last month', lambda v: v[0] == 200 and v[1]['closingCents'] == 0 and v[1]['openInvoices'] == [] and v[1]['text'][-1] == 'No unpaid invoices right now.' and v[1]['lines'][1]['text'] == 'Payment on Picnic (bank transfer)')
CSV = (f'Date,What,Invoice,Charged,Paid or taken off,Balance\n{THISM}-01,Balance at the start of the month,,,,300.00\n'
       f'{TODAY},Invoice: Board dinner,Board dinner,200.00,,500.00\n{TODAY},Late fee on Office lunch,Office lunch,25.00,,525.00\n'
       f'{TODAY},Credit note CN-0001 on Office lunch: Cold coffee,Office lunch,,20.00,505.00\n{TODAY},Payment on Office lunch (check),Office lunch,,50.00,455.00\n')
same('csv', 'csv: the rows', lambda v: v[0] == 200 and v[1] == 'text/csv;charset=utf-8' and v[2] == f'attachment; filename="statement-ann-sample-{THISM}.csv"' and v[3].startswith(CSV) and v[3].endswith(',Balance at the end of the month,,225.00,70.00,455.00\n'))
same('csv_acc', 'csv: an accountant can download it', lambda v: v[0] == 200)
same('csv_404', 'csv: unknown client', lambda v: v == 404)
same('csv_staff', 'csv: staff cannot', lambda v: v == 403)

# ---- send ----
same('send_staff', 'send: staff cannot', lambda v: v == 403)
same('send_acc', 'send: an accountant cannot', lambda v: v == (403, {'error': DENY}))
same('send_nocust', 'send: pick a client', lambda v: v == (400, {'error': 'Pick a client.'}))
same('send_badmonth', 'send: bad month', lambda v: v == (400, {'error': 'Pick a month like 2026-01'}))
same('send_404', 'send: unknown client', lambda v: v[0] == 404)
same('send_noemail', 'send: no email', lambda v: v == (400, {'error': 'This client has no email address. Add one to their invoice first.'}))
same('send_ok', 'send: sent', lambda v: v == (200, {'ok': True, 'emailed': True, 'to': 'ANN@example.com', 'month': THISM}))
same('send_mail', 'send: the email, with the CSV and a link to each open invoice', lambda v: len(v) == 1 and v[0][0] == 'ANN@example.com' and v[0][1] == f'Sample Bistro: Your statement for {MN}'
     and f'Hi Ann  sample,\n\nHere is your statement for {MN}.\n\nBalance at the start of the month: $300.00\nCharged in {MN}: $225.00\nPaid or taken off in {MN}: $70.00\nBalance at the end of the month: $455.00' in v[0][2]
     and 'Office lunch: $255.00 owed, due ' in v[0][2] and v[0][2].count('LINK') == 3 and v[0][3] == [(f'statement-ann-sample-{THISM}.csv', 'text/csv', n['csv'][3])])
same('send_last', 'send: remembered on the statement', lambda v: v == {'email': 'ANN@example.com', 'auto': False})

# ---- monthly ----
same('m_off', 'monthly: nothing while off', lambda v: v == (200, {'on': False, 'month': LASTM, 'count': 0, 'sent': [], 'emailEnabled': True}))
same('m_staff', 'monthly: staff cannot run it', lambda v: v == 403)
same('m_acc', 'monthly: an accountant cannot run it', lambda v: v == 403)
same('m_on', 'monthly: a manager turns it on', lambda v: v == 200)
same('m_run', 'monthly: last month, to clients with something to show and an email', lambda v: v[0] == 200 and [(x['customer'], x['closingCents'], x['text']) for x in v[1]['sent']] == [('ann@example.com', 30000, f'{LMN} statement sent to Ann  sample'), ('sky@example.com', 0, f'{LMN} statement sent to Sky Example')])
same('m_mail', 'monthly: the emails', lambda v: [(m[0], m[1]) for m in v] == [('ANN@example.com', f'Sample Bistro: Your statement for {LMN}'), ('sky@example.com', f'Sample Bistro: Your statement for {LMN}')] and 'You have no unpaid invoices right now. Thank you!' in v[1][2] and v[1][3][0][0] == f'statement-sky-example-{LASTM}.csv')
same('m_again', 'monthly: once per client per month', lambda v: v[1]['count'] == 0)
same('m_last', 'monthly: remembered', lambda v: v == {'email': 'sky@example.com', 'auto': True})
same('log', 'sent emails log', lambda v: v == [('ANN@example.com', 'sent'), ('ANN@example.com', 'sent'), ('sky@example.com', 'sent')])
same('audit', 'audited', lambda v: v == sorted([f'Ann  sample: {MN} statement emailed', f'Ann  sample: {LMN} statement emailed (monthly)', f'Sky Example: {LMN} statement emailed (monthly)']))
same('jobs', 'job listed', lambda v: v == [('invoice-statements', 'Monthly client statements')])
done()
