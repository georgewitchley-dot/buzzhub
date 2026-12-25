"""Round 61, lane A: only owners change an accountant (security.js / accountant.go), unpaid invoice reminders and credit
notes on invoices (invcredit.js / invcredit.go, club.js invoiceTotals), each against its Go port.

This file runs a fake mail server on 127.0.0.1:$FAKE_MAIL_PORT (default 18352). Both servers must be started with the
TEST-ONLY mail override:
    BUZZHUB_TEST_PROVIDERS=1 MAIL_API_KEY=mk_test_fake MAIL_API_BASE=http://127.0.0.1:18352
(tests/run_all.sh does this for lane_a19).
1. A manager (or anyone but an owner) changing an accountant through /users/:id/... (driver, area, tip role, sign-out,
   PIN reset), tip points, minors, time off or celebrations gets 403 "Only the owner can change an accountant.".
2. Reminders: setting invoice_reminders; POST /invoices/remind-check emails the client 3, 7 and 14 days after the due
   date (only the latest step when several are due, each step once), not for drafts, paid invoices, invoices without an
   email or with reminders turned off; "Reminders sent: day 7, day 14"; Needs you inv-overdue-<id> after the 14-day one.
3. Credit notes: POST/GET /invoices/:id/credits, CN-0001 numbering, limits, an invoice credited in full is paid, a
   payment after a credit settles it, the public invoice page, the old sales tax page and the accountant summary."""
import datetime, json, os, re, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from contractlib import *
from tablekit import sqlite, pg

# ---------------- the fake mail server ----------------
PORT = int(os.environ.get('FAKE_MAIL_PORT', '18352'))
LOG = []; LOCK = threading.Lock()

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
        return self.reply(200, {'id': f'msg{len(LOG)}'})

srv = ThreadingHTTPServer(('127.0.0.1', PORT), Fake)
threading.Thread(target=srv.serve_forever, daemon=True).start()

# ---------------- helpers ----------------
JN, JG = '/tmp/ja19_n', '/tmp/ja19_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '7382'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Sam Sample', 'role': 'staff', 'pin': '7381'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Ann Sample', 'role': 'accountant', 'pin': '7391'}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro', 'pay_handles_enabled': '0'}, jar=jar)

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
IDS = ('id', 'at', 'token', 'link', 'created_at', 'sent_at', 'paid_at', 'accepted_at', 'created_by', 'userId', 'user_id', 'last_login_at')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    if isinstance(v, str): return re.sub(r'(https?://(localhost|127\.0\.0\.1):\d+)?/i/[A-Za-z0-9_-]+', 'LINK', v)
    return v

def mails():
    """The emails the fake got since the last call: (to, subject, text)."""
    with LOCK:
        out = [dict(x) for x in LOG]; LOG.clear()
    b = lambda x: x['body'] or {}
    return sorted((b(x).get('to'), b(x).get('subject'), strip(b(x).get('text'))) for x in out)

