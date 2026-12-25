"""caterhold.js / caterrate.js vs caterhold.go / caterfeed.go / caterrate.go:
- Sales tax on the service charge (setting catering_service_taxed, default off): tax on price + service, and every place
  that uses the total follows (hold money, invoice with "Sales tax (on food and service charge)", deposit, pay link,
  payment / price / client checks, calendar feed notes). Off: unchanged.
- Refunds on catering payments (owners only): partial and full, with a reason, at most what is left of that payment
  (409), stored in catering_hold_refunds, paid goes down, audited, shown on the invoice; a refunded payment can't be
  removed. Payments recorded by hand: "Give the money back by hand." Online card payments (payments.refund_ref
  stripe:/square:/paypal:) answer 503 "Card payments are not set up." without the provider keys (the tests never have
  them; there is no URL override for the providers, so the provider call itself is not tested here) and nothing is
  recorded. An online payment by Cash App etc. (refund_ref manual:...) is refunded by hand.
- "How did we do?" after a catering event (setting catering_feedback_days, default 1, 0 = off): links made once for
  events that happened with a client email, waiting when email isn't set up (tests never set it up), the public rating
  page (once, 1-5, comment), ratings on the owner's list with the average, low ratings flagged and audited."""
import re, datetime, subprocess
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jb12l2_n', '/tmp/jb12l2_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '6982'}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro', 'pay_handles_enabled': '0', 'tax_rate': '8'}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    JAR[lab] = f'/tmp/jb12l2_{lab}_pat'; login(base, '6982', JAR[lab])

# one fixed "today" for both servers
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

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'holdId', 'createdAt', 'doneAt', 'userId', 'at', 'ingredientId', 'by', 'paymentId', 'sentAt', 'respondedAt')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    if isinstance(v, str):
        v = re.sub(r'C-\d+', 'C-n', v)
        v = re.sub(r'https?://[^/\s]+', 'BASE', v)
        v = re.sub(r'/(cpay|pay|rate-event)/[A-Za-z0-9_-]{16,}', r'/\1/TOKEN', v)
        return v
    return v

