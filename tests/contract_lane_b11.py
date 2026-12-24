"""caterhold.js vs caterhold.go / caterfeed.go (and the shared pay code in payments.js / commerce.js):
- Card checkout for a catering deposit and balance, end to end without calling Stripe or Square: the payment row the
  /cpay link makes, the provider's checkout step (simulated in the database: the only step that needs the real
  provider), then the provider's signed webhook (Stripe checkout.session.completed, Square payment.updated) signed with
  test secrets given to both servers in their environment (STRIPE_WEBHOOK_SECRET, SQUARE_WEBHOOK_SIGNATURE_KEY, the
  same env vars production uses). Recorded once with method 'card', webhook replays don't record twice, the invoice
  balance follows, and a payment for a released event (or one that pays more than is owed) is still recorded and noted.
  Without those env vars the card steps are skipped (reported).
- Service charge (service_pct, default from catering_service_pct) and suggested gratuity (tip_pct) on catering events:
  totals, deposit, balance, pay link, invoice, calendar feed, payment and price checks, create / copy / PUT client."""
import re, datetime, subprocess, uuid, os, json, time, hmac, hashlib, base64
from contractlib import *
from tablekit import *

WH = os.environ.get('STRIPE_WEBHOOK_SECRET', '')
SQK = os.environ.get('SQUARE_WEBHOOK_SIGNATURE_KEY', '')
CARD = bool(WH and SQK)
NOW = int(time.time())  # one fixed "now" for both servers (webhook timestamps)

JN, JG = '/tmp/jb11l2_n', '/tmp/jb11l2_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '6982'}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro', 'pay_handles_enabled': '0', 'tax_rate': '8'}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    JAR[lab] = f'/tmp/jb11l2_{lab}_pat'; login(base, '6982', JAR[lab])

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

def head(base, path):
    """GET without following redirects: (status, content-type, location, body text)."""
    out = f'/tmp/chd-{uuid.uuid4().hex}'
    r = subprocess.run(['curl', '-s', '-o', out, '-w', '%{http_code}\\n%{content_type}\\n%{redirect_url}', base + path], capture_output=True, text=True).stdout.split('\n')
    body = open(out, 'rb').read().decode('utf-8', 'replace'); os.remove(out)
    return int(r[0]), r[1], r[2], body

def raw_post(base, path, payload, headers):
    """POST exact bytes (webhooks are signed over the raw body)."""
    inp, out = f'/tmp/cwi-{uuid.uuid4().hex}', f'/tmp/cwo-{uuid.uuid4().hex}'
    open(inp, 'w').write(payload)
    cmd = ['curl', '-s', '-o', out, '-w', '%{http_code}', '-X', 'POST', base + path, '-H', 'Content-Type: application/json', '--data-binary', f'@{inp}']
    for k, v in headers.items(): cmd += ['-H', f'{k}: {v}']
    code = int(subprocess.run(cmd, capture_output=True, text=True).stdout or 0)
    body = open(out, 'rb').read().decode('utf-8', 'replace'); os.remove(out); os.remove(inp)
    try: body = json.loads(body)
    except Exception: pass
    return code, body

def stripe_hook(base, event, t=None, secret=None):
    payload = json.dumps(event, separators=(',', ':'))
    t = NOW if t is None else t
    sig = hmac.new((secret or WH).encode(), f'{t}.{payload}'.encode(), hashlib.sha256).hexdigest()
    return raw_post(base, '/api/stripe/webhook', payload, {'Stripe-Signature': f't={t},v1={sig}'})

def square_hook(base, event, key=None):
    payload = json.dumps(event, separators=(',', ':'))
    sig = base64.b64encode(hmac.new((key or SQK).encode(), (base + '/api/square/webhook' + payload).encode(), hashlib.sha256).digest()).decode()
    return raw_post(base, '/api/square/webhook', payload, {'X-Square-HmacSha256-Signature': sig})

