"""Round 44, lane B: payments.js / commerce.js + fakeproviders.js, caterrate.js and pricecreep.js vs their Go ports.

1. Card refunds against a fake Stripe / Square / PayPal (this file starts it on 127.0.0.1:$FAKE_PAY_PORT, default 18122).
   Both servers must be started with the TEST-ONLY provider override, e.g.
     BUZZHUB_TEST_PROVIDERS=1 STRIPE_SECRET_KEY=sk_test_fake SQUARE_ACCESS_TOKEN=sq_fake SQUARE_LOCATION_ID=LFAKE \
     SQUARE_ENVIRONMENT=sandbox PAYPAL_CLIENT_ID=pp_fake PAYPAL_CLIENT_SECRET=pp_fake PAYPAL_ENVIRONMENT=sandbox \
     STRIPE_API_BASE=http://127.0.0.1:18122 SQUARE_API_BASE=http://127.0.0.1:18122 PAYPAL_API_BASE=http://127.0.0.1:18122
   (tests/run_all.sh does this for lane_b13). For each provider a catering client pays the deposit through the pay link
   (checkout created at the fake, then confirmed), then the owner refunds part (right endpoint, amount, idempotency key),
   a provider error gives its message and records nothing, and the rest is refunded. Cancelling a paid ticket refunds it
   at the fake too (the older order-side refund path).
2. Asking happy catering clients for a review (catering_review_ask_days, default 2, 0 = off): due N days after a 4-5
   star rating with a client email and a review link, once, waiting when email isn't set up (tests never set it up);
   reviewAsk soon / waiting / asked on the ratings list.
3. GET /suppliers/price-creep?days=90: per supplier, items that cost more across received supplier orders, weighted
   average change, extra a month, flagged above price_creep_pct (default 5, 0 = off)."""
import datetime, json, os, re, subprocess, threading, uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qsl
from contractlib import *
from tablekit import *

# ---------------- the fake payment providers ----------------
PORT = int(os.environ.get('FAKE_PAY_PORT', '18122'))
LOG = []; FAIL = set(); STATE = {'n': 0, 'sessions': {}, 'sq': {}, 'pp': {}}
LOCK = threading.Lock()

class Fake(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def reply(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)
    def handle_one(self, method):
        n = int(self.headers.get('Content-Length') or 0)
        raw = self.rfile.read(n).decode() if n else ''
        ctype = self.headers.get('Content-Type', '')
        body = dict(parse_qsl(raw, keep_blank_values=True)) if 'urlencoded' in ctype else (json.loads(raw) if raw.strip() else None)
        p = self.path
        with LOCK:
            STATE['n'] += 1; k = STATE['n']
            LOG.append({'method': method, 'path': p, 'auth': self.headers.get('Authorization', ''), 'body': body})
        # Stripe
        if method == 'POST' and p == '/v1/checkout/sessions':
            sid = f'cs_test_fake{k}'
            STATE['sessions'][sid] = {'id': sid, 'payment_status': 'paid', 'payment_intent': f'pi_fake{k}', 'metadata': {'payment_id': body.get('metadata[payment_id]'), 'loc': body.get('metadata[loc]')}}
            return self.reply(200, {'id': sid, 'url': f'https://checkout.example/{sid}'})
        if method == 'GET' and p.startswith('/v1/checkout/sessions/'):
            s = STATE['sessions'].get(p.rsplit('/', 1)[1])
            return self.reply(200, s) if s else self.reply(404, {'error': {'message': 'No such checkout session'}})
        if method == 'POST' and p == '/v1/refunds':
            if 'stripe' in FAIL: return self.reply(400, {'error': {'message': 'This charge has already been refunded.'}})
            return self.reply(200, {'id': f're_fake{k}', 'status': 'succeeded', 'amount': int(body.get('amount') or 0)})
        # Square
        if method == 'POST' and p == '/v2/online-checkout/payment-links':
            oid = f'ORDSQ{k}'; STATE['sq'][oid] = body['quick_pay']['price_money']['amount']
            return self.reply(200, {'payment_link': {'id': f'PL{k}', 'url': f'https://square.example/{oid}', 'order_id': oid}})
        if method == 'GET' and p.startswith('/v2/orders/'):
            oid = p.rsplit('/', 1)[1]
            if oid not in STATE['sq']: return self.reply(404, {'errors': [{'detail': 'Order not found'}]})
            return self.reply(200, {'order': {'id': oid, 'state': 'OPEN', 'tenders': [{'payment_id': f'PAY{oid}', 'amount_money': {'amount': STATE['sq'][oid], 'currency': 'USD'}}]}})
        if method == 'POST' and p == '/v2/refunds':
            if 'square' in FAIL: return self.reply(400, {'errors': [{'code': 'REFUND_AMOUNT_INVALID', 'detail': 'The refund amount is more than what is left on the payment.'}]})
            return self.reply(200, {'refund': {'id': f'RF{k}', 'status': 'PENDING'}})
        # PayPal
        if method == 'POST' and p == '/v1/oauth2/token':
            return self.reply(200, {'access_token': 'pp_token_fake', 'expires_in': 32400})
        if method == 'POST' and p == '/v2/checkout/orders':
            oid = f'PPORDER{k:05d}'; STATE['pp'][oid] = body['purchase_units'][0]['amount']
            return self.reply(201, {'id': oid, 'status': 'CREATED'})
        m = re.fullmatch(r'/v2/checkout/orders/([A-Z0-9]+)/capture', p)
        if method == 'POST' and m:
            amt = STATE['pp'].get(m.group(1))
            if not amt: return self.reply(404, {'message': 'Order not found'})
            return self.reply(201, {'id': m.group(1), 'status': 'COMPLETED', 'payment_source': {'paypal': {}}, 'purchase_units': [{'payments': {'captures': [{'id': f'PPCAP{k}', 'amount': amt}]}}]})
        if method == 'POST' and re.fullmatch(r'/v2/payments/captures/[A-Za-z0-9]+/refund', p):
            if 'paypal' in FAIL: return self.reply(422, {'name': 'UNPROCESSABLE_ENTITY', 'details': [{'description': 'The refund amount must be less than or equal to the amount not yet refunded.'}]})
            return self.reply(201, {'id': f'PPRF{k}', 'status': 'COMPLETED'})
        return self.reply(404, {'error': {'message': f'fake: no route {method} {p}'}})
    def do_GET(self): self.handle_one('GET')
    def do_POST(self): self.handle_one('POST')

srv = ThreadingHTTPServer(('127.0.0.1', PORT), Fake)
threading.Thread(target=srv.serve_forever, daemon=True).start()

# ---------------- helpers ----------------
JN, JG = '/tmp/jb13l2_n', '/tmp/jb13l2_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '6982'}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro', 'pay_handles_enabled': '0', 'tax_rate': '0'}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    JAR[lab] = f'/tmp/jb13l2_{lab}_pat'; login(base, '6982', JAR[lab])

