"""Round 59, lane A: invoice payments on the old sales tax page (desk.js), the sent emails log (emaillog.js /
notify.js) and the monthly accountant pack (acctpack.js), each against its Go port.

Runs a fake mail server on 127.0.0.1:$FAKE_MAIL_PORT (default 18212). Both servers must be started with the TEST-ONLY
mail override (see contract_lane_c16.py and tests/README.md):
  BUZZHUB_TEST_PROVIDERS=1 MAIL_API_KEY=mk_test_fake MAIL_API_BASE=http://127.0.0.1:18212
1. GET /sales-tax: invoicePaymentsCents counts invoice_payments.at (it was always 0).
2. Accountant pack: settings (owner-only), preview GET /accountant-pack (numbers from orders, refunds, payroll, catering
   and invoices), CSV, send now (the email really goes out, same to / subject / text on both servers), the job
   (POST /accountant-pack/check {asOf}): once per month, the 1st to the 7th, at most 3 tries.
3. Sent emails: every send is logged; the fake answers 500 to check the failure path; GET /emails filters, GET
   /emails/:id with the body, POST /emails/:id/retry (failed only, once a minute, linked, audited), Needs you at 3
   failed emails in 24 hours."""
import datetime, json, os, re, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from contractlib import *
from tablekit import sqlite, pg, raw

# ---------------- the fake mail server ----------------
PORT = int(os.environ.get('FAKE_MAIL_PORT', '18212'))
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
            LOG.append({'path': self.path, 'auth': self.headers.get('Authorization', ''), 'body': json.loads(raw_) if raw_.strip() else None})
        if self.path != '/send': return self.reply(404, {'error': 'no route'})
        if 'mail' in FAIL: return self.reply(500, {'error': 'fake mail server is down'})
        return self.reply(200, {'id': f'msg{len(LOG)}'})

srv = ThreadingHTTPServer(('127.0.0.1', PORT), Fake)
threading.Thread(target=srv.serve_forever, daemon=True).start()

# ---------------- helpers ----------------
JN, JG = '/tmp/ja17_n', '/tmp/ja17_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '7172'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Ann Sample', 'role': 'staff', 'pin': '7171'}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro', 'pay_handles_enabled': '0'}, jar=jar)

NOW = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0)
AGO = lambda minutes: (NOW - datetime.timedelta(minutes=minutes)).strftime('%Y-%m-%d %H:%M:%S')
TODAY = call(N, 'GET', '/api/staff/catering-holds', jar=JN)[1]['today']
def addm(m, n):
    k = int(m[:4]) * 12 + int(m[5:7]) - 1 + n
    return f'{k // 12}-{k % 12 + 1:02d}'
