"""Round 45, lane B: refunds that can't go out twice, the supplier price creep alert, and clients accepting a catering
quote online (payments.js / caterhold.js / pricecreep.js / autopilot.js vs their Go ports).

1. Refunds against a fake Stripe / Square / PayPal (this file starts it on 127.0.0.1:$FAKE_PAY_PORT, default 18142). Both
   servers must be started with the TEST-ONLY provider override, like lane_b13 (tests/run_all.sh does this):
     BUZZHUB_TEST_PROVIDERS=1 STRIPE_SECRET_KEY=sk_test_fake SQUARE_ACCESS_TOKEN=sq_fake SQUARE_LOCATION_ID=LFAKE \
     SQUARE_ENVIRONMENT=sandbox PAYPAL_CLIENT_ID=pp_fake PAYPAL_CLIENT_SECRET=pp_fake PAYPAL_ENVIRONMENT=sandbox \
     STRIPE_API_BASE=http://127.0.0.1:18142 SQUARE_API_BASE=http://127.0.0.1:18142 PAYPAL_API_BASE=http://127.0.0.1:18142
   The fake keeps every idempotency key it saw (Stripe's Idempotency-Key header, Square's idempotency_key, PayPal's
   PayPal-Request-Id header) and answers a repeated key with the first result, like the real processors. Per provider:
   two refunds of the same payment at once (the fake waits before answering) -> one 200, one 409 "A refund for this
   payment is already in progress.", exactly one refund at the fake and one recorded; the key is bh-rf-<attempt id>-<hash
   of the payment reference>; a clear "no" from the processor -> the retry works with a NEW key; no clear answer (the
   connection drops after the fake made the refund, or a 500) -> a retry of another amount is turned away, the retry of
   the same amount sends the SAME key, the fake makes no second refund, and it is recorded once. Also: a refund already
   pending (fresh) -> 409; a pending one left over 2 minutes -> its key is reused; cancelling a paid ticket twice ->
   refunded once, the second gets 409.
2. Price creep alert: POST /suppliers/price-creep/check, alertedAt on the report, once per supplier per 30 days, Needs you,
   the "price creep" job in the job list.
3. Accepting a catering quote: the quote link on the invoice, the public quote page and accept (typed name + tick), once,
   "changed since accepted" and accepting again, history, audit, catering_require_accept on the pay link."""
import datetime, hashlib, json, os, re, socket, subprocess, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qsl
from contractlib import *
from tablekit import *

# ---------------- the fake payment providers ----------------
PORT = int(os.environ.get('FAKE_PAY_PORT', '18142'))
LOG = []; MODE = {'stripe': None, 'square': None, 'paypal': None}; DELAY = {'s': 0}
STATE = {'n': 0, 'sessions': {}, 'sq': {}, 'pp': {}, 'keys': {}, 'made': []}
LOCK = threading.Lock()

