"""Round 62, lane A: payment plans on invoices and deposit reminders (invplan.js / invplan.go, with club.js and
invcredit.js), against the Go port.

This file runs one fake server on 127.0.0.1:$FAKE_MAIL_PORT (default 18452) for email (POST /send) and Stripe Checkout
(/v1/checkout/sessions). Both servers must be started with the TEST-ONLY overrides:
    BUZZHUB_TEST_PROVIDERS=1 MAIL_API_KEY=mk_test_fake MAIL_API_BASE=http://127.0.0.1:18452
    STRIPE_SECRET_KEY=sk_test_fake STRIPE_API_BASE=http://127.0.0.1:18452
(tests/run_all.sh does this for lane_a20).
1. Payment plans: PUT/DELETE /invoices/:id/plan (who, drafts, cancelled, 2-12 payments, real dates not in the past and
   in order, amounts over zero adding up to what is owed), payments applied in order, replacing only while nothing past
   the first payment is paid, the staff list (also for an accountant), the public page and paying the next payment
   online (part 'instalment').
2. Reminders with a plan: 3, 7 and 14 days after each payment's due date (each once), not after the invoice's due date;
   "Reminders sent: payment 1 day 7, ..."; Needs you inv-overdue-<id> after a payment's 14-day reminder.
3. Deposit reminders: setting invoice_deposit_reminder_days; POST /invoices/deposit-remind-check emails once when the
   deposit is unpaid and the event is that many days away or less (not past), again after the event date changes;
   not with reminders off, without an email, with the deposit paid or no deposit."""
import datetime, json, os, re, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qsl
from contractlib import *
from tablekit import sqlite, pg

# ---------------- the fake mail + Stripe server ----------------
PORT = int(os.environ.get('FAKE_MAIL_PORT', '18452'))
LOG = []; PAY = []; LOCK = threading.Lock(); STATE = {'n': 0, 'sessions': {}}

class Fake(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def reply(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)
    def handle_one(self, method):
        n = int(self.headers.get('Content-Length') or 0)
        raw_ = self.rfile.read(n).decode() if n else ''
        ctype = self.headers.get('Content-Type', '')
        body = dict(parse_qsl(raw_, keep_blank_values=True)) if 'urlencoded' in ctype else (json.loads(raw_) if raw_.strip() else None)
        p = self.path
        with LOCK:
            STATE['n'] += 1; k = STATE['n']
        if method == 'POST' and p == '/send':
            with LOCK: LOG.append({'path': p, 'body': body})
            return self.reply(200, {'id': f'msg{k}'})
        if method == 'POST' and p == '/v1/checkout/sessions':
            with LOCK: PAY.append({k2: v for k2, v in body.items() if 'name' in k2 or 'unit_amount' in k2})
            sid = f'cs_test_fake{k}'
            STATE['sessions'][sid] = {'id': sid, 'payment_status': 'paid', 'payment_intent': f'pi_fake{k}', 'metadata': {'payment_id': body.get('metadata[payment_id]'), 'loc': body.get('metadata[loc]')}}
            return self.reply(200, {'id': sid, 'url': f'https://checkout.example/{sid}'})
        if method == 'GET' and p.startswith('/v1/checkout/sessions/'):
            s = STATE['sessions'].get(p.rsplit('/', 1)[1])
            return self.reply(200, s) if s else self.reply(404, {'error': {'message': 'No such checkout session'}})
        return self.reply(404, {'error': {'message': f'fake: no route {method} {p}'}})
    def do_GET(self): self.handle_one('GET')
    def do_POST(self): self.handle_one('POST')

srv = ThreadingHTTPServer(('127.0.0.1', PORT), Fake)
threading.Thread(target=srv.serve_forever, daemon=True).start()

# ---------------- helpers ----------------
JN, JG = '/tmp/ja20_n', '/tmp/ja20_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '7482'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Sam Sample', 'role': 'staff', 'pin': '7481'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Ann Sample', 'role': 'accountant', 'pin': '7491'}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro', 'pay_handles_enabled': '0', 'card_provider': 'stripe'}, jar=jar)