ONLY = 'Only the owner can change an accountant.'
DENY = 'Accountants can only look at reports.'
LINE = lambda cents, n=1: [{'name': 'Lunch box', 'qty': n, 'cents': cents}]
def inv(title, cust, email, due, cents, dep=0):
    return {'title': title, 'customerName': cust, 'email': email, 'dueDate': due, 'lines': LINE(cents), 'taxRate': 0, 'depositPct': dep, 'feeCents': 0}

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    MJ = f'/tmp/ja19_{lab}_pat'; login(base, '7382', MJ)
    SJ = f'/tmp/ja19_{lab}_sam'; login(base, '7381', SJ)
    AJ = f'/tmp/ja19_{lab}_ann'; login(base, '7391', AJ)
    mails()
    users = {u['name']: u['id'] for u in C('GET', '/users')[1]}
    acc, sam = users['Ann Sample'], users['Sam Sample']

    # ================= 1. only owners change an accountant =================
    r['mgr_acc'] = [(m, p, S(m, p, b, MJ)) for m, p, b in [
        ('PUT', f'/users/{acc}/driver', {'driver': True}), ('PUT', f'/users/{acc}/area', {'area': 'bar'}), ('PUT', f'/users/{acc}/tip-role', {'tipRole': ''}),
        ('POST', f'/users/{acc}/revoke', {}), ('PUT', f'/users/{acc}', {'pin': '7395'}), ('PUT', f'/users/{acc}', {'name': 'Ann Changed'}),
        ('POST', f'/users/{acc}/punch', {}), ('PUT', '/tips/points', {'userId': acc, 'points': 1}), ('PUT', f'/celebrations/{acc}', {'birthday': None, 'hiredOn': None}),
        ('POST', f'/pto/{acc}', {'kind': 'use', 'hours': 1, 'day': TODAY}), ('PUT', f'/minors/{acc}', {})]]
    r['mgr_other'] = [S('PUT', f'/users/{sam}/area', {'area': 'bar'}, MJ), S('PUT', f'/users/{sam}/driver', {'driver': True}, MJ), S('PUT', '/tips/points', {'userId': sam, 'points': 1}, MJ)]
    r['staff_acc'] = S('PUT', f'/users/{acc}/area', {'area': 'bar'}, SJ)
    r['owner_acc'] = [S('PUT', f'/users/{acc}/area', {'area': 'bar'}), S('PUT', f'/users/{acc}/driver', {'driver': False}), S('PUT', '/tips/points', {'userId': acc, 'points': 0})]
    r['acc_unchanged'] = (q(lab, f'SELECT name FROM users WHERE id = {acc}'), q(lab, f'SELECT area FROM users WHERE id = {acc}'))
    r['mgr_get_ok'] = C('GET', '/users', j=MJ)[0]

    # ================= 2. unpaid invoice reminders =================
    r['setting_default'] = C('GET', '/settings')[1].get('invoice_reminders')
    ids = {}
    for key, body in [('A', inv('Office lunch', 'Ann Sample', 'ann@example.com', day(-8), 15000)),
                      ('B', inv('Team dinner', 'Pat Example', 'pat@example.com', day(-15), 20000)),
                      ('C', inv('Board meeting', 'Lee Example', '', day(-20), 9000)),
                      ('D', inv('Garden party', 'Kim Sample', 'kim@example.com', day(-4), 12000)),
                      ('E', inv('Draft quote', 'Jo Example', 'jo@example.com', day(-10), 5000)),
                      ('F', inv('Picnic', 'Sam Sample', 'sam@example.com', day(-30), 8000)),
                      ('H', inv('Brunch', 'Ann Sample', 'ann@example.com', day(5), 10000, 50)),
                      ('K', inv('Lunch to cancel', 'Ann Sample', 'ann@example.com', day(2), 4000))]:
        x = C('POST', '/invoices', body)
        r[f'create_{key}'] = strip(x[1]) if key in ('A', 'H') else x[0]
        ids[key] = x[1]['id']
        if key != 'E': C('POST', f"/invoices/{ids[key]}/send", {})
    C('POST', f"/invoices/{ids['B']}/payment", {'cents': 5000, 'method': 'check'})
    C('POST', f"/invoices/{ids['F']}/payment", {'cents': 8000, 'method': 'cash'})
    C('POST', f"/invoices/{ids['K']}/cancel", {})
    r['remind_off'] = S('PUT', f"/invoices/{ids['D']}/remind", {'on': False})
    r['remind_404'] = S('PUT', '/invoices/99999/remind', {'on': False})
    r['remind_bad'] = C('PUT', f"/invoices/{ids['D']}/remind", {'on': 'yes'})[0]
    r['remind_staff'] = S('PUT', f"/invoices/{ids['D']}/remind", {'on': False}, SJ)
    mails()
    r['check_off'] = S('POST', '/invoices/remind-check', {})
    r['mail_off'] = mails()
    r['setting_bad'] = C('PUT', '/settings', {'invoice_reminders': 'maybe'})[0]
    r['setting_on'] = C('PUT', '/settings', {'invoice_reminders': '1'})[0]
    lst = lambda: {i['title']: i for i in C('GET', '/invoices')[1]['invoices']}
    r['next'] = {t: (i['nextReminderOn'], i['remindersSent'], i['remindersText']) for t, i in lst().items()}
    r['check1'] = S('POST', '/invoices/remind-check', {})
    r['mail1'] = mails()
    r['check_again'] = S('POST', '/invoices/remind-check', {})
    r['mail_again'] = mails()
    x = lst()
    r['after1'] = {t: (i['remindersSent'], i['remindersText'], i['nextReminderOn'], i['reminder_step'], i['last_reminder_on'] == TODAY) for t, i in x.items()}
    needs = lambda: [(re.sub(r'^[^:]*:', '', n['id']), strip({k: n[k] for k in ('severity', 'title', 'detail', 'path')})) for n in C('GET', '/command/autopilot')[1].get('needs', []) if 'inv-overdue' in n['id']]
    r['needs1'] = [(i == f"inv-overdue-{ids['B']}", x) for i, x in needs()]
    # A: two weeks late now
    own(lab, f"UPDATE invoices SET due_date = '{day(-14)}' WHERE id = {ids['A']}")
    S('PUT', f"/invoices/{ids['D']}/remind", {'on': True}, MJ)
    r['check2'] = S('POST', '/invoices/remind-check', {}, MJ)
    r['mail2'] = mails()
    x = lst()
    r['after2'] = {t: (i['remindersSent'], i['remindersText'], i['nextReminderOn']) for t, i in x.items()}
    r['needs2'] = len(needs())
    r['emails_log'] = (lambda e: sorted((m['to'], m['status']) for m in e))(C('GET', '/emails?kind=invoice-reminder')[1]['emails'])
    r['audit_remind'] = sorted(strip(a['detail']) for a in C('GET', '/audit')[1] if a['action'] in ('invoice.reminder', 'invoice.remind'))

    # ================= 3. credit notes =================
    B, A, H = ids['B'], ids['A'], ids['H']
    r['cr_draft'] = S('POST', f"/invoices/{ids['E']}/credits", {'amountCents': 100, 'reason': 'Oops'})
    r['cr_cancelled'] = S('POST', f"/invoices/{ids['K']}/credits", {'amountCents': 100, 'reason': 'Oops'})
    r['cr_paid'] = S('POST', f"/invoices/{ids['F']}/credits", {'amountCents': 100, 'reason': 'Oops'})
    r['cr_404'] = S('POST', '/invoices/99999/credits', {'amountCents': 100, 'reason': 'Oops'})
    r['cr_too_much'] = S('POST', f'/invoices/{B}/credits', {'amountCents': 15001, 'reason': 'Too much'})
    r['cr_no_reason'] = S('POST', f'/invoices/{B}/credits', {'amountCents': 100, 'reason': '  '})
    r['cr_zero'] = C('POST', f'/invoices/{B}/credits', {'amountCents': 0, 'reason': 'Zero'})[0]
    r['cr_staff'] = S('POST', f'/invoices/{B}/credits', {'amountCents': 100, 'reason': 'Staff'}, SJ)
    r['cr_acc'] = S('POST', f'/invoices/{B}/credits', {'amountCents': 100, 'reason': 'Accountant'}, AJ)
    r['cr1'] = S('POST', f'/invoices/{B}/credits', {'amountCents': 5000, 'reason': 'Late delivery'}, MJ)
    r['get1'] = S('GET', f'/invoices/{B}/credits')
    r['cr2'] = S('POST', f'/invoices/{B}/credits', {'amountCents': 10000, 'reason': ' Settled with the client '})
    r['cr_left0'] = S('POST', f'/invoices/{B}/credits', {'amountCents': 1, 'reason': 'More'})
    r['get2'] = S('GET', f'/invoices/{B}/credits')
    r['get_acc'] = S('GET', f'/invoices/{B}/credits', j=AJ) == S('GET', f'/invoices/{B}/credits')
    r['get_404'] = S('GET', '/invoices/99999/credits')
    r['cr_full_A'] = S('POST', f'/invoices/{A}/credits', {'amountCents': 15000, 'reason': 'Wrong order'})
    # deposit 50% of $100: a $60 credit leaves $40, so the deposit due is $40
    r['cr_H'] = S('POST', f'/invoices/{H}/credits', {'amountCents': 6000, 'reason': 'Fewer guests'})
    x = lst()
    r['list_after'] = {t: strip({k: i[k] for k in ('status', 'totalCents', 'paidCents', 'creditedCents', 'dueCents', 'depositDueCents', 'credits', 'nextReminderOn')}) for t, i in x.items()}
    r['needs3'] = len(needs())
    tok = q(lab, f'SELECT token FROM invoices WHERE id = {H}')
    pub = call(base, 'GET', f'/api/i/{tok}')
    r['public'] = (pub[0], {k: pub[1].get(k) for k in ('totalCents', 'paidCents', 'creditedCents', 'dueCents', 'depositDueCents', 'status')})
    r['pay_H'] = S('POST', f'/invoices/{H}/payment', {'cents': 4000, 'method': 'cash'})
    r['H_after'] = (lambda i: (i['status'], i['dueCents'], i['paidCents'], i['creditedCents']))(lst()['Brunch'])
    r['numbers'] = [c['number'] for i in (B, A, H) for c in C('GET', f'/invoices/{i}/credits')[1]['credits']]
    r['audit_credit'] = sorted(a['detail'] for a in C('GET', '/audit')[1] if a['action'] == 'invoice.credit')
    st = C('GET', f'/sales-tax?period=custom&from={day(-40)}&to={TODAY}')[1]
    r['old_tax'] = (st.get('invoicePaymentsCents'), st.get('invoiceCreditsCents'))
    pk = C('GET', f'/accountant-pack?month={TODAY[:7]}')[1]
    r['pack_inv'] = pk.get('invoices')
    r['pack_text'] = pk.get('text', '').split('INVOICES')[-1].split('Attached')[0]