def session_done(pid, sid, typ='checkout.session.completed'):
    return {'id': 'evt_b11', 'type': typ, 'data': {'object': {'id': sid, 'object': 'checkout.session', 'payment_status': 'paid', 'payment_intent': 'pi_b11' + sid[-6:],
            'metadata': {'payment_id': str(pid), 'loc': 'main'}}}}

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'holdId', 'createdAt', 'doneAt', 'userId', 'at', 'ingredientId', 'by')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    if isinstance(v, str):
        v = re.sub(r'C-\d+', 'C-n', v)
        v = re.sub(r'https?://[^/\s]+', 'BASE', v)
        v = re.sub(r'/(cpay|pay)/[A-Za-z0-9_-]{16,}', r'/\1/TOKEN', v)
        v = re.sub(r'/cal/catering/[A-Za-z0-9_-]+\.ics', '/cal/catering/TOKEN.ics', v)
        return v
    return v

MONEY = ('priceCents', 'servicePct', 'serviceCents', 'taxCents', 'tipPct', 'tipCents', 'totalCents', 'paidCents', 'owedCents', 'depositCents')
mv = lambda h: tuple(h.get(k) for k in MONEY)

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    pj = JAR[lab]
    today = C('GET', '/catering-holds')[1]['today']
    T = datetime.date.fromisoformat(today)
    D = lambda n: (T + datetime.timedelta(days=n)).isoformat()
    hold = lambda i: next(x for x in (lambda d: d['holds'] + d['done'])(C('GET', '/catering-holds')[1]) if x['id'] == i)
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents, stock, low, active) VALUES (979401, 'B11 Rice', 'g', 0.3, 30000, 0, 1), (979402, 'B11 Beans', 'g', 0.4, 5000, 0, 1)")
    LN = [{'ingredientId': 979401, 'qty': 100}]

    # ---------------- the setting ----------------
    r['set_default'] = C('GET', '/settings')[1].get('catering_service_pct')
    r['set_bad'] = S('PUT', '/settings', {'catering_service_pct': '31'})
    r['set_neg'] = S('PUT', '/settings', {'catering_service_pct': '-1'})[0]
    r['set_ok'] = S('PUT', '/settings', {'catering_service_pct': '18.5'})[0]
    r['set_after'] = C('GET', '/settings')[1].get('catering_service_pct')

    # ---------------- create ----------------
    a = C('POST', '/catering-holds', {'name': 'B11 Default', 'eventDate': D(5), 'lines': LN})
    r['create_default'] = (a[0], mv(a[1]))
    ida = a[1]['id']
    b = C('POST', '/catering-holds', {'name': 'B11 Wedding', 'eventDate': D(6), 'lines': LN, 'servicePct': 20, 'tipPct': 15, 'addTax': True, 'clientName': 'Ann Sample', 'clientEmail': 'ann@example.com'})
    r['create_set'] = (b[0], mv(b[1]))
    idb = b[1]['id']
    for k, v in [('svc31', {'servicePct': 31}), ('svcneg', {'servicePct': -0.5}), ('svcstr', {'servicePct': '18'}), ('svcnull', {'servicePct': None}),
                 ('tip31', {'tipPct': 30.01}), ('tipstr', {'tipPct': 'x'}), ('svc_noname', {'servicePct': 99, 'name': ''})]:
        body = {'name': 'B11 Bad', 'eventDate': D(5), 'lines': LN}; body.update(v)
        r['create_' + k] = S('POST', '/catering-holds', body)
    c = C('POST', '/catering-holds', {'name': 'B11 Round', 'eventDate': D(5), 'lines': LN, 'servicePct': 12.345, 'tipPct': 0})
    r['create_round'] = (c[0], mv(c[1]))
    idc = c[1]['id']
    r['create_zero'] = mv(C('POST', '/catering-holds', {'name': 'B11 Zero', 'eventDate': D(5), 'lines': LN, 'servicePct': 0})[1])
    r['rows'] = [float(x) for x in str(q(lab, f"SELECT service_pct || ' ' || tip_pct FROM catering_holds WHERE id = {idb}")).split()]

    # ---------------- money with a service charge ----------------
    r['price'] = (lambda x: (x[0], mv(x[1])))(C('PUT', f'/catering-holds/{idb}/price', {'priceCents': 100000}))
    r['price_round'] = mv(C('PUT', f'/catering-holds/{idc}/price', {'priceCents': 33333})[1])
    inv = C('GET', f'/catering-holds/{idb}/invoice')[1]
    r['inv'] = strip({k: inv[k] for k in ('kind', 'subtotalCents', 'servicePct', 'serviceCents', 'addTax', 'taxRate', 'taxCents', 'totalCents', 'tipPct', 'tipCents', 'tipText', 'deposit', 'balanceCents', 'lines')})
    r['inv_default'] = strip((lambda v: (v['servicePct'], v['serviceCents'], v['tipText'], v['totalCents']))(C('GET', f'/catering-holds/{ida}/invoice')[1]))
    r['pay_over'] = S('POST', f'/catering-holds/{idb}/payments', {'amountCents': 128001, 'method': 'Cash'})
    r['pay_ok'] = (lambda x: (x[0], mv(x[1])))(C('POST', f'/catering-holds/{idb}/payments', {'amountCents': 110000, 'method': 'Check'}))
    r['cl_svc_low'] = S('PUT', f'/catering-holds/{idb}/client', {'servicePct': 0})
    r['cl_tax_off'] = (lambda x: (x[0], mv(x[1])))(C('PUT', f'/catering-holds/{idb}/client', {'addTax': False}))
    r['cl_tax_on'] = (lambda x: (x[0], mv(x[1])))(C('PUT', f'/catering-holds/{idb}/client', {'addTax': True}))
    r['cl_svc_both_low'] = S('PUT', f'/catering-holds/{idb}/client', {'servicePct': 2, 'addTax': False})
    r['cl_svc_ok'] = (lambda x: (x[0], mv(x[1])))(C('PUT', f'/catering-holds/{idb}/client', {'servicePct': 10.5}))
    r['cl_svc_bad'] = S('PUT', f'/catering-holds/{idb}/client', {'servicePct': 30.5})
    r['cl_tip_bad'] = S('PUT', f'/catering-holds/{idb}/client', {'tipPct': -1})
    r['cl_tip'] = (lambda x: (x[0], mv(x[1])))(C('PUT', f'/catering-holds/{idb}/client', {'tipPct': 18}))
    r['cl_tip_off'] = (lambda x: (x[0], mv(x[1])))(C('PUT', f'/catering-holds/{idb}/client', {'tipPct': 0, 'clientName': 'Ann Sample'}))
    r['cl_nothing'] = S('PUT', f'/catering-holds/{idb}/client', {})
    r['audit_client'] = q(lab, "SELECT group_concat(detail, ' | ') FROM (SELECT detail FROM audit WHERE action = 'catering.client' ORDER BY id) x")
    r['price_low'] = S('PUT', f'/catering-holds/{idb}/price', {'priceCents': 90000})
    r['price_ok'] = (lambda x: (x[0], mv(x[1])))(C('PUT', f'/catering-holds/{idb}/price', {'priceCents': 94000}))
    r['inv_after'] = strip((lambda v: (v['kind'], v['totalCents'], v['balanceCents'], v['serviceCents'], v['tipText']))(C('GET', f'/catering-holds/{idb}/invoice')[1]))
    # Book again carries the service charge and suggested gratuity
    C('PUT', f'/catering-holds/{idb}/client', {'tipPct': 12.5})
    cp = C('POST', f'/catering-holds/{idb}/copy', {'eventDate': D(40)})
    r['copy'] = (cp[0], cp[1].get('name'), mv(cp[1]))
    # events made before (service 0, no gratuity) keep their totals
    own(lab, f"INSERT INTO catering_holds (id, name, event_date, status, price_cents, add_tax, created_at) VALUES (979501, 'B11 Old', '{D(3)}', 'held', 50000, 1, '2026-01-02 03:04:05')")
    own(lab, "INSERT INTO catering_hold_lines (hold_id, ingredient_id, name, unit, qty) VALUES (979501, 979402, 'B11 Beans', 'g', 10)")
    r['old'] = mv(hold(979501))
    r['old_inv'] = strip((lambda v: (v['serviceCents'], v['servicePct'], v['tipText'], v['totalCents'], v['deposit']['dueCents']))(C('GET', '/catering-holds/979501/invoice')[1]))
    # calendar feed: money owed and the notes include the service charge
    on = C('POST', '/catering-holds/feed', {})
    tok = re.search(r'/cal/catering/([^.]+)\.ics', on[1]['url']).group(1)
    un = head(base, f'/cal/catering/{tok}.ics')[3].replace('\r\n ', '')
    r['ics_wedding'] = [l for l in un.split('\r\n') if 'B11 Wedding' in l and ('SUMMARY' in l)]
    r['ics_notes'] = [re.search(r'Total .*?(still owed|paid in full)\.', l.replace('\\,', ',')).group(0) for l in un.split('\r\n') if l.startswith('DESCRIPTION') and 'with a 10.5% service charge' in l]
    r['ics_old'] = [l for l in un.split('\r\n') if 'B11 Old' in l and 'SUMMARY' in l]
    C('DELETE', '/catering-holds/feed')
    r['email_off'] = S('POST', f'/catering-holds/{idb}/invoice/email', {})
    r['mgr_can'] = call(base, 'PUT', f'/api/staff/catering-holds/{idc}/client', {'servicePct': 5}, jar=pj)[0]

    # ---------------- card checkout (deposit, then balance) ----------------
    own(lab, f"""INSERT INTO catering_holds (id, name, event_date, status, price_cents, service_pct, tip_pct, client_name, client_email, created_at) VALUES
      (979601, 'B11 Card party', '{D(8)}', 'held', 100000, 18, 15, 'Pat Example', 'pat@example.com', '2026-01-03 03:04:05'),
      (979602, 'B11 Released', '{D(9)}', 'held', 40000, 0, 0, '', '', '2026-01-04 03:04:05'),
      (979603, 'B11 Overpaid', '{D(10)}', 'held', 20000, 10, 0, '', '', '2026-01-05 03:04:05')""")
    own(lab, "INSERT INTO catering_hold_lines (hold_id, ingredient_id, name, unit, qty) VALUES (979601, 979402, 'B11 Beans', 'g', 5), (979602, 979402, 'B11 Beans', 'g', 5), (979603, 979402, 'B11 Beans', 'g', 5)")
    C('PUT', '/settings', {'pay_handles_enabled': '1', 'pay_cashapp': '$SampleShop'})
    inv = C('GET', '/catering-holds/979601/invoice')[1]
    r['card_inv'] = strip((inv['payPart'], inv['payCents'], inv['totalCents'], inv['serviceCents'], inv['tipText'], inv['deposit']['dueCents']))
    ptok = re.search(r'/cpay/([A-Za-z0-9_-]+)', inv['payLink']).group(1)
    h1 = head(base, f'/cpay/{ptok}')
    paytok = re.search(r'/pay/([A-Za-z0-9_-]+)', h1[2]).group(1)
    pv = call(base, 'GET', f'/api/pay/{paytok}')
    r['card_paypage'] = (pv[0], pv[1].get('amountCents'), [m['kind'] for m in pv[1].get('methods', [])])
    # no card provider keys in tests: the checkout step says so (it is the step that calls Stripe or Square)
    r['card_no_provider'] = call(base, 'POST', f'/api/pay/{paytok}/card', {})
    pid = q(lab, "SELECT id FROM payments WHERE kind = 'catering' ORDER BY id DESC LIMIT 1")
    r['card_row'] = q(lab, f"SELECT amount_cents || ' ' || method || ' ' || status FROM payments WHERE id = {pid}")
    r['card_on'] = CARD
    r['hook_off_or_bad'] = raw_post(base, '/api/stripe/webhook', '{"type":"x"}', {})[0]
    r['sq_off_or_bad'] = raw_post(base, '/api/square/webhook', '{"type":"x"}', {})[0]
    if CARD:
        # what POST /api/pay/<t>/card stores after Stripe makes the checkout session
        sid = f'cs_test_b11{pid}a'
        own(lab, f"UPDATE payments SET provider = 'stripe', provider_ref = '{sid}', stripe_session = '{sid}' WHERE id = {pid}")
        r['wh_badsig'] = stripe_hook(base, session_done(pid, sid), secret='whsec_wrong')
        r['wh_stale'] = stripe_hook(base, session_done(pid, sid), t=NOW - 600)
        r['wh_unpaid'] = stripe_hook(base, {**session_done(pid, sid), 'data': {'object': {**session_done(pid, sid)['data']['object'], 'payment_status': 'unpaid'}}})
        r['wh_unpaid_rows'] = q(lab, f"SELECT COUNT(*) FROM catering_hold_payments WHERE payment_id = {pid}")
        r['wh1'] = stripe_hook(base, session_done(pid, sid))
        r['wh_row'] = q(lab, f"SELECT status || ' ' || COALESCE(stripe_session, '-') FROM payments WHERE id = {pid}")
        r['wh_hp'] = q(lab, f"SELECT amount_cents || ' ' || method || ' ' || COALESCE(user_id, 0) FROM catering_hold_payments WHERE payment_id = {pid}")
        r['wh2'] = stripe_hook(base, session_done(pid, sid))
        r['wh3'] = stripe_hook(base, session_done(pid, sid, 'checkout.session.async_payment_succeeded'))
        r['wh_rows'] = q(lab, f"SELECT COUNT(*) FROM catering_hold_payments WHERE payment_id = {pid}")
        hv = hold(979601)
        r['wh_hold'] = (mv(hv), [(p['amountCents'], p['method'], p['deposit']) for p in hv['payments']])
        inv2 = C('GET', '/catering-holds/979601/invoice')[1]
        r['wh_inv'] = strip((inv2['kind'], inv2['balanceCents'], inv2['paidCents'], inv2['payPart'], inv2['payCents'], [(p['amountCents'], p['method'], p['deposit']) for p in inv2['payments']]))
        r['wh_audit'] = q(lab, "SELECT detail FROM audit WHERE action = 'catering.payment' ORDER BY id DESC LIMIT 1")
        r['wh_audit_n'] = q(lab, "SELECT COUNT(*) FROM audit WHERE action = 'catering.payment' AND detail LIKE 'B11 Card party%'")
        # the balance by Square: /cpay makes the balance payment, Square's checkout stores the order, the webhook completes it
        h2 = head(base, f'/cpay/{ptok}')
        pid2 = q(lab, "SELECT id FROM payments WHERE kind = 'catering' ORDER BY id DESC LIMIT 1")
        r['sq_row'] = (h2[0], q(lab, f"SELECT amount_cents || ' ' || meta FROM payments WHERE id = {pid2}"))
        own(lab, f"UPDATE payments SET provider = 'square', provider_ref = 'ORDB11X' WHERE id = {pid2}")
        ev = {'type': 'payment.updated', 'data': {'object': {'payment': {'id': 'sqpayb11', 'status': 'COMPLETED', 'order_id': f'ORDB11X'}}}}
        r['sq_badsig'] = square_hook(base, ev, key='wrongkey')
        r['sq_pending'] = square_hook(base, {'type': 'payment.updated', 'data': {'object': {'payment': {'id': 'sqpayb11', 'status': 'APPROVED', 'order_id': f'ORDB11X'}}}})
        r['sq1'] = square_hook(base, ev)
        r['sq2'] = square_hook(base, ev)
        r['sq_pay'] = q(lab, f"SELECT status || ' ' || provider || ' ' || provider_ref || ' ' || refund_ref FROM payments WHERE id = {pid2}")
        r['sq_rows'] = q(lab, f"SELECT COUNT(*) FROM catering_hold_payments WHERE payment_id = {pid2}")
        hv = hold(979601)
        r['sq_hold'] = (mv(hv), [(p['amountCents'], p['method'], p['deposit']) for p in hv['payments']])
        inv3 = C('GET', '/catering-holds/979601/invoice')[1]
        r['sq_inv'] = (inv3['kind'], inv3['balanceCents'], inv3['payLink'])
        r['sq_cpay_full'] = head(base, f'/cpay/{ptok}')[::3]
        # paid for an event that was released after the client opened the link
        t2 = re.search(r'/cpay/([A-Za-z0-9_-]+)', C('GET', '/catering-holds/979602/invoice')[1]['payLink']).group(1)
        head(base, f'/cpay/{t2}')
        pid3 = q(lab, "SELECT id FROM payments WHERE kind = 'catering' ORDER BY id DESC LIMIT 1")
        own(lab, f"UPDATE payments SET provider = 'stripe', provider_ref = 'cs_test_b11{pid3}r', stripe_session = 'cs_test_b11{pid3}r' WHERE id = {pid3}")
        r['rel'] = C('POST', '/catering-holds/979602/release', {})[0]
        r['rel_hook'] = stripe_hook(base, session_done(pid3, f'cs_test_b11{pid3}r'))
        r['rel_rows'] = q(lab, f"SELECT COUNT(*) FROM catering_hold_payments WHERE payment_id = {pid3}")
        hv = hold(979602)
        r['rel_hold'] = (hv['status'], mv(hv), [(p['amountCents'], p['method']) for p in hv['payments']])
        r['rel_audit'] = q(lab, "SELECT detail FROM audit WHERE action = 'catering.payment' ORDER BY id DESC LIMIT 1")
        r['rel_hook2'] = stripe_hook(base, session_done(pid3, f'cs_test_b11{pid3}r'))
        r['rel_rows2'] = q(lab, f"SELECT COUNT(*) FROM catering_hold_payments WHERE payment_id = {pid3}")
        # paid more than owed: the client paid by hand too, then the card deposit came through
        t3 = re.search(r'/cpay/([A-Za-z0-9_-]+)', C('GET', '/catering-holds/979603/invoice')[1]['payLink']).group(1)
        head(base, f'/cpay/{t3}')
        pid4 = q(lab, "SELECT id FROM payments WHERE kind = 'catering' ORDER BY id DESC LIMIT 1")
        r['over_by_hand'] = C('POST', '/catering-holds/979603/payments', {'amountCents': 22000, 'method': 'Cash'})[0]
        own(lab, f"UPDATE payments SET provider = 'stripe', provider_ref = 'cs_test_b11{pid4}o', stripe_session = 'cs_test_b11{pid4}o' WHERE id = {pid4}")
        r['over_hook'] = stripe_hook(base, session_done(pid4, f'cs_test_b11{pid4}o'))
        hv = hold(979603)
        r['over_hold'] = mv(hv)
        r['over_audit'] = q(lab, "SELECT detail FROM audit WHERE action = 'catering.payment' ORDER BY id DESC LIMIT 1")
        inv4 = C('GET', '/catering-holds/979603/invoice')[1]
        r['over_inv'] = (inv4['kind'], inv4['balanceCents'], inv4['payLink'])
    C('PUT', '/settings', {'pay_handles_enabled': '0', 'catering_service_pct': '0'})