TODAY = call(N, 'GET', '/api/staff/catering-holds', jar=JN)[1]['today']
def day(n): return (datetime.date.fromisoformat(TODAY) + datetime.timedelta(days=n)).isoformat()

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?Z?$')
IDS = ('id', 'at', 'token', 'link', 'created_at', 'sent_at', 'paid_at', 'accepted_at', 'created_by', 'userId', 'user_id', 'last_login_at', 'url')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    if isinstance(v, str): return re.sub(r'(https?://(localhost|127\.0\.0\.1):\d+)?/(i|pay)/[A-Za-z0-9_-]+', 'LINK', v)
    return v

def mails():
    """The emails the fake got since the last call: (to, subject, text)."""
    with LOCK:
        out = [dict(x) for x in LOG]; LOG.clear()
    b = lambda x: x['body'] or {}
    return sorted((b(x).get('to'), b(x).get('subject'), strip(b(x).get('text'))) for x in out)
def pays():
    with LOCK:
        out = [dict(x) for x in PAY]; PAY.clear()
    return out

DENY = 'Accountants can only look at reports.'
LINE = lambda cents: [{'name': 'Buffet', 'qty': 1, 'cents': cents}]
def inv(title, cust, email, cents, due='', event='', dep=0):
    return {'title': title, 'customerName': cust, 'email': email, 'dueDate': due, 'eventDate': event, 'lines': LINE(cents), 'taxRate': 0, 'depositPct': dep, 'feeCents': 0}