# one fixed "now" (UTC) and "today" for both servers
NOW = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0)
AGO = lambda days, hours=0: (NOW - datetime.timedelta(days=days, hours=hours)).strftime('%Y-%m-%d %H:%M:%S')
TODAY = call(N, 'GET', '/api/staff/catering-holds', jar=JN)[1]['today']
T = datetime.date.fromisoformat(TODAY)
D = lambda n: (T + datetime.timedelta(days=n)).isoformat()

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

def location(base, path):
    out = subprocess.run(['curl', '-s', '-o', '/dev/null', '-w', '%{http_code} %{redirect_url}', base + path], capture_output=True, text=True).stdout.split(' ', 1)
    return int(out[0]), (out[1] if len(out) > 1 else '')

UUID = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'holdId', 'createdAt', 'userId', 'at', 'paymentId', 'sentAt', 'respondedAt', 'reviewAskedAt', 'supplierId', 'ingredientId')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    if isinstance(v, str) and UUID.match(v): return 'UUID'
    if isinstance(v, str):
        v = re.sub(r'https?://(localhost|127\.0\.0\.1):\d+', 'BASE', v)
        v = re.sub(r'/(cpay|pay|rate-event)/[A-Za-z0-9_-]{16,}', r'/\1/TOKEN', v)
        v = re.sub(r'^bh-rf-\d+-[0-9a-f]{20}$', 'KEY', v)  # refund idempotency key (contract_lane_b14.py checks it)
        v = re.sub(r'(cs_test_fake|pi_fake|ORDSQ|PAYORDSQ|PPORDER|PPCAP|re_fake|RF|PPRF)\d+', r'\1N', v)
        v = re.sub(r'BuzzHub main:\d+', 'BuzzHub main:PID', v)
        return v
    return v

def fake_log():
    with LOCK:
        out = [dict(x) for x in LOG]; LOG.clear()
    for x in out:
        b = x['body']
        if isinstance(b, dict) and 'metadata[payment_id]' in b: b = {**b, 'metadata[payment_id]': 'PID'}
        x['body'] = strip(b); x['path'] = strip(x['path'])
    return out