MONEY = ('priceCents', 'servicePct', 'serviceCents', 'taxCents', 'taxOnService', 'totalCents', 'paidCents', 'refundedCents', 'owedCents', 'depositCents')
mv = lambda h: tuple(h.get(k) for k in MONEY)

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    M = lambda x: (x[0], mv(x[1]) if x[0] == 200 else x[1])
    pj = JAR[lab]
    hold = lambda i: next(x for x in (lambda d: d['holds'] + d['done'])(C('GET', '/catering-holds')[1]) if x['id'] == i)
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents, stock, low, active) VALUES (979701, 'B12 Rice', 'g', 0.3, 30000, 0, 1)")
    LN = [{'ingredientId': 979701, 'qty': 100}]

    # ================= 1. sales tax on the service charge =================
    r['tx_default'] = C('GET', '/settings')[1].get('catering_service_taxed')
    r['tx_bad'] = S('PUT', '/settings', {'catering_service_taxed': '2'})[0]
    a = C('POST', '/catering-holds', {'name': 'B12 Gala', 'eventDate': D(6), 'lines': LN, 'servicePct': 20, 'addTax': True, 'clientName': 'Ann Sample', 'clientEmail': 'ann@example.com'})
    ida = a[1]['id']
    r['tx_off'] = M(C('PUT', f'/catering-holds/{ida}/price', {'priceCents': 100000}))
    r['tx_inv_off'] = strip((lambda v: (v['taxLabel'], v['taxOnService'], v['taxCents'], v['totalCents']))(C('GET', f'/catering-holds/{ida}/invoice')[1]))
    own(lab, f"INSERT INTO catering_holds (id, name, event_date, status, price_cents, add_tax, created_at) VALUES (979702, 'B12 Old', '{D(4)}', 'held', 50000, 1, '2026-01-02 03:04:05')")
    own(lab, "INSERT INTO catering_hold_lines (hold_id, ingredient_id, name, unit, qty) VALUES (979702, 979701, 'B12 Rice', 'g', 10)")
    r['tx_on'] = S('PUT', '/settings', {'catering_service_taxed': '1'})[0]
    r['tx_after'] = C('GET', '/settings')[1].get('catering_service_taxed')
    r['tx_hold'] = mv(hold(ida))
    r['tx_old'] = mv(hold(979702))
    inv = C('GET', f'/catering-holds/{ida}/invoice')[1]
    r['tx_inv'] = strip({k: inv[k] for k in ('kind', 'subtotalCents', 'serviceCents', 'taxRate', 'taxCents', 'taxOnService', 'taxLabel', 'totalCents', 'deposit', 'balanceCents')})
    r['tx_pay_over'] = S('POST', f'/catering-holds/{ida}/payments', {'amountCents': 129601, 'method': 'Cash'})
    r['tx_pay_ok'] = M(C('POST', f'/catering-holds/{ida}/payments', {'amountCents': 110000, 'method': 'Check'}))
    r['tx_cl_low'] = S('PUT', f'/catering-holds/{ida}/client', {'servicePct': 0})
    r['tx_price_low'] = S('PUT', f'/catering-holds/{ida}/price', {'priceCents': 84000})
    r['tx_price_ok'] = M(C('PUT', f'/catering-holds/{ida}/price', {'priceCents': 85000}))
    C('PUT', f'/catering-holds/{ida}/price', {'priceCents': 100000})
    C('PUT', '/settings', {'pay_handles_enabled': '1', 'pay_cashapp': '$SampleShop'})
    inv = C('GET', f'/catering-holds/{ida}/invoice')[1]
    r['tx_paylink'] = strip((inv['payPart'], inv['payCents'], inv['balanceCents'], inv['kind']))
    C('PUT', '/settings', {'pay_handles_enabled': '0'})
    on = C('POST', '/catering-holds/feed', {})
    tok = re.search(r'/cal/catering/([^.]+)\.ics', on[1]['url']).group(1)
    rw = raw(base, f'/cal/catering/{tok}.ics')
    r['tx_ics_status'] = rw[0]
    body = rw[2].decode('utf-8').replace('\r\n ', '')
    r['tx_ics'] = [re.search(r'Total .*?(still owed|paid in full)\.', l.replace('\\,', ',')).group(0) for l in body.split('\r\n') if l.startswith('DESCRIPTION') and 'service charge' in l]
    r['tx_ics_sum'] = [l for l in body.split('\r\n') if l.startswith('SUMMARY') and 'B12' in l]
    C('DELETE', '/catering-holds/feed')
    r['tx_mgr_setting'] = call(base, 'PUT', '/api/staff/settings', {'catering_service_taxed': '1'}, jar=pj)[0]
    r['tx_back_off'] = S('PUT', '/settings', {'catering_service_taxed': '0'})[0]
    r['tx_hold_off'] = mv(hold(ida))
    r['tx_inv_off2'] = strip((lambda v: (v['taxLabel'], v['taxCents'], v['totalCents'], v['balanceCents']))(C('GET', f'/catering-holds/{ida}/invoice')[1]))

    # ================= 2. refunds =================
    b = C('POST', '/catering-holds', {'name': 'B12 Refund party', 'eventDate': D(8), 'lines': LN, 'clientName': 'Pat Example'})
    idb = b[1]['id']
    C('PUT', f'/catering-holds/{idb}/price', {'priceCents': 50000})
    dep = C('POST', f'/catering-holds/{idb}/payments', {'amountCents': 20000, 'method': 'Cash', 'paidOn': D(-1)})[1]['payments'][0]['id']
    pay2 = C('POST', f'/catering-holds/{idb}/payments', {'amountCents': 10000, 'method': 'Check'})[1]['payments'][1]['id']
    RF = lambda pid, body, j=jar: S('POST', f'/catering-holds/{idb}/payments/{pid}/refund', body, j)
    r['rf_mgr'] = RF(dep, {'amountCents': 100, 'reason': 'x'}, pj)
    r['rf_noreason'] = RF(dep, {'amountCents': 100})
    r['rf_blank'] = RF(dep, {'amountCents': 100, 'reason': '   '})
    r['rf_long'] = RF(dep, {'amountCents': 100, 'reason': 'x' * 201})
    r['rf_zero'] = RF(dep, {'amountCents': 0, 'reason': 'x'})[0]
    r['rf_str'] = RF(dep, {'amountCents': '100', 'reason': 'x'})[0]
    r['rf_over'] = RF(dep, {'amountCents': 20001, 'reason': 'Smaller party'})
    r['rf_404'] = RF(999999, {'amountCents': 100, 'reason': 'x'})
    r['rf_404b'] = RF('abc', {'amountCents': 100, 'reason': 'x'})
    r['rf_other_hold'] = S('POST', f'/catering-holds/{ida}/payments/{dep}/refund', {'amountCents': 100, 'reason': 'x'})
    x = C('POST', f'/catering-holds/{idb}/payments/{dep}/refund', {'amountCents': 5000, 'reason': ' Smaller party '})
    r['rf_part'] = (x[0], mv(x[1]), strip(x[1]['refund']), [(p['amountCents'], p['refundedCents'], p['online']) for p in x[1]['payments']], strip(x[1]['refunds']))
    r['rf_over2'] = RF(dep, {'amountCents': 15001, 'reason': 'x'})
    x = C('POST', f'/catering-holds/{idb}/payments/{dep}/refund', {'reason': 'Cancelled the extra room'})
    r['rf_rest'] = (x[0], mv(x[1]), strip(x[1]['refund']))
    r['rf_again'] = RF(dep, {'reason': 'x'})
    r['rf_del'] = S('DELETE', f'/catering-holds/{idb}/payments/{dep}')
    inv = C('GET', f'/catering-holds/{idb}/invoice')[1]
    r['rf_inv'] = strip({k: inv[k] for k in ('kind', 'payments', 'refunds', 'refundedCents', 'paidCents', 'balanceCents', 'deposit')})
    r['rf_rows'] = q(lab, f"SELECT group_concat(amount_cents || ' ' || how || ' ' || reason || ' ' || refunded_on, ' | ') FROM (SELECT * FROM catering_hold_refunds WHERE hold_id = {idb} ORDER BY id) x")
    r['rf_audit'] = q(lab, "SELECT group_concat(detail, ' | ') FROM (SELECT detail FROM audit WHERE action = 'catering.refund' ORDER BY id) x")
    r['rf_list'] = (lambda h: (mv(h), len(h['refunds'])))(hold(idb))
    # the payment check uses what is paid after refunds: 50000 - 10000 paid now, so 40000 is owed
    r['rf_pay_over'] = S('POST', f'/catering-holds/{idb}/payments', {'amountCents': 40001})
    r['rf_pay_ok'] = M(C('POST', f'/catering-holds/{idb}/payments', {'amountCents': 40000, 'method': 'Cash'}))
    r['rf_price_low'] = S('PUT', f'/catering-holds/{idb}/price', {'priceCents': 49999})
    # online payments: by card (Stripe, Square), PayPal, and Cash App (refunded by hand)
    own(lab, f"""INSERT INTO payments (id, kind, amount_cents, method, status, label, meta, provider, refund_ref) VALUES
      (979801, 'catering', 30000, 'card', 'paid', 'B12', '{{}}', 'stripe', 'stripe:pi_b12x'),
      (979802, 'catering', 20000, 'card', 'paid', 'B12', '{{}}', 'square', 'square:sqb12'),
      (979803, 'catering', 10000, 'paypal', 'paid', 'B12', '{{}}', 'paypal', 'paypal:capb12'),
      (979804, 'catering', 5000, 'cashapp', 'paid', 'B12', '{{}}', 'manual:cashapp', 'manual:cashapp')""")
    own(lab, f"""INSERT INTO catering_holds (id, name, event_date, status, price_cents, client_name, created_at) VALUES (969703, 'B12 Card', '{D(9)}', 'held', 65000, 'Ann Sample', '2026-01-03 03:04:05')""")
    own(lab, "INSERT INTO catering_hold_lines (hold_id, ingredient_id, name, unit, qty) VALUES (969703, 979701, 'B12 Rice', 'g', 5)")
    own(lab, f"""INSERT INTO catering_hold_payments (id, hold_id, amount_cents, paid_on, method, payment_id) VALUES
      (979901, 969703, 30000, '{D(-2)}', 'card', 979801), (979902, 969703, 20000, '{D(-1)}', 'card', 979802),
      (979903, 969703, 10000, '{D(-1)}', 'PayPal', 979803), (979904, 969703, 5000, '{D(0)}', 'Cash App', 979804)""")
    CR = lambda pid, body: S('POST', f'/catering-holds/969703/payments/{pid}/refund', body)
    r['card_stripe'] = CR(979901, {'amountCents': 1000, 'reason': 'Event cancelled'})
    r['card_square'] = CR(979902, {'reason': 'Event cancelled'})
    r['card_paypal'] = CR(979903, {'reason': 'Event cancelled'})
    r['card_none'] = q(lab, "SELECT COUNT(*) FROM catering_hold_refunds WHERE hold_id = 969703")
    x = C('POST', '/catering-holds/969703/payments/979904/refund', {'amountCents': 2500, 'reason': 'Paid twice'})
    r['card_cashapp'] = (x[0], strip(x[1].get('refund')), mv(x[1]) if x[0] == 200 else x[1])
    r['card_hold'] = (lambda h: (mv(h), [(p['online'], p['refundedCents']) for p in h['payments']]))(hold(969703))

    # ================= 3. "How did we do?" =================
    r['fb_default'] = C('GET', '/settings')[1].get('catering_feedback_days')
    r['fb_bad'] = S('PUT', '/settings', {'catering_feedback_days': '31'})[0]
    r['fb_bad2'] = S('PUT', '/settings', {'catering_feedback_days': '1.5'})[0]
    r['fb_empty'] = S('GET', '/catering-holds/feedback')
    rows = [(979711, 'B12 Wedding', D(-1), 'used', 'Ann Sample', 'ann@example.com'), (979712, 'B12 Lunch', D(-2), 'held', 'Pat Example', 'pat@example.com'),
            (979713, 'B12 Released', D(-1), 'released', 'Ann Sample', 'ann@example.com'), (979714, 'B12 No email', D(-1), 'used', 'Ann Sample', ''),
            (979715, 'B12 Today', D(0), 'used', 'Ann Sample', 'ann@example.com'), (979716, 'B12 Long ago', D(-20), 'used', 'Ann Sample', 'ann@example.com'),
            (979717, 'B12 Let go', D(-3), 'expired', '', 'sam@example.com')]
    own(lab, 'INSERT INTO catering_holds (id, name, event_date, status, client_name, client_email, created_at) VALUES '
        + ', '.join(f"({i}, '{n}', '{d}', '{s}', '{c}', '{e}', '2026-01-04 03:04:05')" for i, n, d, s, c, e in rows))
    x = C('POST', '/catering-holds/feedback-check', {})
    r['fb_check'] = (x[0], x[1]['made'], x[1]['sent'], strip(x[1]['items']), x[1]['days'], x[1]['emailEnabled'], x[1]['average'], x[1]['ratedCount'])
    links = {i['name']: re.search(r'/rate-event/([A-Za-z0-9_-]+)', i['link']).group(1) for i in x[1]['items']}
    r['fb_link_loc'] = all(i['link'].endswith(links[i['name']]) for i in x[1]['items'])
    r['fb_check2'] = (lambda y: (y[0], y[1]['made'], y[1]['sent'], len(y[1]['items'])))(C('POST', '/catering-holds/feedback-check', {}))
    r['fb_audit'] = q(lab, "SELECT group_concat(detail, ' | ') FROM (SELECT detail FROM audit WHERE action = 'catering.feedback_link' ORDER BY id) x")
    r['fb_mgr'] = call(base, 'GET', '/api/staff/catering-holds/feedback', jar=pj)[0]
    r['fb_anon'] = call(base, 'GET', '/api/staff/catering-holds/feedback')[0]
    tw = links['B12 Wedding']
    r['fb_pub'] = (lambda y: (y[0], strip(y[1])))(call(base, 'GET', f'/api/catering-rate/{tw}'))
    r['fb_pub_404'] = call(base, 'GET', '/api/catering-rate/nopenopenopenopenopenope')
    r['fb_pub_bad'] = call(base, 'GET', '/api/catering-rate/x')[0]
    r['fb_rate_bad'] = call(base, 'POST', f'/api/catering-rate/{tw}', {'rating': 6})[0]
    r['fb_rate_bad2'] = call(base, 'POST', f'/api/catering-rate/{tw}', {'rating': 4.5})[0]
    r['fb_rate_404'] = call(base, 'POST', '/api/catering-rate/nopenopenopenopenopenope', {'rating': 5})
    r['fb_rate'] = call(base, 'POST', f'/api/catering-rate/{tw}', {'rating': 5, 'comment': '  Lovely food  '})
    r['fb_rate_again'] = call(base, 'POST', f'/api/catering-rate/{tw}', {'rating': 1})
    r['fb_pub_after'] = call(base, 'GET', f'/api/catering-rate/{tw}')[1]['rated']
    r['fb_low'] = call(base, 'POST', f'/api/catering-rate/{links["B12 Lunch"]}', {'rating': 2, 'comment': 'Cold'})
    r['fb_low_nocomment'] = call(base, 'POST', f'/api/catering-rate/{links["B12 Let go"]}', {'rating': 1})
    r['fb_rows'] = q(lab, "SELECT group_concat(hold_id || ' ' || COALESCE(rating, 0) || ' ' || COALESCE(comment, '-'), ' | ') FROM (SELECT * FROM catering_hold_feedback ORDER BY hold_id) x")
    r['fb_rating_audit'] = q(lab, "SELECT group_concat(detail, ' | ') FROM (SELECT detail FROM audit WHERE action = 'catering.rating' ORDER BY id) x")
    lst = C('GET', '/catering-holds/feedback')[1]
    r['fb_list'] = strip(lst)
    # off: nothing new is made
    own(lab, f"INSERT INTO catering_holds (id, name, event_date, status, client_email, created_at) VALUES (979718, 'B12 Later', '{D(-3)}', 'used', 'lee@example.com', '2026-01-04 03:04:05')")
    r['fb_off'] = S('PUT', '/settings', {'catering_feedback_days': '0'})[0]
    r['fb_off_check'] = (lambda y: (y[0], y[1]['made'], y[1]['days']))(C('POST', '/catering-holds/feedback-check', {}))
    r['fb_5'] = S('PUT', '/settings', {'catering_feedback_days': '5'})[0]
    r['fb_5_check'] = (lambda y: (y[0], y[1]['made']))(C('POST', '/catering-holds/feedback-check', {}))
    r['fb_3'] = S('PUT', '/settings', {'catering_feedback_days': '3'})[0]
    r['fb_3_check'] = (lambda y: (y[0], y[1]['made'], [i['name'] for i in y[1]['items']]))(C('POST', '/catering-holds/feedback-check', {}))
    C('PUT', '/settings', {'catering_feedback_days': '1'})

