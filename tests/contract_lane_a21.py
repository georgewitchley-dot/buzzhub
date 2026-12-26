"""Round 63, lane A: invoice late fees and payment plans that no longer add up (invlatefee.js / invlatefee.go, with
invplan.js / invplan.go and club.js / club.go), against the Go port.

This file runs a fake mail server on 127.0.0.1:$FAKE_MAIL_PORT (default 18602). Both servers must be started with the
TEST-ONLY overrides BUZZHUB_TEST_PROVIDERS=1 MAIL_API_KEY=mk_test_fake MAIL_API_BASE=http://127.0.0.1:18602
(tests/run_all.sh does this for lane_a21). Time: the test moves due dates and fee dates in the database (like
contract_lane_a19/a20) and runs the job with POST /invoices/late-fee-check.
1. Settings: invoice_late_fee_days (0-90), invoice_late_fee_type (flat | percent), invoice_late_fee_value (cents, or
   basis points up to 2500 for percent), invoice_late_fee_max_count (1-3).
2. Late fees without a plan: who, when (days past due, then days after the previous fee, up to the most), never on
   drafts, cancelled, paid or with the invoice's switch off; the line on the staff list and the client page; the
   email (only with reminders on and an email); waiving (who, 404, month close, settles the invoice); audits.
3. Plans: planOutOfStep after a line edit, Needs you inv-plan-step-<id>, POST /invoices/:id/plan/rebuild (who, 404,
   409, equal split, paid payments kept, a new payment when none is unpaid), late fees added to the late payment."""
import datetime, json, os, re, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from contractlib import *
from tablekit import sqlite, pg

PORT = int(os.environ.get('FAKE_MAIL_PORT', '18602'))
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

JN, JG = '/tmp/ja21_n', '/tmp/ja21_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '7482'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Sam Sample', 'role': 'staff', 'pin': '7481'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Ann Sample', 'role': 'accountant', 'pin': '7491'}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro'}, jar=jar)

TODAY = call(N, 'GET', '/api/staff/catering-holds', jar=JN)[1]['today']
def day(n): return (datetime.date.fromisoformat(TODAY) + datetime.timedelta(days=n)).isoformat()
LASTM_DAY = (datetime.date.fromisoformat(TODAY).replace(day=1) - datetime.timedelta(days=10)).isoformat()
LASTM = LASTM_DAY[:7]
MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
def short(d): return f'{MON[int(d[5:7]) - 1]} {int(d[8:10])}'

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?Z?$')
IDS = ('id', 'at', 'token', 'link', 'created_at', 'sent_at', 'paid_at', 'accepted_at', 'created_by', 'userId', 'user_id', 'url')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    if isinstance(v, str): return re.sub(r'(https?://(localhost|127\.0\.0\.1):\d+)?/(i|pay)/[A-Za-z0-9_-]+', 'LINK', v)
    return v

def mails():
    with LOCK:
        out = [dict(x) for x in LOG]; LOG.clear()
    return sorted((x.get('to'), x.get('subject'), strip(x.get('text'))) for x in out)

DENY = 'Accountants can only look at reports.'
def inv(title, cust, email, cents, due='', event='', dep=0):
    return {'title': title, 'customerName': cust, 'email': email, 'dueDate': due, 'eventDate': event, 'lines': [{'name': 'Buffet', 'qty': 1, 'cents': cents}], 'taxRate': 0, 'depositPct': dep, 'feeCents': 0}