class Fake(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def reply(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)
    def refund(self, prov, key, amount, ok):
        """A refund call: replay the first answer for a key seen before; otherwise follow MODE. Returns (code, body) or None to drop."""
        mode = MODE[prov]
        if DELAY['s']: time.sleep(DELAY['s'])
        with LOCK:
            if key and key in STATE['keys']:
                code, body = STATE['keys'][key]
                return None if mode == 'drop' else (code, body)
            if mode == 'fail':
                ans = {'stripe': (400, {'error': {'message': 'This charge has already been refunded.'}}),
                       'square': (400, {'errors': [{'code': 'REFUND_AMOUNT_INVALID', 'detail': 'The refund amount is more than what is left on the payment.'}]}),
                       'paypal': (422, {'name': 'UNPROCESSABLE_ENTITY', 'details': [{'description': 'The refund amount must be less than or equal to the amount not yet refunded.'}]})}[prov]
                if key: STATE['keys'][key] = ans
                return ans
            if mode == '500':
                ans = (500, {'error': {'message': 'Something went wrong on our end.'}, 'errors': [{'detail': 'Something went wrong on our end.'}], 'message': 'Something went wrong on our end.'})
                return ans  # not stored: the processor didn't finish
            STATE['n'] += 1
            ans = ok(STATE['n'])
            STATE['made'].append((prov, amount, key))
            if key: STATE['keys'][key] = ans
            return None if mode == 'drop' else ans
    def handle_one(self, method):
        n = int(self.headers.get('Content-Length') or 0)
        raw = self.rfile.read(n).decode() if n else ''
        ctype = self.headers.get('Content-Type', '')
        body = dict(parse_qsl(raw, keep_blank_values=True)) if 'urlencoded' in ctype else (json.loads(raw) if raw.strip() else None)
        p = self.path
        with LOCK:
            STATE['n'] += 1; k = STATE['n']
            LOG.append({'method': method, 'path': p, 'body': body, 'idem': self.headers.get('Idempotency-Key'), 'ppid': self.headers.get('PayPal-Request-Id')})
        out = None
        if method == 'POST' and p == '/v1/checkout/sessions':
            sid = f'cs_test_fake{k}'
            STATE['sessions'][sid] = {'id': sid, 'payment_status': 'paid', 'payment_intent': f'pi_fake{k}', 'metadata': {'payment_id': body.get('metadata[payment_id]'), 'loc': body.get('metadata[loc]')}}
            return self.reply(200, {'id': sid, 'url': f'https://checkout.example/{sid}'})
        if method == 'GET' and p.startswith('/v1/checkout/sessions/'):
            s = STATE['sessions'].get(p.rsplit('/', 1)[1])
            return self.reply(200, s) if s else self.reply(404, {'error': {'message': 'No such checkout session'}})
        if method == 'POST' and p == '/v1/refunds':
            out = self.refund('stripe', self.headers.get('Idempotency-Key'), int(body.get('amount') or 0), lambda i: (200, {'id': f're_fake{i}', 'status': 'succeeded', 'amount': int(body.get('amount') or 0)}))
        elif method == 'POST' and p == '/v2/online-checkout/payment-links':
            oid = f'ORDSQ{k}'; STATE['sq'][oid] = body['quick_pay']['price_money']['amount']
            return self.reply(200, {'payment_link': {'id': f'PL{k}', 'url': f'https://square.example/{oid}', 'order_id': oid}})
        elif method == 'GET' and p.startswith('/v2/orders/'):
            oid = p.rsplit('/', 1)[1]
            if oid not in STATE['sq']: return self.reply(404, {'errors': [{'detail': 'Order not found'}]})
            return self.reply(200, {'order': {'id': oid, 'state': 'OPEN', 'tenders': [{'payment_id': f'PAY{oid}', 'amount_money': {'amount': STATE['sq'][oid], 'currency': 'USD'}}]}})
        elif method == 'POST' and p == '/v2/refunds':
            out = self.refund('square', body.get('idempotency_key'), body['amount_money']['amount'], lambda i: (200, {'refund': {'id': f'RF{i}', 'status': 'PENDING'}}))
        elif method == 'POST' and p == '/v1/oauth2/token':
            return self.reply(200, {'access_token': 'pp_token_fake', 'expires_in': 32400})
        elif method == 'POST' and p == '/v2/checkout/orders':
            oid = f'PPORDER{k:05d}'; STATE['pp'][oid] = body['purchase_units'][0]['amount']
            return self.reply(201, {'id': oid, 'status': 'CREATED'})
        elif method == 'POST' and re.fullmatch(r'/v2/checkout/orders/([A-Z0-9]+)/capture', p):
            oid = p.split('/')[4]; amt = STATE['pp'].get(oid)
            if not amt: return self.reply(404, {'message': 'Order not found'})
            return self.reply(201, {'id': oid, 'status': 'COMPLETED', 'payment_source': {'paypal': {}}, 'purchase_units': [{'payments': {'captures': [{'id': f'PPCAP{k}', 'amount': amt}]}}]})
        elif method == 'POST' and re.fullmatch(r'/v2/payments/captures/[A-Za-z0-9]+/refund', p):
            cents = round(float(((body or {}).get('amount') or {}).get('value') or 0) * 100)
            out = self.refund('paypal', self.headers.get('PayPal-Request-Id'), cents, lambda i: (201, {'id': f'PPRF{i}', 'status': 'COMPLETED'}))
        else:
            return self.reply(404, {'error': {'message': f'fake: no route {method} {p}'}})
        if out is None:  # the processor did the work but the answer never arrives
            self.close_connection = True
            try: self.connection.shutdown(socket.SHUT_RDWR)
            except OSError: pass
            return
        self.reply(*out)
    def do_GET(self): self.handle_one('GET')
    def do_POST(self): self.handle_one('POST')

srv = ThreadingHTTPServer(('127.0.0.1', PORT), Fake)
threading.Thread(target=srv.serve_forever, daemon=True).start()

# ---------------- helpers ----------------
JN, JG = '/tmp/jb14l2_n', '/tmp/jb14l2_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '6982'}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro', 'pay_handles_enabled': '0', 'tax_rate': '0'}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    JAR[lab] = f'/tmp/jb14l2_{lab}_pat'; login(base, '6982', JAR[lab])

# one fixed "now" (UTC) and "today" for both servers
NOW = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0)
AGO = lambda days, hours=0, minutes=0: (NOW - datetime.timedelta(days=days, hours=hours, minutes=minutes)).strftime('%Y-%m-%d %H:%M:%S')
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

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
UUID = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
IDS = ('id', 'holdId', 'createdAt', 'userId', 'paymentId', 'supplierId', 'ingredientId', 'doneAt', 'by')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    if isinstance(v, str) and UUID.match(v): return 'UUID'
    if isinstance(v, str):
        v = re.sub(r'https?://(localhost|127\.0\.0\.1):\d+', 'BASE', v)
        v = re.sub(r'/(cpay|pay|quote)/[A-Za-z0-9_-]{16,}', r'/\1/TOKEN', v)
        v = re.sub(r'bh-rf-\d+-[0-9a-f]{20}', 'KEY', v)
        v = re.sub(r'(cs_test_fake|pi_fake|ORDSQ|PAYORDSQ|PPORDER|PPCAP|re_fake|RF|PPRF)\d+', r'\1N', v)
        v = re.sub(r'BuzzHub main:\d+', 'BuzzHub main:PID', v)
        v = re.sub(r'main:price-creep-\d+', 'main:price-creep-SID', v)
        return v
    return v

def fake_log():
    with LOCK:
        out = [dict(x) for x in LOG]; LOG.clear()
    return out