keys = list(res['node'])
for k in keys:
    check(f'{k}: same answer', res['node'][k] == res['go'].get(k), (res['node'][k], res['go'].get(k)))
check('same steps', set(res['node']) == set(res['go']))
e = res['node']
# 1
check('taxed setting: default off, 0/1 only, manager can set it', e['tx_default'] == '0' and e['tx_bad'] == 400 and e['tx_on'] == 200 and e['tx_after'] == '1' and e['tx_mgr_setting'] == 200, (e['tx_default'], e['tx_bad'], e['tx_after']))
check('off: tax on the price only', e['tx_off'] == (200, (100000, 20, 20000, 8000, False, 128000, 0, 0, 128000, 0)) and e['tx_inv_off'] == ['Sales tax (8%)', False, 8000, 128000], (e['tx_off'], e['tx_inv_off']))
check('on: tax on price + service', e['tx_hold'] == (100000, 20, 20000, 9600, True, 129600, 0, 0, 129600, 0), e['tx_hold'])
check('on: events with no service charge unchanged', e['tx_old'] == (50000, 0, 0, 4000, False, 54000, 0, 0, 54000, 0), e['tx_old'])
iv = e['tx_inv']
check('on: invoice wording, total, deposit', iv['taxLabel'] == 'Sales tax (on food and service charge)' and iv['taxCents'] == 9600 and iv['totalCents'] == 129600
      and iv['deposit']['dueCents'] == 64800 and iv['balanceCents'] == 129600 and iv['taxOnService'] is True, iv)