FEEF = ('lateFees', 'lateFeeCents', 'totalCents', 'dueCents', 'depositCents', 'late_fees', 'status')
PLANF = ('plan', 'nextInstalment', 'nextPaymentText', 'planOutOfStep')

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    MJ = f'/tmp/ja21_{lab}_pat'; login(base, '7482', MJ)
    SJ = f'/tmp/ja21_{lab}_sam'; login(base, '7481', SJ)
    AJ = f'/tmp/ja21_{lab}_ann'; login(base, '7491', AJ)
    mails()
    lst = lambda j=jar: {i['title']: i for i in C('GET', '/invoices', j=j)[1]['invoices']}
    pick = lambda i, ks: strip({k: i.get(k) for k in ks})
    tokof = lambda i: q(lab, f'SELECT token FROM invoices WHERE id = {i}')
    feeids = lambda title: [f['id'] for f in lst()[title]['lateFees']]
    needs = lambda pre: [(n['id'].split(':')[-1], strip({k: n[k] for k in ('severity', 'title', 'detail', 'path')})) for n in C('GET', '/command/autopilot')[1].get('needs', []) if pre in n['id']]

    # ================= 1. settings =================
    st = C('GET', '/settings')[1]
    r['set_default'] = {k: st.get(k) for k in ('invoice_late_fee_days', 'invoice_late_fee_type', 'invoice_late_fee_value', 'invoice_late_fee_max_count')}
    r['set_bad'] = [C('PUT', '/settings', b)[0] for b in ({'invoice_late_fee_days': '91'}, {'invoice_late_fee_days': '-1'}, {'invoice_late_fee_type': 'half'}, {'invoice_late_fee_value': '100001'},
                                                         {'invoice_late_fee_max_count': '0'}, {'invoice_late_fee_max_count': '4'}, {'invoice_late_fee_value': '1.5'})]
    r['set_pct_big'] = S('PUT', '/settings', {'invoice_late_fee_type': 'percent', 'invoice_late_fee_value': '3000'})
    r['set_pct_big2'] = S('PUT', '/settings', {'invoice_late_fee_type': 'percent'})  # 2500 already stored: fine
    r['set_pct_big3'] = S('PUT', '/settings', {'invoice_late_fee_value': '2501'})
    r['set_flat'] = C('PUT', '/settings', {'invoice_late_fee_type': 'flat', 'invoice_late_fee_value': '2500'}, MJ)[0]
    r['check_off'] = S('POST', '/invoices/late-fee-check', {})

    # ================= 2. late fees without a plan =================
    ids = {}
    for key, body in [('L1', inv('Office lunch', 'Ann Sample', 'ann@example.com', 40000, due=day(-10), dep=25)),
                      ('L2', inv('Team dinner', 'Pat Example', 'pat@example.com', 40000, due=day(-3))),
                      ('L3', inv('Quiet lunch', 'Kim Sample', 'kim@example.com', 30000, due=day(-20))),
                      ('L4', inv('Draft lunch', 'Jo Example', 'jo@example.com', 30000, due=day(-20))),
                      ('L5', inv('Paid lunch', 'Jo Example', 'jo@example.com', 30000, due=day(-20))),
                      ('L6', inv('No email lunch', 'Lee Example', '', 30000, due=day(-20))),
                      ('L7', inv('Cancelled lunch', 'Lee Example', 'lee@example.com', 30000, due=day(-20))),
                      ('L8', inv('Undated lunch', 'Lee Example', 'lee@example.com', 30000))]:
        ids[key] = C('POST', '/invoices', body)[1]['id']
        if key != 'L4': C('POST', f"/invoices/{ids[key]}/send", {})
    C('POST', f"/invoices/{ids['L5']}/payment", {'cents': 30000, 'method': 'cash'})
    C('POST', f"/invoices/{ids['L7']}/cancel", {})
    L1, L2, L3, L6 = ids['L1'], ids['L2'], ids['L3'], ids['L6']
    r['sw_staff'] = S('PUT', f'/invoices/{L3}/late-fees', {'on': False}, SJ)
    r['sw_acc'] = S('PUT', f'/invoices/{L3}/late-fees', {'on': False}, AJ)
    r['sw_bad'] = C('PUT', f'/invoices/{L3}/late-fees', {'on': 'no'})[0]
    r['sw_404'] = S('PUT', '/invoices/99999/late-fees', {'on': False})
    r['sw_off'] = S('PUT', f'/invoices/{L3}/late-fees', {'on': False}, MJ)
    r['list0'] = pick(lst()['Office lunch'], FEEF)
    r['check_staff'] = S('POST', '/invoices/late-fee-check', {}, SJ)
    r['check_acc'] = S('POST', '/invoices/late-fee-check', {}, AJ)
    C('PUT', '/settings', {'invoice_late_fee_days': '5', 'invoice_late_fee_max_count': '2', 'invoice_reminders': '1'})
    mails()
    r['check1'] = S('POST', '/invoices/late-fee-check', {}, MJ)
    r['mail1'] = mails()
    r['check1_again'] = S('POST', '/invoices/late-fee-check', {})
    x = lst()
    r['list1'] = {t: pick(i, FEEF) for t, i in x.items()}
    r['acc_list'] = pick(lst(AJ)['Office lunch'], ('lateFees', 'lateFeeCents', 'dueCents'))
    pub = call(base, 'GET', f'/api/i/{tokof(L1)}')
    r['public1'] = (pub[0], pick(pub[1], ('lateFees', 'lateFeeCents', 'totalCents', 'dueCents', 'depositCents', 'depositDueCents', 'planOutOfStep')))
    # the next fee 5 days after the first, at most 2
    own(lab, f"UPDATE invoice_late_fees SET added_on = '{day(-6)}' WHERE invoice_id = {L1}")
    r['check2'] = S('POST', '/invoices/late-fee-check', {})
    r['mail2'] = mails()
    own(lab, f"UPDATE invoice_late_fees SET added_on = '{day(-12)}' WHERE invoice_id = {L1}")
    r['check3'] = S('POST', '/invoices/late-fee-check', {})
    r['list2'] = pick(lst()['Office lunch'], FEEF)
    # a percentage: 10% of what is unpaid
    C('PUT', '/settings', {'invoice_late_fee_type': 'percent', 'invoice_late_fee_value': '1000'})
    own(lab, f"UPDATE invoices SET due_date = '{day(-6)}' WHERE id = {L2}")
    r['check_pct'] = S('POST', '/invoices/late-fee-check', {})
    r['mail_pct'] = mails()
    C('PUT', '/settings', {'invoice_late_fee_type': 'flat', 'invoice_late_fee_value': '2500'})
    # the switch back on: a fee
    r['sw_on'] = S('PUT', f'/invoices/{L3}/late-fees', {'on': True})
    r['check_on'] = S('POST', '/invoices/late-fee-check', {})
    mails()
    # waiving
    f1 = feeids('Office lunch')
    r['waive_staff'] = S('DELETE', f'/invoices/{L1}/late-fees/{f1[0]}', j=SJ)
    r['waive_acc'] = S('DELETE', f'/invoices/{L1}/late-fees/{f1[0]}', j=AJ)
    r['waive_404'] = S('DELETE', f'/invoices/99999/late-fees/{f1[0]}')
    r['waive_nofee'] = S('DELETE', f'/invoices/{L1}/late-fees/99999')
    r['waive_badfee'] = S('DELETE', f'/invoices/{L1}/late-fees/abc')
    r['waive_other'] = S('DELETE', f'/invoices/{L2}/late-fees/{f1[0]}')
    r['waive_ok'] = S('DELETE', f'/invoices/{L1}/late-fees/{f1[0]}', j=MJ)
    r['waive_again'] = S('DELETE', f'/invoices/{L1}/late-fees/{f1[0]}')
    r['list_waived'] = pick(lst()['Office lunch'], FEEF)
    r['check_after_waive'] = S('POST', '/invoices/late-fee-check', {})
    # a fee dated in a closed month
    f6 = feeids('No email lunch')
    own(lab, f"UPDATE invoice_late_fees SET added_on = '{LASTM_DAY}' WHERE invoice_id = {L6}")
    r['close'] = C('POST', '/books/close', {'month': LASTM})[0]
    r['waive_closed'] = S('DELETE', f'/invoices/{L6}/late-fees/{f6[0]}')
    r['reopen'] = C('POST', '/books/reopen', {'month': LASTM, 'reason': 'Waive a late fee'})[0]
    r['waive_reopened'] = S('DELETE', f'/invoices/{L6}/late-fees/{f6[0]}')
    # waiving the last thing owed settles the invoice
    C('POST', f'/invoices/{L2}/payment', {'cents': 40000, 'method': 'check'})
    r['l2_before'] = pick(lst()['Team dinner'], FEEF)
    r['waive_settles'] = S('DELETE', f"/invoices/{L2}/late-fees/{feeids('Team dinner')[0]}")
    C('POST', f'/invoices/{L3}/payment', {'cents': 32500, 'method': 'check'})
    r['waive_paid'] = S('DELETE', f"/invoices/{L3}/late-fees/{feeids('Quiet lunch')[0]}")
    r['fee_log'] = (lambda e: sorted((m['to'], m['status']) for m in e))(C('GET', '/emails?kind=invoice-late-fee')[1]['emails'])
    aud = C('GET', '/audit')[1]
    r['audit'] = {k: sorted(strip(a['detail']) for a in aud if a['action'] == k) for k in ('invoice.late_fee', 'invoice.late_fee_waive', 'invoice.late_fees')}

    # ================= 3. plans out of step, rebuild, late fees on a plan =================
    for key, body in [('P1', inv('Wedding lunch', 'Ann Sample', 'ann@example.com', 90000, due=day(40))),
                      ('P2', inv('Small party', 'Pat Example', 'pat@example.com', 20000, due=day(40))),
                      ('P3', inv('Garden party', 'Kim Sample', 'kim@example.com', 60000, due=day(40))),
                      ('P4', inv('Barn party', 'Jo Example', 'jo@example.com', 40000, due=day(40)))]:
        ids[key] = C('POST', '/invoices', body)[1]['id']
        C('POST', f"/invoices/{ids[key]}/send", {})
    P1, P2, P3, P4 = ids['P1'], ids['P2'], ids['P3'], ids['P4']
    PL = lambda *xs: {'instalments': [{'dueOn': d, 'amountCents': a} for d, a in xs]}
    r['p1_plan'] = S('PUT', f'/invoices/{P1}/plan', PL((TODAY, 30000), (day(14), 30000), (day(28), 30000)))
    r['p1_rebuild_instep'] = S('POST', f'/invoices/{P1}/plan/rebuild', {})
    r['p1_edit'] = C('PUT', f'/invoices/{P1}', inv('Wedding lunch', 'Ann Sample', 'ann@example.com', 96000, due=day(40)))[0]
    r['p1_list'] = pick(lst()['Wedding lunch'], PLANF + ('dueCents',))
    r['p1_acc'] = pick(lst(AJ)['Wedding lunch'], ('planOutOfStep',))
    pub = call(base, 'GET', f'/api/i/{tokof(P1)}')
    r['p1_public'] = (pub[0], pick(pub[1], ('planOutOfStep', 'dueCents')))
    r['needs1'] = [(i == f'inv-plan-step-{P1}', x) for i, x in needs('inv-plan-step')]
    r['rb_staff'] = S('POST', f'/invoices/{P1}/plan/rebuild', {}, SJ)
    r['rb_acc'] = S('POST', f'/invoices/{P1}/plan/rebuild', {}, AJ)
    r['rb_404'] = S('POST', '/invoices/99999/plan/rebuild', {})
    r['rb_noplan'] = S('POST', f'/invoices/{L1}/plan/rebuild', {})
    r['rb_ok'] = S('POST', f'/invoices/{P1}/plan/rebuild', {}, MJ)
    r['rb_again'] = S('POST', f'/invoices/{P1}/plan/rebuild', {})
    r['needs2'] = len(needs('inv-plan-step'))
    C('POST', f'/invoices/{P1}/payment', {'cents': 32000, 'method': 'check'})
    C('PUT', f'/invoices/{P1}', inv('Wedding lunch', 'Ann Sample', 'ann@example.com', 80001, due=day(40)))
    r['p1_down'] = pick(lst()['Wedding lunch'], PLANF + ('dueCents',))
    r['rb_down'] = S('POST', f'/invoices/{P1}/plan/rebuild', {})
    # no unpaid payment left: a new one
    r['p2_plan'] = S('PUT', f'/invoices/{P2}/plan', PL((day(1), 10000), (day(5), 10000)))
    C('PUT', f'/invoices/{P2}', inv('Small party', 'Pat Example', 'pat@example.com', 25000, due=day(40)))
    C('POST', f'/invoices/{P2}/payment', {'cents': 20000, 'method': 'cash'})
    r['p2_list'] = pick(lst()['Small party'], PLANF + ('dueCents', 'status'))
    r['rb_new'] = S('POST', f'/invoices/{P2}/plan/rebuild', {})
    r['p2_after'] = pick(lst()['Small party'], PLANF)
    C('PUT', f'/invoices/{P2}', inv('Small party', 'Pat Example', 'pat@example.com', 27000, due=day(40)))
    C('POST', f'/invoices/{P2}/payment', {'cents': 5000, 'method': 'cash'})
    own(lab, f"UPDATE invoice_plan_items SET due_on = '{day(-30)}' WHERE invoice_id = {P2} AND n = 3")
    r['rb_new_past'] = S('POST', f'/invoices/{P2}/plan/rebuild', {})
    r['audit_plan'] = sorted(a['detail'] for a in C('GET', '/audit')[1] if a['action'] == 'invoice.plan' and 'rebuilt' in a['detail'])
    # late fees on a plan: one per late payment, added to that payment
    for i in (L1, L6): C('PUT', f'/invoices/{i}/late-fees', {'on': False})
    C('PUT', '/settings', {'invoice_late_fee_max_count': '3'})
    r['p3_plan'] = S('PUT', f'/invoices/{P3}/plan', PL((TODAY, 20000), (day(10), 20000), (day(20), 20000)))
    own(lab, f"UPDATE invoice_plan_items SET due_on = '{day(-8)}' WHERE invoice_id = {P3} AND n = 1")
    own(lab, f"UPDATE invoice_plan_items SET due_on = '{day(-6)}' WHERE invoice_id = {P3} AND n = 2")
    C('POST', f'/invoices/{P3}/payment', {'cents': 5000, 'method': 'cash'})
    mails()
    r['p3_check'] = S('POST', '/invoices/late-fee-check', {})
    r['p3_mail'] = mails()
    r['p3_list'] = pick(lst()['Garden party'], PLANF + FEEF)
    r['p3_check_again'] = S('POST', '/invoices/late-fee-check', {})
    pub = call(base, 'GET', f'/api/i/{tokof(P3)}')
    r['p3_public'] = (pub[0], pick(pub[1], PLANF + ('lateFees', 'dueCents')))
    r['p3_waive'] = S('DELETE', f"/invoices/{P3}/late-fees/{feeids('Garden party')[1]}")
    r['p3_after_waive'] = pick(lst()['Garden party'], PLANF + ('lateFeeCents', 'dueCents'))
    # at most the most allowed in all
    C('PUT', '/settings', {'invoice_late_fee_max_count': '1'})
    C('PUT', f'/invoices/{P4}/plan', PL((TODAY, 20000), (day(10), 20000)))
    own(lab, f"UPDATE invoice_plan_items SET due_on = '{day(-9)}' WHERE invoice_id = {P4} AND n = 1")
    own(lab, f"UPDATE invoice_plan_items SET due_on = '{day(-7)}' WHERE invoice_id = {P4} AND n = 2")
    r['p4_check'] = S('POST', '/invoices/late-fee-check', {})
    r['p4_list'] = pick(lst()['Barn party'], ('plan', 'lateFees', 'planOutOfStep'))
    mails()
    r['off'] = C('PUT', '/settings', {'invoice_late_fee_days': '0'})[0]
    r['check_off2'] = S('POST', '/invoices/late-fee-check', {})

