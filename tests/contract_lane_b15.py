"""Round 57, lane B: what supplier price rises do to the menu, a cheaper supplier for the same item, and stuck refunds
(pricecreep.js / refundstuck.js / autopilot.js vs their Go ports).

1. GET /suppliers/price-creep: per flagged supplier menuItems / menuCount (menu items whose recipe uses an item that went
   up: cost per plate before and now, extra per plate, menu price, margin before and now; inactive items and items
   without a recipe left out; price 0 -> no margin), top-level menuHit (across flagged suppliers, added up, with the
   supplier names), per item cheaper {supplierId, name, unitCents, lastOn} (lowest price another supplier was paid in
   the period or the last 180 days) and per supplier cheaperCount. The round 55/56 fields stay as they were.
2. GET /refunds/stuck and POST /refunds/stuck/:id/resolve: refund_attempts rows are written straight into each
   server's database (pending over 2 minutes, failed with no clear answer, plus ones that are not stuck); `what` for a
   catering deposit, a ticket, a booking deposit, a payment's own description and an unknown payment; owners resolve
   (refunded records a catering refund / marks a booking deposit refunded; not_refunded marks it failed with a clear
   answer), managers only look; Needs you."""
import datetime, re
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jb15l2_n', '/tmp/jb15l2_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '6983'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Ann Sample', 'role': 'staff', 'pin': '6984'}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro', 'tax_rate': '0'}, jar=jar)
MJ, SJ = {}, {}
for lab, base in [('node', N), ('go', G)]:
    MJ[lab] = f'/tmp/jb15l2_{lab}_pat'; login(base, '6983', MJ[lab])
    SJ[lab] = f'/tmp/jb15l2_{lab}_ann'; login(base, '6984', SJ[lab])

NOW = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0)
AGO = lambda days, minutes=0: (NOW - datetime.timedelta(days=days, minutes=minutes)).strftime('%Y-%m-%d %H:%M:%S')

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('createdAt',)
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v