keys = list(res['node'])
for k in keys:
    check(f'{k}: same answer', res['node'][k] == res['go'].get(k), (res['node'][k], res['go'].get(k)))
check('same steps', set(res['node']) == set(res['go']))
e = res['node']
check('setting: default 0, 0-30, decimals', e['set_default'] == '0' and e['set_bad'][0] == 400 and e['set_neg'] == 400 and e['set_ok'] == 200 and e['set_after'] == '18.5', (e['set_default'], e['set_bad'], e['set_after']))
check('create: starts from the setting', e['create_default'] == (200, (None, 18.5, 0, 0, 0, 0, None, 0, None, 0)), e['create_default'])
check('create: service and gratuity set', e['create_set'] == (200, (None, 20, 0, 0, 15, 0, None, 0, None, 0)) and e['rows'] == [20.0, 15.0], (e['create_set'], e['rows']))
check('create: out of range', all(e[f'create_{k}'][0] == 400 for k in ('svc31', 'svcneg', 'svcstr', 'svcnull', 'tip31', 'tipstr', 'svc_noname'))
      and e['create_svc31'][1] == {'error': 'Keep the service charge between 0% and 30%'} and e['create_tip31'][1] == {'error': 'Keep the suggested gratuity between 0% and 30%'}
      and e['create_svc_noname'][1] == {'error': 'Give the event a name'}, {k: e[f'create_{k}'] for k in ('svc31', 'svcneg', 'svcstr', 'svcnull', 'tip31', 'tipstr', 'svc_noname')})