MONEY = ('priceCents', 'totalCents', 'paidCents', 'refundedCents', 'owedCents', 'depositCents')
mv = lambda h: tuple(h.get(k) for k in MONEY)

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    pj = JAR[lab]
    hold = lambda i: next(x for x in (lambda d: d['holds'] + d['done'])(C('GET', '/catering-holds')[1]) if x['id'] == i)
    nref = lambda i: q(lab, f'SELECT COUNT(*) FROM catering_hold_refunds WHERE hold_id = {i}')

    # ================= 1. card refunds at the fake providers =================
    pv = C('GET', '/payments/providers')[1]
    r['providers'] = {k: pv.get(k) for k in ('stripe', 'square', 'squareEnv', 'paypal', 'paypalEnv')}
    fake_log()
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents, stock, low, active) VALUES (989701, 'B13 Rice', 'g', 0.3, 30000, 0, 1)")
    LN = [{'ingredientId': 989701, 'qty': 100}]

    def pay_deposit(name, price, provider):
        """A catering client opens the pay link and pays the deposit with `provider`. Returns (hold id, steps, fake calls)."""
        C('PUT', '/settings', {'card_provider': 'square' if provider == 'square' else 'stripe'})
        h = C('POST', '/catering-holds', {'name': name, 'eventDate': D(12), 'lines': LN, 'clientName': 'Ann Sample', 'clientEmail': 'ann@example.com'})[1]['id']
        C('PUT', f'/catering-holds/{h}/price', {'priceCents': price})
        link = C('GET', f'/catering-holds/{h}/invoice')[1]['payLink']
        code, loc = location(base, re.sub(r'^https?://[^/]+', '', link))
        tok = re.search(r'/pay/([A-Za-z0-9_-]+)', loc).group(1)
        steps = [code, strip(loc)]
        if provider == 'paypal':
            o = call(base, 'POST', f'/api/pay/{tok}/paypal', {})
            steps.append((o[0], strip(o[1].get('id'))))
            cap = call(base, 'POST', f'/api/pay/{tok}/paypal/capture', {'orderId': o[1].get('id', '')})
            steps.append((cap[0], strip(cap[1])))
        else:
            cd = call(base, 'POST', f'/api/pay/{tok}/card', {})
            steps.append((cd[0], strip(cd[1])))
            ref = cd[1].get('url', '').rsplit('/', 1)[-1] if provider == 'stripe' else ''
            vf = call(base, 'POST', f'/api/pay/{tok}/verify', {'ref': ref})
            steps.append((vf[0], strip(vf[1])))
        x = hold(h)
        steps.append((mv(x), [(p['amountCents'], p['online'], p['method']) for p in x['payments']]))
        return h, x['payments'][0]['id'], steps, fake_log()

    for prov, price, part in [('stripe', 40000, 5000), ('square', 30000, 2000), ('paypal', 20000, 1500)]:
        h, pid, steps, calls = pay_deposit(f'B13 {prov} party', price, prov)
        r[f'{prov}_pay'] = steps
        r[f'{prov}_pay_calls'] = calls
        RF = lambda body: S('POST', f'/catering-holds/{h}/payments/{pid}/refund', body)
        r[f'{prov}_part'] = RF({'amountCents': part, 'reason': 'Smaller party'})
        r[f'{prov}_part_calls'] = fake_log()
        FAIL.add(prov)
        r[f'{prov}_fail'] = RF({'amountCents': 100, 'reason': 'Try again'})
        FAIL.discard(prov)
        r[f'{prov}_fail_calls'] = fake_log()
        r[f'{prov}_fail_rows'] = nref(h)
        r[f'{prov}_rest'] = RF({'reason': 'Event cancelled'})
        r[f'{prov}_rest_calls'] = fake_log()
        r[f'{prov}_again'] = RF({'reason': 'x'})
        r[f'{prov}_again_calls'] = fake_log()
        r[f'{prov}_rows'] = q(lab, f"SELECT group_concat(amount_cents || ' ' || how || ' ' || reason, ' | ') FROM (SELECT * FROM catering_hold_refunds WHERE hold_id = {h} ORDER BY id) x")
        r[f'{prov}_hold'] = mv(hold(h))
    r['rf_audit'] = q(lab, "SELECT group_concat(detail, ' | ') FROM (SELECT detail FROM audit WHERE action = 'catering.refund' ORDER BY id) x")
    C('PUT', '/settings', {'card_provider': 'auto'})

    # the order-side path: cancelling a paid ticket refunds it at the card processor
    own(lab, "INSERT INTO events (id, title, starts_local, capacity, price_cents) VALUES (989601, 'B13 Wine night', '2027-01-20 19:00', 20, 2500)")
    own(lab, """INSERT INTO payments (id, kind, amount_cents, method, status, label, meta, provider, refund_ref) VALUES
      (989611, 'ticket', 2500, 'card', 'paid', 'B13', '{}', 'stripe', 'stripe:pi_ticket13'), (989612, 'ticket', 5000, 'card', 'paid', 'B13', '{}', 'square', 'square:sqticket13')""")
    own(lab, """INSERT INTO tickets (id, event_id, code, name, qty, status, payment_id) VALUES (989621, 989601, 'B13TKA', 'Ann Sample', 1, 'paid', 989611),
      (989622, 989601, 'B13TKB', 'Pat Example', 2, 'paid', 989612)""")
    fake_log()
    r['tk_cancel'] = C('POST', '/tickets/989621/cancel', {})
    r['tk_calls'] = fake_log()
    FAIL.add('square')
    r['tk_cancel_fail'] = C('POST', '/tickets/989622/cancel', {})
    FAIL.discard('square')
    r['tk_fail_calls'] = fake_log()

    # ================= 2. asking happy clients for a review =================
    r['ra_default'] = C('GET', '/settings')[1].get('catering_review_ask_days')
    r['ra_bad'] = S('PUT', '/settings', {'catering_review_ask_days': '31'})[0]
    r['ra_bad2'] = S('PUT', '/settings', {'catering_review_ask_days': '1.5'})[0]
    r['ra_mgr'] = call(base, 'PUT', '/api/staff/settings', {'catering_review_ask_days': '2'}, jar=pj)[0]
    C('PUT', '/settings', {'catering_feedback_days': '0', 'review_url': 'https://g.page/r/sample-bistro/review'})
    rows = [  # id, name, email, rating, responded days ago, review_sent_at
        (989711, 'B13 Gala', 'ann@example.com', 5, 3, None), (989712, 'B13 Lunch', 'pat@example.com', 4, 1, None),
        (989713, 'B13 So-so', 'ann@example.com', 3, 3, None), (989714, 'B13 No email', '', 5, 3, None),
        (989715, 'B13 Long ago', 'ann@example.com', 5, 40, None), (989716, 'B13 Asked', 'pat@example.com', 5, 6, AGO(4)),
        (989717, 'B13 No answer', 'pat@example.com', None, None, None)]
    own(lab, 'INSERT INTO catering_holds (id, name, event_date, status, client_name, client_email, created_at) VALUES '
        + ', '.join(f"({i}, '{n}', '{D(-5)}', 'used', 'Ann Sample', '{e}', '2026-01-04 03:04:05')" for i, n, e, *_ in rows))
    own(lab, 'INSERT INTO catering_hold_feedback (hold_id, token, rating, responded_at, review_ask_at, review_sent_at) VALUES '
        + ', '.join(f"({i}, 'b13tok{i}aaaaaaaaaaaaaaaa', {rt or 'NULL'}, {repr(AGO(d)) if d is not None else 'NULL'}, {repr(sa) if sa else 'NULL'}, {repr(sa) if sa else 'NULL'})" for i, n, e, rt, d, sa in rows))
    ask = lambda: {x['name']: (x['reviewAsk'], x['reviewAskMessage']) for x in C('GET', '/catering-holds/feedback')[1]['items']}
    r['ra_before'] = ask()
    x = C('POST', '/catering-holds/feedback-check', {})
    r['ra_check'] = (x[0], x[1].get('made'), x[1].get('sent'), x[1].get('asked'), x[1].get('reviewSent'))
    r['ra_after'] = ask()
    r['ra_item'] = strip(next(i for i in C('GET', '/catering-holds/feedback')[1]['items'] if i['name'] == 'B13 Gala'))
    r['ra_check2'] = (lambda y: (y[0], y[1].get('asked'), y[1].get('reviewSent')))(C('POST', '/catering-holds/feedback-check', {}))
    r['ra_rows'] = q(lab, "SELECT group_concat(hold_id || ' ' || (CASE WHEN review_ask_at IS NULL THEN 0 ELSE 1 END) || ' ' || (CASE WHEN review_sent_at IS NULL THEN 0 ELSE 1 END), ' | ') FROM (SELECT * FROM catering_hold_feedback WHERE hold_id BETWEEN 989711 AND 989799 ORDER BY hold_id) x")
    # a client rating 5 on the public page: the ask is coming, not yet due
    own(lab, f"INSERT INTO catering_holds (id, name, event_date, status, client_name, client_email, created_at) VALUES (989718, 'B13 Fresh', '{D(-2)}', 'used', 'Pat Example', 'pat@example.com', '2026-01-04 03:04:05')")
    own(lab, "INSERT INTO catering_hold_feedback (hold_id, token) VALUES (989718, 'b13tok989718aaaaaaaaaaaaaaaa')")
    r['ra_rate'] = call(base, 'POST', '/api/catering-rate/b13tok989718aaaaaaaaaaaaaaaa', {'rating': 5, 'comment': 'Great'})
    r['ra_rate_ask'] = ask()['B13 Fresh']
    # no review link: nothing is asked
    own(lab, f"INSERT INTO catering_holds (id, name, event_date, status, client_name, client_email, created_at) VALUES (989719, 'B13 No link', '{D(-6)}', 'used', 'Ann Sample', 'ann@example.com', '2026-01-04 03:04:05')")
    own(lab, f"INSERT INTO catering_hold_feedback (hold_id, token, rating, responded_at) VALUES (989719, 'b13tok989719aaaaaaaaaaaaaaaa', 5, '{AGO(3)}')")
    C('PUT', '/settings', {'review_url': ''})
    r['ra_nolink'] = (lambda y: (y[0], y[1].get('asked')))(C('POST', '/catering-holds/feedback-check', {}))
    r['ra_nolink_ask'] = ask()['B13 No link']
    C('PUT', '/settings', {'review_url': 'https://g.page/r/sample-bistro/review'})
    # off: nothing asked; then 4 days: only ratings 4+ days old
    r['ra_off'] = S('PUT', '/settings', {'catering_review_ask_days': '0'})[0]
    r['ra_off_check'] = (lambda y: (y[0], y[1].get('asked')))(C('POST', '/catering-holds/feedback-check', {}))
    r['ra_off_ask'] = ask()['B13 No link']
    C('PUT', '/settings', {'catering_review_ask_days': '4'})
    r['ra_4_check'] = (lambda y: (y[0], y[1].get('asked')))(C('POST', '/catering-holds/feedback-check', {}))
    C('PUT', '/settings', {'catering_review_ask_days': '2'})
    r['ra_2_check'] = (lambda y: (y[0], y[1].get('asked')))(C('POST', '/catering-holds/feedback-check', {}))
    r['ra_final'] = ask()
    r['ra_audit'] = q(lab, "SELECT group_concat(detail, ' | ') FROM (SELECT detail FROM audit WHERE action = 'catering.review_ask' ORDER BY id) x")

    # ================= 3. supplier price creep =================
    r['pc_default'] = C('GET', '/settings')[1].get('price_creep_pct')
    r['pc_bad'] = S('PUT', '/settings', {'price_creep_pct': '101'})[0]
    r['pc_bad2'] = S('PUT', '/settings', {'price_creep_pct': '-1'})[0]
    r['pc_empty'] = S('GET', '/suppliers/price-creep')
    own(lab, "INSERT INTO suppliers (id, name, active) VALUES (989801, 'B13 Fresh Farms', 1), (989802, 'B13 Dairy Co', 1), (989803, 'B13 Bread Bros', 1)")
    own(lab, """INSERT INTO ingredients (id, name, unit, cost_cents, stock, low, active, supplier_id) VALUES (989811, 'B13 Tomatoes', 'lb', 230, 0, 0, 1, 989801),
      (989812, 'B13 Lettuce', 'head', 150, 0, 0, 1, 989801), (989813, 'B13 Onions', 'lb', 90, 0, 0, 1, 989801), (989814, 'B13 Basil', 'bunch', 120, 0, 0, 1, 989801),
      (989815, 'B13 Milk', 'gal', 310, 0, 0, 1, 989802), (989816, 'B13 Rolls', 'dozen', 100, 0, 0, 1, 989803)""")
    pos = [(989901, 989801, 'received', 120), (989902, 989801, 'received', 80), (989903, 989801, 'received', 70), (989904, 989801, 'received', 60),
           (989905, 989801, 'received', 50), (989906, 989801, 'received', 30), (989907, 989801, 'received', 20), (989908, 989801, 'received', 10),
           (989909, 989801, 'received', 5), (989910, 989802, 'received', 60), (989911, 989802, 'received', 2), (989912, 989803, 'received', 40),
           (989913, 989801, 'sent', 3), (989914, 989801, 'received', 1)]
    own(lab, 'INSERT INTO purchase_orders (id, supplier_id, status, created_at, received_at) VALUES '
        + ', '.join(f"({i}, {s}, '{st}', '{AGO(d + 1)}', {repr(AGO(d)) if st == 'received' else 'NULL'})" for i, s, st, d in pos))
    lines = [(989901, 989811, 30, 50, 30), (989902, 989811, 30, 200, 30), (989903, 989812, 20, 150, 20), (989904, 989813, 50, 100, 50),
             (989905, 989811, 30, 210, 30), (989906, 989814, 5, 120, 5), (989907, 989811, 30, 230, 30), (989908, 989812, 20, 150, 20),
             (989909, 989813, 50, 90, 50), (989910, 989815, 10, 300, 10), (989911, 989815, 10, 310, 10), (989912, 989816, 10, 100, 10),
             (989913, 989811, 30, 999, None), (989914, 989813, 50, 500, 0)]
    own(lab, 'INSERT INTO po_lines (po_id, ingredient_id, qty, cost_cents, received_qty) VALUES '
        + ', '.join(f"({p}, {g}, {qy}, {c}, {'NULL' if rq is None else rq})" for p, g, qy, c, rq in lines))
    r['pc_90'] = S('GET', '/suppliers/price-creep?days=90')
    r['pc_default_days'] = (lambda y: (y[0], y[1]['days']))(C('GET', '/suppliers/price-creep'))
    r['pc_days'] = [(lambda y: (y[0], y[1].get('days')))(C('GET', f'/suppliers/price-creep?days={d}')) for d in ('abc', '3', '1000', '30.7', '0', '-5')]
    r['pc_180'] = S('GET', '/suppliers/price-creep?days=180')
    r['pc_mgr'] = call(base, 'GET', '/api/staff/suppliers/price-creep', jar=pj)[0]
    r['pc_anon'] = call(base, 'GET', '/api/staff/suppliers/price-creep')[0]
    r['pc_set4'] = S('PUT', '/settings', {'price_creep_pct': '4'})[0]
    r['pc_4'] = (lambda y: (y[1]['thresholdPct'], y[1]['flagged'], [(s['name'], s['flagged']) for s in y[1]['suppliers']]))(S('GET', '/suppliers/price-creep'))
    r['pc_set0'] = S('PUT', '/settings', {'price_creep_pct': '0'})[0]
    r['pc_0'] = (lambda y: (y[1]['thresholdPct'], y[1]['flagged'], [s['flagged'] for s in y[1]['suppliers']]))(S('GET', '/suppliers/price-creep'))
    C('PUT', '/settings', {'price_creep_pct': '5'})

