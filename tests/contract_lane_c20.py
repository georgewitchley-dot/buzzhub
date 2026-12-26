"""Round 62, lane C: the supplier confirms an emailed order from a link (supconfirm.js / supconfirm.go) and a credit is
asked for when a delivery came short (pocredit.js / pocredit.go), each against its Go port.

Runs a fake mail server on 127.0.0.1:$FAKE_MAIL_PORT (default 18522). Both servers must be started with the TEST-ONLY
mail override (see contract_lane_c16.py and tests/README.md):
  BUZZHUB_TEST_PROVIDERS=1 MAIL_API_KEY=mk_test_fake MAIL_API_BASE=http://127.0.0.1:18522
(tests/run_all.sh does this for lane_c20.)
1. The order email carries /supplier-order/<token>; the public page (no prices, no staff data), confirming, a new date
   (moves expectedOn, audited by "Supplier"), the checks, 10 answers an hour, the push, the staff text, Needs you two
   days after emailing, 410 once received or cancelled.
2. Credit requests: who can ask and when, the email (lines, prices, total; the sent emails log), a failed send keeps
   nothing, credited (a supplier credit is made) or declined, the audit.
Random tokens, links and ids are stripped before comparing. Alerts are seen through the owner's quiet hours."""
import datetime, json, os, re, threading, zoneinfo
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from contractlib import *
from tablekit import sqlite, pg

PORT = int(os.environ.get('FAKE_MAIL_PORT', '18522'))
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

JN, JG = jarpath('/tmp/jc20_n'), jarpath('/tmp/jc20_g')
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '7522'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Ann Sample', 'role': 'staff', 'pin': '7521'}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro'}, jar=jar)

TODAY = call(N, 'GET', '/api/staff/catering-holds', jar=JN)[1]['today']
T = datetime.date.fromisoformat(TODAY)
D = lambda n: (T + datetime.timedelta(days=n)).isoformat()
MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
day = lambda d: f'{MON[int(d[5:7]) - 1]} {int(d[8:10])}'
LNOW = datetime.datetime.now(zoneinfo.ZoneInfo('America/Chicago'))
hm = lambda mins: (LNOW + datetime.timedelta(minutes=mins)).strftime('%H:%M')
QUIET = {'quietHours': {'on': True, 'start': hm(-120), 'end': hm(120)}}

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}')
IDS = ('id', 'poId', 'po_id', 'lineId', 'supplier_id', 'supplierId', 'ingredient_id', 'ingredientId', 'created_by', 'created_at', 'userId', 'at',
       'number', 'creditId', 'bill_id', 'sentAt', 'sent_at', 'received_at', 'applied_at')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    if isinstance(v, str):
        v = re.sub(r'https?://(localhost|127\.0\.0\.1):\d+', 'BASE', v)
        v = re.sub(r'/supplier-order/[A-Za-z0-9_-]+', '/supplier-order/TOKEN', v)
        v = re.sub(r'(po-unconfirmed-|stock-confirm-|Order #|order #|Order |order |PO )\d+', r'\1N', v)
        return v
    return v
TOKEN_RE = re.compile(r'/supplier-order/([A-Za-z0-9_-]+)')