PLANF = ('plan', 'nextInstalment', 'nextPaymentText')

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    MJ = f'/tmp/ja20_{lab}_pat'; login(base, '7482', MJ)
    SJ = f'/tmp/ja20_{lab}_sam'; login(base, '7481', SJ)
    AJ = f'/tmp/ja20_{lab}_ann'; login(base, '7491', AJ)
    mails(); pays()
    lst = lambda j=jar: {i['title']: i for i in C('GET', '/invoices', j=j)[1]['invoices']}
    pick = lambda i, ks: strip({k: i.get(k) for k in ks})
    tokof = lambda i: q(lab, f'SELECT token FROM invoices WHERE id = {i}')

    # ================= 1. payment plans =================
    ids = {}
    for key, body in [('P1', inv('Wedding lunch', 'Ann Sample', 'ann@example.com', 90000, due=day(10), event=day(30))),
                      ('P2', inv('Office party', 'Pat Example', 'pat@example.com', 60000, due=day(-20))),
                      ('P3', inv('Small lunch', 'Kim Sample', 'kim@example.com', 10000, due=day(5))),
                      ('D', inv('Draft quote', 'Jo Example', 'jo@example.com', 5000)),
                      ('X', inv('Cancelled lunch', 'Lee Example', 'lee@example.com', 4000))]:
        x = C('POST', '/invoices', body)
        r[f'create_{key}'] = pick(x[1], PLANF + ('depositReminderOn', 'depositReminderText', 'plan_base_cents')) if key == 'P1' else x[0]
        ids[key] = x[1]['id']
        if key != 'D': C('POST', f"/invoices/{ids[key]}/send", {})
    C('POST', f"/invoices/{ids['X']}/cancel", {})
    P1, P2, P3 = ids['P1'], ids['P2'], ids['P3']
    PL = lambda *xs: {'instalments': [{'dueOn': d, 'amountCents': a} for d, a in xs]}
    r['plan_draft'] = S('PUT', f"/invoices/{ids['D']}/plan", PL((day(1), 2500), (day(2), 2500)))
    r['plan_cancelled'] = S('PUT', f"/invoices/{ids['X']}/plan", PL((day(1), 2000), (day(2), 2000)))
    r['plan_404'] = S('PUT', '/invoices/99999/plan', PL((day(1), 2000), (day(2), 2000)))
    r['plan_staff'] = S('PUT', f'/invoices/{P1}/plan', PL((day(1), 45000), (day(2), 45000)), SJ)
    r['plan_acc'] = S('PUT', f'/invoices/{P1}/plan', PL((day(1), 45000), (day(2), 45000)), AJ)
    r['plan_noarr'] = C('PUT', f'/invoices/{P1}/plan', {})[0]
    r['plan_one'] = S('PUT', f'/invoices/{P1}/plan', PL((day(1), 90000)))
    r['plan_13'] = S('PUT', f'/invoices/{P1}/plan', PL(*[(day(i + 1), 6923 if i else 90000 - 6923 * 12) for i in range(13)]))
    r['plan_past'] = S('PUT', f'/invoices/{P1}/plan', PL((day(-1), 45000), (day(2), 45000)))
    r['plan_order'] = S('PUT', f'/invoices/{P1}/plan', PL((day(5), 45000), (day(5), 45000)))
    r['plan_order2'] = S('PUT', f'/invoices/{P1}/plan', PL((day(5), 30000), (day(9), 30000), (day(7), 30000)))
    r['plan_baddate'] = S('PUT', f'/invoices/{P1}/plan', PL((day(1), 45000), ('2031-02-30', 45000)))
    r['plan_zero'] = S('PUT', f'/invoices/{P1}/plan', PL((day(1), 90000), (day(2), 0)))
    r['plan_sum'] = S('PUT', f'/invoices/{P1}/plan', PL((day(1), 45000), (day(2), 40000)))
    r['plan_ok'] = S('PUT', f'/invoices/{P1}/plan', PL((TODAY, 30000), (day(14), 30000), (day(28), 30000)), MJ)
    x = lst()['Wedding lunch']
    r['list1'] = pick(x, PLANF + ('dueCents', 'plan_base_cents', 'remindersText', 'nextReminderOn'))
    r['acc_sees'] = pick(lst(AJ)['Wedding lunch'], PLANF) == pick(x, PLANF)
    pub = call(base, 'GET', f'/api/i/{tokof(P1)}')
    r['public1'] = (pub[0], pick(pub[1], PLANF + ('dueCents',)))
    C('POST', f'/invoices/{P1}/payment', {'cents': 10000, 'method': 'check'})
    r['after_pay1'] = pick(lst()['Wedding lunch'], PLANF + ('status',))
    # only the first payment is (partly) paid: the plan can still be changed, for what is owed now
    r['replace_sum'] = S('PUT', f'/invoices/{P1}/plan', PL((day(1), 45000), (day(2), 45000)))
    r['replace_ok'] = S('PUT', f'/invoices/{P1}/plan', PL((day(1), 20000), (day(15), 60000)))
    r['after_replace'] = pick(lst()['Wedding lunch'], PLANF + ('plan_base_cents',))
    C('POST', f'/invoices/{P1}/payment', {'cents': 30000, 'method': 'cash'})
    r['after_pay2'] = pick(lst()['Wedding lunch'], PLANF)
    r['replace_locked'] = S('PUT', f'/invoices/{P1}/plan', PL((day(1), 25000), (day(15), 25000)))
    # a credit counts like a payment
    C('POST', f'/invoices/{P1}/credits', {'amountCents': 5000, 'reason': 'Fewer guests'})
    r['after_credit'] = pick(lst()['Wedding lunch'], PLANF + ('dueCents',))
    # remove a plan
    r['p3_set'] = S('PUT', f'/invoices/{P3}/plan', PL((day(3), 5000), (day(6), 5000)))
    r['p3_del_staff'] = S('DELETE', f'/invoices/{P3}/plan', j=SJ)
    r['p3_del'] = S('DELETE', f'/invoices/{P3}/plan', j=MJ)
    r['p3_del_again'] = S('DELETE', f'/invoices/{P3}/plan')
    r['p3_del_404'] = S('DELETE', '/invoices/99999/plan')
    r['p3_after'] = pick(lst()['Small lunch'], PLANF + ('plan_base_cents',))
    r['pay_noplan'] = (lambda x: (x[0], x[1]))(call(base, 'POST', f'/api/i/{tokof(P3)}/pay', {'part': 'instalment'}))
    r['pay_badpart'] = call(base, 'POST', f'/api/i/{tokof(P3)}/pay', {'part': 'half'})[0]
    r['audit_plan'] = sorted(a['detail'] for a in C('GET', '/audit')[1] if a['action'] == 'invoice.plan')

    # ================= 2. reminders with a plan =================
    r['p2_plan'] = S('PUT', f'/invoices/{P2}/plan', PL((TODAY, 20000), (day(10), 20000), (day(20), 20000)))
    own(lab, f"UPDATE invoice_plan_items SET due_on = '{day(-8)}' WHERE invoice_id = {P2} AND n = 1")
    own(lab, f"UPDATE invoice_plan_items SET due_on = '{day(-3)}' WHERE invoice_id = {P2} AND n = 2")
    C('PUT', '/settings', {'invoice_reminders': '1'})
    mails()
    r['check1'] = S('POST', '/invoices/remind-check', {})
    r['mail1'] = mails()
    r['check1_again'] = S('POST', '/invoices/remind-check', {})
    r['mail1_again'] = mails()
    r['p2_list1'] = pick(lst()['Office party'], PLANF + ('remindersText', 'nextReminderOn', 'remindersSent', 'reminder_step'))
    needs = lambda: [(re.sub(r'^[^:]*:', '', n['id']), strip({k: n[k] for k in ('severity', 'title', 'detail', 'path')})) for n in C('GET', '/command/autopilot')[1].get('needs', []) if 'inv-overdue' in n['id']]
    r['needs1'] = len(needs())
    own(lab, f"UPDATE invoice_plan_items SET due_on = '{day(-15)}' WHERE invoice_id = {P2} AND n = 1")
    r['check2'] = S('POST', '/invoices/remind-check', {})
    r['mail2'] = mails()
    r['p2_list2'] = pick(lst()['Office party'], ('remindersText', 'nextReminderOn'))
    r['needs2'] = [(i == f'inv-overdue-{P2}', x) for i, x in needs()]
    # the client pays the next payment online
    tok2 = tokof(P2)
    pub = call(base, 'GET', f'/api/i/{tok2}')
    r['p2_public'] = (pub[0], pick(pub[1], PLANF + ('dueCents', 'payOnline')))
    call(base, 'POST', f'/api/i/{tok2}/accept', {'name': 'Pat Example'})
    pr = call(base, 'POST', f'/api/i/{tok2}/pay', {'part': 'instalment'})
    r['pay_start'] = (pr[0], strip(pr[1]))
    ptok = re.search(r'/pay/([A-Za-z0-9_-]+)', pr[1].get('url', '')).group(1) if pr[0] == 200 else ''
    cd = call(base, 'POST', f'/api/pay/{ptok}/card', {})
    vf = call(base, 'POST', f'/api/pay/{ptok}/verify', {'ref': cd[1].get('url', '').rsplit('/', 1)[-1] if isinstance(cd[1], dict) else ''})
    r['pay_steps'] = (cd[0], vf[0], strip(vf[1]))
    r['pay_fake'] = pays()
    r['p2_after_pay'] = pick(lst()['Office party'], PLANF + ('status', 'paidCents', 'dueCents', 'remindersText', 'nextReminderOn'))
    r['needs3'] = len(needs())
    pb = call(base, 'POST', f'/api/i/{tok2}/pay', {'part': 'balance'})
    r['pay_balance'] = (pb[0], strip(pb[1]))
    if pb[0] == 200: call(base, 'POST', f"/api/pay/{re.search(r'/pay/([A-Za-z0-9_-]+)', pb[1]['url']).group(1)}/card", {})
    r['pay_balance_fake'] = pays()
    r['audit_remind'] = sorted(strip(a['detail']) for a in C('GET', '/audit')[1] if a['action'] == 'invoice.reminder')

    # ================= 3. deposit reminders =================
    r['dep_default'] = C('GET', '/settings')[1].get('invoice_deposit_reminder_days')
    r['dep_check_off'] = S('POST', '/invoices/deposit-remind-check', {})
    r['dep_bad'] = C('PUT', '/settings', {'invoice_deposit_reminder_days': '61'})[0]
    r['dep_bad2'] = C('PUT', '/settings', {'invoice_deposit_reminder_days': '-1'})[0]
    for key, body in [('Q1', inv('Birthday dinner', 'Kim Sample', 'kim@example.com', 40000, event=day(3), dep=50)),
                      ('Q2', inv('Far party', 'Jo Example', 'jo@example.com', 40000, event=day(10), dep=50)),
                      ('Q3', inv('Past party', 'Jo Example', 'jo@example.com', 40000, event=day(-1), dep=50)),
                      ('Q4', inv('Quiet party', 'Jo Example', 'jo@example.com', 40000, event=day(2), dep=50)),
                      ('Q5', inv('No email party', 'Jo Example', '', 40000, event=day(4), dep=50)),
                      ('Q6', inv('Deposit paid party', 'Jo Example', 'jo@example.com', 40000, event=day(1), dep=50)),
                      ('Q7', inv('No deposit party', 'Jo Example', 'jo@example.com', 40000, event=day(1))),
                      ('Q8', inv('Same day party', 'Lee Example', 'lee@example.com', 30000, event=TODAY, dep=20)),
                      ('Q9', inv('Draft party', 'Lee Example', 'lee@example.com', 30000, event=day(1), dep=20))]:
        ids[key] = C('POST', '/invoices', body)[1]['id']
        if key != 'Q9': C('POST', f"/invoices/{ids[key]}/send", {})
    C('PUT', f"/invoices/{ids['Q4']}/remind", {'on': False})
    C('POST', f"/invoices/{ids['Q6']}/payment", {'cents': 20000, 'method': 'check'})
    r['dep_on'] = C('PUT', '/settings', {'invoice_deposit_reminder_days': '5'}, MJ)[0]
    mails()
    r['dep_staff'] = S('POST', '/invoices/deposit-remind-check', {}, SJ)
    r['dep_check1'] = S('POST', '/invoices/deposit-remind-check', {}, MJ)
    r['dep_mail1'] = mails()
    r['dep_again'] = S('POST', '/invoices/deposit-remind-check', {})
    r['dep_mail_again'] = mails()
    x = lst()
    r['dep_list'] = {t: (i['depositReminderOn'] == TODAY, i['depositReminderText'], i['deposit_reminder_event'] == i['event_date'] if i['deposit_reminder_on'] else None) for t, i in x.items() if 'party' in t or t == 'Birthday dinner'}
    # a new event date: reminded again (now 4 days away)
    q1 = ids['Q1']
    r['dep_edit'] = C('PUT', f'/invoices/{q1}', inv('Birthday dinner', 'Kim Sample', 'kim@example.com', 40000, event=day(4), dep=50))[0]
    r['dep_list_edit'] = pick(lst()['Birthday dinner'], ('depositReminderOn', 'depositReminderText'))
    r['dep_check2'] = S('POST', '/invoices/deposit-remind-check', {})
    r['dep_mail2'] = mails()
    r['dep_log'] = (lambda e: sorted((m['to'], m['status']) for m in e))(C('GET', '/emails?kind=invoice-deposit-reminder')[1]['emails'])
    r['dep_audit'] = sorted(strip(a['detail']) for a in C('GET', '/audit')[1] if a['action'] == 'invoice.deposit_reminder')
    r['dep_off'] = C('PUT', '/settings', {'invoice_deposit_reminder_days': '0'})[0]