check('on: payment check uses the taxed total', e['tx_pay_over'] == (409, {'error': 'That is more than the $1296.00 still owed.'}) and e['tx_pay_ok'][1][8] == 19600, (e['tx_pay_over'], e['tx_pay_ok']))
check('on: client check uses the taxed total', e['tx_cl_low'] == (409, {'error': '$1100.00 is already paid for this event, which is more than the new total of $1080.00.'}), e['tx_cl_low'])
check('on: price check uses the taxed total', e['tx_price_low'][0] == 409 and e['tx_price_ok'][0] == 200 and e['tx_price_ok'][1][5] == 85000 + 17000 + 8160, (e['tx_price_low'], e['tx_price_ok']))
check('on: pay link asks for the taxed balance', e['tx_paylink'] == ['balance', 19600, 19600, 'invoice'], e['tx_paylink'])
check('on: calendar notes', e['tx_ics_status'] == 200 and 'Total $1296.00 with a 20% service charge, taxed, paid $1100.00, $196.00 still owed.' in e['tx_ics'] and 'SUMMARY:Catering: B12 Gala ($196.00 owed)' in e['tx_ics_sum'], (e['tx_ics_status'], e['tx_ics'], e['tx_ics_sum']))
check('off again: back to tax on the price', e['tx_back_off'] == 200 and e['tx_hold_off'] == (100000, 20, 20000, 8000, False, 128000, 110000, 0, 18000, 110000) and e['tx_inv_off2'] == ['Sales tax (8%)', 8000, 128000, 18000], (e['tx_hold_off'], e['tx_inv_off2']))
# 2
check('refund: owners only, a reason, sensible amounts', e['rf_mgr'][0] == 403 and e['rf_noreason'] == (400, {'error': 'Say why you are giving the money back'}) and e['rf_blank'][0] == 400
      and e['rf_long'] == (400, {'error': 'Keep the reason under 200 characters'}) and e['rf_zero'] == 400 and e['rf_str'] == 400, (e['rf_mgr'], e['rf_noreason'], e['rf_long']))
