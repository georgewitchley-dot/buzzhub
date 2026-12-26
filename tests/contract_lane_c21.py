"""Round 63, lane C: chasing suppliers by email (pofollow.js / pofollow.go), each against its Go port.

Runs a fake mail server on 127.0.0.1:$FAKE_MAIL_PORT (default 18702). Both servers must be started with the TEST-ONLY
mail override (see contract_lane_c16.py and tests/README.md):
  BUZZHUB_TEST_PROVIDERS=1 MAIL_API_KEY=mk_test_fake MAIL_API_BASE=http://127.0.0.1:18702
(tests/run_all.sh does this for lane_c21.)
1. Reminder to confirm an emailed order: none before 2 days, ONE from the sweep with the same confirm link, the staff
   text "Reminder sent ...", the Needs you detail, the manual reminder and its refusals, a failed send keeps nothing,
   the setting turns the sweep off.
2. Credit request follow-ups: every 7 days while open, at most 3 from the sweep, the email (lines, total, days open),
   "Follow-up 2 sent ...", Needs you po-credit-stale 7 days after the 3rd, the manual follow-up and its refusals.
Time moves by backdating the stored days (emailed_on, reminded_on, sent_on, last_followup_on), as the round 61/62
reminder tests do. Random tokens, links and ids are stripped before comparing."""
import datetime, json, os, re, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from contractlib import *
from tablekit import sqlite, pg

PORT = int(os.environ.get('FAKE_MAIL_PORT', '18702'))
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

JN, JG = jarpath('/tmp/jc21_n'), jarpath('/tmp/jc21_g')
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '7532'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Ann Sample', 'role': 'staff', 'pin': '7531'}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro'}, jar=jar)

TODAY = call(N, 'GET', '/api/staff/catering-holds', jar=JN)[1]['today']
T = datetime.date.fromisoformat(TODAY)
D = lambda n: (T + datetime.timedelta(days=n)).isoformat()
MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
day = lambda d: f'{MON[int(d[5:7]) - 1]} {int(d[8:10])}'

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}')
IDS = ('id', 'poId', 'po_id', 'lineId', 'supplier_id', 'supplierId', 'ingredient_id', 'ingredientId', 'created_by', 'created_at', 'userId', 'at',
       'number', 'creditId', 'sentAt', 'sent_at', 'received_at')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    if isinstance(v, str):
        v = re.sub(r'https?://(localhost|127\.0\.0\.1):\d+', 'BASE', v)
        v = re.sub(r'/supplier-order/[A-Za-z0-9_-]+', '/supplier-order/TOKEN', v)
        v = re.sub(r'(po-unconfirmed-|po-credit-stale-|Order #|order #|Order |order |PO )\d+', r'\1N', v)
        return v
    return v
TOKEN_RE = re.compile(r'/supplier-order/([A-Za-z0-9_-]+)')

def mails():
    """The emails the fake got since the last call: (to, subject, text)."""
    with LOCK:
        out = [dict(x) for x in LOG]; LOG.clear()
    b = lambda x: x['body'] or {}
    return [(b(x).get('to'), b(x).get('subject'), b(x).get('text')) for x in out]