def stuck_view(v, mins):
    """The stuck list with since/minutes checked against when the rows were written, then blanked."""
    out = dict(v); rows = []
    for x in v.get('stuck', []):
        y = dict(x); m = mins.get(x['id'])
        y['minutes_ok'] = m is not None and m <= x['minutes'] <= m + 2
        y['since_ok'] = bool(TS.match(x['since'])); y.pop('minutes'); y.pop('since')
        rows.append(y)
    out['stuck'] = rows
    return out

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))

    # ================= 1. price creep: menu impact and cheaper elsewhere =================
    own(lab, "INSERT INTO suppliers (id, name, active) VALUES (990101, 'B15 Fresh Farms', 1), (990102, 'B15 Valley Produce', 1), (990103, 'B15 Dairy Co', 1)")
    own(lab, """INSERT INTO ingredients (id, name, unit, cost_cents, stock, low, active, supplier_id) VALUES
      (990111, 'B15 Tomatoes', 'lb', 260, 0, 0, 1, 990101), (990112, 'B15 Basil', 'bunch', 150, 0, 0, 1, 990101),
      (990113, 'B15 Cream', 'qt', 400, 0, 0, 1, 990103), (990114, 'B15 Butter', 'lb', 130, 0, 0, 1, 990103)""")
    pos = [(990151, 990101, 60), (990152, 990101, 10), (990153, 990102, 200), (990154, 990102, 150), (990155, 990102, 40), (990156, 990102, 20),
           (990157, 990103, 50), (990158, 990103, 5)]
    own(lab, 'INSERT INTO purchase_orders (id, supplier_id, status, created_at, received_at) VALUES '
        + ', '.join(f"({i}, {s}, 'received', '{AGO(d + 1)}', '{AGO(d)}')" for i, s, d in pos))
    lines = [(990151, 990111, 20, 200), (990151, 990112, 10, 100), (990152, 990111, 20, 260), (990152, 990112, 10, 150),
             (990153, 990111, 20, 100), (990154, 990111, 20, 190), (990155, 990111, 20, 230), (990156, 990111, 20, 210),
             (990157, 990113, 10, 400), (990157, 990114, 10, 100), (990158, 990113, 10, 400), (990158, 990114, 10, 130)]
    own(lab, 'INSERT INTO po_lines (po_id, ingredient_id, qty, cost_cents, received_qty) VALUES ' + ', '.join(f'({p}, {g}, {qy}, {c}, {qy})' for p, g, qy, c in lines))
    own(lab, """INSERT INTO menu_items (id, name, category, price_cents, active) VALUES (990201, 'B15 Margherita', 'Pizza', 1400, 1),
      (990202, 'B15 Tomato soup', 'Soup', 900, 1), (990203, 'B15 Plain cream', 'Sides', 500, 1), (990204, 'B15 Old special', 'Pizza', 1200, 0),
      (990205, 'B15 Free side', 'Sides', 0, 1), (990206, 'B15 No recipe', 'Sides', 700, 1)""")
    own(lab, """INSERT INTO item_recipes (item_id, ingredient_id, qty) VALUES (990201, 990111, 0.5), (990201, 990112, 0.2), (990201, 990113, 0.1),
      (990202, 990111, 1), (990202, 990113, 0.25), (990202, 990114, 0.5), (990203, 990113, 1), (990204, 990111, 1), (990205, 990111, 0.1)""")
    r['pc90'] = S('GET', '/suppliers/price-creep?days=90')
    r['pc30'] = S('GET', '/suppliers/price-creep?days=30')
    r['pc_mgr'] = S('GET', '/suppliers/price-creep', j=MJ[lab])[0]
    r['pc_staff'] = C('GET', '/suppliers/price-creep', j=SJ[lab])[0]
    C('PUT', '/settings', {'price_creep_pct': '0'})
    r['pc_off'] = (lambda y: (y['menuHit'], [(s['name'], s['flagged'], s['menuItems'], s['menuCount'], s['cheaperCount']) for s in y['suppliers']]))(S('GET', '/suppliers/price-creep')[1])
    C('PUT', '/settings', {'price_creep_pct': '5'})

    # ================= 2. stuck refunds =================
    r['rs_empty'] = C('GET', '/refunds/stuck')
    # a catering event with a card deposit
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents, stock, low, active) VALUES (990121, 'B15 Rice', 'g', 0.3, 30000, 0, 1)")
    TODAY = C('GET', '/catering-holds')[1]['today']
    EV = (datetime.date.fromisoformat(TODAY) + datetime.timedelta(days=15)).isoformat()
    h = C('POST', '/catering-holds', {'name': 'B15 Garden wedding', 'eventDate': EV, 'lines': [{'ingredientId': 990121, 'qty': 100}], 'clientName': 'Ann Sample'})[1]['id']
    C('PUT', f'/catering-holds/{h}/price', {'priceCents': 80000})
    C('POST', f'/catering-holds/{h}/payments', {'amountCents': 20000, 'paidOn': TODAY, 'method': 'card'})
    C('POST', f'/catering-holds/{h}/payments', {'amountCents': 10000, 'paidOn': TODAY, 'method': 'card'})
    hp = q(lab, f'SELECT MIN(id) FROM catering_hold_payments WHERE hold_id = {h}')
    hp2 = q(lab, f'SELECT MAX(id) FROM catering_hold_payments WHERE hold_id = {h}')
    own(lab, "INSERT INTO payments (id, kind, amount_cents, method, status, label, meta, provider, refund_ref) VALUES "
        "(990311, 'catering', 20000, 'card', 'paid', 'B15', '{}', 'stripe', 'stripe:pi_b15cat'), "
        "(990312, 'ticket', 2500, 'card', 'paid', 'B15', '{}', 'square', 'square:sq_b15tk'), "
        "(990313, 'gift', 1500, 'paypal', 'paid', 'B15', '{}', 'paypal', 'paypal:PP_b15gift'), "
        "(990314, 'catering', 10000, 'card', 'paid', 'B15', '{}', 'stripe', 'stripe:pi_b15cat2')")
    own(lab, "UPDATE payments SET descr = 'B15 Gift card for Pat Example' WHERE id = 990313")
    own(lab, f'UPDATE catering_hold_payments SET payment_id = 990311 WHERE id = {hp}')
    own(lab, f'UPDATE catering_hold_payments SET payment_id = 990314 WHERE id = {hp2}')
    own(lab, "INSERT INTO events (id, title, starts_local, capacity, price_cents) VALUES (990321, 'B15 Jazz night', '2027-02-10 19:00', 20, 2500)")
    own(lab, "INSERT INTO tickets (id, event_id, code, name, qty, status, payment_id) VALUES (990331, 990321, 'B15TKA', 'Ann Sample', 1, 'cancelled', 990312)")
    own(lab, "INSERT INTO customers (id, name, email, pw_hash) VALUES (990341, 'Pat Example', 'pat.b15@example.com', 'x')")
    own(lab, "INSERT INTO bookings (id, customer_id, start_local, deposit_cents, deposit_status, deposit_pi) VALUES (990351, 990341, '2027-02-11 18:30', 2000, 'paid', 'stripe:pi_b15book')")
    att = [  # id, ref, cents, status, unsure, error, minutes ago
        (990401, 'stripe:pi_b15cat', 5000, 'pending', 0, None, 10),
        (990402, 'square:sq_b15tk', 2500, 'failed', 1, 'The card processor did not answer.', 30),
        (990403, 'paypal:PP_b15gift', 1500, 'pending', 0, None, 1),
        (990404, 'stripe:pi_b15orphan', 700, 'failed', 1, 'No answer', 50),
        (990405, 'stripe:pi_b15orphan', 700, 'done', 1, None, 45),
        (990406, 'stripe:pi_b15book', 2000, 'failed', 1, 'Timed out', 20),
        (990407, 'stripe:pi_b15clear', 900, 'failed', 0, 'This charge has already been refunded.', 15),
        (990408, 'stripe:pi_b15lost', 300, 'pending', 0, None, 25),
        (990409, 'stripe:pi_b15cat2', 10000, 'failed', 1, 'No answer', 12)]
    own(lab, 'INSERT INTO refund_attempts (id, ref, amount_cents, status, unsure, idem_key, error, created_at, updated_at) VALUES '
        + ', '.join(f"({i}, '{ref}', {c}, '{st}', {u}, 'bh-rf-{i}-x', {lit(e)}, '{AGO(0, m + 5)}', '{AGO(0, m)}')" for i, ref, c, st, u, e, m in att))
    MINS = {a[0]: a[6] for a in att}
    r['rs_list'] = (lambda y: (y[0], stuck_view(y[1], MINS)))(C('GET', '/refunds/stuck'))
    r['rs_mgr'] = (lambda y: (y[0], stuck_view(y[1], MINS)))(C('GET', '/refunds/stuck', j=MJ[lab]))
    r['rs_staff'] = C('GET', '/refunds/stuck', j=SJ[lab])
    r['rs_anon'] = call(base, 'GET', '/api/staff/refunds/stuck')[0]
    ap = C('GET', '/command/autopilot')[1]
    r['rs_needs'] = [{k: n[k] for k in ('id', 'severity', 'title', 'detail', 'path')} for n in ap.get('needs', []) if 'refunds-stuck' in n['id']]
    # resolving
    r['rv_mgr'] = C('POST', '/refunds/stuck/990401/resolve', {'outcome': 'refunded'}, j=MJ[lab])
    r['rv_bad'] = C('POST', '/refunds/stuck/990401/resolve', {'outcome': 'maybe'})
    r['rv_none'] = C('POST', '/refunds/stuck/990401/resolve', {})
    r['rv_badid'] = C('POST', '/refunds/stuck/abc/resolve', {'outcome': 'refunded'})
    r['rv_404'] = C('POST', '/refunds/stuck/999991/resolve', {'outcome': 'refunded'})
    r['rv_fresh'] = C('POST', '/refunds/stuck/990403/resolve', {'outcome': 'refunded'})
    r['rv_clear'] = C('POST', '/refunds/stuck/990407/resolve', {'outcome': 'refunded'})
    r['rv_old'] = C('POST', '/refunds/stuck/990404/resolve', {'outcome': 'refunded'})
    r['rv_long'] = C('POST', '/refunds/stuck/990401/resolve', {'outcome': 'refunded', 'note': 'x' * 301})[0]
    r['rv_cat'] = (lambda y: (y[0], stuck_view(y[1], MINS)))(C('POST', '/refunds/stuck/990401/resolve', {'outcome': 'refunded', 'note': '  Seen in the Stripe dashboard  '}))
    r['rv_cat_again'] = C('POST', '/refunds/stuck/990401/resolve', {'outcome': 'refunded'})
    r['rv_cat_rows'] = q(lab, f"SELECT group_concat(amount_cents || ' ' || how || ' ' || reason, ' | ') FROM (SELECT * FROM catering_hold_refunds WHERE hold_id = {h} ORDER BY id) x")
    r['rv_cat_paid'] = (lambda x: (x.get('refundedCents'), x.get('paidCents')))(next(x for x in (lambda d: d['holds'] + d['done'])(C('GET', '/catering-holds')[1]) if x['id'] == h))
    # the second catering payment: more than is left of it to refund -> marked, nothing recorded
    own(lab, f"INSERT INTO catering_hold_refunds (hold_id, payment_id, amount_cents, reason, how, refunded_on) VALUES ({h}, {hp2}, 5000, 'Earlier', 'manual', '{TODAY}')")
    r['rv_cat2'] = (lambda y: (y[0], y[1]['recorded'], y[1]['message'], y[1]['count']))(C('POST', '/refunds/stuck/990409/resolve', {'outcome': 'refunded'}))
    r['rv_tk'] = (lambda y: (y[0], y[1]['ok'], y[1]['outcome'], y[1]['recorded'], y[1]['message'], y[1]['count']))(C('POST', '/refunds/stuck/990402/resolve', {'outcome': 'not_refunded', 'note': 'Not in Square'}))
    r['rv_book'] = (lambda y: (y[0], y[1]['recorded'], y[1]['message'], y[1]['count'], y[1]['text']))(C('POST', '/refunds/stuck/990406/resolve', {'outcome': 'refunded'}))
    r['rv_book_db'] = q(lab, 'SELECT deposit_status FROM bookings WHERE id = 990351')
    r['rv_lost'] = (lambda y: (y[0], y[1]['recorded'], y[1]['message'], y[1]['count'], y[1]['text'], y[1]['stuck']))(C('POST', '/refunds/stuck/990408/resolve', {'outcome': 'not_refunded'}))
    r['rv_rows'] = q(lab, "SELECT group_concat(id || ' ' || status || ' ' || unsure || ' ' || COALESCE(error, '-'), ' | ') FROM (SELECT * FROM refund_attempts ORDER BY id) x")
    r['rv_audit'] = q(lab, "SELECT group_concat(detail, ' | ') FROM (SELECT detail FROM audit WHERE action = 'refund.resolve' ORDER BY id) x")
    r['rs_after'] = C('GET', '/refunds/stuck')
    r['rs_needs_after'] = [n['id'] for n in C('GET', '/command/autopilot')[1].get('needs', []) if 'refunds-stuck' in n['id']]
    # a pending row 3 minutes old counts; a stale one gets the stuck answer, a fresh one doesn't
    own(lab, f"UPDATE refund_attempts SET status = 'pending', unsure = 0, error = NULL, updated_at = '{AGO(0, 3)}' WHERE id = 990403")
    r['rs_3min'] = (lambda y: (y[0], y[1]['count'], [(x['id'], x['what'], x['provider'], x['unsure'], x['error']) for x in y[1]['stuck']]))(C('GET', '/refunds/stuck'))
    own(lab, f"UPDATE refund_attempts SET updated_at = '{AGO(0, 0)}' WHERE id = 990403")
    r['rs_fresh'] = C('GET', '/refunds/stuck')[1]['count']