n, g = res['node'], res['go']
def same(key, label=None, want=None):
    ok_ = n[key] == g[key] and (want is None or want(n[key]))
    check(label or key, ok_, f'node={n[key]!r}\n      go  ={g[key]!r}')
CLOSED = lambda v: v[0] == 409 and v[1]['error'].endswith('is closed. The owner can reopen it in Books.')
FEE = lambda d: f'Late fee (added {short(d)})'

# ---- 1. settings ----
same('set_default', 'settings: off by default, $25 flat, 1 fee', lambda v: v == {'invoice_late_fee_days': '0', 'invoice_late_fee_type': 'flat', 'invoice_late_fee_value': '2500', 'invoice_late_fee_max_count': '1'})
same('set_bad', 'settings: checked', lambda v: v == [400] * 7)
same('set_pct_big', 'settings: a percentage at most 25%', lambda v: v == (400, {'error': 'A late fee can be at most 25% of what is unpaid.'}))
same('set_pct_big2', 'settings: 25% is fine', lambda v: v[0] == 200)
same('set_pct_big3', 'settings: over 25% with percent already chosen', lambda v: v == (400, {'error': 'A late fee can be at most 25% of what is unpaid.'}))
same('set_flat', 'settings: a manager sets a flat fee', lambda v: v == 200)
same('check_off', 'job: nothing while off', lambda v: v == (200, {'on': False, 'days': 0, 'count': 0, 'added': [], 'emailEnabled': True}))