n, g = res['node'], res['go']
def same(key, label=None, want=None):
    ok_ = n[key] == g[key] and (want is None or want(n[key]))
    check(label or key, ok_, f'node={n[key]!r}\n      go  ={g[key]!r}')
TWELVE = 'A payment plan has 2 to 12 payments.'

# ---- 1. plans ----
same('create_P1', 'plan: a new invoice has none', lambda v: v['plan'] == [] and v['nextInstalment'] is None and v['nextPaymentText'] is None and v['plan_base_cents'] == 0 and v['depositReminderText'] is None)
same('plan_draft', 'plan: not on a draft', lambda v: v == (409, {'error': 'Send the invoice before you set up a payment plan. A draft can still be changed.'}))
same('plan_cancelled', 'plan: not on a cancelled invoice', lambda v: v == (409, {'error': 'This invoice is cancelled.'}))
same('plan_404', 'plan: unknown invoice', lambda v: v[0] == 404)
same('plan_staff', 'plan: staff cannot', lambda v: v == (403, {'error': 'Not allowed for your role'}))
same('plan_acc', 'plan: an accountant cannot', lambda v: v == (403, {'error': DENY}))
same('plan_noarr', 'plan: needs the payments', lambda v: v == 400)
same('plan_one', 'plan: at least 2 payments', lambda v: v == (400, {'error': TWELVE}))
same('plan_13', 'plan: at most 12 payments', lambda v: v == (400, {'error': TWELVE}))
same('plan_past', 'plan: no date in the past', lambda v: v == (400, {'error': 'Payment 1: the date is in the past.'}))
same('plan_order', 'plan: dates in order (same day)', lambda v: v == (400, {'error': 'Payment 2 must be due after payment 1.'}))
same('plan_order2', 'plan: dates in order', lambda v: v == (400, {'error': 'Payment 3 must be due after payment 2.'}))
same('plan_baddate', 'plan: a real date', lambda v: v == (400, {'error': 'Payment 2: pick a real date.'}))
same('plan_zero', 'plan: amounts over zero', lambda v: v == (400, {'error': 'Payment 2: the amount must be more than zero.'}))
same('plan_sum', 'plan: adds up to what is owed', lambda v: v == (400, {'error': 'The payments add up to $850.00, but $900.00 is owed. They must add up to exactly what is owed.'}))
same('plan_ok', 'plan: set by a manager', lambda v: v[0] == 200 and v[1]['ok'] is True and [p['status'] for p in v[1]['plan']] == ['due', 'upcoming', 'upcoming'] and v[1]['nextInstalment']['leftCents'] == 30000 and v[1]['nextPaymentText'].startswith('Next payment $300.00 on '))
same('list1', 'plan: on the staff list', lambda v: len(v['plan']) == 3 and v['plan_base_cents'] == 0 and v['nextInstalment']['n'] == 1)
same('acc_sees', 'plan: an accountant sees it on the invoice list', lambda v: v is True)
same('public1', 'plan: on the client page', lambda v: v[0] == 200 and len(v[1]['plan']) == 3 and v[1]['nextPaymentText'].startswith('Next payment $300.00'))
same('after_pay1', 'plan: a payment goes to the first payment', lambda v: v['plan'][0]['paidCents'] == 10000 and v['plan'][0]['status'] == 'due' and v['nextInstalment']['leftCents'] == 20000 and v['nextPaymentText'].startswith('Next payment $200.00'))
same('replace_sum', 'plan: a new plan adds up to what is owed now', lambda v: v == (400, {'error': 'The payments add up to $900.00, but $800.00 is owed. They must add up to exactly what is owed.'}))
same('replace_ok', 'plan: replaced while only the first payment is paid', lambda v: v[0] == 200 and [p['paidCents'] for p in v[1]['plan']] == [0, 0])
same('after_replace', 'plan: the new plan starts from what was paid', lambda v: v['plan_base_cents'] == 10000)
same('after_pay2', 'plan: payments fill the payments in order', lambda v: [(p['paidCents'], p['status']) for p in v['plan']] == [(20000, 'paid'), (10000, 'due')] and v['nextInstalment']['n'] == 2 and v['nextInstalment']['leftCents'] == 50000)
same('replace_locked', 'plan: locked once money came in past the first payment', lambda v: v == (409, {'error': 'Money has come in past the first payment, so this plan can no longer be changed.'}))
same('after_credit', 'plan: a credit counts like a payment', lambda v: v['plan'][1]['paidCents'] == 15000 and v['dueCents'] == 45000)
same('p3_set', 'plan: another plan', lambda v: v[0] == 200)
same('p3_del_staff', 'plan: staff cannot remove it', lambda v: v[0] == 403)
same('p3_del', 'plan: removed', lambda v: v == (200, {'ok': True}))
same('p3_del_again', 'plan: nothing to remove', lambda v: v == (404, {'error': 'This invoice has no payment plan.'}))
same('p3_del_404', 'plan: unknown invoice', lambda v: v == (404, {'error': 'Not found'}))
same('p3_after', 'plan: gone from the list', lambda v: v['plan'] == [] and v['nextInstalment'] is None)
same('pay_noplan', 'plan: paying the next payment needs a plan', lambda v: v == (409, {'error': 'This invoice has no payment plan.'}))
same('pay_badpart', 'plan: pay part checked', lambda v: v == 400)
same('audit_plan', 'plan: audited', lambda v: len(v) == 4 and any('payment plan changed, 2 payments of $800.00 in all' in d for d in v) and 'Small lunch: payment plan removed' in v)