def refund_calls():
    return [x for x in fake_log() if 'refund' in x['path']]
def keyof(x):
    return x['idem'] or x['ppid'] or (x['body'] or {}).get('idempotency_key')
def made():
    with LOCK:
        out = list(STATE['made']); STATE['made'].clear()
    return out
KEYRE = re.compile(r'^bh-rf-(\d+)-([0-9a-f]{20})$')
def key_ok(lab, key):
    """bh-rf-<attempt id>-<first 20 hex of sha256(ref)> for that attempt's payment reference."""
    m = KEYRE.match(key or '')
    if not m: return False
    ref = q(lab, f'SELECT ref FROM refund_attempts WHERE id = {m.group(1)}')
    return bool(ref) and hashlib.sha256(ref.encode()).hexdigest()[:20] == m.group(2) and len(key) <= 45

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    pj = JAR[lab]
    hold = lambda i: next(x for x in (lambda d: d['holds'] + d['done'])(C('GET', '/catering-holds')[1]) if x['id'] == i)
    nref = lambda i: q(lab, f'SELECT COUNT(*) FROM catering_hold_refunds WHERE hold_id = {i}')
    attempts = lambda: q(lab, "SELECT group_concat(amount_cents || ' ' || status || ' ' || unsure, ' | ') FROM (SELECT * FROM refund_attempts ORDER BY id) x")
    fake_log(); made()
    with LOCK: STATE['keys'].clear()  # each server is its own processor account: keys are per account
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents, stock, low, active) VALUES (989701, 'B14 Rice', 'g', 0.3, 30000, 0, 1)")
    LN = [{'ingredientId': 989701, 'qty': 100}]

    def pay_deposit(name, price, provider):
        C('PUT', '/settings', {'card_provider': 'square' if provider == 'square' else 'stripe'})
        h = C('POST', '/catering-holds', {'name': name, 'eventDate': D(12), 'lines': LN, 'clientName': 'Ann Sample', 'clientEmail': 'ann@example.com'})[1]['id']
        C('PUT', f'/catering-holds/{h}/price', {'priceCents': price})
        link = C('GET', f'/catering-holds/{h}/invoice')[1]['payLink']
        code, loc = location(base, re.sub(r'^https?://[^/]+', '', link))
        tok = re.search(r'/pay/([A-Za-z0-9_-]+)', loc).group(1)
        if provider == 'paypal':
            o = call(base, 'POST', f'/api/pay/{tok}/paypal', {})
            call(base, 'POST', f'/api/pay/{tok}/paypal/capture', {'orderId': o[1].get('id', '')})
        else:
            cd = call(base, 'POST', f'/api/pay/{tok}/card', {})
            ref = cd[1].get('url', '').rsplit('/', 1)[-1] if provider == 'stripe' else ''
            call(base, 'POST', f'/api/pay/{tok}/verify', {'ref': ref})
        x = hold(h)
        fake_log()
        return h, x['payments'][0]['id']

    # ================= 1. refunds =================
    for prov, price, unsure_mode in [('stripe', 40000, 'drop'), ('square', 30000, '500'), ('paypal', 20000, 'drop')]:
        h, pid = pay_deposit(f'B14 {prov} party', price, prov)
        path = f'/catering-holds/{h}/payments/{pid}/refund'
        # two at once: the fake waits 1.5 s before answering
        DELAY['s'] = 1.5
        outs = [None, None]
        def go(i):
            time.sleep(0.4 * i)
            outs[i] = C('POST', path, {'amountCents': 1000, 'reason': 'Double click'})
        th = [threading.Thread(target=go, args=(i,)) for i in (0, 1)]
        for t_ in th: t_.start()
        for t_ in th: t_.join()
        DELAY['s'] = 0
        r[f'{prov}_twice'] = sorted([(o[0], o[1]['refund'] if o[0] == 200 else o[1]) for o in outs], key=lambda x: x[0])
        calls = refund_calls()
        r[f'{prov}_twice_calls'] = len(calls)
        r[f'{prov}_twice_made'] = [m[:2] for m in made()]
        r[f'{prov}_twice_rows'] = nref(h)
        r[f'{prov}_twice_key'] = strip(keyof(calls[0])) if calls else None
        r[f'{prov}_twice_key_ok'] = bool(calls) and key_ok(lab, keyof(calls[0]))
        k1 = keyof(calls[0]) if calls else None
        # a clear "no": nothing recorded, the retry gets a NEW key and works
        MODE[prov] = 'fail'
        r[f'{prov}_no'] = C('POST', path, {'amountCents': 500, 'reason': 'Try again'})
        MODE[prov] = None
        kno = [keyof(c) for c in refund_calls()]
        r[f'{prov}_no_rows'] = nref(h)
        r[f'{prov}_no_retry'] = (lambda x: (x[0], x[1].get('refund')))(C('POST', path, {'amountCents': 500, 'reason': 'Try again'}))
        kretry = [keyof(c) for c in refund_calls()]
        r[f'{prov}_no_keys'] = (len(kno), len(kretry), kno[0] != kretry[0] if kno and kretry else None, kretry[0] != k1 if kretry else None, key_ok(lab, kretry[0]) if kretry else None)
        r[f'{prov}_no_made'] = [m[:2] for m in made()]
        # no clear answer: the refund may have happened. Another amount waits; the same amount reuses the key.
        MODE[prov] = unsure_mode
        x = C('POST', path, {'amountCents': 700, 'reason': 'Lost answer'})
        r[f'{prov}_unsure'] = (x[0], x[1])
        MODE[prov] = None
        ku = list({keyof(c) for c in refund_calls()})
        r[f'{prov}_unsure_rows'] = nref(h)
        r[f'{prov}_unsure_other'] = C('POST', path, {'amountCents': 800, 'reason': 'Lost answer'})
        r[f'{prov}_unsure_other_calls'] = len(refund_calls())
        r[f'{prov}_unsure_retry'] = (lambda x: (x[0], x[1].get('refund')))(C('POST', path, {'amountCents': 700, 'reason': 'Lost answer'}))
        kr = [keyof(c) for c in refund_calls()]
        r[f'{prov}_unsure_keys'] = (len(ku), kr == ku)
        mm = made()
        r[f'{prov}_unsure_made'] = [m[:2] for m in mm]  # 'drop': made once (on the lost call); '500': made on the retry
        r[f'{prov}_rows'] = q(lab, f"SELECT group_concat(amount_cents || ' ' || how || ' ' || reason, ' | ') FROM (SELECT * FROM catering_hold_refunds WHERE hold_id = {h} ORDER BY id) x")
        r[f'{prov}_hold'] = (lambda y: (y['paidCents'], y['refundedCents']))(hold(h))
        r[f'{prov}_attempts'] = attempts()
        own(lab, 'DELETE FROM refund_attempts')
        # a refund already running for this payment (fresh pending row) -> 409, nothing sent
        ref = q(lab, f'SELECT p.refund_ref FROM payments p JOIN catering_hold_payments c ON c.payment_id = p.id WHERE c.id = {pid}')
        own(lab, f"INSERT INTO refund_attempts (ref, amount_cents, status, idem_key, updated_at) VALUES ('{ref}', 300, 'pending', 'bh-rf-0-busy', '{AGO(0, minutes=1)}')")
        r[f'{prov}_busy'] = C('POST', path, {'amountCents': 300, 'reason': 'Busy'})
        r[f'{prov}_busy_calls'] = len(refund_calls())
        # left pending over 2 minutes (the server stopped mid-call): counts as no clear answer, so its key is reused
        own(lab, f"UPDATE refund_attempts SET updated_at = '{AGO(0, minutes=5)}'")
        r[f'{prov}_stale_other'] = C('POST', path, {'amountCents': 400, 'reason': 'Stale'})
        r[f'{prov}_stale'] = (lambda x: (x[0], x[1].get('refund')))(C('POST', path, {'amountCents': 300, 'reason': 'Stale'}))
        r[f'{prov}_stale_keys'] = [keyof(c) for c in refund_calls()]
        r[f'{prov}_stale_attempts'] = attempts()
        made()
        own(lab, 'DELETE FROM refund_attempts')
    C('PUT', '/settings', {'card_provider': 'auto'})
    r['rf_audit'] = q(lab, "SELECT COUNT(*) FROM audit WHERE action = 'catering.refund'")

    # cancelling a paid ticket twice refunds it once
    own(lab, "INSERT INTO events (id, title, starts_local, capacity, price_cents) VALUES (989601, 'B14 Wine night', '2027-01-20 19:00', 20, 2500)")
    own(lab, "INSERT INTO payments (id, kind, amount_cents, method, status, label, meta, provider, refund_ref) VALUES (989611, 'ticket', 2500, 'card', 'paid', 'B14', '{}', 'stripe', 'stripe:pi_ticket14')")
    own(lab, "INSERT INTO tickets (id, event_id, code, name, qty, status, payment_id) VALUES (989621, 989601, 'B14TKA', 'Ann Sample', 1, 'paid', 989611)")
    fake_log(); made()
    r['tk_cancel'] = C('POST', '/tickets/989621/cancel', {})
    r['tk_again'] = C('POST', '/tickets/989621/cancel', {})
    tk = refund_calls()
    r['tk_calls'] = [(c['path'], c['body'], strip(c['idem'])) for c in tk]
    r['tk_key_ok'] = bool(tk) and key_ok(lab, tk[0]['idem'])
    r['tk_made'] = [m[:2] for m in made()]
    r['tk_audit'] = q(lab, "SELECT group_concat(detail, ' | ') FROM (SELECT detail FROM audit WHERE action = 'ticket.cancel' AND detail LIKE '%Ann Sample%' ORDER BY id) x")

    # ================= 2. price creep alert =================
    own(lab, "INSERT INTO suppliers (id, name, active) VALUES (989801, 'B14 Fresh Farms', 1), (989802, 'B14 Dairy Co', 1)")
    own(lab, """INSERT INTO ingredients (id, name, unit, cost_cents, stock, low, active, supplier_id) VALUES (989811, 'B14 Tomatoes', 'lb', 230, 0, 0, 1, 989801),
      (989812, 'B14 Milk', 'gal', 303, 0, 0, 1, 989802)""")
    pos = [(989901, 989801, 60), (989902, 989801, 10), (989903, 989802, 50), (989904, 989802, 5)]
    own(lab, 'INSERT INTO purchase_orders (id, supplier_id, status, created_at, received_at) VALUES '
        + ', '.join(f"({i}, {s}, 'received', '{AGO(d + 1)}', '{AGO(d)}')" for i, s, d in pos))
    own(lab, 'INSERT INTO po_lines (po_id, ingredient_id, qty, cost_cents, received_qty) VALUES '
        + ', '.join(f'({p}, {g}, {qy}, {c}, {qy})' for p, g, qy, c in [(989901, 989811, 30, 200), (989902, 989811, 30, 230), (989903, 989812, 10, 300), (989904, 989812, 10, 303)]))
    rep = lambda: (lambda y: [(s['name'], s['flagged'], s['alertedAt'] is not None) for s in y[1]['suppliers']])(C('GET', '/suppliers/price-creep'))
    r['pc_before'] = rep()
    r['pc_check'] = S('POST', '/suppliers/price-creep/check', {})
    r['pc_after'] = rep()
    r['pc_check2'] = S('POST', '/suppliers/price-creep/check', {})
    r['pc_rows'] = q(lab, "SELECT group_concat(supplier_id || ' ' || CAST(ROUND(pct * 10) AS INTEGER) || ' ' || extra_cents || ' ' || text, ' | ') FROM price_creep_alerts")
    r['pc_audit'] = q(lab, "SELECT group_concat(detail, ' | ') FROM (SELECT detail FROM audit WHERE action = 'supplier.price_creep' ORDER BY id) x")
    ap = C('GET', '/command/autopilot')[1]
    r['pc_needs'] = [strip({k: n[k] for k in ('id', 'severity', 'title', 'detail', 'path')}) for n in ap.get('needs', []) if 'price-creep' in n['id']]
    r['pc_needs_id'] = [strip(n['id']) for n in ap.get('needs', []) if 'price-creep' in n['id']]
    r['pc_job'] = [(j['key'], j['name'], j['every'], j['group'], j['scope']) for j in ap.get('jobs', []) if j['key'] == 'price-creep']
    own(lab, f"UPDATE price_creep_alerts SET alerted_at = '{AGO(29)}'")
    r['pc_29'] = (lambda y: (y[0], y[1]['sent']))(C('POST', '/suppliers/price-creep/check', {}))
    own(lab, f"UPDATE price_creep_alerts SET alerted_at = '{AGO(31)}'")
    r['pc_31'] = (lambda y: (y[0], y[1]['sent']))(C('POST', '/suppliers/price-creep/check', {}))
    r['pc_mgr'] = call(base, 'POST', '/api/staff/suppliers/price-creep/check', {}, jar=pj)[0]
    r['pc_anon'] = call(base, 'POST', '/api/staff/suppliers/price-creep/check', {})[0]
    C('PUT', '/settings', {'price_creep_pct': '0'})
    own(lab, 'DELETE FROM price_creep_alerts')
    r['pc_off'] = S('POST', '/suppliers/price-creep/check', {})
    r['pc_off_needs'] = [n['id'] for n in C('GET', '/command/autopilot')[1].get('needs', []) if 'price-creep' in n['id']]
    C('PUT', '/settings', {'price_creep_pct': '5'})

    # ================= 3. accepting a catering quote =================
    r['qa_default'] = C('GET', '/settings')[1].get('catering_require_accept')
    r['qa_bad'] = C('PUT', '/settings', {'catering_require_accept': '2'})[0]
    h = C('POST', '/catering-holds', {'name': 'B14 Smith wedding', 'eventDate': D(20), 'lines': LN, 'clientName': 'Ann Sample', 'clientEmail': 'ann@example.com', 'clientNote': 'Buffet for 60'})[1]['id']
    r['qa_noprice'] = (lambda v: (v['quoteLink'], v['accepted'], v['requireAccept']))(C('GET', f'/catering-holds/{h}/invoice')[1])
    C('PUT', f'/catering-holds/{h}/price', {'priceCents': 118000})
    inv = C('GET', f'/catering-holds/{h}/invoice')[1]
    r['qa_link'] = strip(inv['quoteLink'])
    tok = re.search(r'/quote/([A-Za-z0-9_-]+)', inv['quoteLink']).group(1)
    r['qa_same_link'] = C('GET', f'/catering-holds/{h}/invoice')[1]['quoteLink'] == inv['quoteLink']
    P = lambda m, b=None, t=tok: (lambda x: (x[0], strip(x[1])))(call(base, m, f'/api/catering-quote/{t}' + ('/accept' if m == 'POST' else ''), b))
    r['qa_bad_tok'] = P('GET', None, 'not-a-real-token-aaaaaaaaaaaaaa')
    r['qa_bad_tok2'] = P('GET', None, 'x')
    r['qa_page'] = P('GET')
    r['qa_empty'] = P('POST', {})
    r['qa_short'] = P('POST', {'name': ' A ', 'agree': True})
    r['qa_long'] = P('POST', {'name': 'Ann ' + 'x' * 80, 'agree': True})
    r['qa_noagree'] = P('POST', {'name': 'Ann Sample'})
    r['qa_badtype'] = P('POST', {'name': 'Ann Sample', 'agree': 'yes'})[0]
    r['qa_ok'] = P('POST', {'name': '  Ann   Sample ', 'agree': True})
    r['qa_twice'] = P('POST', {'name': 'Ann Sample', 'agree': True})
    x = hold(h)
    r['qa_hold'] = strip(x['accepted'])
    r['qa_invoice'] = strip(C('GET', f'/catering-holds/{h}/invoice')[1]['accepted'])
    r['qa_db'] = q(lab, f"SELECT accepted_name || ' ' || accepted_total_cents || ' ' || (CASE WHEN accepted_ip IS NULL OR accepted_ip = '' THEN 'noip' ELSE 'ip' END) FROM catering_holds WHERE id = {h}")
    r['qa_hist'] = q(lab, f"SELECT group_concat(name || ' ' || total_cents || ' ' || (CASE WHEN ip IS NULL THEN 'noip' ELSE 'ip' END), ' | ') FROM (SELECT * FROM catering_quote_accepts WHERE hold_id = {h} ORDER BY id) x")
    # the total changes: shown on the event, and the client can accept the new total
    C('PUT', f'/catering-holds/{h}/price', {'priceCents': 125000})
    r['qa_changed'] = strip(hold(h)['accepted'])
    r['qa_changed_page'] = (lambda y: (y[0], y[1]['canAccept'], y[1]['accepted'], y[1]['totalCents']))(P('GET'))
    r['qa_again'] = P('POST', {'name': 'Ann Sample', 'agree': True})
    r['qa_again_hold'] = strip(hold(h)['accepted'])
    r['qa_hist2'] = q(lab, f"SELECT group_concat(name || ' ' || total_cents, ' | ') FROM (SELECT * FROM catering_quote_accepts WHERE hold_id = {h} ORDER BY id) x")
    r['qa_audit'] = q(lab, "SELECT group_concat(detail, ' | ') FROM (SELECT detail FROM audit WHERE action = 'catering.accept' ORDER BY id) x")
    # pay link: with catering_require_accept on, it asks to accept first (online pay is on: the fake card processor)
    C('PUT', '/settings', {'card_provider': 'stripe'})
    h2 = C('POST', '/catering-holds', {'name': 'B14 Office lunch', 'eventDate': D(25), 'lines': LN, 'clientName': 'Pat Example'})[1]['id']
    C('PUT', f'/catering-holds/{h2}/price', {'priceCents': 50000})
    inv2 = C('GET', f'/catering-holds/{h2}/invoice')[1]
    pay2 = re.sub(r'^https?://[^/]+', '', inv2['payLink']); tok2 = re.search(r'/quote/([A-Za-z0-9_-]+)', inv2['quoteLink']).group(1)
    r['qa_req_set'] = C('PUT', '/settings', {'catering_require_accept': '1'})[0]
    r['qa_req_invoice'] = C('GET', f'/catering-holds/{h2}/invoice')[1]['requireAccept']
    code, loc = location(base, pay2)
    r['qa_req_pay'] = (code, strip(loc), loc.split('/quote/')[-1].split('?')[0] == tok2 if '/quote/' in loc else None)
    r['qa_req_page'] = (lambda y: (y[1]['requireAccept'], y[1]['canAccept'], strip(y[1]['payLink'])))(P('GET', None, tok2))
    r['qa_req_accept'] = P('POST', {'name': 'Pat Example', 'agree': True}, tok2)[0]
    code, loc = location(base, pay2)
    r['qa_req_pay2'] = (code, strip(loc))
    C('PUT', f'/catering-holds/{h2}/price', {'priceCents': 52000})
    code, loc = location(base, pay2)
    r['qa_req_pay3'] = (code, strip(loc))
    C('PUT', '/settings', {'catering_require_accept': '0'})
    code, loc = location(base, pay2)
    r['qa_req_off'] = (code, strip(loc))
    r['qa_req_mgr'] = call(base, 'PUT', '/api/staff/settings', {'catering_require_accept': '0'}, jar=pj)[0]
    # an event that is no longer booked can't be accepted
    C('POST', f'/catering-holds/{h2}/release', {})
    r['qa_released_page'] = (lambda y: (y[0], y[1]['canAccept'], y[1]['event']['booked']))(P('GET', None, tok2))
    r['qa_released'] = P('POST', {'name': 'Pat Example', 'agree': True}, tok2)
    C('PUT', '/settings', {'card_provider': 'auto'})