# ---- 2. late fees ----
same('sw_staff', 'switch: staff cannot', lambda v: v == (403, {'error': 'Not allowed for your role'}))
same('sw_acc', 'switch: an accountant cannot', lambda v: v == (403, {'error': DENY}))
same('sw_bad', 'switch: on is a yes/no', lambda v: v == 400)
same('sw_404', 'switch: unknown invoice', lambda v: v == (404, {'error': 'Not found'}))
same('sw_off', 'switch: off for one invoice', lambda v: v == (200, {'ok': True, 'lateFees': False}))
same('list0', 'list: no fees yet', lambda v: v['lateFees'] == [] and v['lateFeeCents'] == 0 and v['totalCents'] == 40000 and v['late_fees'] == 1)
same('check_staff', 'job: staff cannot run it', lambda v: v[0] == 403)
same('check_acc', 'job: an accountant cannot run it', lambda v: v == (403, {'error': DENY}))
same('check1', 'job: a fee on invoices 5 days past due', lambda v: v[0] == 200 and v[1]['on'] is True and v[1]['days'] == 5 and sorted((x['title'], x['feeCents'], x['emailed']) for x in v[1]['added']) == [('No email lunch', 2500, False), ('Office lunch', 2500, True)] and v[1]['added'][0]['instalment'] is None)
same('mail1', 'job: one email per fee', lambda v: len(v) == 1 and v[0][0] == 'ann@example.com' and v[0][1] == 'Sample Bistro: A late fee was added to Office lunch' and 'a late fee of $25.00 was added today. $425.00 is now owed.' in v[0][2] and 'LINK' in v[0][2])
same('check1_again', 'job: the next fee waits', lambda v: v[1]['count'] == 0)
same('list1', 'list: the fee line and totals', lambda v: v['Office lunch']['lateFees'] == [{'cents': 2500, 'addedOn': TODAY, 'instalment': None, 'text': FEE(TODAY)}] and v['Office lunch']['totalCents'] == 42500 and v['Office lunch']['dueCents'] == 42500 and v['Office lunch']['depositCents'] == 10000
     and v['Team dinner']['lateFees'] == [] and v['Quiet lunch']['lateFees'] == [] and v['Quiet lunch']['late_fees'] == 0 and v['Draft lunch']['lateFees'] == [] and v['Paid lunch']['lateFees'] == [] and v['Cancelled lunch']['lateFees'] == [] and v['Undated lunch']['lateFees'] == [])