keys = list(res['node'])
for k in keys:
    check(f'{k}: same answer', res['node'][k] == res['go'].get(k), (res['node'][k], res['go'].get(k)))
check('same steps', set(res['node']) == set(res['go']))

e = res['node']
p90 = e['pc90'][1]
sup = {s['name']: s for s in p90['suppliers']}
ff, vp, dc = sup['B15 Fresh Farms'], sup['B15 Valley Produce'], sup['B15 Dairy Co']
check('price creep: old fields kept', e['pc90'][0] == 200 and ff['flagged'] and dc['flagged'] and not vp['flagged']
      and all(k in ff for k in ('supplierId', 'name', 'items', 'compared', 'upCount', 'avgPct', 'extraCentsPerMonth', 'flagged', 'text', 'lines', 'alertedAt'))
      and set(p90) == {'days', 'thresholdPct', 'flagged', 'suppliers', 'menuHit'}, list(p90))
tom = next(l for l in ff['lines'] if l['name'] == 'B15 Tomatoes')
bas = next(l for l in ff['lines'] if l['name'] == 'B15 Basil')
check('cheaper: lowest other supplier in the last 180 days', tom['cheaper'] == {'supplierId': 990102, 'name': 'B15 Valley Produce', 'unitCents': 190, 'lastOn': AGO(150)[:10]}
      and bas['cheaper'] is None and ff['cheaperCount'] == 1, (tom['cheaper'], bas['cheaper'], ff['cheaperCount']))