check('create: 2 decimals, 0 kept', e['create_round'][1][1] in (12.35, 12.34) and e['create_zero'][1] == 0, (e['create_round'], e['create_zero']))
check('price: service on the price, tax on the price only', e['price'] == (200, (100000, 20, 20000, 8000, 15, 15000, 128000, 0, 128000, 0)), e['price'])
iv = e['inv']
check('invoice: service, tax, total, deposit on the total, gratuity text only', iv['serviceCents'] == 20000 and iv['servicePct'] == 20 and iv['taxCents'] == 8000 and iv['totalCents'] == 128000
      and iv['deposit']['dueCents'] == 64000 and iv['balanceCents'] == 128000 and iv['tipText'] == 'Suggested gratuity 15%: $150.00' and iv['subtotalCents'] == 100000, iv)
check('invoice: no service, no gratuity line', e['inv_default'] == [18.5, 0, None, 0], e['inv_default'])
check('payment limit uses the new total', e['pay_over'] == (409, {'error': 'That is more than the $1280.00 still owed.'}) and e['pay_ok'][0] == 200 and e['pay_ok'][1][8] == 18000, (e['pay_over'], e['pay_ok']))
check('client: total can\'t go under what is paid', e['cl_svc_low'] == (409, {'error': '$1100.00 is already paid for this event, which is more than the new total of $1080.00.'})
      and e['cl_svc_both_low'][0] == 409 and e['cl_tax_off'][0] == 200 and e['cl_tax_off'][1][6] == 120000 and e['cl_tax_on'][1][6] == 128000, (e['cl_svc_low'], e['cl_svc_both_low'], e['cl_tax_off']))