n, g = res['node'], res['go']
def same(key, label=None, want=None):
    ok_ = n[key] == g[key] and (want is None or want(n[key]))
    check(label or key, ok_, f'node={n[key]!r}\n      go  ={g[key]!r}')

# ---- 1. accountants ----
same('mgr_acc', 'accountant: a manager cannot change one through any /users route', lambda v: all(x[2] == (403, {'error': ONLY}) for x in v))
same('mgr_other', 'accountant: other people are unaffected', lambda v: all(x == (200, {'ok': True}) for x in v))
same('staff_acc', 'accountant: staff are refused too', lambda v: v == (403, {'error': ONLY}))
same('owner_acc', 'accountant: the owner can', lambda v: all(x == (200, {'ok': True}) for x in v))
same('acc_unchanged', 'accountant: the manager changed nothing', lambda v: v == ('Ann Sample', 'bar'))
same('mgr_get_ok', 'accountant: reading the team still works', lambda v: v == 200)

# ---- 2. reminders ----
same('setting_default', 'reminders: off by default', lambda v: v == '0')
same('create_A', 'invoice: a new invoice has reminders on and no credits', lambda v: v['remind'] == 1 and v['credits'] == [] and v['remindersSent'] == [] and v['creditedCents'] == 0)
same('create_H', 'invoice: with a deposit')
same('remind_off', 'reminders: turned off for one invoice', lambda v: v == (200, {'ok': True, 'remind': False}))
same('remind_404', 'reminders: unknown invoice', lambda v: v[0] == 404)
same('remind_bad', 'reminders: a bad switch', lambda v: v == 400)
same('remind_staff', 'reminders: staff cannot', lambda v: v[0] == 403)
same('check_off', 'reminders: nothing while the setting is off', lambda v: v[0] == 200 and v[1]['on'] is False and v[1]['count'] == 0)
same('mail_off', 'reminders: no email while off', lambda v: v == [])
same('setting_bad', 'reminders: setting checked', lambda v: v == 400)
same('setting_on', 'reminders: turned on', lambda v: v == 200)
same('next', 'reminders: the next reminder day on each invoice', lambda v: v['Office lunch'][0] == day(-5) and v['Garden party'][0] is None and v['Picnic'][0] is None)
same('check1', 'reminders: day 7 for one, day 14 for the other', lambda v: v[0] == 200 and v[1]['count'] == 2 and sorted(x['step'] for x in v[1]['sent']) == [7, 14])
same('mail1', 'reminders: the emails (to, subject, text with the amount owed)', lambda v: len(v) == 2 and v[0][0] == 'ann@example.com' and '$150.00 is still owed on Office lunch' in v[0][2] and 'LINK' in v[0][2] and '$150.00' in v[1][2])
same('check_again', 'reminders: each step once', lambda v: v[1]['count'] == 0)
same('mail_again', 'reminders: nothing sent again', lambda v: v == [])
same('after1', 'reminders: what was sent shows on the invoice', lambda v: v['Office lunch'][1] == 'Reminders sent: day 7' and v['Team dinner'][1] == 'Reminders sent: day 14' and v['Team dinner'][2] is None)
same('needs1', 'reminders: Needs you after the 14-day one', lambda v: len(v) == 1 and v[0][0] and v[0][1]['path'] == '/command/#sales/invoices')
same('check2', 'reminders: two weeks late now, and back on for another', lambda v: v[1]['count'] == 2 and sorted(x['step'] for x in v[1]['sent']) == [3, 14])
same('mail2', 'reminders: the second emails', lambda v: len(v) == 2)
same('after2', 'reminders: "day 7, day 14"', lambda v: v['Office lunch'][1] == 'Reminders sent: day 7, day 14' and v['Garden party'][1] == 'Reminders sent: day 3')
same('needs2', 'reminders: two invoices need you', lambda v: v == 2)
same('emails_log', 'reminders: in the sent emails log', lambda v: len(v) == 4)
same('audit_remind', 'reminders: audited', lambda v: len(v) == 6)