srv.shutdown()
keys = list(res['node'])
for k in keys:
    check(f'{k}: same answer', res['node'][k] == res['go'].get(k), (res['node'][k], res['go'].get(k)))
check('same steps', set(res['node']) == set(res['go']))
e = res['node']

# 1
check('fake providers are switched on for this run (see the top of this file)', e['providers'] == {'stripe': True, 'square': True, 'squareEnv': 'sandbox', 'paypal': True, 'paypalEnv': 'sandbox'}, e['providers'])
calls = lambda k: [(c['method'], c['path']) for c in e[k]]
sp = e['stripe_pay']
check('stripe: pay link -> checkout at the fake -> paid deposit', sp[0] == 302 and sp[1].startswith('BASE/pay/TOKEN') and sp[2] == (200, {'url': 'https://checkout.example/cs_test_fakeN'})
      and sp[3][0] == 200 and sp[3][1]['paid'] is True and sp[4][1] == [(20000, True, 'card')], sp)
sc = e['stripe_pay_calls']
check('stripe: checkout session created with the amount and our payment id', calls('stripe_pay_calls') == [('POST', '/v1/checkout/sessions'), ('GET', '/v1/checkout/sessions/cs_test_fakeN')]
      and sc[0]['auth'] == 'Bearer sk_test_fake' and sc[0]['body']['line_items[0][price_data][unit_amount]'] == '20000' and sc[0]['body']['line_items[0][price_data][currency]'] == 'usd'
      and sc[0]['body']['customer_email'] == 'ann@example.com' and sc[0]['body']['metadata[loc]'] == 'main' and sc[0]['body']['mode'] == 'payment', sc)