CM = TODAY[:7]; PM1 = addm(CM, -1); PM2 = addm(CM, -2); PM3 = addm(CM, -3); NM = addm(CM, 1)

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}Z?$')
IDS = ('id', 'retryOf', 'root', 'userId', 'at')
def strip(v):
    if isinstance(v, dict): return {k: (re.sub(r'>\s+<', '><', x) if k == 'html' and isinstance(x, str) else strip(x)) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    if isinstance(v, str): return re.sub(r'https?://(localhost|127\.0\.0\.1):\d+', 'BASE', v)
    return v

def mails():
    """The emails the fake got since the last call: (path, auth, to, subject, text, has html, mono html)."""
    with LOCK:
        out = [dict(x) for x in LOG]; LOG.clear()
    b = lambda x: x['body'] or {}
    return [(x['path'], x['auth'], b(x).get('to'), b(x).get('subject'), strip(b(x).get('text')), bool(b(x).get('html')), 'white-space:pre-wrap' in (b(x).get('html') or '')) for x in out]

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    MJ = f'/tmp/ja17_{lab}_pat'; login(base, '7172', MJ)
    SJ = f'/tmp/ja17_{lab}_ann'; login(base, '7171', SJ)
    mails()
    FAIL.clear()

    # ---------------- 1. invoice payments on the old sales tax page ----------------
    for amt, at in [(12345, f'{PM1}-05 18:00:00'), (5000, f'{PM1}-20 18:00:00'), (777, f'{PM3}-10 18:00:00')]:
        own(lab, f"INSERT INTO invoice_payments (invoice_id, amount_cents, method, at) VALUES (999001, {amt}, 'card', '{at}')")
    r['old_inv'] = C('GET', f'/sales-tax?period=custom&from={PM1}-01&to={TODAY}')[1].get('invoicePaymentsCents')
    r['old_inv_all'] = C('GET', f'/sales-tax?period=custom&from={PM3}-01&to={TODAY}')[1].get('invoicePaymentsCents')

    # ---------------- 2. accountant pack: settings ----------------
    st = C('GET', '/settings')[1]
    r['set_defaults'] = (st.get('accountant_email'), st.get('accountant_pack'))
    r['set_bad'] = [S('PUT', '/settings', b) for b in ({'accountant_email': 'nope'}, {'accountant_email': 'a@b.c, d@e.f'}, {'accountant_pack': '2'})]
    r['set_mgr'] = S('PUT', '/settings', {'accountant_email': 'pat.accounts@example.com'}, MJ)
    r['send_noemail'] = S('POST', '/accountant-pack', {'month': PM1})
    r['set_ok'] = C('PUT', '/settings', {'accountant_email': ' pat.accounts@example.com ', 'accountant_pack': '1'})[0]
    r['set_after'] = (lambda s: (s.get('accountant_email'), s.get('accountant_pack')))(C('GET', '/settings')[1])

    # ---------------- 2. accountant pack: the numbers ----------------
    for num, sub, disc, tax, tip, paid in [(9917001, 10000, 1000, 720, 1500, f'{PM1}-05 18:00:00'), (9917002, 4000, 0, 320, 0, f'{PM1}-06 18:00:00'),
                                          (9917003, 2000, 0, 0, 0, f'{PM1}-07 18:00:00'), (9917004, 9999, 0, 800, 0, f'{PM2}-07 18:00:00')]:
        own(lab, f"INSERT INTO orders (number, status, subtotal_cents, tax_cents, tip_cents, total_cents, discount_cents, payment_method, paid_at, created_at) VALUES ({num}, 'paid', {sub}, {tax}, {tip}, {sub - disc + tax + tip}, {disc}, 'card', '{paid}', '{paid}')")
    own(lab, f"INSERT INTO orders (number, status, subtotal_cents, tax_cents, tip_cents, total_cents, discount_cents, payment_method, paid_at, created_at) VALUES (9917005, 'void', 5000, 400, 0, 5400, 0, 'card', '{PM1}-08 18:00:00', '{PM1}-08 18:00:00')")
    o1 = q(lab, 'SELECT id FROM orders WHERE number = 9917001')
    own(lab, f"INSERT INTO refunds (order_id, amount_cents, reason, method, at) VALUES ({o1}, 2000, 'Cold soup', 'card', '{PM1}-09 18:00:00')")
    ann = q(lab, "SELECT id FROM users WHERE name = 'Ann Sample'")
    own(lab, f"UPDATE users SET hourly_cents = 1600 WHERE id = {ann}")
    own(lab, f"INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) VALUES ({ann}, '{PM1}-10 15:00:00', '{PM1}-10 23:30:00', 30)")
    own(lab, f"INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) VALUES ({ann}, '{PM1}-11 15:00:00', '{PM1}-11 19:00:00', 0)")
    own(lab, f"INSERT INTO tip_payouts (period_from, period_to, user_id, hours, points, cents) VALUES ('{PM1}-01', '{PM1}-15', {ann}, 12, 12, 2500)")
    own(lab, f"INSERT INTO catering_holds (name, event_date, status, price_cents, add_tax, service_pct) VALUES ('A17 Office lunch', '{PM1}-12', 'used', 30000, 1, 0)")
    hid = q(lab, "SELECT id FROM catering_holds WHERE name = 'A17 Office lunch'")
    own(lab, f"INSERT INTO catering_hold_payments (hold_id, amount_cents, paid_on, method) VALUES ({hid}, 15000, '{PM2}-28', 'card')")
    own(lab, f"INSERT INTO catering_hold_payments (hold_id, amount_cents, paid_on, method) VALUES ({hid}, 17400, '{PM1}-12', 'cash')")
    own(lab, f"INSERT INTO catering_hold_refunds (hold_id, payment_id, amount_cents, reason, how, refunded_on) VALUES ({hid}, 0, 1000, 'Short a tray', 'manual', '{PM1}-14')")
    r['pack'] = S('GET', f'/accountant-pack?month={PM1}')
    r['pack_default'] = C('GET', '/accountant-pack')[1].get('month')
    r['pack_cm'] = C('GET', f'/accountant-pack?month={CM}')[0]
    r['pack_bad'] = [S('GET', f'/accountant-pack?month={m}') for m in ('2026-13', 'May', NM)]
    r['pack_staff'] = C('GET', f'/accountant-pack?month={PM1}', j=SJ)[0]
    r['pack_mgr'] = C('GET', f'/accountant-pack?month={PM1}', j=MJ)[0]
    r['pack_csv'] = raw(base, f'/api/staff/accountant-pack?month={PM1}&format=csv', jar)[2].decode()

    # ---------------- 2. send now ----------------
    mails()
    r['send'] = S('POST', '/accountant-pack', {'month': PM1})
    r['send_mail'] = mails()
    r['send_mgr'] = C('POST', '/accountant-pack', {'month': PM1}, MJ)[0]
    r['send_bad'] = S('POST', '/accountant-pack', {'month': NM})
    r['pack_after'] = S('GET', f'/accountant-pack?month={PM1}')[1].get('sent')
    r['send_audit'] = q(lab, "SELECT group_concat(detail, ' | ') FROM (SELECT detail FROM audit WHERE action = 'accountant.pack_send' ORDER BY id) x")

    # ---------------- 3. sent emails: the log ----------------
    lst = C('GET', '/emails')[1]
    r['log1'] = strip(lst)
    sent_id = lst['emails'][0]['id']
    r['log1_detail'] = S('GET', f'/emails/{sent_id}')
    r['log_retry_sent'] = S('POST', f'/emails/{sent_id}/retry', {})
    # the failure path: the mail server answers 500
    FAIL.add('mail')
    r['fail_send'] = S('POST', '/accountant-pack', {'month': PM2})
    r['fail_mail'] = mails()
    fl = C('GET', '/emails?status=failed')[1]
    r['fail_list'] = strip(fl)
    fid = fl['emails'][0]['id']
    r['fail_detail'] = S('GET', f'/emails/{fid}')
    r['retry1'] = S('POST', f'/emails/{fid}/retry', {})
    r['retry1_mail'] = len(mails())
    r['retry_again'] = S('POST', f'/emails/{fid}/retry', {})
    r['retry_staff'] = C('POST', f'/emails/{fid}/retry', {}, SJ)[0]
    # a minute later, and the mail server is back
    own(lab, f"UPDATE email_log SET at = '{AGO(5)}' WHERE retry_of IS NOT NULL")
    FAIL.clear()
    r['retry2'] = S('POST', f'/emails/{fid}/retry', {})
    r['retry2_mail'] = mails()
    r['retry_done'] = S('POST', f'/emails/{fid}/retry', {})
    r['chain'] = S('GET', f'/emails/{fid}')
    r['list_after'] = strip(C('GET', '/emails')[1])
    r['retry_audit'] = q(lab, "SELECT group_concat(detail, ' | ') FROM (SELECT detail FROM audit WHERE action = 'email.retry' ORDER BY id) x")
    # filters and checks
    r['flt'] = [(x[0], x[1].get('count') if x[0] == 200 else x[1]) for x in [S('GET', p) for p in (
        '/emails?status=sent', '/emails?kind=accountant-pack', '/emails?kind=receipt', '/emails?days=1', '/emails?days=90',
        '/emails?status=maybe', '/emails?days=0', '/emails?days=91', '/emails?days=abc', '/emails?days=1.5')]]
    r['emails_staff'] = C('GET', '/emails', j=SJ)[0]
    r['emails_mgr'] = C('GET', '/emails', j=MJ)[0]
    r['emails_404'] = S('GET', '/emails/99999999')
    r['retry_404'] = S('POST', '/emails/99999999/retry', {})
    # Needs you: 3 failed emails in 24 hours
    needs = lambda: [{k: n[k] for k in ('id', 'severity', 'title', 'detail', 'path')} for n in C('GET', '/command/autopilot')[1].get('needs', []) if 'emails-failed' in n['id']]
    r['needs0'] = needs()
    FAIL.add('mail')
    r['fail3'] = [S('POST', '/accountant-pack', {'month': PM3})[0] for _ in range(3)]
    FAIL.clear()
    mails()
    r['needs3'] = needs()
    r['failed24h'] = C('GET', '/emails')[1].get('failed24h')

    # ---------------- 2. the monthly job ----------------
    r['check_today'] = S('POST', '/accountant-pack/check', {})
    r['check_sent_month'] = S('POST', '/accountant-pack/check', {'asOf': f'{CM}-01'})  # PM1 was sent already
    r['check_pm2'] = S('POST', '/accountant-pack/check', {'asOf': f'{PM1}-03'})        # PM2 failed once: sent now
    r['check_pm2_mail'] = mails()
    r['check_pm2_again'] = S('POST', '/accountant-pack/check', {'asOf': f'{PM1}-04'})
    r['check_pm3'] = S('POST', '/accountant-pack/check', {'asOf': f'{PM2}-02'})        # PM3 failed 3 times: given up
    r['check_late'] = S('POST', '/accountant-pack/check', {'asOf': f'{PM2}-08'})
    r['check_bad'] = [S('POST', '/accountant-pack/check', b)[0] for b in ({'asOf': '2026-1-1'}, {'asOf': f'{NM}-01'})]
    r['check_staff'] = C('POST', '/accountant-pack/check', {}, MJ)[0]
    r['job_audit'] = q(lab, "SELECT group_concat(detail, ' | ') FROM (SELECT detail FROM audit WHERE action = 'accountant.pack' ORDER BY id) x")
    r['pack_pm2'] = S('GET', f'/accountant-pack?month={PM2}')[1].get('sent')
    own(lab, "DELETE FROM accountant_packs WHERE month = '" + PM2 + "'")
    C('PUT', '/settings', {'accountant_pack': '0'})
    r['check_off'] = S('POST', '/accountant-pack/check', {'asOf': f'{PM1}-03'})
    r['check_off_mail'] = mails()
    r['autopilot'] = [(j.get('key'), j.get('name'), j.get('every'), j.get('group')) for j in (C('GET', '/command/autopilot')[1].get('jobs') or []) if j.get('key') in ('accountant-pack', 'sent-emails-cleanup')]
    # the log keeps 90 days
    own(lab, "UPDATE email_log SET at = '2001-01-01 00:00:00' WHERE kind = 'accountant-pack' AND status = 'sent'")
    r['kept_all'] = C('GET', '/emails?days=90')[1].get('count')

for k in res['node']:
    check(f'{k}: same answer', res['node'][k] == res['go'].get(k), (res['node'][k], res['go'].get(k)))
check('same steps', set(res['node']) == set(res['go']))

n = res['node']
# 1. invoice payments
check('old page: invoice payments counted', n['old_inv'] == 17345 and n['old_inv_all'] == 18122, (n['old_inv'], n['old_inv_all']))
# 2. settings
check('settings: defaults, checked, owners only', n['set_defaults'] == ('', '0') and [x[0] for x in n['set_bad']] == [400] * 3 and n['set_mgr'][0] == 403
      and n['set_mgr'][1].get('error') == 'Only the owner can change the accountant summary' and n['set_ok'] == 200 and n['set_after'] == ('pat.accounts@example.com', '1'), (n['set_bad'], n['set_mgr'], n['set_after']))
check('send: needs an email first', n['send_noemail'][0] == 409 and n['send_noemail'][1]['error'] == "Add your accountant's email address first.", n['send_noemail'])
P = n['pack'][1]
check('pack: sales after discounts and tips', P['sales'] == {'orders': 3, 'grossCents': 16000, 'discountCents': 1000, 'netCents': 15000, 'tipsCents': 1500}, P['sales'])
check('pack: tax from the monthly report', P['tax']['orderTaxCents'] == 1040 and P['tax']['cateringTaxCents'] in (2662, 2663) and P['tax']['taxCents'] == 1040 + P['tax']['cateringTaxCents'] and P['tax']['rates'] == [8.875], P['tax'])
check('pack: refunds', P['refunds'] == {'count': 1, 'cents': 2000}, P['refunds'])
check('pack: payroll', P['payroll'] == {'people': 1, 'hours': 12, 'overtimeHours': 0, 'wagesCents': 19200, 'tipsPaidCents': 2500, 'totalCents': 21700}, P['payroll'])
check('pack: catering and invoices', P['catering'] == {'events': 1, 'eventsCents': 30000, 'payments': 1, 'paymentsCents': 17400, 'refundsCents': 1000, 'incomeCents': 16400}
      and P['invoices'] == {'payments': 2, 'cents': 17345, 'credits': 0, 'creditsCents': 0}, (P['catering'], P['invoices']))
check('pack: email text has plain tables and CSV links', 'Sales after discounts' in P['text'] and '$150.00' in P['text'] and f'/api/staff/payroll?from={PM1}-01' in P['text']
      and P['subject'].startswith('Monthly summary for ') and P['on'] is True and P['accountantEmail'] == 'pat.accounts@example.com' and P['sent'] is None, P['text'])
check('pack: default month, checked, owners only', n['pack_default'] == PM1 and n['pack_cm'] == 200 and [x[0] for x in n['pack_bad']] == [400] * 3
      and n['pack_bad'][2][1]['error'] == "That month hasn't started yet." and n['pack_staff'] == 403 and n['pack_mgr'] == 403, n['pack_bad'])
check('pack CSV', n['pack_csv'].splitlines()[0] == 'Section,Item,Value' and 'Sales,Sales after discounts,150.00' in n['pack_csv'] and 'Payroll,Hours worked,12' in n['pack_csv'], n['pack_csv'])
sm = n['send_mail']
check('send: one email to the accountant', n['send'][0] == 200 and n['send'][1]['to'] == 'pat.accounts@example.com' and len(sm) == 1 and sm[0][2] == 'pat.accounts@example.com'
      and sm[0][3] == f'Sample Bistro: Monthly summary for {P["label"]}' and sm[0][4].startswith('Hello,') and sm[0][6] is True, (n['send'], sm))
check('send: owners only, checked, recorded, audited', n['send_mgr'] == 403 and n['send_bad'][0] == 400 and n['pack_after']['status'] == 'sent' and n['pack_after']['by'] == 'Owner'
      and n['pack_after']['auto'] is False and n['send_audit'] == f'{P["label"]} summary emailed to pat.accounts@example.com', (n['pack_after'], n['send_audit']))
# 3. the log
L = n['log1']
# round 60: the list also names the attachments (the summary now carries three CSV files)
check('log: one sent email, no body in the list', L['count'] == 1 and {k: v for k, v in L['emails'][0].items() if k != 'attachments'} == {'to': 'pat.accounts@example.com', 'subject': f'Sample Bistro: Monthly summary for {P["label"]}',
      'kind': 'accountant-pack', 'status': 'sent', 'resent': False, 'canRetry': False} and len(L['emails'][0].get('attachments', [])) == 3 and L['kinds'] == ['accountant-pack'] and L['days'] == 30 and L['failed24h'] == 0, L)
D = n['log1_detail'][1]
check('log: the body only on the email', D['text'].startswith('Hello,') and D['html'].startswith('<div') and D['error'] is None and D['bodyCut'] is False and len(D['attempts']) == 1, D)
check('retry: only failed ones', n['log_retry_sent'][0] == 409 and n['log_retry_sent'][1]['error'] == 'Only an email that failed can be sent again.', n['log_retry_sent'])
check('failure: 502, logged with the reason', n['fail_send'][0] == 502 and 'The test mail server answered 500' in n['fail_send'][1]['error'] and len(n['fail_mail']) == 1
      and n['fail_list']['count'] == 1 and n['fail_list']['failed24h'] == 1 and n['fail_detail'][1]['error'] == 'The test mail server answered 500', (n['fail_send'], n['fail_detail']))
check('retry: fails again, linked, then once a minute', n['retry1'][0] == 200 and n['retry1'][1]['ok'] is False and n['retry1'][1]['status'] == 'failed' and n['retry1_mail'] == 1
      and n['retry_again'][0] == 429 and n['retry_staff'] == 403, (n['retry1'], n['retry_again']))
check('retry: sent, then not again', n['retry2'][0] == 200 and n['retry2'][1]['ok'] is True and len(n['retry2_mail']) == 1 and n['retry2_mail'][0][2] == 'pat.accounts@example.com'
      and n['retry_done'][0] == 409 and n['retry_done'][1]['error'] == 'This email already went out on a later try.', (n['retry2'], n['retry_done']))
ch = n['chain'][1]
check('retry: every try listed', [a['status'] for a in ch['attempts']] == ['failed', 'failed', 'sent'] and [a['by'] for a in ch['attempts']] == [None, 'Owner', 'Owner']
      and ch['resent'] is True and ch['canRetry'] is False, ch)
check('retry: audited', n['retry_audit'].count('accountant-pack email to pat.accounts@example.com') == 2 and 'failed again (The test mail server answered 500)' in n['retry_audit']
      and n['retry_audit'].endswith(': sent'), n['retry_audit'])
check('list: newest first, retries linked', n['list_after']['count'] == 4 and [e['status'] for e in n['list_after']['emails']] == ['sent', 'failed', 'failed', 'sent'], n['list_after'])
check('filters', n['flt'][:5] == [(200, 2), (200, 4), (200, 0), (200, 4), (200, 4)] and [x[0] for x in n['flt'][5:]] == [400] * 5, n['flt'])
check('emails: managers, not staff; 404', n['emails_staff'] == 403 and n['emails_mgr'] == 200 and n['emails_404'][0] == 404 and n['retry_404'][0] == 404)
check('needs you: from 3 failed emails', n['needs0'] == [] and n['fail3'] == [502] * 3 and n['failed24h'] == 3 and n['needs3'] == [{'id': 'main:emails-failed', 'severity': 'soon',
      'title': '3 emails could not be sent', 'detail': 'In the last 24 hours. Open Settings, Sent emails, to see why and send them again.', 'path': '/command/#store/emails'}], (n['needs3'], n['failed24h']))
# 2. job
check('job: not on the 25th, not a sent month', n['check_today'][1]['sent'] == [] if int(TODAY[8:10]) > 7 else True, n['check_today'])
check('job: month already sent', n['check_sent_month'][1]['sent'] == [], n['check_sent_month'])
c2 = n['check_pm2'][1]['sent']
check('job: a failed month goes out once', len(c2) == 1 and c2[0]['month'] == PM2 and c2[0]['status'] == 'sent' and len(n['check_pm2_mail']) == 1 and n['check_pm2_again'][1]['sent'] == []
      and n['pack_pm2']['auto'] is True and n['pack_pm2']['attempts'] == 2, (c2, n['pack_pm2']))
check('job: gives up after 3 tries, only to the 7th', n['check_pm3'][1]['sent'] == [] and n['check_late'][1]['sent'] == [] and n['check_bad'] == [400, 400] and n['check_staff'] == 403)
check('job: audited without a person', n['job_audit'] is not None and n['job_audit'].endswith('summary emailed to pat.accounts@example.com'), n['job_audit'])
check('job: off', n['check_off'][1] == {'on': False, 'to': 'pat.accounts@example.com', 'emailEnabled': True, 'sent': []} and n['check_off_mail'] == [], n['check_off'])
check('jobs listed', sorted(n['autopilot']) == [('accountant-pack', 'Monthly accountant summary', '1h', 'Money and suppliers'), ('sent-emails-cleanup', 'Clear old sent emails', '6h', 'Housekeeping')], n['autopilot'])
check('log: older than 90 days left out', n['kept_all'] == 5, n['kept_all'])
done()