check('cheaper: only for items that went up', all(l['cheaper'] is None for l in vp['lines'] + dc['lines']) and vp['cheaperCount'] == 0 and dc['cheaperCount'] == 0, (vp['lines'], dc['lines']))
check('menu: per flagged supplier', ff['menuCount'] == 3 and ff['menuItems'] == [
    {'itemId': 990202, 'name': 'B15 Tomato soup', 'priceCents': 900, 'beforeCents': 365, 'nowCents': 425, 'extraCentsPerPlate': 60, 'marginBeforePct': 59.4, 'marginNowPct': 52.8},
    {'itemId': 990201, 'name': 'B15 Margherita', 'priceCents': 1400, 'beforeCents': 160, 'nowCents': 200, 'extraCentsPerPlate': 40, 'marginBeforePct': 88.6, 'marginNowPct': 85.7},
    {'itemId': 990205, 'name': 'B15 Free side', 'priceCents': 0, 'beforeCents': 20, 'nowCents': 26, 'extraCentsPerPlate': 6, 'marginBeforePct': None, 'marginNowPct': None}], ff['menuItems'])
check('menu: second supplier', dc['menuCount'] == 1 and dc['menuItems'] == [
    {'itemId': 990202, 'name': 'B15 Tomato soup', 'priceCents': 900, 'beforeCents': 410, 'nowCents': 425, 'extraCentsPerPlate': 15, 'marginBeforePct': 54.4, 'marginNowPct': 52.8}], dc['menuItems'])