check('refund: not more than that payment', e['rf_over'] == (409, {'error': 'That is more than the $200.00 left of this payment to refund.'}) and e['rf_over2'] == (409, {'error': 'That is more than the $150.00 left of this payment to refund.'})
      and e['rf_again'] == (409, {'error': 'This payment was already refunded in full.'}), (e['rf_over'], e['rf_over2'], e['rf_again']))
check('refund: unknown payment', e['rf_404'] == (404, {'error': 'Not found'}) and e['rf_404b'][0] == 404 and e['rf_other_hold'] == (404, {'error': 'Not found'}), (e['rf_404'], e['rf_other_hold']))
check('refund: part of the deposit, by hand', e['rf_part'][0] == 200 and e['rf_part'][1] == (50000, 0, 0, 0, False, 50000, 25000, 5000, 25000, 20000)
      and e['rf_part'][2] == {'amountCents': 5000, 'how': 'manual', 'message': 'The $50.00 refund is recorded. Give the money back by hand.'}
      and e['rf_part'][3] == [(20000, 5000, False), (10000, 0, False)] and e['rf_part'][4][0]['reason'] == 'Smaller party', e['rf_part'])
check('refund: the rest of the deposit', e['rf_rest'][0] == 200 and e['rf_rest'][1][6:9] == (10000, 20000, 40000) and e['rf_rest'][2]['amountCents'] == 15000, e['rf_rest'])
check('refund: a refunded payment stays', e['rf_del'] == (409, {'error': "This payment has a refund recorded, so it can't be removed."}), e['rf_del'])
ri = e['rf_inv']
check('refund: on the invoice', ri['refundedCents'] == 20000 and ri['paidCents'] == 10000 and ri['balanceCents'] == 40000 and [x['amountCents'] for x in ri['refunds']] == [5000, 15000]
      and ri['refunds'][0]['reason'] == 'Smaller party' and ri['refunds'][1]['how'] == 'manual' and ri['kind'] == 'invoice' and len(ri['payments']) == 2, ri)