def mails():
    """The emails the fake got since the last call: (to, subject, text)."""
    with LOCK:
        out = [dict(x) for x in LOG]; LOG.clear()
    b = lambda x: x['body'] or {}
    return [(b(x).get('to'), b(x).get('subject'), b(x).get('text')) for x in out]

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    P = lambda m, p, b=None: (lambda x: (x[0], strip(x[1])))(call(base, m, '/api' + p, b) if b is not None else call(base, m, '/api' + p))
    PJ, AJ = jarpath(f'/tmp/jc20_{lab}_pat'), jarpath(f'/tmp/jc20_{lab}_ann')
    login(base, '7522', PJ); login(base, '7521', AJ)
    owner = q(lab, "SELECT id FROM users WHERE role = 'owner' ORDER BY id LIMIT 1")
    r['quiet'] = C('PUT', '/me/push-choices', QUIET)[0]
    held = lambda: q(lab, f"SELECT group_concat(title || ' | ' || body || ' | ' || url, ' || ') FROM (SELECT * FROM push_held WHERE user_id = {owner} AND tag LIKE 'stock-confirm-%' ORDER BY id) x")
    audits = lambda pre: q(lab, f"SELECT group_concat(COALESCE(user_name, '-') || ' ' || action || ': ' || detail, ' || ') FROM (SELECT * FROM audit WHERE action LIKE '{pre}%' ORDER BY id) x")
    needs = lambda key: [strip({k: n[k] for k in ('id', 'severity', 'title', 'detail', 'path')}) for n in C('GET', '/command/autopilot')[1]['needs'] if key in n['id']]
    order = lambda pid: next(p for p in C('GET', '/purchase-orders')[1]['orders'] if p['id'] == pid)
    mails()

    fresh = C('POST', '/suppliers', {'name': 'C20 Fresh Farms', 'email': 'farm@example.com', 'attachCsv': False})[1]['id']
    nomail = C('POST', '/suppliers', {'name': 'C20 No Mail Co'})[1]['id']
    tom = C('POST', '/ingredients', {'name': 'Tomatoes', 'unit': 'kg', 'costCents': 450, 'supplierId': fresh})[1]['id']
    basil = C('POST', '/ingredients', {'name': 'Basil', 'unit': 'bunch', 'costCents': 199.6, 'supplierId': fresh})[1]['id']
    flour = C('POST', '/ingredients', {'name': 'Flour', 'unit': 'bag', 'costCents': 2500, 'supplierId': nomail})[1]['id']
    mk = lambda sup, lines, exp=None: C('POST', '/purchase-orders', {'supplierId': sup, 'lines': lines, **({'expectedOn': exp} if exp else {})})[1]
    LINES = [{'ingredientId': tom, 'qty': 10}, {'ingredientId': basil, 'qty': 4}]

    # ================= 1. the supplier confirms =================
    po1 = mk(fresh, LINES, D(3))
    r['draft_view'] = (po1.get('supplierConfirm'), po1.get('creditRequest'), po1.get('canAskCredit'))
    r['send'] = S('POST', f"/purchase-orders/{po1['id']}/send", {'email': True})
    m = mails()
    r['send_mail'] = [strip(x) for x in m]
    tok = TOKEN_RE.search(m[0][2]).group(1) if m and TOKEN_RE.search(m[0][2] or '') else 'missing'
    r['tok_ok'] = bool(re.fullmatch(r'[A-Za-z0-9_-]{20,40}', tok))
    sc = order(po1['id'])['supplierConfirm']
    r['staff_waiting'] = strip(sc)
    r['staff_path_ok'] = sc['path'] == f'/supplier-order/{tok}'
    pg_ = call(base, 'GET', f'/api/supplier-order/{tok}')
    r['page'] = (pg_[0], strip(pg_[1]))
    r['page_private'] = not re.search(r'cost|Cents|price|farm@example|Pat Example|created', json.dumps(pg_[1]))
    r['page_bad'] = [P('GET', f'/supplier-order/{t}') for t in ('x' * 24, 'abc', tok[:-1] + ('A' if tok[-1] != 'A' else 'B'))]
    cf = lambda b: P('POST', f'/supplier-order/{tok}/confirm', b)
    r['confirm_bad'] = [cf(b) for b in ({'date': 'Friday'}, {'date': '2026-02-30'}, {'date': D(-1)}, {'note': 'x' * 301}, {'date': 5})]
    r['confirm_bad_state'] = q(lab, f"SELECT COUNT(*) FROM po_supplier_replies WHERE po_id = {po1['id']}")
    r['confirm'] = cf({})
    r['staff_confirmed'] = strip(order(po1['id'])['supplierConfirm'])
    r['staff_text_ok'] = order(po1['id'])['supplierConfirm']['text'] == f'Confirmed by supplier {day(TODAY)}, delivering {day(D(3))}'
    r['push_1'] = strip(held())
    r['confirm_new'] = cf({'date': D(5), 'note': '  Truck comes after 10am  '})
    o = order(po1['id'])
    r['after_new'] = (o['expectedOn'], strip(o['supplierConfirm']))
    r['after_new_ok'] = o['expectedOn'] == D(5) and o['supplierConfirm']['text'] == f'Confirmed by supplier {day(TODAY)}, delivering {day(D(5))} (a new date)'
    r['push_2'] = strip(held())
    r['confirm_same'] = cf({'date': D(5)})
    r['sticky'] = order(po1['id'])['supplierConfirm']['dateChanged']
    r['limit'] = [cf({})[0] for _ in range(8)]
    r['limit_hit'] = cf({})
    r['audit_confirm'] = strip(audits('po.supplier_confirm'))
    r['audit_expected'] = strip(audits('po.expected'))

    # Needs you: emailed 2 days ago and not confirmed
    po2 = mk(fresh, LINES[:1], D(4))
    C('POST', f"/purchase-orders/{po2['id']}/send", {'email': True}); m2 = mails()
    tok2 = TOKEN_RE.search(m2[0][2]).group(1) if m2 else 'missing'
    r['needs_new'] = needs('po-unconfirmed')
    own(lab, f"UPDATE po_supplier_links SET emailed_on = '{D(-1)}' WHERE po_id = {po2['id']}")
    r['needs_1day'] = needs('po-unconfirmed')
    own(lab, f"UPDATE po_supplier_links SET emailed_on = '{D(-2)}' WHERE po_id = {po2['id']}")
    r['needs_2days'] = needs('po-unconfirmed')
    r['needs_2days_ok'] = [n['title'] for n in r['needs_2days']] == ['C20 Fresh Farms has not confirmed order #N']
    # sent without email: no link, no Needs you
    po3 = mk(fresh, LINES[:1])
    r['send_plain'] = S('POST', f"/purchase-orders/{po3['id']}/send", {})
    r['plain_view'] = order(po3['id'])['supplierConfirm']
    # cancelled and received orders close the link
    C('POST', f"/purchase-orders/{po2['id']}/cancel", {})
    r['cancelled_page'] = P('GET', f'/supplier-order/{tok2}')
    r['cancelled_confirm'] = P('POST', f'/supplier-order/{tok2}/confirm', {})
    r['needs_after_cancel'] = needs('po-unconfirmed')

    # ================= 2. credit requests =================
    lines1 = {l['ingredient_id']: l['id'] for l in order(po1['id'])['lines']}
    r['ask_open'] = S('POST', f"/purchase-orders/{po1['id']}/credit-request", {})
    r['receive'] = C('POST', f"/purchase-orders/{po1['id']}/receive", {'lines': [{'lineId': lines1[tom], 'qty': 8, 'costCents': 450}, {'lineId': lines1[basil], 'qty': 2.5, 'costCents': 199.6}]})[0]
    r['received_page'] = P('GET', f'/supplier-order/{tok}')
    r['received_confirm'] = P('POST', f'/supplier-order/{tok}/confirm', {})
    o = order(po1['id'])
    r['can_ask'] = (o['canAskCredit'], o['creditRequest'])
    r['ask_staff'] = C('POST', f"/purchase-orders/{po1['id']}/credit-request", {}, AJ)[0]
    r['ask_404'] = S('POST', '/purchase-orders/99999/credit-request', {})
    r['ask_note_bad'] = S('POST', f"/purchase-orders/{po1['id']}/credit-request", {'note': 'y' * 301})
    FAIL.add('mail')
    r['ask_fail'] = S('POST', f"/purchase-orders/{po1['id']}/credit-request", {})
    FAIL.clear(); mails()
    r['ask_fail_kept'] = (q(lab, 'SELECT COUNT(*) FROM po_credit_requests'), order(po1['id'])['creditRequest'])
    r['ask'] = S('POST', f"/purchase-orders/{po1['id']}/credit-request", {'note': ' Two kg of tomatoes short '}, PJ)
    r['ask_mail'] = [strip(x) for x in mails()]
    r['ask_again'] = S('POST', f"/purchase-orders/{po1['id']}/credit-request", {})
    o = order(po1['id'])
    r['ask_view'] = (o['canAskCredit'], strip(o['creditRequest']))
    r['email_log'] = [(e['to'], strip(e['subject']), e['status']) for e in C('GET', '/emails?kind=supplier-credit-request')[1].get('emails', [])]
    # a received order with nothing short, and one whose supplier has no email
    po4 = mk(fresh, LINES[:1])
    l4 = order(po4['id'])['lines'][0]['id']
    C('POST', f"/purchase-orders/{po4['id']}/receive", {'lines': [{'lineId': l4, 'qty': 10, 'costCents': 450}]})
    r['ask_full'] = (S('POST', f"/purchase-orders/{po4['id']}/credit-request", {}), order(po4['id'])['canAskCredit'])
    po5 = mk(nomail, [{'ingredientId': flour, 'qty': 3}])
    l5 = order(po5['id'])['lines'][0]['id']
    C('POST', f"/purchase-orders/{po5['id']}/receive", {'lines': [{'lineId': l5, 'qty': 1, 'costCents': 2500}]})
    r['ask_nomail'] = S('POST', f"/purchase-orders/{po5['id']}/credit-request", {})
    # a line left out when receiving counts as received in full
    po6 = mk(fresh, LINES)
    l6 = {l['ingredient_id']: l['id'] for l in order(po6['id'])['lines']}
    C('POST', f"/purchase-orders/{po6['id']}/receive", {'lines': [{'lineId': l6[basil], 'qty': 0, 'costCents': 199.6}]})
    r['ask_6'] = S('POST', f"/purchase-orders/{po6['id']}/credit-request", {})
    r['ask_6_mail'] = [strip(x) for x in mails()]
    # settling
    r['put_bad'] = [S('PUT', f"/purchase-orders/{po1['id']}/credit-request", b) for b in ({'status': 'maybe'}, {'status': 'credited', 'amountCents': 0}, {'status': 'credited', 'amountCents': 12.5}, {'status': 'declined', 'note': 'z' * 301})]
    r['put_staff'] = C('PUT', f"/purchase-orders/{po1['id']}/credit-request", {'status': 'declined'}, AJ)[0]
    r['put_none'] = S('PUT', f"/purchase-orders/{po4['id']}/credit-request", {'status': 'declined'})
    cr = C('PUT', f"/purchase-orders/{po1['id']}/credit-request", {'status': 'credited', 'amountCents': 800, 'note': 'Took $8'}, PJ)
    r['credited'] = (cr[0], strip(cr[1]), isinstance(cr[1].get('creditId'), int))
    r['credited_again'] = S('PUT', f"/purchase-orders/{po1['id']}/credit-request", {'status': 'declined'})
    r['supplier_credits'] = [(c['supplier'], c['amount_cents'], c['reason'], c['status'], c['items'], c['po_id'] == po1['id']) for c in C('GET', '/supplier-credits')[1]]
    r['declined'] = S('PUT', f"/purchase-orders/{po6['id']}/credit-request", {'status': 'declined'})
    r['declined_credits'] = q(lab, 'SELECT COUNT(*) FROM supplier_credits')
    r['default_amount'] = q(lab, f"SELECT total_cents FROM po_credit_requests WHERE po_id = {po6['id']}")
    r['audit_credit'] = strip(audits('po.credit_request'))