check('stripe: part refund at /v1/refunds with the amount', e['stripe_part'][0] == 200 and e['stripe_part'][1]['refund'] == {'amountCents': 5000, 'how': 'card', 'message': "$50.00 is on its way back to the client's card. It can take 5 to 10 days to show up."}
      and calls('stripe_part_calls') == [('POST', '/v1/refunds')] and e['stripe_part_calls'][0]['body'] == {'payment_intent': 'pi_fakeN', 'amount': '5000'}, (e['stripe_part'][1].get('refund'), e['stripe_part_calls']))
check('stripe: an error says why and records nothing', e['stripe_fail'] == (502, {'error': 'This charge has already been refunded.'}) and len(e['stripe_fail_calls']) == 1 and e['stripe_fail_rows'] == 1, (e['stripe_fail'], e['stripe_fail_rows']))
check('stripe: the rest refunded', e['stripe_rest'][1]['refund']['amountCents'] == 15000 and e['stripe_rest_calls'][0]['body'] == {'payment_intent': 'pi_fakeN', 'amount': '15000'}
      and e['stripe_again'] == (409, {'error': 'This payment was already refunded in full.'}) and e['stripe_again_calls'] == []
      and e['stripe_rows'] == '5000 card Smaller party | 15000 card Event cancelled' and e['stripe_hold'][2:4] == (0, 20000), (e['stripe_rest'], e['stripe_rows'], e['stripe_hold']))