check('refund: stored and audited', e['rf_rows'] == f'5000 manual Smaller party {TODAY} | 15000 manual Cancelled the extra room {TODAY}'
      and e['rf_audit'].startswith('B12 Refund party (') and f'$50.00 of the $200.00 payment from {D(-1)} given back by hand: Smaller party' in e['rf_audit'], (e['rf_rows'], e['rf_audit']))
check('refund: payments and price follow the refunds', e['rf_pay_over'] == (409, {'error': 'That is more than the $400.00 still owed.'}) and e['rf_pay_ok'][0] == 200 and e['rf_pay_ok'][1][8] == 0
      and e['rf_price_low'][0] == 409, (e['rf_pay_over'], e['rf_pay_ok'], e['rf_price_low']))
check('card refunds: not set up without the provider keys, nothing recorded', e['card_stripe'] == (503, {'error': 'Card payments are not set up.'}) and e['card_square'] == (503, {'error': 'Card payments are not set up.'})
      and e['card_paypal'] == (503, {'error': 'PayPal is not set up.'}) and e['card_none'] == 0, (e['card_stripe'], e['card_square'], e['card_paypal'], e['card_none']))
check('online by Cash App: by hand', e['card_cashapp'][0] == 200 and e['card_cashapp'][1]['how'] == 'manual' and e['card_cashapp'][2][6:9] == (62500, 2500, 2500)
      and e['card_hold'][1] == [(True, 0), (True, 0), (True, 0), (True, 2500)], e['card_cashapp'])