srv.shutdown()
keys = list(res['node'])
for k in keys:
    check(f'{k}: same answer', res['node'][k] == res['go'].get(k), (res['node'][k], res['go'].get(k)))
check('same steps', set(res['node']) == set(res['go']))

for lab in ('node', 'go'):
    e = res[lab]
    BUSY = (409, {'error': 'A refund for this payment is already in progress.'})
    for prov, how in [('stripe', 'card'), ('square', 'card'), ('paypal', 'paypal')]:
        tw = e[f'{prov}_twice']
        check(f'{lab} {prov}: two refunds at once -> one goes through, one 409', len(tw) == 2 and tw[0][0] == 200 and tw[0][1]['amountCents'] == 1000 and tw[0][1]['how'] == how and tw[1] == BUSY, tw)
        check(f'{lab} {prov}: exactly one refund at the processor and one recorded', e[f'{prov}_twice_calls'] == 1 and e[f'{prov}_twice_made'] == [(prov, 1000)] and e[f'{prov}_twice_rows'] == 1,
              (e[f'{prov}_twice_calls'], e[f'{prov}_twice_made'], e[f'{prov}_twice_rows']))
        check(f'{lab} {prov}: the key is bh-rf-<attempt>-<hash of the payment>', e[f'{prov}_twice_key'] == 'KEY' and e[f'{prov}_twice_key_ok'], e[f'{prov}_twice_key'])
        check(f'{lab} {prov}: a clear no records nothing; the retry works with a new key', e[f'{prov}_no'][0] == 502 and e[f'{prov}_no_rows'] == 1 and e[f'{prov}_no_retry'][0] == 200
              and e[f'{prov}_no_retry'][1]['amountCents'] == 500 and e[f'{prov}_no_keys'] == (1, 1, True, True, True) and e[f'{prov}_no_made'] == [(prov, 500)], (e[f'{prov}_no'], e[f'{prov}_no_keys'], e[f'{prov}_no_made']))
        u = e[f'{prov}_unsure']
        check(f'{lab} {prov}: no clear answer -> error, nothing recorded', u[0] == 502 and e[f'{prov}_unsure_rows'] == 2, u)
        check(f'{lab} {prov}: another amount waits until that one is settled', e[f'{prov}_unsure_other'] == (409, {'error': "The last refund of $7.00 for this payment got no clear answer from the card processor. Try that same $7.00 again first, so the client isn't paid back twice."})
              and e[f'{prov}_unsure_other_calls'] == 0, e[f'{prov}_unsure_other'])
        check(f'{lab} {prov}: the retry sends the same key and the processor refunds once', e[f'{prov}_unsure_retry'][0] == 200 and e[f'{prov}_unsure_retry'][1]['amountCents'] == 700
              and e[f'{prov}_unsure_keys'] == (1, True) and e[f'{prov}_unsure_made'] == [(prov, 700)], (e[f'{prov}_unsure_retry'], e[f'{prov}_unsure_keys'], e[f'{prov}_unsure_made']))
        check(f'{lab} {prov}: recorded once each', e[f'{prov}_rows'] == f'1000 {how} Double click | 500 {how} Try again | 700 {how} Lost answer' and e[f'{prov}_hold'][1] == 2200, (e[f'{prov}_rows'], e[f'{prov}_hold']))
        check(f'{lab} {prov}: attempts kept', e[f'{prov}_attempts'] == '1000 done 0 | 500 failed 0 | 500 done 0 | 700 done 1', e[f'{prov}_attempts'])
        check(f'{lab} {prov}: a refund already running -> 409, nothing sent', e[f'{prov}_busy'] == BUSY and e[f'{prov}_busy_calls'] == 0, e[f'{prov}_busy'])
        check(f'{lab} {prov}: left pending too long -> its key is reused', e[f'{prov}_stale_other'][0] == 409 and '$3.00' in e[f'{prov}_stale_other'][1]['error'] and e[f'{prov}_stale'][0] == 200
              and e[f'{prov}_stale_keys'] == ['bh-rf-0-busy'] and e[f'{prov}_stale_attempts'] == '300 done 1', (e[f'{prov}_stale_other'], e[f'{prov}_stale'], e[f'{prov}_stale_keys'], e[f'{prov}_stale_attempts']))
    check(f'{lab}: ticket cancelled twice is refunded once', e['tk_cancel'] == (200, {'ok': True, 'refund': 'card'}) and e['tk_again'] == (409, {'error': 'This ticket is already cancelled.'})
          and e['tk_calls'] == [('/v1/refunds', {'payment_intent': 'pi_ticket14', 'amount': '2500'}, 'KEY')] and e['tk_key_ok'] and e['tk_made'] == [('stripe', 2500)] and e['tk_audit'] == 'Ann Sample (card)', (e['tk_cancel'], e['tk_again'], e['tk_calls'], e['tk_audit']))