qp = e['square_pay']; qc = e['square_pay_calls']
check('square: payment link at the fake, confirmed from the order', qp[0] == 302 and qp[2] == (200, {'url': 'https://square.example/ORDSQN'}) and qp[3][1]['paid'] is True and qp[4][1] == [(15000, True, 'card')]
      and calls('square_pay_calls') == [('POST', '/v2/online-checkout/payment-links'), ('GET', '/v2/orders/ORDSQN')] and qc[0]['auth'] == 'Bearer sq_fake'
      and qc[0]['body']['quick_pay']['price_money'] == {'amount': 15000, 'currency': 'USD'} and qc[0]['body']['quick_pay']['location_id'] == 'LFAKE'
      and qc[0]['body']['idempotency_key'] == 'UUID' and qc[0]['body']['payment_note'] == 'BuzzHub main:PID', (qp, qc))
check('square: refunds with the amount and an idempotency key per refund attempt', e['square_part'][1]['refund']['how'] == 'card' and calls('square_part_calls') == [('POST', '/v2/refunds')]
      and e['square_part_calls'][0]['body'] == {'idempotency_key': 'KEY', 'payment_id': 'PAYORDSQN', 'amount_money': {'amount': 2000, 'currency': 'USD'}}
      and e['square_rest_calls'][0]['body']['amount_money'] == {'amount': 13000, 'currency': 'USD'}, (e['square_part_calls'], e['square_rest_calls']))