# ---- 2. reminders with a plan ----
same('p2_plan', 'reminders: a plan on an invoice whose own due date has passed', lambda v: v[0] == 200)
same('check1', 'reminders: per payment, not for the invoice due date', lambda v: v[1]['count'] == 2 and [(x['instalment'], x['step']) for x in v[1]['sent']] == [(1, 7), (2, 3)])
same('mail1', 'reminders: the emails name the payment', lambda v: len(v) == 2 and all(m[0] == 'pat@example.com' for m in v) and 'payment 1 of 3 for Office party' in v[0][1] and '$200.00' in v[0][2] and 'LINK' in v[0][2])
same('check1_again', 'reminders: each once', lambda v: v[1]['count'] == 0)
same('mail1_again', 'reminders: nothing again', lambda v: v == [])
same('p2_list1', 'reminders: shown on the invoice', lambda v: v['remindersText'] == 'Reminders sent: payment 1 day 7, payment 2 day 3' and v['nextReminderOn'] == day(4) and v['remindersSent'] == [] and v['reminder_step'] == 0 and [p['status'] for p in v['plan']] == ['late', 'late', 'due'] and v['nextPaymentText'].startswith('Payment of $200.00 was due on '))
same('needs1', 'reminders: nothing needs you yet', lambda v: v == 0)
same('check2', 'reminders: the 14-day one for the first payment', lambda v: [(x['instalment'], x['step']) for x in v[1]['sent']] == [(1, 14)])
same('mail2', 'reminders: the 14-day email', lambda v: len(v) == 1 and 'just reply' in v[0][2])
same('p2_list2', 'reminders: "payment 1 day 7, payment 1 day 14"', lambda v: v['remindersText'] == 'Reminders sent: payment 1 day 7, payment 1 day 14, payment 2 day 3' and v['nextReminderOn'] == day(4))
same('needs2', 'reminders: Needs you after a payment\'s 14-day reminder', lambda v: len(v) == 1 and v[0][0] and v[0][1]['detail'].startswith('Payment 1 of 3 ($200.00) was due on ') and '$600.00 is still owed in all' in v[0][1]['detail'])
same('p2_public', 'pay: the client page offers the next payment', lambda v: v[0] == 200 and v[1]['payOnline'] is True and v[1]['nextInstalment']['leftCents'] == 20000)
same('pay_start', 'pay: the next payment online', lambda v: v[0] == 200)
same('pay_steps', 'pay: paid at the fake card provider', lambda v: v[0] == 200 and v[1] == 200)
same('pay_fake', 'pay: the amount and name sent to the card provider', lambda v: len(v) == 1 and '20000' in v[0].values() and any('(payment 1 of 3)' in str(x) for x in v[0].values()))
same('p2_after_pay', 'pay: the online payment goes to the first payment', lambda v: v['paidCents'] == 20000 and v['plan'][0]['status'] == 'paid' and v['nextInstalment']['n'] == 2 and v['remindersText'] == 'Reminders sent: payment 1 day 7, payment 1 day 14, payment 2 day 3')
same('needs3', 'pay: the paid payment no longer needs you', lambda v: v == 0)
same('pay_balance', 'pay: paying the full balance is still allowed', lambda v: v[0] == 200)
same('pay_balance_fake', 'pay: the full balance', lambda v: len(v) == 1 and '40000' in v[0].values())
same('audit_remind', 'reminders: audited per payment', lambda v: len(v) == 3 and 'Office party: payment 1 day 14 reminder sent ($200.00 owed)' in v)