e = res['node']
FF = 'B14 Fresh Farms: 1 of 1 item cost more than 90 days ago, about 15% on average, about $6 more a month.'
check('price creep: flagged, not yet told', e['pc_before'] == [('B14 Fresh Farms', True, False), ('B14 Dairy Co', False, False)], e['pc_before'])
check('price creep: check sends one alert', e['pc_check'] == (200, {'sent': 1, 'alerts': [FF], 'flagged': [FF]}) and e['pc_after'] == [('B14 Fresh Farms', True, True), ('B14 Dairy Co', False, False)], (e['pc_check'], e['pc_after']))
check('price creep: once', e['pc_check2'] == (200, {'sent': 0, 'alerts': [], 'flagged': [FF]}), e['pc_check2'])
check('price creep: remembered', e['pc_rows'] == f'989801 150 600 {FF}', e['pc_rows'])
check('price creep: audit', e['pc_audit'] == FF, e['pc_audit'])
check('price creep: Needs you', e['pc_needs_id'] == ['main:price-creep-SID'] and e['pc_needs'] == [{'severity': 'info', 'title': 'B14 Fresh Farms prices are creeping up', 'detail': FF + ' See Purchasing, Price watch.', 'path': '/command/#store'}], e['pc_needs'])
check('price creep: the job is listed', e['pc_job'] == [('price-creep', 'Supplier price creep', '1h', 'Money and suppliers', 'account')], e['pc_job'])
check('price creep: once per 30 days', e['pc_29'] == (200, 0) and e['pc_31'] == (200, 1), (e['pc_29'], e['pc_31']))
check('price creep: managers', e['pc_mgr'] == 200 and e['pc_anon'] == 401, (e['pc_mgr'], e['pc_anon']))
check('price creep: off', e['pc_off'] == (200, {'sent': 0, 'alerts': [], 'flagged': []}) and e['pc_off_needs'] == [], e['pc_off'])