for k in res['node']:
    check(f'{k}: same answer', res['node'][k] == res['go'].get(k), (res['node'][k], res['go'].get(k)))
check('same steps', set(res['node']) == set(res['go']))

for lab in ('node', 'go'):
    e = res[lab]
    check(f'{lab} draft has no link', e['draft_view'] == (None, None, False), e['draft_view'])
    sm = e['send_mail']
    check(f'{lab} order email carries the link', e['send'][0] == 200 and e['send'][1]['emailed'] is True and len(sm) == 1
          and 'Please confirm the order, or tell us a different delivery date, with the link below.' in sm[0][2]
          and 'Confirm the order: BASE/supplier-order/TOKEN' in sm[0][2] and e['tok_ok'], sm)
    check(f'{lab} staff: waiting', e['staff_waiting']['text'] == 'Waiting for the supplier to confirm' and e['staff_waiting']['emailedOn'] == TODAY
          and e['staff_waiting']['confirmed'] is False and e['staff_path_ok'], e['staff_waiting'])
    pv = e['page'][1]
    check(f'{lab} supplier page', e['page'][0] == 200 and pv['business'] == {'name': 'Sample Bistro', 'accent': pv['business']['accent']} and pv['supplier'] == 'C20 Fresh Farms'
          and pv['lines'] == [{'item': 'Tomatoes', 'qty': 10, 'unit': 'kg'}, {'item': 'Basil', 'qty': 4, 'unit': 'bunch'}] and pv['expectedOn'] == D(3)
          and pv['confirmed'] is None and pv['today'] == TODAY and e['page_private'], pv)
    check(f'{lab} bad links', [x[0] for x in e['page_bad']] == [404, 404, 404] and e['page_bad'][0][1] == {'error': 'This order link is not valid. Ask us for a new one.'}, e['page_bad'])
    check(f'{lab} confirm checks', [x[0] for x in e['confirm_bad']] == [400, 400, 400, 400, 400] and e['confirm_bad'][2][1] == {'error': 'Pick a delivery date that is not in the past'}
          and e['confirm_bad'][3][1] == {'error': 'Keep your note under 300 characters'} and e['confirm_bad_state'] == 0, e['confirm_bad'])
    c1 = e['confirm'][1]
    check(f'{lab} confirm', e['confirm'][0] == 200 and c1['text'] == 'Thank you! The order is confirmed.' and c1['confirmed']['date'] == D(3) and c1['confirmed']['changed'] is False
          and c1['confirmed']['on'] == TODAY and e['staff_text_ok'], (e['confirm'], e['staff_confirmed']))
    check(f'{lab} one push', (e['push_1'] or '').count('order #N confirmed') == 1 and '/purchasing' in (e['push_1'] or '') and 'C20 Fresh Farms confirmed order #N, delivering' in (e['push_1'] or ''), e['push_1'])
    c2 = e['confirm_new'][1]
    check(f'{lab} new date', e['confirm_new'][0] == 200 and c2['text'] == 'Thank you! We have your new delivery date.' and c2['expectedOn'] == D(5) and c2['confirmed']['note'] == 'Truck comes after 10am'
          and c2['confirmed']['changed'] is True and e['after_new_ok'] and e['sticky'] is True and (e['push_2'] or '').count('(a new date)') == 1, (e['confirm_new'], e['after_new'], e['push_2']))
    check(f'{lab} 10 an hour', e['limit'] == [200] * 7 + [429] and e['limit_hit'][0] == 429
          and e['limit_hit'][1] == {'error': 'You have answered a lot in the last hour. Wait a little, or call us.'}, (e['limit'], e['limit_hit']))
    check(f'{lab} audit by the supplier', (e['audit_confirm'] or '').startswith('Supplier po.supplier_confirm: PO N: confirmed by the supplier, delivering')
          and 'Truck comes after 10am' in (e['audit_confirm'] or '') and 'Supplier po.expected: PO N: expected' in (e['audit_expected'] or '') and '(the supplier changed the date)' in (e['audit_expected'] or ''),
          (e['audit_confirm'], e['audit_expected']))
    nd = e['needs_2days']
    check(f'{lab} Needs you after 2 days', e['needs_new'] == [] and e['needs_1day'] == [] and e['needs_2days_ok'] and nd[0]['severity'] == 'soon' and nd[0]['path'] == '/command/#store/orders'
          and nd[0]['detail'] == f'It was emailed on {day(D(-2))} for delivery on {day(D(4))}. Call them to check it is coming.', nd)
    check(f'{lab} no email, no link', e['send_plain'][0] == 200 and e['plain_view'] is None, e['plain_view'])
    check(f'{lab} closed links', e['cancelled_page'] == (410, {'error': 'This order was cancelled. Contact us if you have questions.'}) and e['cancelled_confirm'][0] == 410
          and e['received_page'] == (410, {'error': 'This order was already delivered. Thank you!'}) and e['received_confirm'][0] == 410 and e['needs_after_cancel'] == [],
          (e['cancelled_page'], e['received_page']))
    check(f'{lab} credit: only received orders', e['ask_open'] == (409, {'error': 'Only a received order can ask for a credit.'}) and e['receive'] == 200 and e['can_ask'] == (True, None)
          and e['ask_staff'] == 403 and e['ask_404'][0] == 404 and e['ask_note_bad'][0] == 400, (e['ask_open'], e['can_ask']))
    check(f'{lab} credit: failed email keeps nothing', e['ask_fail'] == (502, {'error': 'The email could not be sent. Try again in a little while.'}) and e['ask_fail_kept'] == (0, None), (e['ask_fail'], e['ask_fail_kept']))
    a = e['ask'][1].get('creditRequest') or {}
    check(f'{lab} credit asked', e['ask'][0] == 200 and a.get('status') == 'open' and a.get('totalCents') == 1199 and a.get('note') == 'Two kg of tomatoes short'
          and a.get('text') == f'Credit of $11.99 asked for on {day(TODAY)}' and a.get('lines') == [
              {'name': 'Tomatoes', 'unit': 'kg', 'ordered': 10, 'received': 8, 'missing': 2, 'priceCents': 450, 'cents': 900},
              {'name': 'Basil', 'unit': 'bunch', 'ordered': 4, 'received': 2.5, 'missing': 1.5, 'priceCents': 200, 'cents': 299}], e['ask'])
    am = e['ask_mail']
    check(f'{lab} credit email', len(am) == 1 and am[0][0] == 'farm@example.com' and am[0][1] == 'Sample Bistro: Credit for order N'
          and 'Tomatoes: 2 kg missing (ordered 10, received 8) at $4.50 = $9.00' in am[0][2] and 'Basil: 1.5 bunch missing (ordered 4, received 2.5) at $2.00 = $2.99' in am[0][2]
          and 'Total: $11.99' in am[0][2] and 'Note: Two kg of tomatoes short' in am[0][2], am)
    check(f'{lab} credit once, logged', e['ask_again'] == (409, {'error': 'A credit was already asked for on this order.'}) and e['ask_view'][0] is False
          and e['email_log'] == [('farm@example.com', 'Sample Bistro: Credit for order N', 'sent'), ('farm@example.com', 'Sample Bistro: Credit for order N', 'failed')], (e['ask_again'], e['email_log']))
    check(f'{lab} credit refusals', e['ask_full'] == ((409, {'error': 'Nothing was short on this order.'}), False) and e['ask_nomail'] == (409, {'error': "Add the supplier's email first."}), (e['ask_full'], e['ask_nomail']))
    check(f'{lab} left-out line counts as received', e['ask_6'][0] == 200 and [l['name'] for l in e['ask_6'][1]['creditRequest']['lines']] == ['Basil'] and len(e['ask_6_mail']) == 1, e['ask_6'])
    check(f'{lab} settle checks', [x[0] for x in e['put_bad']] == [400] * 4 and e['put_staff'] == 403 and e['put_none'] == (404, {'error': 'No credit was asked for on this order.'}), (e['put_bad'], e['put_none']))
    cr = e['credited'][1]
    check(f'{lab} credited', e['credited'][0] == 200 and e['credited'][2] and cr['creditRequest']['status'] == 'credited' and cr['creditRequest']['creditedCents'] == 800
          and cr['creditRequest']['text'] == f'Credited $8.00 on {day(TODAY)}' and cr['creditRequest']['resolvedNote'] == 'Took $8'
          and e['credited_again'] == (409, {'error': 'This credit request is already settled.'}), (e['credited'], e['credited_again']))
    sc_ = e['supplier_credits']
    check(f'{lab} supplier credit made', len(sc_) == 1 and sc_[0][:4] == ('C20 Fresh Farms', 800, 'short', 'open') and sc_[0][5] is True
          and [(x['name'], x['qty']) for x in sc_[0][4]] == [('Tomatoes', 2), ('Basil', 1.5)] and all(x['note'].startswith('short on order ') for x in sc_[0][4]), sc_)
    check(f'{lab} declined', e['declined'][0] == 200 and e['declined'][1]['creditRequest']['status'] == 'declined'
          and e['declined'][1]['creditRequest']['text'] == f'The supplier said no on {day(TODAY)}' and e['declined_credits'] == 1 and e['default_amount'] == 798, e['declined'])
    au = e['audit_credit'] or ''
    check(f'{lab} credit audit', 'Pat Example po.credit_request: PO N: asked C20 Fresh Farms for $11.99' in au and 'po.credit_request.credited: PO N: credited $8.00' in au
          and 'po.credit_request.declined: PO N: the supplier said no' in au, au)
done()