# 3
check('feedback setting: default 1, 0-30 whole days', e['fb_default'] == '1' and e['fb_bad'] == 400 and e['fb_bad2'] == 400, (e['fb_default'], e['fb_bad'], e['fb_bad2']))
check('feedback: empty list', e['fb_empty'] == (200, {'days': 1, 'emailEnabled': False, 'ratedCount': 0, 'average': None, 'items': []}), e['fb_empty'])
fc = e['fb_check']
check('feedback: links for events that happened, with an email, once, waiting without email', fc[0] == 200 and fc[1] == 3 and fc[2] == 0 and [i['name'] for i in fc[3]] == ['B12 Wedding', 'B12 Lunch', 'B12 Let go']
      and all(i['status'] == 'waiting' and i['link'].startswith('BASE/rate-event/TOKEN') for i in fc[3]) and fc[5] is False and e['fb_check2'] == (200, 0, 0, 3), (fc, e['fb_check2']))
check('feedback: audited', e['fb_audit'].count('"How did we do?" link made, waiting for email to be set up') == 3, e['fb_audit'])
check('feedback: managers see the list', e['fb_mgr'] == 200 and e['fb_anon'] == 401, (e['fb_mgr'], e['fb_anon']))
check('rating page', e['fb_pub'] == (200, {'title': f'B12 Wedding, ' + e['fb_pub'][1]['title'].split(', ', 1)[1], 'name': 'Ann Sample', 'business': {'name': 'Sample Bistro', 'accent': e['fb_pub'][1]['business']['accent'], 'review': ''},
      'rated': False, 'rebook': 'BASE/catering-order'}) and e['fb_pub_404'] == (404, {'error': 'Not found'}) and e['fb_pub_bad'] == 404, (e['fb_pub'], e['fb_pub_404']))
check('rating: 1-5 once', e['fb_rate_bad'] == 400 and e['fb_rate_bad2'] == 400 and e['fb_rate_404'][0] == 404 and e['fb_rate'] == (200, {'ok': True, 'review': ''})
      and e['fb_rate_again'] == (200, {'ok': True, 'already': True}) and e['fb_pub_after'] is True, (e['fb_rate'], e['fb_rate_again']))
check('rating: stored', e['fb_rows'] == '979711 5 Lovely food | 979712 2 Cold | 979717 1 -', e['fb_rows'])
check('rating: audited', e['fb_rating_audit'] == f'B12 Wedding ({D(-1)}): 5 out of 5 "Lovely food" | B12 Lunch ({D(-2)}): 2 out of 5 "Cold" | B12 Let go ({D(-3)}): 1 out of 5', e['fb_rating_audit'])
fl = e['fb_list']
check('ratings list: average, low flagged', fl['average'] == 2.7 and fl['ratedCount'] == 3 and [(i['name'], i['rating'], i['low'], i['status']) for i in fl['items']]
      == [('B12 Wedding', 5, False, 'rated'), ('B12 Lunch', 2, True, 'rated'), ('B12 Let go', 1, True, 'rated')], fl)
check('feedback off: nothing made', e['fb_off'] == 200 and e['fb_off_check'] == (200, 0, 0), e['fb_off_check'])
check('feedback days: only events that many days ago', e['fb_5_check'] == (200, 0) and e['fb_3_check'][:2] == (200, 1) and e['fb_3_check'][2][0] == 'B12 Wedding' and 'B12 Later' in e['fb_3_check'][2], (e['fb_5_check'], e['fb_3_check']))
done()