check('accept setting: default off, 0 or 1', e['qa_default'] == '0' and e['qa_bad'] == 400, (e['qa_default'], e['qa_bad']))
check('no price: no quote link', e['qa_noprice'] == (None, None, False), e['qa_noprice'])
check('quote link on the invoice, made once', e['qa_link'] == 'BASE/quote/TOKEN' and e['qa_same_link'], e['qa_link'])
check('bad links', e['qa_bad_tok'] == (404, {'error': 'This quote link is not valid. Ask us for a new one.'}) and e['qa_bad_tok2'][0] == 404, e['qa_bad_tok'])
pg_ = e['qa_page'][1]
check('quote page', e['qa_page'][0] == 200 and pg_['kind'] == 'quote' and pg_['totalCents'] == 118000 and pg_['canAccept'] is True and pg_['accepted'] is None and pg_['event']['name'] == 'B14 Smith wedding'
      and pg_['event']['booked'] is True and pg_['client'] == {'name': 'Ann Sample', 'note': 'Buffet for 60'} and 'email' not in pg_['client'] and pg_['business']['name'] == 'Sample Bistro' and pg_['currency'] == 'USD', pg_)
check('accept: name and tick needed', e['qa_empty'] == (400, {'error': 'Type your full name to accept the quote.'}) and e['qa_short'] == (400, {'error': 'Type your full name to accept the quote.'})
      and e['qa_long'] == (400, {'error': 'Keep your name under 80 characters'}) and e['qa_noagree'] == (400, {'error': 'Tick the box to agree to the quote and its terms.'}) and e['qa_badtype'] == 400,
      (e['qa_empty'], e['qa_short'], e['qa_long'], e['qa_noagree'], e['qa_badtype']))