same('acc_list', 'list: an accountant sees the fee', lambda v: v['lateFeeCents'] == 2500)
same('public1', 'client page: the fee line, not the deposit', lambda v: v[0] == 200 and v[1]['lateFees'] == [{'cents': 2500, 'addedOn': TODAY, 'instalment': None, 'text': FEE(TODAY)}] and v[1]['totalCents'] == 42500 and v[1]['depositCents'] == 10000 and v[1]['planOutOfStep'] is None)
same('check2', 'job: the second fee 5 days after the first', lambda v: [(x['title'], x['feeCents'], x['owedCents']) for x in v[1]['added']] == [('Office lunch', 2500, 45000)])
same('mail2', 'job: the second email', lambda v: len(v) == 1 and '$450.00 is now owed' in v[0][2])
same('check3', 'job: at most 2 fees', lambda v: v[1]['count'] == 0)
same('list2', 'list: two fees', lambda v: v['lateFeeCents'] == 5000 and len(v['lateFees']) == 2 and v['dueCents'] == 45000)
same('check_pct', 'job: a percentage of what is unpaid', lambda v: [(x['title'], x['feeCents']) for x in v[1]['added']] == [('Team dinner', 4000)])
same('mail_pct', 'job: the percentage email', lambda v: len(v) == 1 and '$40.00' in v[0][2])
same('sw_on', 'switch: back on', lambda v: v == (200, {'ok': True, 'lateFees': True}))
same('check_on', 'job: a fee once the switch is on', lambda v: [x['title'] for x in v[1]['added']] == ['Quiet lunch'])
same('waive_staff', 'waive: staff cannot', lambda v: v[0] == 403)
same('waive_acc', 'waive: an accountant cannot', lambda v: v == (403, {'error': DENY}))
same('waive_404', 'waive: unknown invoice', lambda v: v == (404, {'error': 'Not found'}))
same('waive_nofee', 'waive: unknown fee', lambda v: v == (404, {'error': 'This late fee is not on this invoice.'}))
same('waive_badfee', 'waive: not a fee number', lambda v: v == (404, {'error': 'This late fee is not on this invoice.'}))
same('waive_other', 'waive: a fee of another invoice', lambda v: v == (404, {'error': 'This late fee is not on this invoice.'}))
same('waive_ok', 'waive: a manager waives a fee', lambda v: v == (200, {'ok': True, 'status': 'sent', 'lateFeeCents': 2500, 'dueCents': 42500}))
same('waive_again', 'waive: only once', lambda v: v[0] == 404)
same('list_waived', 'waive: gone from the invoice', lambda v: len(v['lateFees']) == 1 and v['totalCents'] == 42500)
same('check_after_waive', 'waive: the job does not add it back', lambda v: v[1]['count'] == 0)
same('close', 'month close: closed', lambda v: v == 200)
same('waive_closed', 'waive: not a fee dated in a closed month', CLOSED)
same('reopen', 'month close: reopened', lambda v: v == 200)
same('waive_reopened', 'waive: fine once reopened', lambda v: v[0] == 200 and v[1]['dueCents'] == 30000)
same('l2_before', 'waive: only the fee is owed', lambda v: v['dueCents'] == 4000 and v['status'] == 'sent')
same('waive_settles', 'waive: settles the invoice', lambda v: v == (200, {'ok': True, 'status': 'paid', 'lateFeeCents': 0, 'dueCents': 0}))
same('waive_paid', 'waive: not on a paid invoice', lambda v: v == (409, {'error': 'This invoice is paid in full.'}))
same('fee_log', 'email: in the sent emails log', lambda v: len(v) == 4 and all(s == 'sent' for _, s in v))
same('audit', 'audited', lambda v: len(v['invoice.late_fee']) == 5 and 'Office lunch: late fee of $25.00 added ($425.00 now owed)' in v['invoice.late_fee'] and v['invoice.late_fees'] == ['Quiet lunch: late fees off', 'Quiet lunch: late fees on'] and len(v['invoice.late_fee_waive']) == 3)