check('client: change service and gratuity', e['cl_svc_ok'][1][1:3] == (10.5, 10500) and e['cl_tip'][1][4:6] == (18, 18000) and e['cl_tip_off'][1][4:6] == (0, 0)
      and e['cl_svc_bad'][0] == 400 and e['cl_tip_bad'][0] == 400 and e['cl_nothing'] == (400, {'error': 'Nothing to change'}), (e['cl_svc_ok'], e['cl_tip'], e['cl_tip_off']))
check('client: audited in plain words', e['audit_client'] == 'B11 Wedding (%s): no sales tax | B11 Wedding (%s): sales tax added | B11 Wedding (%s): service charge 10.5%% | B11 Wedding (%s): suggested gratuity 18%% | B11 Wedding (%s): client details, no suggested gratuity'
      % tuple([e['audit_client'].split('(')[1].split(')')[0]] * 5), e['audit_client'])
check('price check uses the total', e['price_low'][0] == 409 and e['price_ok'][0] == 200 and e['price_ok'][1][6] == 94000 + 9870 + 7520, (e['price_low'], e['price_ok']))
check('copy carries service and gratuity', e['copy'][0] == 200 and e['copy'][2][1] == 10.5 and e['copy'][2][4] == 12.5 and e['copy'][2][7] == 0, e['copy'])
check('old events unchanged', e['old'] == (50000, 0, 0, 4000, 0, 0, 54000, 0, 54000, 0) and e['old_inv'] == [0, 0, None, 54000, 27000], (e['old'], e['old_inv']))
check('calendar: owed and notes with the service charge', e['ics_wedding'] == ['SUMMARY:Catering: B11 Wedding ($13.90 owed)', 'SUMMARY:Catering: B11 Wedding (again) ($1113.90 owed)']
      and e['ics_notes'] == ['Total $1113.90 with a 10.5% service charge, paid $1100.00, $13.90 still owed.', 'Total $1113.90 with a 10.5% service charge, paid $0.00, $1113.90 still owed.']
      and e['ics_old'] == ['SUMMARY:Catering: B11 Old ($540.00 owed)'], (e['ics_wedding'], e['ics_notes'], e['ics_old']))