ok_ = e['qa_ok'][1]
check('accepted', e['qa_ok'][0] == 200 and ok_['accepted'] == {'name': 'Ann Sample', 'at': 'TS', 'totalCents': 118000, 'changed': False} and ok_['canAccept'] is False, e['qa_ok'])
check('once', e['qa_twice'] == (409, {'error': 'This quote is already accepted. Thank you!'}), e['qa_twice'])
check('owner sees it', e['qa_hold'] == {'name': 'Ann Sample', 'at': 'TS', 'totalCents': 118000, 'changed': False, 'times': 1} and e['qa_invoice'] == e['qa_hold'], (e['qa_hold'], e['qa_invoice']))
check('stored with the IP', e['qa_db'] == 'Ann Sample 118000 ip' and e['qa_hist'] == 'Ann Sample 118000 ip', (e['qa_db'], e['qa_hist']))
check('changed since accepted', e['qa_changed'] == {'name': 'Ann Sample', 'at': 'TS', 'totalCents': 118000, 'changed': True, 'times': 1}
      and e['qa_changed_page'] == (200, True, {'name': 'Ann Sample', 'at': 'TS', 'totalCents': 118000, 'changed': True}, 125000), (e['qa_changed'], e['qa_changed_page']))
check('accepted again: latest on the event, both kept', e['qa_again'][0] == 200 and e['qa_again_hold'] == {'name': 'Ann Sample', 'at': 'TS', 'totalCents': 125000, 'changed': False, 'times': 2}
      and e['qa_hist2'] == 'Ann Sample 118000 | Ann Sample 125000', (e['qa_again_hold'], e['qa_hist2']))