# ---- 3. credits ----
same('cr_draft', 'credit: not on a draft', lambda v: v == (409, {'error': 'Send the invoice before you credit it. A draft can still be changed.'}))
same('cr_cancelled', 'credit: not on a cancelled invoice', lambda v: v == (409, {'error': 'This invoice is cancelled.'}))
same('cr_paid', 'credit: nothing left on a paid invoice', lambda v: v == (409, {'error': 'Nothing is left to credit on this invoice.'}))
same('cr_404', 'credit: unknown invoice', lambda v: v[0] == 404)
same('cr_too_much', 'credit: at most what is left after payments', lambda v: v == (400, {'error': 'You can credit at most $150.00 on this invoice.'}))
same('cr_no_reason', 'credit: needs a reason', lambda v: v == (400, {'error': 'reason: Say what the credit is for'}))
same('cr_zero', 'credit: more than zero', lambda v: v == 400)
same('cr_staff', 'credit: staff cannot', lambda v: v == (403, {'error': 'Not allowed for your role'}))
same('cr_acc', 'credit: an accountant cannot', lambda v: v == (403, {'error': DENY}))
same('cr1', 'credit: CN-0001 by a manager', lambda v: v == (200, {'ok': True, 'number': 'CN-0001', 'status': 'sent', 'creditedCents': 5000, 'dueCents': 10000}))
same('get1', 'credit: the list and what the credit note prints')
same('cr2', 'credit: the rest, the invoice is settled', lambda v: v == (200, {'ok': True, 'number': 'CN-0002', 'status': 'paid', 'creditedCents': 15000, 'dueCents': 0}))
same('cr_left0', 'credit: nothing left', lambda v: v == (409, {'error': 'Nothing is left to credit on this invoice.'}))
same('get2', 'credit: two credits, trimmed reason', lambda v: [c['reason'] for c in v[1]['credits']] == ['Late delivery', 'Settled with the client'] and v[1]['leftCents'] == 0)
same('get_acc', 'credit: an accountant sees the credits', lambda v: v is True)
same('get_404', 'credit: unknown invoice', lambda v: v[0] == 404)
same('cr_full_A', 'credit: a full credit', lambda v: v[1]['number'] == 'CN-0003' and v[1]['status'] == 'paid')
same('cr_H', 'credit: on an invoice with a deposit', lambda v: v[1]['dueCents'] == 4000 and v[1]['status'] == 'sent')
same('list_after', 'credit: the invoice list counts credits', lambda v: v['Brunch']['depositDueCents'] == 4000 and v['Team dinner']['status'] == 'paid' and v['Picnic']['creditedCents'] == 0)
same('needs3', 'credit: settled invoices no longer need you', lambda v: v == 0)
same('public', 'credit: the client page shows the credit', lambda v: v[0] == 200 and v[1]['creditedCents'] == 6000 and v[1]['dueCents'] == 4000)
same('pay_H', 'credit: paying the rest settles it', lambda v: v == (200, {'ok': True, 'status': 'paid'}))
same('H_after', 'credit: paid', lambda v: v == ('paid', 0, 4000, 6000))
same('numbers', 'credit: numbered per location', lambda v: v == ['CN-0001', 'CN-0002', 'CN-0003', 'CN-0004'])
same('audit_credit', 'credit: audited', lambda v: 'Team dinner: CN-0001 for $50.00 (Late delivery)' in v)
same('old_tax', 'reports: the old sales tax page lists credits', lambda v: v == (17000, 36000))
same('pack_inv', 'reports: the accountant summary counts credits', lambda v: v['credits'] == 4 and v['creditsCents'] == 36000)
same('pack_text', 'reports: and says so in the email', lambda v: 'Credit notes issued' in v and '$360.00' in v)
done()