# ---- 3. deposit reminders ----
same('dep_default', 'deposit: off by default', lambda v: v == '0')
same('dep_check_off', 'deposit: nothing while off', lambda v: v == (200, {'on': False, 'days': 0, 'count': 0, 'sent': [], 'emailEnabled': True}))
same('dep_bad', 'deposit: at most 60 days', lambda v: v == 400)
same('dep_bad2', 'deposit: not negative', lambda v: v == 400)
same('dep_on', 'deposit: 5 days before', lambda v: v == 200)
same('dep_staff', 'deposit: staff cannot check', lambda v: v[0] == 403)
same('dep_check1', 'deposit: the events close enough with a deposit owed', lambda v: v[1]['on'] is True and v[1]['days'] == 5 and sorted(x['title'] for x in v[1]['sent']) == ['Birthday dinner', 'Same day party'])
same('dep_mail1', 'deposit: the emails', lambda v: len(v) == 2 and v[0][0] == 'kim@example.com' and 'Birthday dinner is in 3 days' in v[0][2] and 'deposit of $200.00' in v[0][2] and 'LINK' in v[0][2] and 'Same day party is today' in v[1][2] and '$60.00' in v[1][2])
same('dep_again', 'deposit: once per invoice', lambda v: v[1]['count'] == 0)
same('dep_mail_again', 'deposit: no second email', lambda v: v == [])
same('dep_list', 'deposit: "Deposit reminder sent" for staff', lambda v: v['Birthday dinner'][1] is not None and v['Birthday dinner'][1].startswith('Deposit reminder sent ') and v['Far party'][1] is None and v['Quiet party'][1] is None)
same('dep_edit', 'deposit: the event moves', lambda v: v == 200)
same('dep_list_edit', 'deposit: a new event date clears it', lambda v: v == {'depositReminderOn': None, 'depositReminderText': None})
same('dep_check2', 'deposit: reminded again for the new date', lambda v: [x['title'] for x in v[1]['sent']] == ['Birthday dinner'])
same('dep_mail2', 'deposit: the second email', lambda v: len(v) == 1 and 'in 4 days' in v[0][2])
same('dep_log', 'deposit: in the sent emails log', lambda v: len(v) == 3)
same('dep_audit', 'deposit: audited', lambda v: len(v) == 3 and any(d.startswith('Birthday dinner: deposit reminder sent ($200.00 due, event ') for d in v))
same('dep_off', 'deposit: turned off', lambda v: v == 200)
done()