check('audited', e['qa_audit'] == f"B14 Smith wedding ({D(20)}): quote accepted by Ann Sample for $1180.00 | B14 Smith wedding ({D(20)}): quote accepted again by Ann Sample for $1250.00 (it was $1180.00 when last accepted)", e['qa_audit'])
check('require accept: the pay link goes to the quote first', e['qa_req_set'] == 200 and e['qa_req_invoice'] is True and e['qa_req_pay'] == (302, 'BASE/quote/TOKEN', True)
      and e['qa_req_page'] == (True, True, 'BASE/cpay/TOKEN') and e['qa_req_accept'] == 200, (e['qa_req_pay'], e['qa_req_page']))
check('require accept: once accepted it pays; a new total asks again; off pays', e['qa_req_pay2'][0] == 302 and e['qa_req_pay2'][1].startswith('BASE/pay/TOKEN')
      and e['qa_req_pay3'] == (302, 'BASE/quote/TOKEN') and e['qa_req_off'][0] == 302 and e['qa_req_off'][1].startswith('BASE/pay/TOKEN'), (e['qa_req_pay2'], e['qa_req_pay3'], e['qa_req_off']))
check('released: can\'t accept', e['qa_released_page'] == (200, False, False) and e['qa_released'] == (409, {'error': 'This event is no longer booked. Contact us.'}), (e['qa_released_page'], e['qa_released']))
done()