check('menu: not flagged -> none', vp['menuItems'] == [] and vp['menuCount'] == 0, vp['menuItems'])
check('menuHit: added up across suppliers', p90['menuHit'] == [
    {'itemId': 990202, 'name': 'B15 Tomato soup', 'priceCents': 900, 'beforeCents': 350, 'nowCents': 425, 'extraCentsPerPlate': 75, 'marginBeforePct': 61.1, 'marginNowPct': 52.8, 'suppliers': ['B15 Fresh Farms', 'B15 Dairy Co']},
    {'itemId': 990201, 'name': 'B15 Margherita', 'priceCents': 1400, 'beforeCents': 160, 'nowCents': 200, 'extraCentsPerPlate': 40, 'marginBeforePct': 88.6, 'marginNowPct': 85.7, 'suppliers': ['B15 Fresh Farms']},
    {'itemId': 990205, 'name': 'B15 Free side', 'priceCents': 0, 'beforeCents': 20, 'nowCents': 26, 'extraCentsPerPlate': 6, 'marginBeforePct': None, 'marginNowPct': None, 'suppliers': ['B15 Fresh Farms']}], p90['menuHit'])
check('price creep: 30 days', e['pc30'][0] == 200 and e['pc30'][1]['menuHit'] == [], e['pc30'][1].get('menuHit'))
check('price creep: managers, not staff', e['pc_mgr'] == 200 and e['pc_staff'] == 403, (e['pc_mgr'], e['pc_staff']))
check('price creep off: no menu', e['pc_off'][0] == [] and all(x[2] == [] and x[3] == 0 for x in e['pc_off'][1]) and any(x[4] == 1 for x in e['pc_off'][1]), e['pc_off'])

check('stuck: none at first', e['rs_empty'] == (200, {'stuck': [], 'count': 0, 'text': 'No refunds are stuck.'}), e['rs_empty'])
L = e['rs_list']
T3 = "4 refunds have no clear answer from the card company yet. Check them in the provider's dashboard before trying again."
row = lambda i, ref, what, c, prov, unsure, error: {'id': i, 'ref': ref, 'what': what, 'amountCents': c, 'provider': prov, 'unsure': unsure, 'error': error, 'minutes_ok': True, 'since_ok': True}
check('stuck: the list', L == (200, {'count': 5, 'text': T3.replace('4 refunds', '5 refunds'), 'stuck': [
    row(990402, 'square:sq_b15tk', 'Ticket #990331 for B15 Jazz night', 2500, 'square', True, 'The card processor did not answer.'),
    row(990408, 'stripe:pi_b15lost', 'Card payment', 300, 'stripe', False, None),
    row(990406, 'stripe:pi_b15book', 'Booking deposit for 2027-02-11 18:30', 2000, 'stripe', True, 'Timed out'),
    row(990409, 'stripe:pi_b15cat2', 'Catering payment for B15 Garden wedding', 10000, 'stripe', True, 'No answer'),
    row(990401, 'stripe:pi_b15cat', 'Catering deposit for B15 Garden wedding', 5000, 'stripe', False, None)]}), L)