check('square: an error says why and records nothing', e['square_fail'] == (502, {'error': 'The refund amount is more than what is left on the payment.'}) and e['square_fail_rows'] == 1, e['square_fail'])
check('square: rows', e['square_rows'] == '2000 card Smaller party | 13000 card Event cancelled' and e['square_again_calls'] == [], e['square_rows'])
pp = e['paypal_pay']; pc = e['paypal_pay_calls']
check('paypal: order created and captured at the fake', pp[0] == 302 and pp[2] == (200, 'PPORDERN') and pp[3] == (200, {'paid': True, 'next': pp[3][1]['next']}) and pp[4][1] == [(10000, True, 'PayPal')]
      and calls('paypal_pay_calls') == [('POST', '/v1/oauth2/token'), ('POST', '/v2/checkout/orders'), ('POST', '/v2/checkout/orders/PPORDERN/capture')]
      and pc[0]['auth'].startswith('Basic ') and pc[1]['auth'] == 'Bearer pp_token_fake' and pc[1]['body']['purchase_units'][0]['amount'] == {'currency_code': 'USD', 'value': '100.00'}, (pp, pc))
check('paypal: refund of part, then the rest', e['paypal_part'][1]['refund'] == {'amountCents': 1500, 'how': 'paypal', 'message': "$15.00 is on its way back to the client's PayPal."}
      and calls('paypal_part_calls') == [('POST', '/v2/payments/captures/PPCAPN/refund')] and e['paypal_part_calls'][0]['body'] == {'amount': {'value': '15.00', 'currency_code': 'USD'}}
      and e['paypal_rest_calls'][0]['body'] == {'amount': {'value': '85.00', 'currency_code': 'USD'}} and e['paypal_rows'] == '1500 paypal Smaller party | 8500 paypal Event cancelled', (e['paypal_part'], e['paypal_part_calls'], e['paypal_rows']))
check('paypal: an error says why and records nothing', e['paypal_fail'] == (502, {'error': 'The refund amount must be less than or equal to the amount not yet refunded.'}) and e['paypal_fail_rows'] == 1, e['paypal_fail'])
check('refunds audited', e['rf_audit'].count('given back to the card') == 4 and e['rf_audit'].count('given back through PayPal') == 2, e['rf_audit'])
check('ticket cancel refunds the card at the fake', e['tk_cancel'] == (200, {'ok': True, 'refund': 'card'}) and [(c['path'], c['body']) for c in e['tk_calls']] == [('/v1/refunds', {'payment_intent': 'pi_ticket13', 'amount': '2500'})], (e['tk_cancel'], e['tk_calls']))
check('ticket cancel: a processor error means refund by hand', e['tk_cancel_fail'] == (200, {'ok': True, 'refund': 'manual'}) and e['tk_fail_calls'][0]['path'] == '/v2/refunds'
      and e['tk_fail_calls'][0]['body']['amount_money'] == {'amount': 5000, 'currency': 'USD'}, (e['tk_cancel_fail'], e['tk_fail_calls']))

# 2
MSG = 'Hi Ann,\n\nThank you for the kind words about B13 Gala. If you have a minute, a short Google review helps other people find us, and it means a lot to our team.'
check('review ask setting: default 2, 0-30 whole days, managers can set it', e['ra_default'] == '2' and e['ra_bad'] == 400 and e['ra_bad2'] == 400 and e['ra_mgr'] == 200, (e['ra_default'], e['ra_bad'], e['ra_bad2']))
b = e['ra_before']
check('before the check: good recent ratings with an email are coming', b['B13 Gala'] == ('soon', None) and b['B13 Lunch'] == ('soon', None) and b['B13 So-so'] == (None, None)
      and b['B13 No email'] == (None, None) and b['B13 Long ago'] == (None, None) and b['B13 Asked'] == ('asked', None) and b['B13 No answer'] == (None, None), b)
check('check: one ask due, waiting for email', e['ra_check'] == (200, 0, 0, 1, 0) and e['ra_after']['B13 Gala'] == ('waiting', MSG) and e['ra_after']['B13 Lunch'] == ('soon', None), (e['ra_check'], e['ra_after']))
check('once', e['ra_check2'] == (200, 0, 0), e['ra_check2'])
check('stored', e['ra_rows'] == '989711 1 0 | 989712 0 0 | 989713 0 0 | 989714 0 0 | 989715 0 0 | 989716 1 1 | 989717 0 0', e['ra_rows'])
check('list item', e['ra_item']['reviewAsk'] == 'waiting' and e['ra_item']['reviewAskMessage'] == MSG and e['ra_item']['status'] == 'rated', e['ra_item'])
check('rated on the page: the ask is coming', e['ra_rate'] == (200, {'ok': True, 'review': 'https://g.page/r/sample-bistro/review'}) and e['ra_rate_ask'] == ('soon', None), (e['ra_rate'], e['ra_rate_ask']))
check('no review link: nothing asked', e['ra_nolink'] == (200, 0) and e['ra_nolink_ask'] == (None, None), (e['ra_nolink'], e['ra_nolink_ask']))
check('off: nothing asked', e['ra_off'] == 200 and e['ra_off_check'] == (200, 0) and e['ra_off_ask'] == (None, None), (e['ra_off_check'], e['ra_off_ask']))
check('days: only ratings that many days old', e['ra_4_check'] == (200, 0) and e['ra_2_check'] == (200, 1) and e['ra_final']['B13 No link'][0] == 'waiting' and e['ra_final']['B13 Fresh'] == ('soon', None), (e['ra_4_check'], e['ra_2_check'], e['ra_final']))
check('review asks audited', e['ra_audit'] == f'B13 Gala ({D(-5)}): asking the client for a review, waiting for email to be set up | B13 No link ({D(-6)}): asking the client for a review, waiting for email to be set up', e['ra_audit'])