tok_of = lambda m: (TOKEN_RE.search(m[2] or '') or [None, None])[1] if m else None

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    PJ, AJ = jarpath(f'/tmp/jc21_{lab}_pat'), jarpath(f'/tmp/jc21_{lab}_ann')
    login(base, '7532', PJ); login(base, '7531', AJ)
    audits = lambda pre: q(lab, f"SELECT group_concat(COALESCE(user_name, '-') || ' ' || action || ': ' || detail, ' || ') FROM (SELECT * FROM audit WHERE action LIKE '{pre}%' ORDER BY id) x")
    needs = lambda key: [strip({k: n[k] for k in ('id', 'severity', 'title', 'detail', 'path')}) for n in C('GET', '/command/autopilot')[1]['needs'] if key in n['id']]
    order = lambda pid: next(p for p in C('GET', '/purchase-orders')[1]['orders'] if p['id'] == pid)
    sc = lambda pid: order(pid)['supplierConfirm']
    remind = lambda pid, j=jar: S('POST', f'/purchase-orders/{pid}/confirm-reminder', {}, j)
    rcheck = lambda: S('POST', '/purchase-orders/confirm-remind-check', {})
    fcheck = lambda: S('POST', '/purchase-orders/credit-followup-check', {})
    follow = lambda pid, j=jar: S('POST', f'/purchase-orders/{pid}/credit-request/followup', {}, j)
    mails()

    st = C('GET', '/settings')[1]
    r['defaults'] = (st.get('supplier_confirm_reminder'), st.get('supplier_credit_followup'))
    r['setting_bad'] = [C('PUT', '/settings', {k: 'yes'})[0] for k in ('supplier_confirm_reminder', 'supplier_credit_followup')]

    fresh = C('POST', '/suppliers', {'name': 'C21 Fresh Farms', 'email': 'farm@example.com', 'attachCsv': False})[1]['id']
    gone = C('POST', '/suppliers', {'name': 'C21 Gone Mail Co', 'email': 'gone@example.com', 'attachCsv': False})[1]['id']
    tom = C('POST', '/ingredients', {'name': 'Tomatoes', 'unit': 'kg', 'costCents': 450, 'supplierId': fresh})[1]['id']
    basil = C('POST', '/ingredients', {'name': 'Basil', 'unit': 'bunch', 'costCents': 199.6, 'supplierId': fresh})[1]['id']
    flour = C('POST', '/ingredients', {'name': 'Flour', 'unit': 'bag', 'costCents': 2500, 'supplierId': gone})[1]['id']
    mk = lambda sup, lines, exp=None: C('POST', '/purchase-orders', {'supplierId': sup, 'lines': lines, **({'expectedOn': exp} if exp else {})})[1]
    LINES = [{'ingredientId': tom, 'qty': 10}, {'ingredientId': basil, 'qty': 4}]
    def emailed(sup, lines, exp=None):
        po = mk(sup, lines, exp)
        C('POST', f"/purchase-orders/{po['id']}/send", {'email': True})
        m = mails()
        return po['id'], tok_of(m[0] if m else None)

    # ================= 1. reminder to confirm =================
    p1, tok1 = emailed(fresh, LINES, D(4))
    r['p1_view'] = strip(sc(p1))
    r['check_today'] = rcheck(); r['check_today_mail'] = mails()
    own(lab, f"UPDATE po_supplier_links SET emailed_on = '{D(-1)}' WHERE po_id = {p1}")
    r['check_1day'] = rcheck(); r['check_1day_mail'] = mails()
    own(lab, f"UPDATE po_supplier_links SET emailed_on = '{D(-2)}' WHERE po_id = {p1}")
    r['check_2days'] = rcheck()
    m = mails()
    r['reminder_mail'] = [strip(x) for x in m]
    r['same_token'] = len(m) == 1 and tok_of(m[0]) == tok1 and tok1 is not None
    r['links'] = q(lab, f'SELECT COUNT(*) FROM po_supplier_links WHERE po_id = {p1}')
    v = sc(p1)
    r['p1_reminded'] = strip(v)
    r['p1_reminded_ok'] = v['remindedOn'] == TODAY and v['reminderText'] == f'Reminder sent {day(TODAY)}' and v['canRemind'] is False
    r['check_again'] = rcheck(); r['check_again_mail'] = mails()
    r['needs_reminded'] = needs('po-unconfirmed')
    r['manual_today'] = remind(p1)
    r['manual_staff'] = C('POST', f'/purchase-orders/{p1}/confirm-reminder', {}, AJ)[0]
    r['manual_404'] = remind(99999)
    own(lab, f"UPDATE po_supplier_links SET reminded_on = '{D(-1)}' WHERE po_id = {p1}")
    r['manual'] = remind(p1, PJ)
    m = mails()
    r['manual_mail'] = [strip(x) for x in m]
    r['manual_same_token'] = len(m) == 1 and tok_of(m[0]) == tok1
    r['check_after_manual'] = rcheck(); r['check_after_manual_mail'] = mails()
    # confirmed, draft, not emailed, no email, cancelled, received
    p2, tok2 = emailed(fresh, LINES[:1])
    call(base, 'POST', f'/api/supplier-order/{tok2}/confirm', {})
    own(lab, f"UPDATE po_supplier_links SET emailed_on = '{D(-3)}' WHERE po_id = {p2}")
    r['manual_confirmed'] = remind(p2)
    p3 = mk(fresh, LINES[:1])['id']
    r['manual_draft'] = remind(p3)
    C('POST', f'/purchase-orders/{p3}/send', {})
    r['manual_plain'] = remind(p3)
    p4, _ = emailed(gone, [{'ingredientId': flour, 'qty': 3}])
    own(lab, f"UPDATE po_supplier_links SET emailed_on = '{D(-3)}' WHERE po_id = {p4}")
    C('PUT', f'/suppliers/{gone}', {'name': 'C21 Gone Mail Co', 'email': ''})
    r['manual_nomail'] = remind(p4)
    p5, _ = emailed(fresh, LINES[:1])
    own(lab, f"UPDATE po_supplier_links SET emailed_on = '{D(-3)}' WHERE po_id = {p5}")
    C('POST', f'/purchase-orders/{p5}/cancel', {})
    r['manual_cancelled'] = remind(p5)
    r['check_skips'] = rcheck(); r['check_skips_mail'] = mails()
    # a failed send keeps nothing; the setting turns the sweep off
    p6, _ = emailed(fresh, LINES[:1], D(5))
    own(lab, f"UPDATE po_supplier_links SET emailed_on = '{D(-4)}' WHERE po_id = {p6}")
    FAIL.add('mail')
    r['manual_fail'] = remind(p6)
    r['check_fail'] = rcheck()
    FAIL.clear(); mails()
    r['fail_kept'] = sc(p6)['remindedOn']
    r['set_off'] = C('PUT', '/settings', {'supplier_confirm_reminder': '0'})[0]
    r['check_off'] = rcheck(); r['check_off_mail'] = mails()
    C('PUT', '/settings', {'supplier_confirm_reminder': '1'})
    r['check_on'] = rcheck(); r['check_on_mail'] = [strip(x) for x in mails()]
    lines6 = {l['ingredient_id']: l['id'] for l in order(p6)['lines']}
    C('POST', f'/purchase-orders/{p6}/receive', {'lines': [{'lineId': lines6[tom], 'qty': 10, 'costCents': 450}]})
    r['manual_received'] = remind(p6)
    r['received_view'] = sc(p6)['canRemind']
    r['email_log'] = [(e['to'], strip(e['subject']), e['status']) for e in C('GET', '/emails?kind=supplier-order-reminder')[1].get('emails', [])]
    r['audit_remind'] = strip(audits('po.confirm_reminder'))

    # ================= 2. credit request follow-ups =================
    c1 = mk(fresh, LINES)['id']
    l1 = {l['ingredient_id']: l['id'] for l in order(c1)['lines']}
    C('POST', f'/purchase-orders/{c1}/receive', {'lines': [{'lineId': l1[tom], 'qty': 8, 'costCents': 450}, {'lineId': l1[basil], 'qty': 2.5, 'costCents': 199.6}]})
    r['f_none'] = follow(c1)
    C('POST', f'/purchase-orders/{c1}/credit-request', {'note': 'Short again'}); mails()
    cr = order(c1)['creditRequest']
    r['f_view0'] = strip(cr)
    r['f_view0_ok'] = (cr['followups'], cr['followupText'], cr['lastFollowupOn'], cr['nextFollowupOn'], cr['canFollowUp']) == (0, None, None, D(7), False)
    r['f_today'] = follow(c1)
    r['f_staff'] = C('POST', f'/purchase-orders/{c1}/credit-request/followup', {}, AJ)[0]
    r['f_404'] = follow(99999)
    r['f_check0'] = fcheck(); r['f_check0_mail'] = mails()
    own(lab, f"UPDATE po_credit_requests SET sent_on = '{D(-6)}' WHERE po_id = {c1}")
    r['f_check6'] = fcheck(); r['f_check6_mail'] = mails()
    own(lab, f"UPDATE po_credit_requests SET sent_on = '{D(-7)}' WHERE po_id = {c1}")
    r['f_check7'] = fcheck(); r['f_mail1'] = [strip(x) for x in mails()]
    cr = order(c1)['creditRequest']
    r['f_view1'] = strip(cr)
    r['f_view1_ok'] = (cr['followups'], cr['followupText'], cr['lastFollowupOn'], cr['nextFollowupOn'], cr['canFollowUp']) == (1, f'Follow-up 1 sent {day(TODAY)}', TODAY, D(7), False)
    r['f_check_again'] = fcheck(); r['f_check_again_mail'] = mails()
    own(lab, f"UPDATE po_credit_requests SET sent_on = '{D(-14)}', last_followup_on = '{D(-7)}' WHERE po_id = {c1}")
    r['f_check2'] = fcheck(); r['f_mail2'] = [strip(x) for x in mails()]
    r['f_text2'] = order(c1)['creditRequest']['followupText']
    own(lab, f"UPDATE po_credit_requests SET sent_on = '{D(-21)}', last_followup_on = '{D(-7)}' WHERE po_id = {c1}")
    r['f_check3'] = fcheck(); r['f_mail3'] = [strip(x) for x in mails()]
    r['f_view3'] = strip(order(c1)['creditRequest'])
    r['f_needs_3_today'] = needs('po-credit-stale')
    own(lab, f"UPDATE po_credit_requests SET sent_on = '{D(-27)}', last_followup_on = '{D(-6)}' WHERE po_id = {c1}")
    r['f_needs_6'] = needs('po-credit-stale')
    own(lab, f"UPDATE po_credit_requests SET sent_on = '{D(-28)}', last_followup_on = '{D(-7)}' WHERE po_id = {c1}")
    r['f_needs_7'] = needs('po-credit-stale')
    r['f_check_max'] = fcheck(); r['f_check_max_mail'] = mails()
    r['f_manual4'] = follow(c1, PJ); r['f_mail4'] = [strip(x) for x in mails()]
    r['f_needs_after4'] = needs('po-credit-stale')
    r['f_manual_again'] = follow(c1)
    C('PUT', f'/purchase-orders/{c1}/credit-request', {'status': 'declined'})
    r['f_settled'] = follow(c1)
    # a failed send keeps nothing; no supplier email; the setting
    c2 = mk(fresh, LINES[:1])['id']
    l2 = order(c2)['lines'][0]['id']
    C('POST', f'/purchase-orders/{c2}/receive', {'lines': [{'lineId': l2, 'qty': 9, 'costCents': 450}]})
    C('POST', f'/purchase-orders/{c2}/credit-request', {}); mails()
    own(lab, f"UPDATE po_credit_requests SET sent_on = '{D(-8)}' WHERE po_id = {c2}")
    FAIL.add('mail')
    r['f_fail'] = follow(c2)
    r['f_check_fail'] = fcheck()
    FAIL.clear(); mails()
    r['f_fail_kept'] = order(c2)['creditRequest']['followups']
    C('PUT', '/settings', {'supplier_credit_followup': '0'})
    r['f_check_off'] = fcheck(); r['f_check_off_mail'] = mails()
    C('PUT', '/settings', {'supplier_credit_followup': '1'})
    r['f_check_on'] = fcheck(); r['f_check_on_mail'] = [strip(x) for x in mails()]
    C('PUT', f'/suppliers/{fresh}', {'name': 'C21 Fresh Farms', 'email': ''})
    own(lab, f"UPDATE po_credit_requests SET last_followup_on = '{D(-8)}' WHERE po_id = {c2}")
    r['f_nomail'] = follow(c2)
    r['f_check_nomail'] = fcheck(); r['f_check_nomail_mail'] = mails()
    r['f_email_log'] = [(e['to'], strip(e['subject']), e['status']) for e in C('GET', '/emails?kind=supplier-credit-followup')[1].get('emails', [])]
    r['f_audit'] = strip(audits('po.credit_followup'))