check('stuck: managers see it, staff and signed out do not', e['rs_mgr'] == L and e['rs_staff'][0] == 403 and e['rs_anon'] == 401, (e['rs_staff'], e['rs_anon']))
check('stuck: Needs you', e['rs_needs'] == [{'id': 'main:refunds-stuck', 'severity': 'soon', 'title': '5 refunds have no clear answer yet',
      'detail': T3.replace('4 refunds', '5 refunds') + ' Then mark each one refunded or not refunded.', 'path': '/command/#store/stuckref'}], e['rs_needs'])
check('resolve: owners only', e['rv_mgr'][0] == 403, e['rv_mgr'])
check('resolve: bad input', e['rv_bad'][0] == 400 and e['rv_none'][0] == 400 and e['rv_badid'][0] == 400 and e['rv_long'] == 400, (e['rv_bad'], e['rv_none'], e['rv_badid']))
check('resolve: not found / not stuck', e['rv_404'] == (404, {'error': 'Not found'}) and e['rv_fresh'] == (409, {'error': 'This refund is still going. Wait a couple of minutes.'})
      and e['rv_clear'] == (409, {'error': 'This refund already has an answer.'}) and e['rv_old'] == (409, {'error': 'This refund already has an answer.'}), (e['rv_404'], e['rv_fresh'], e['rv_clear'], e['rv_old']))
cat = e['rv_cat'][1]
check('resolve: catering refunded and recorded', e['rv_cat'][0] == 200 and cat['ok'] is True and cat['outcome'] == 'refunded' and cat['recorded'] is True
      and cat['message'] == 'Marked as refunded. The $50.00 refund is recorded for Catering deposit for B15 Garden wedding.' and cat['count'] == 4
      and [x['id'] for x in cat['stuck']] == [990402, 990408, 990406, 990409], cat)
check('resolve: once', e['rv_cat_again'] == (409, {'error': 'This refund already has an answer.'}), e['rv_cat_again'])
check('resolve: catering refund row', e['rv_cat_rows'] == '5000 card Seen in the Stripe dashboard', e['rv_cat_rows'])
check('resolve: more than is left -> nothing recorded', e['rv_cat2'] == (200, False, 'Marked as refunded. Nothing else to record for Catering payment for B15 Garden wedding.', 3), e['rv_cat2'])
check('resolve: not refunded', e['rv_tk'] == (200, True, 'not_refunded', False, 'Marked as not refunded. You can try the $25.00 refund again.', 2), e['rv_tk'])
check('resolve: booking deposit', e['rv_book'] == (200, True, 'Marked as refunded. The $20.00 refund is recorded for Booking deposit for 2027-02-11 18:30.', 1,
      "1 refund has no clear answer from the card company yet. Check it in the provider's dashboard before trying again.") and e['rv_book_db'] == 'refunded', (e['rv_book'], e['rv_book_db']))
check('resolve: last one', e['rv_lost'] == (200, False, 'Marked as not refunded. You can try the $3.00 refund again.', 0, 'No refunds are stuck.', []), e['rv_lost'])
check('resolve: attempts', e['rv_rows'] == '990401 done 0 - | 990402 failed 0 Checked: not refunded | 990403 pending 0 - | 990404 failed 1 No answer | 990405 done 1 - | '
      '990406 done 1 - | 990407 failed 0 This charge has already been refunded. | 990408 failed 0 Checked: not refunded | 990409 done 1 -', e['rv_rows'])
check('resolve: audit', e['rv_audit'] == 'Catering deposit for B15 Garden wedding: $50.00 refunded, checked with the card company: Seen in the Stripe dashboard | '
      'Catering payment for B15 Garden wedding: $100.00 refunded, checked with the card company | Ticket #990331 for B15 Jazz night: $25.00 not refunded, checked with the card company: Not in Square | '
      'Booking deposit for 2027-02-11 18:30: $20.00 refunded, checked with the card company | Card payment: $3.00 not refunded, checked with the card company', e['rv_audit'])
check('stuck: none after', e['rs_after'] == (200, {'stuck': [], 'count': 0, 'text': 'No refunds are stuck.'}) and e['rs_needs_after'] == [], (e['rs_after'], e['rs_needs_after']))
check('stuck: pending over 2 minutes counts, a fresh one does not', e['rs_3min'] == (200, 1, [(990403, 'B15 Gift card for Pat Example', 'paypal', False, None)]) and e['rs_fresh'] == 0, (e['rs_3min'], e['rs_fresh']))
done()