check('manager can set it', e['mgr_can'] == 200, e['mgr_can'])
check('card: pay link asks for the deposit of the total with service', e['card_inv'] == ['deposit', 59000, 118000, 18000, 'Suggested gratuity 15%: $150.00', 59000], e['card_inv'])
check('card: pay page, no card provider set up in tests', e['card_paypage'][:2] == (200, 59000) and 'card' not in e['card_paypage'][2] and e['card_no_provider'] == (503, {'error': 'Card payments are not set up.'}), (e['card_paypage'], e['card_no_provider']))
check('card: payment row', e['card_row'] == '59000 card pending', e['card_row'])
if not e['card_on']:
    print('  SKIP card webhook steps: start both servers with STRIPE_WEBHOOK_SECRET and SQUARE_WEBHOOK_SIGNATURE_KEY set')
    check('webhooks off without secrets', e['hook_off_or_bad'] == 404 and e['sq_off_or_bad'] == 404, (e['hook_off_or_bad'], e['sq_off_or_bad']))
else:
    check('webhooks: unsigned refused', e['hook_off_or_bad'] == 400 and e['sq_off_or_bad'] == 400, (e['hook_off_or_bad'], e['sq_off_or_bad']))
    check('stripe: bad signature, stale, unpaid', e['wh_badsig'][0] == 400 and e['wh_stale'][0] == 400 and e['wh_unpaid'][0] == 200 and e['wh_unpaid_rows'] == 0, (e['wh_badsig'], e['wh_stale'], e['wh_unpaid']))
    check('stripe: paid, recorded once as card', e['wh1'] == (200, {'received': True}) and e['wh_row'].startswith('paid cs_test_b11') and e['wh_hp'] == '59000 card 0'
          and e['wh2'][0] == 200 and e['wh3'][0] == 200 and e['wh_rows'] == 1 and e['wh_audit_n'] == 1, (e['wh1'], e['wh_row'], e['wh_hp'], e['wh_rows']))
    check('stripe: event and invoice balance', e['wh_hold'] == ((100000, 18, 18000, 0, 15, 15000, 118000, 59000, 59000, 59000), [(59000, 'card', True)])
          and e['wh_inv'] == ['invoice', 59000, 59000, 'balance', 59000, [[59000, 'card', True]]], (e['wh_hold'], e['wh_inv']))
    check('stripe: audited', e['wh_audit'].startswith('B11 Card party (') and e['wh_audit'].endswith('): deposit $590.00 paid online by card'), e['wh_audit'])
    check('square: balance paid once', e['sq_row'][0] == 302 and e['sq_row'][1].endswith('{"holdId":979601,"part":"balance"}') and e['sq_badsig'][0] == 400 and e['sq_pending'][0] == 200
          and e['sq1'] == (200, {'ok': True}) and e['sq2'] == (200, {'ok': True}) and e['sq_rows'] == 1 and e['sq_pay'].startswith('paid square ORDB11') and e['sq_pay'].endswith('square:sqpayb11'), (e['sq_row'], e['sq1'], e['sq_rows'], e['sq_pay']))
    check('square: paid in full', e['sq_hold'] == ((100000, 18, 18000, 0, 15, 15000, 118000, 118000, 0, 59000), [(59000, 'card', True), (59000, 'card', False)])
          and e['sq_inv'] == ('paid', 0, None) and e['sq_cpay_full'] == (400, 'Nothing is owed for this event. Thank you!'), (e['sq_hold'], e['sq_inv']))
    check('released: still recorded, noted, once', e['rel'] == 200 and e['rel_hook'][0] == 200 and e['rel_rows'] == 1 and e['rel_rows2'] == 1
          and e['rel_hold'] == ('released', (40000, 0, 0, 0, 0, 0, 40000, 20000, 20000, 20000), [(20000, 'card')])
          and e['rel_audit'].endswith('): deposit $200.00 paid online by card, but the event is no longer booked'), (e['rel_hold'], e['rel_audit']))
    check('overpaid: recorded, noted', e['over_by_hand'] == 200 and e['over_hook'][0] == 200 and e['over_hold'] == (20000, 10, 2000, 0, 0, 0, 22000, 33000, -11000, 22000)
          and e['over_audit'].endswith('): payment $110.00 paid online by card, $110.00 more than was owed') and e['over_inv'] == ('paid', -11000, None), (e['over_hold'], e['over_audit'], e['over_inv']))
done()