for k in res['node']:
    check(f'{k}: same answer', res['node'][k] == res['go'].get(k), (res['node'][k], res['go'].get(k)))
check('same steps', set(res['node']) == set(res['go']))

NONE = {'on': True, 'count': 0, 'sent': [], 'emailEnabled': True}
for lab in ('node', 'go'):
    e = res[lab]
    check(f'{lab} settings', e['defaults'] == ('1', '1') and e['setting_bad'] == [400, 400], (e['defaults'], e['setting_bad']))
    v0 = e['p1_view']
    check(f'{lab} before the reminder', v0['remindedOn'] is None and v0['reminderText'] is None and v0['canRemind'] is True, v0)
    check(f'{lab} not before 2 days', e['check_today'] == (200, NONE) and e['check_1day'] == (200, NONE) and e['check_today_mail'] == [] and e['check_1day_mail'] == [],
          (e['check_today'], e['check_1day']))
    c2 = e['check_2days'][1]
    check(f'{lab} one reminder after 2 days', e['check_2days'][0] == 200 and c2['count'] == 1 and c2['sent'][0]['text'] == 'Reminder sent to C21 Fresh Farms about order #N', c2)
    rm = e['reminder_mail']
    check(f'{lab} reminder email', len(rm) == 1 and rm[0][0] == 'farm@example.com' and rm[0][1] == 'Sample Bistro: Reminder: order N from Sample Bistro'
          and f'We emailed you order N on {day(D(-2))} and have not had your confirmation yet.' in rm[0][2] and '10 kg Tomatoes' in rm[0][2]
          and 'Please deliver by ' in rm[0][2] and 'Confirm the order: ' in rm[0][2] and e['same_token'] and e['links'] == 1, rm)
    check(f'{lab} reminder shown', e['p1_reminded_ok'], e['p1_reminded'])
    check(f'{lab} only once', e['check_again'] == (200, NONE) and e['check_again_mail'] == [], e['check_again'])
    nd = e['needs_reminded']
    check(f'{lab} Needs you says so', len(nd) == 1 and nd[0]['detail'] == f'It was emailed on {day(D(-2))} for delivery on {day(D(4))}. Reminder sent {day(TODAY)}. Call them to check it is coming.', nd)
    check(f'{lab} manual checks', e['manual_today'] == (409, {'error': 'A reminder already went out today.'}) and e['manual_staff'] == 403 and e['manual_404'][0] == 404,
          (e['manual_today'], e['manual_404']))
    mn = e['manual'][1]
    check(f'{lab} manual reminder', e['manual'][0] == 200 and mn['ok'] is True and mn['supplierConfirm']['reminderText'] == f'Reminder sent {day(TODAY)}'
          and len(e['manual_mail']) == 1 and e['manual_same_token'] and e['check_after_manual'] == (200, NONE), (e['manual'], e['manual_mail']))
    check(f'{lab} manual refusals', e['manual_confirmed'] == (409, {'error': 'The supplier already confirmed this order.'})
          and e['manual_draft'] == (409, {'error': 'This order was not emailed to the supplier, so there is nothing to remind them about.'}) and e['manual_plain'] == e['manual_draft']
          and e['manual_nomail'] == (400, {'error': "Add the supplier's email first."}) and e['manual_cancelled'] == (409, {'error': 'This order was cancelled.'})
          and e['manual_received'] == (409, {'error': 'This order was already received.'}) and e['received_view'] is False,
          (e['manual_confirmed'], e['manual_draft'], e['manual_nomail'], e['manual_cancelled'], e['manual_received']))
    check(f'{lab} sweep skips them', e['check_skips'] == (200, NONE) and e['check_skips_mail'] == [], e['check_skips'])
    check(f'{lab} failed send keeps nothing', e['manual_fail'] == (502, {'error': 'The email could not be sent. Try again in a little while.'})
          and e['check_fail'] == (200, NONE) and e['fail_kept'] is None, (e['manual_fail'], e['check_fail']))
    check(f'{lab} setting off', e['set_off'] == 200 and e['check_off'] == (200, {**NONE, 'on': False}) and e['check_off_mail'] == []
          and e['check_on'][1]['count'] == 1 and len(e['check_on_mail']) == 1, (e['check_off'], e['check_on']))
    check(f'{lab} logged and audited', [x[2] for x in e['email_log']] == ['sent', 'failed', 'failed', 'sent', 'sent'] and all(x[1] == 'Sample Bistro: Reminder: order N from Sample Bistro' for x in e['email_log'])
          and (e['audit_remind'] or '').count('po.confirm_reminder') == 3 and '- po.confirm_reminder: PO N: reminder to confirm sent to C21 Fresh Farms' in e['audit_remind']
          and 'Pat Example po.confirm_reminder: PO N: reminder to confirm sent to C21 Fresh Farms' in e['audit_remind'], (e['email_log'], e['audit_remind']))
    # credit follow-ups
    check(f'{lab} follow-up refusals', e['f_none'] == (404, {'error': 'No credit was asked for on this order.'}) and e['f_today'] == (409, {'error': 'The supplier was already emailed about this credit today.'})
          and e['f_staff'] == 403 and e['f_404'][0] == 404 and e['f_view0_ok'], (e['f_none'], e['f_today'], e['f_view0']))
    check(f'{lab} not before 7 days', e['f_check0'] == (200, NONE) and e['f_check6'] == (200, NONE) and e['f_check0_mail'] == [] and e['f_check6_mail'] == [], (e['f_check0'], e['f_check6']))
    m1 = e['f_mail1']
    check(f'{lab} follow-up 1', e['f_check7'][1]['count'] == 1 and e['f_check7'][1]['sent'][0]['text'] == 'Follow-up 1 sent to C21 Fresh Farms about the credit for order #N'
          and len(m1) == 1 and m1[0][0] == 'farm@example.com' and m1[0][1] == 'Sample Bistro: Reminder: credit for order N'
          and f'We asked you for a credit for order N on {day(D(-7))}. It has been open for 7 days and we have not heard back yet.' in m1[0][2]
          and 'Tomatoes: 2 kg missing (ordered 10, received 8) at $4.50 = $9.00' in m1[0][2] and 'Basil: 1.5 bunch missing (ordered 4, received 2.5) at $2.00 = $2.99' in m1[0][2]
          and 'Total: $11.99' in m1[0][2] and 'This is follow-up 1.' in m1[0][2] and e['f_view1_ok'], (e['f_check7'], m1, e['f_view1']))
    check(f'{lab} each once', e['f_check_again'] == (200, NONE) and e['f_check_again_mail'] == [], e['f_check_again'])
    check(f'{lab} follow-ups 2 and 3', e['f_check2'][1]['count'] == 1 and 'open for 14 days' in e['f_mail2'][0][2] and 'This is follow-up 2.' in e['f_mail2'][0][2]
          and e['f_text2'] == f'Follow-up 2 sent {day(TODAY)}' and e['f_check3'][1]['count'] == 1 and 'This is follow-up 3.' in e['f_mail3'][0][2]
          and e['f_view3']['followups'] == 3 and e['f_view3']['nextFollowupOn'] is None, (e['f_check2'], e['f_check3'], e['f_view3']))
    n7 = e['f_needs_7']
    check(f'{lab} stale after the 3rd + 7 days', e['f_needs_3_today'] == [] and e['f_needs_6'] == [] and len(n7) == 1
          and n7[0]['severity'] == 'soon' and n7[0]['path'] == '/command/#store/orders' and n7[0]['title'] == 'C21 Fresh Farms has not answered the credit for order #N'
          and n7[0]['detail'] == f'You asked for $11.99 on {day(D(-28))} (28 days ago) and 3 follow-ups went out, the last on {day(D(-7))}. Call them, then mark it credited or declined on the Purchasing page.'
          and e['f_check_max'] == (200, NONE) and e['f_check_max_mail'] == [], (n7, e['f_check_max']))
    m4 = e['f_manual4']
    check(f'{lab} manual follow-up', m4[0] == 200 and m4[1]['creditRequest']['followups'] == 4 and m4[1]['creditRequest']['followupText'] == f'Follow-up 4 sent {day(TODAY)}'
          and len(e['f_mail4']) == 1 and 'This is follow-up 4.' in e['f_mail4'][0][2] and e['f_needs_after4'] == []
          and e['f_manual_again'] == (409, {'error': 'The supplier was already emailed about this credit today.'})
          and e['f_settled'] == (409, {'error': 'This credit request is already settled.'}), (m4, e['f_manual_again'], e['f_settled']))
    check(f'{lab} follow-up failed send keeps nothing', e['f_fail'] == (502, {'error': 'The email could not be sent. Try again in a little while.'})
          and e['f_check_fail'] == (200, NONE) and e['f_fail_kept'] == 0, (e['f_fail'], e['f_check_fail']))
    check(f'{lab} follow-up setting', e['f_check_off'] == (200, {**NONE, 'on': False}) and e['f_check_off_mail'] == [] and e['f_check_on'][1]['count'] == 1
          and len(e['f_check_on_mail']) == 1 and 'It has been open for 8 days' in e['f_check_on_mail'][0][2], (e['f_check_off'], e['f_check_on']))
    check(f'{lab} follow-up needs an email', e['f_nomail'] == (409, {'error': "Add the supplier's email first."}) and e['f_check_nomail'] == (200, NONE)
          and e['f_check_nomail_mail'] == [], (e['f_nomail'], e['f_check_nomail']))
    check(f'{lab} follow-ups logged and audited', [x[2] for x in e['f_email_log']] == ['sent', 'failed', 'failed', 'sent', 'sent', 'sent', 'sent']
          and (e['f_audit'] or '').count('po.credit_followup') == 5 and '- po.credit_followup: PO N: follow-up 1 sent to C21 Fresh Farms' in e['f_audit']
          and 'Pat Example po.credit_followup: PO N: follow-up 4 sent to C21 Fresh Farms' in e['f_audit'], (e['f_email_log'], e['f_audit']))
done()