# ---- 3. plans ----
same('p1_plan', 'plan: in step when saved', lambda v: v[0] == 200 and v[1]['planOutOfStep'] is None)
same('p1_rebuild_instep', 'rebuild: nothing to fix', lambda v: v == (409, {'error': 'The payment plan already adds up to what is owed.'}))
same('p1_edit', 'plan: the invoice goes up', lambda v: v == 200)
same('p1_list', 'plan: out of step on the staff list', lambda v: v['planOutOfStep'] == {'planLeftCents': 90000, 'owedCents': 96000, 'diffCents': 6000, 'text': 'The payment plan adds up to $900.00 but $960.00 is now owed.'})
same('p1_acc', 'plan: an accountant sees it too', lambda v: v['planOutOfStep']['diffCents'] == 6000)
same('p1_public', 'plan: on the client page answer (the page does not show it)', lambda v: v[0] == 200 and v[1]['planOutOfStep']['owedCents'] == 96000)
same('needs1', 'plan: Needs you', lambda v: len(v) == 1 and v[0][0] and v[0][1] == {'severity': 'soon', 'title': 'The payment plan for Wedding lunch no longer adds up', 'detail': 'The payment plan adds up to $900.00 but $960.00 is now owed. Open the invoice on the Catering page and choose Fix the plan.', 'path': '/command/#sales/invoices'})
same('rb_staff', 'rebuild: staff cannot', lambda v: v[0] == 403)
same('rb_acc', 'rebuild: an accountant cannot', lambda v: v == (403, {'error': DENY}))
same('rb_404', 'rebuild: unknown invoice', lambda v: v == (404, {'error': 'Not found'}))
same('rb_noplan', 'rebuild: no plan', lambda v: v == (404, {'error': 'This invoice has no payment plan.'}))
same('rb_ok', 'rebuild: equal payments, the dates kept', lambda v: v[0] == 200 and [(p['dueOn'], p['amountCents']) for p in v[1]['plan']] == [(TODAY, 32000), (day(14), 32000), (day(28), 32000)] and v[1]['planOutOfStep'] is None)
same('rb_again', 'rebuild: then in step', lambda v: v[0] == 409)
same('needs2', 'plan: Needs you gone', lambda v: v == 0)
same('p1_down', 'plan: the invoice goes down', lambda v: v['planOutOfStep']['diffCents'] == -16000 + 1 and v['dueCents'] == 48001)
same('rb_down', 'rebuild: the paid payment kept, odd cents on the last', lambda v: [(p['amountCents'], p['status']) for p in v[1]['plan']] == [(32000, 'paid'), (24000, 'due'), (24001, 'upcoming')])
same('p2_plan', 'new payment: a plan', lambda v: v[0] == 200)
same('p2_list', 'new payment: all paid but money owed', lambda v: [p['status'] for p in v['plan']] == ['paid', 'paid'] and v['dueCents'] == 5000 and v['status'] == 'sent' and v['planOutOfStep']['planLeftCents'] == 0)
same('rb_new', 'new payment: 14 days after the last', lambda v: v[0] == 200 and [(p['n'], p['dueOn'], p['amountCents']) for p in v[1]['plan']][-1] == (3, day(19), 5000) and v[1]['nextInstalment']['leftCents'] == 5000)
same('p2_after', 'new payment: in step', lambda v: v['planOutOfStep'] is None)
same('rb_new_past', 'new payment: 14 days from today when that is past', lambda v: [(p['n'], p['dueOn'], p['amountCents']) for p in v[1]['plan']][-1] == (4, day(14), 2000))
same('audit_plan', 'rebuild: audited', lambda v: 'Wedding lunch: payment plan rebuilt, $960.00 over 3 payments' in v and 'Small party: payment plan rebuilt, $50.00 over 1 payment' in v and len(v) == 4)
same('p3_plan', 'plan fees: a plan', lambda v: v[0] == 200)
same('p3_check', 'plan fees: one fee per late payment, on what is unpaid of it', lambda v: sorted((x['instalment'], x['feeCents']) for x in v[1]['added']) == [(1, 2500), (2, 2500)])
same('p3_mail', 'plan fees: the emails name the payment', lambda v: len(v) == 2 and 'Payment 1 of 3 on Garden party' in v[0][2] and '$150.00 of it had not been paid' in v[0][2] and 'now owed in all' in v[0][2])
same('p3_list', 'plan fees: added to the late payments, the plan still adds up', lambda v: [p['amountCents'] for p in v['plan']] == [22500, 22500, 20000] and v['planOutOfStep'] is None and v['dueCents'] == 60000 and [f['text'] for f in v['lateFees']] == [f'Late fee on payment 1 (added {short(TODAY)})', f'Late fee on payment 2 (added {short(TODAY)})'])
same('p3_check_again', 'plan fees: once per payment', lambda v: v[1]['count'] == 0)
same('p3_public', 'plan fees: on the client page', lambda v: v[0] == 200 and len(v[1]['lateFees']) == 2 and v[1]['lateFees'][0]['instalment'] == 1 and v[1]['nextInstalment']['leftCents'] == 17500)
same('p3_waive', 'plan fees: waived', lambda v: v[0] == 200 and v[1]['dueCents'] == 57500)
same('p3_after_waive', 'plan fees: taken off the payment, still in step', lambda v: [p['amountCents'] for p in v['plan']] == [22500, 20000, 20000] and v['planOutOfStep'] is None)
same('p4_check', 'plan fees: at most the most allowed in all', lambda v: [(x['title'], x['instalment']) for x in v[1]['added']] == [('Barn party', 1)])
same('p4_list', 'plan fees: one fee', lambda v: len(v['lateFees']) == 1 and v['planOutOfStep'] is None)
same('off', 'settings: off again', lambda v: v == 200)
same('check_off2', 'job: nothing while off', lambda v: v[1]['on'] is False and v[1]['count'] == 0)
done()