# 3
check('price creep setting: default 5, 0-100', e['pc_default'] == '5' and e['pc_bad'] == 400 and e['pc_bad2'] == 400, (e['pc_default'], e['pc_bad'], e['pc_bad2']))
check('price creep: empty', e['pc_empty'] == (200, {'days': 90, 'thresholdPct': 5, 'flagged': [], 'suppliers': [], 'menuHit': []}), e['pc_empty'])
p90 = e['pc_90'][1]
FF, DC, BB = p90['suppliers']
check('price creep: order, counts', e['pc_90'][0] == 200 and [s['name'] for s in p90['suppliers']] == ['B13 Fresh Farms', 'B13 Dairy Co', 'B13 Bread Bros']
      and (FF['items'], FF['compared'], FF['upCount']) == (4, 3, 1) and (DC['items'], DC['compared'], DC['upCount']) == (1, 1, 1) and (BB['items'], BB['compared'], BB['avgPct'], BB['text']) == (1, 0, None, None), p90)
check('price creep: weighted average and a month at what you buy', FF['avgPct'] == 5 and FF['extraCentsPerMonth'] == 567 and DC['avgPct'] == 3.3 and DC['extraCentsPerMonth'] == 67 and not FF['flagged'] and p90['flagged'] == [], (FF, DC))
check('price creep: plain text', FF['text'] == 'B13 Fresh Farms: 1 of 3 items cost more than 90 days ago, about 5% on average, about $6 more a month.'
      and DC['text'] == 'B13 Dairy Co: 1 of 1 item cost more than 90 days ago, about 3% on average, about $1 more a month.', (FF['text'], DC['text']))
L = {l['name']: l for l in FF['lines']}
check('price creep: per item first vs last and rises', [l['name'] for l in FF['lines']] == ['B13 Tomatoes', 'B13 Lettuce', 'B13 Onions', 'B13 Basil']
      and (L['B13 Tomatoes']['firstCents'], L['B13 Tomatoes']['lastCents'], L['B13 Tomatoes']['deliveries'], L['B13 Tomatoes']['rises'], L['B13 Tomatoes']['pct'], L['B13 Tomatoes']['up'], L['B13 Tomatoes']['monthlyQty'], L['B13 Tomatoes']['extraCentsPerMonth']) == (200, 230, 3, 2, 15, True, 30, 900)
      and (L['B13 Onions']['pct'], L['B13 Onions']['rises'], L['B13 Onions']['extraCentsPerMonth']) == (-10, 0, -333) and (L['B13 Lettuce']['pct'], L['B13 Lettuce']['up']) == (0, False)
      and (L['B13 Basil']['pct'], L['B13 Basil']['deliveries'], L['B13 Basil']['extraCentsPerMonth']) == (None, 1, 0), FF['lines'])
check('price creep: days', e['pc_default_days'] == (200, 90) and e['pc_days'] == [(200, 90), (200, 7), (200, 365), (200, 30), (200, 90), (200, 90)], e['pc_days'])
f180 = e['pc_180'][1]['suppliers'][0]
check('price creep: a longer period reaches older deliveries', f180['name'] == 'B13 Fresh Farms' and f180['flagged'] and next(l for l in f180['lines'] if l['name'] == 'B13 Tomatoes')['firstCents'] == 50
      and e['pc_180'][1]['flagged'] == [f180['text']] and f180['text'].startswith('B13 Fresh Farms: 1 of 3 items cost more than 180 days ago, about '), f180)
check('price creep: managers only', e['pc_mgr'] == 200 and e['pc_anon'] == 401, (e['pc_mgr'], e['pc_anon']))
check('price creep: flag above the setting', e['pc_set4'] == 200 and e['pc_4'] == (4, ['B13 Fresh Farms: 1 of 3 items cost more than 90 days ago, about 5% on average, about $6 more a month.'], [('B13 Fresh Farms', True), ('B13 Dairy Co', False), ('B13 Bread Bros', False)]), e['pc_4'])
check('price creep: 0 = off', e['pc_set0'] == 200 and e['pc_0'] == (0, [], [False, False, False]), e['pc_0'])
done()
