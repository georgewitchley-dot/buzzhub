"""Round 59, lane C: supplier scorecard, "What changed" on the client's quote page, and a supplier's answer to a price
question recorded as agreed prices with over-contract deliveries flagged (supplierscore.js / quoteseen.js / back.js /
caterhold.js / autopilot.js vs their Go ports).

1. GET /suppliers/scorecard?days=: short deliveries, price rises (price creep), score and reasons, worst first, the note
   about late deliveries, days clamped to 30-365, managers only.
2. The quote page records what the client saw; a change shows changes / changesText next time (and keeps showing for 7
   days), accepting resets it, signed-in staff are not recorded, the event shows quoteViewedOn / quoteViews.
3. GET /suppliers/price-questions, POST /suppliers/price-questions/:id/answer (checks, contracts made per "until" day,
   once only, audit), the receive answer flags lines over the agreed price, Needs you, the contract's overcharges.
The price question rows are put in the database directly (no email needed)."""
import datetime, re
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jc17_n', '/tmp/jc17_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '6982'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Ann Sample', 'role': 'staff', 'pin': '5139'}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro', 'tax_rate': '8.25', 'price_creep_pct': '5'}, jar=jar)
JAR, SJ = {}, {}
for lab, base in [('node', N), ('go', G)]:
    JAR[lab] = f'/tmp/jc17_{lab}_pat'; login(base, '6982', JAR[lab])
    SJ[lab] = f'/tmp/jc17_{lab}_ann'; login(base, '5139', SJ[lab])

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

TS = re.compile(r'^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}')
IDS = ('id', 'holdId', 'createdAt', 'userId', 'contractId', 'lineId', 'poId', 'at')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    if isinstance(v, str):
        v = re.sub(r'https?://(localhost|127\.0\.0\.1):\d+', 'BASE', v)
        v = re.sub(r'/(cpay|pay|quote)/[A-Za-z0-9_-]{16,}', r'/\1/TOKEN', v)
        v = re.sub(r'main:over-contract-\d+', 'main:over-contract-PO', v)
        return v
    return v

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    pj, sj = JAR[lab], SJ[lab]

    # ================= 1. supplier scorecard =================
    own(lab, "INSERT INTO suppliers (id, name, email, active) VALUES (981701, 'C17 Fresh Farms', 'farm@example.com', 1), (981702, 'C17 Dairy Co', NULL, 1), (981703, 'C17 Bakery', NULL, 1)")
    own(lab, """INSERT INTO ingredients (id, name, unit, cost_cents, stock, low, active, supplier_id) VALUES (981711, 'C17 Tomatoes', 'lb', 230, 0, 0, 1, 981701),
      (981712, 'C17 Onions', 'lb', 100, 0, 0, 1, 981701), (981713, 'C17 Milk', 'gal', 300, 0, 0, 1, 981702), (981714, 'C17 Bread', 'each', 250, 0, 0, 1, 981703)""")
    pos = [(981721, 981701, 60), (981722, 981701, 40), (981723, 981701, 10), (981724, 981702, 50), (981725, 981702, 20), (981726, 981703, 31), (981727, 981703, 20)]
    own(lab, 'INSERT INTO purchase_orders (id, supplier_id, status, created_at, received_at) VALUES '
        + ', '.join(f"({i}, {s}, 'received', '{AGO(d + 1)}', '{AGO(d)}')" for i, s, d in pos))
    lines = [(981721, 981711, 30, 200, 30), (981721, 981712, 20, 100, 20), (981722, 981711, 30, 215, 25), (981722, 981712, 20, 100, 20),
             (981723, 981711, 30, 230, 30), (981723, 981712, 20, 110, 12),
             (981724, 981713, 10, 300, 10), (981725, 981713, 10, 290, 10),
             (981726, 981714, 40, 250, 40), (981727, 981714, 40, 250, 0)]
    own(lab, 'INSERT INTO po_lines (po_id, ingredient_id, qty, cost_cents, received_qty) VALUES ' + ', '.join(f'({p}, {g}, {qy}, {c}, {rq})' for p, g, qy, c, rq in lines))
    r['sc'] = S('GET', '/suppliers/scorecard')
    r['sc_30'] = (lambda y: (y[0], y[1]['days'], [(s['name'], s['orders'], s['score']) for s in y[1]['suppliers']]))(C('GET', '/suppliers/scorecard?days=30'))
    r['sc_clamp'] = [C('GET', f'/suppliers/scorecard?days={d}')[1]['days'] for d in ('5', '9999', 'x', '120')]
    r['sc_mgr'] = call(base, 'GET', '/api/staff/suppliers/scorecard', jar=pj)[0]
    r['sc_staff'] = call(base, 'GET', '/api/staff/suppliers/scorecard', jar=sj)[0]
    r['sc_anon'] = call(base, 'GET', '/api/staff/suppliers/scorecard')[0]

    # ================= 2. "What changed" on the quote page =================
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents, stock, low, active) VALUES (981731, 'C17 Rice', 'g', 0.3, 30000, 0, 1)")
    LN = [{'ingredientId': 981731, 'qty': 100}]
    h = C('POST', '/catering-holds', {'name': 'C17 Smith wedding', 'eventDate': D(20), 'lines': LN, 'clientName': 'Ann Sample', 'clientEmail': 'ann@example.com'})[1]['id']
    C('PUT', f'/catering-holds/{h}/price', {'priceCents': 120000})
    tok = re.search(r'/quote/([A-Za-z0-9_-]+)', C('GET', f'/catering-holds/{h}/invoice')[1]['quoteLink']).group(1)
    P = lambda m='GET', b=None, j=None: (lambda x: (x[0], strip(x[1])))(call(base, m, f'/api/catering-quote/{tok}' + ('/accept' if m == 'POST' else ''), b, jar=j))
    pick = lambda y: (y[0], y[1].get('changes'), y[1].get('changesText'), y[1].get('totalCents'))
    hold = lambda: next(x for x in (lambda d: d['holds'] + d['done'])(C('GET', '/catering-holds')[1]) if x['id'] == h)
    seen = lambda: (lambda x: (x['quoteViewedOn'] == TODAY, x['quoteViewedOn'] is None, x['quoteViews']))(hold())
    r['qv_before'] = seen()
    r['qv_staff_first'] = pick(P('GET', None, jar))
    r['qv_staff_not_kept'] = seen()
    r['qv_first'] = pick(P())
    r['qv_after_first'] = seen()
    r['qv_same'] = pick(P())
    # the owner changes the price, the service charge, the tax and the date
    C('PUT', f'/catering-holds/{h}/price', {'priceCents': 135000})
    r['qv_staff_sees'] = pick(P('GET', None, pj))
    r['qv_change'] = pick(P())
    r['qv_change_again'] = pick(P())
    r['qv_views'] = seen()
    own(lab, f"UPDATE catering_quote_views SET changed_at = '{AGO(8)}' WHERE hold_id = {h}")
    r['qv_after_week'] = pick(P())
    own(lab, f"UPDATE catering_quote_views SET changed_at = '{AGO(1)}' WHERE hold_id = {h}")
    r['qv_within_week'] = pick(P())[1] != []
    # several things at once, measured from what the client last saw
    r['qv_service_set'] = C('PUT', f'/catering-holds/{h}/client', {'servicePct': 18, 'addTax': True})[0]
    r['qv_many'] = pick(P())
    r['qv_accept'] = pick(P('POST', {'name': 'Ann Sample', 'agree': True}))
    r['qv_after_accept'] = pick(P())
    C('PUT', f'/catering-holds/{h}/price', {'priceCents': 140000})
    r['qv_since_accept'] = pick(P())
    r['qv_hold'] = seen()
    r['qv_rows'] = q(lab, f'SELECT views FROM catering_quote_views WHERE hold_id = {h}')

    # ================= 3. the supplier's answer =================
    own(lab, f"""INSERT INTO supplier_price_questions (id, supplier_id, asked_on, to_email, subject, body, items) VALUES
      (981741, 981701, '{D(-3)}', 'farm@example.com', 'A question about our prices', 'Hello C17 Fresh Farms, ...', 2),
      (981742, 981701, '{D(-20)}', 'farm@example.com', 'A question about our prices', 'Hello again', 1)""")
    r['pq_list'] = S('GET', '/suppliers/price-questions')
    A = lambda b, i=981741, j=jar: (lambda x: (x[0], strip(x[1])))(call(base, 'POST', f'/api/staff/suppliers/price-questions/{i}/answer', b, jar=j))
    r['pa_404'] = A({'answer': 'x'}, 981799)
    r['pa_empty'] = A({'answer': '  '})
    r['pa_none'] = A({})
    r['pa_dup'] = A({'answer': 'ok', 'prices': [{'ingredientId': 981711, 'agreedCents': 210}, {'ingredientId': 981711, 'agreedCents': 200}]})
    r['pa_bad_ing'] = A({'answer': 'ok', 'prices': [{'ingredientId': 981799, 'agreedCents': 210}]})
    r['pa_bad_day'] = A({'answer': 'ok', 'prices': [{'ingredientId': 981711, 'agreedCents': 210, 'until': '2026-02-30'}]})
    r['pa_past'] = A({'answer': 'ok', 'prices': [{'ingredientId': 981711, 'agreedCents': 210, 'until': TODAY}]})
    r['pa_neg'] = A({'answer': 'ok', 'prices': [{'ingredientId': 981711, 'agreedCents': -1}]})[0]
    r['pa_staff'] = A({'answer': 'ok'}, 981741, sj)[0]
    r['pa_ok'] = A({'answer': 'They will hold tomatoes at $2.10 until the end of next month, onions at $1.00 for a year.',
                    'prices': [{'ingredientId': 981711, 'agreedCents': 210, 'until': D(40)}, {'ingredientId': 981712, 'agreedCents': 100}]}, 981741, pj)
    r['pa_twice'] = A({'answer': 'again'})
    r['pa_plain'] = A({'answer': 'They said no.'}, 981742)
    r['pq_list2'] = S('GET', '/suppliers/price-questions')
    r['pa_audit'] = q(lab, "SELECT group_concat(detail, ' | ') FROM (SELECT detail FROM audit WHERE action = 'supplier.price_answer' ORDER BY id) x")
    r['pa_contracts'] = q(lab, f"SELECT group_concat(c.title || ' ' || c.starts_on || ' ' || c.ends_on || ' ' || c.notice_days || ' ' || p.ingredient_id || ' ' || CAST(p.cents AS INTEGER), ' | ') FROM (SELECT * FROM supplier_contracts ORDER BY ends_on, id) c JOIN contract_prices p ON p.contract_id = c.id WHERE c.supplier_id = 981701")
    # a later delivery charged more than agreed
    po = C('POST', '/purchase-orders', {'supplierId': 981701, 'lines': [{'ingredientId': 981711, 'qty': 10, 'costCents': 230}, {'ingredientId': 981712, 'qty': 5, 'costCents': 100}]})[1]
    rc = C('POST', f"/purchase-orders/{po['id']}/receive", {'lines': [{'lineId': po['lines'][0]['id'], 'qty': 10, 'costCents': 240}, {'lineId': po['lines'][1]['id'], 'qty': 5, 'costCents': 100.4}]})
    r['rc_over'] = (rc[0], strip(rc[1]))
    po2 = C('POST', '/purchase-orders', {'supplierId': 981701, 'lines': [{'ingredientId': 981711, 'qty': 4, 'costCents': 200}]})[1]
    r['rc_ok'] = C('POST', f"/purchase-orders/{po2['id']}/receive", {'lines': [{'lineId': po2['lines'][0]['id'], 'qty': 4, 'costCents': 205}]})
    po3 = C('POST', '/purchase-orders', {'supplierId': 981702, 'lines': [{'ingredientId': 981713, 'qty': 4, 'costCents': 400}]})[1]
    r['rc_other'] = C('POST', f"/purchase-orders/{po3['id']}/receive", {'lines': [{'lineId': po3['lines'][0]['id'], 'qty': 4, 'costCents': 400}]})
    ap = C('GET', '/command/autopilot')[1]
    r['rc_needs_id'] = [strip(n['id']) for n in ap.get('needs', []) if 'over-contract' in n['id']]
    r['rc_needs'] = [strip({k: n[k] for k in ('id', 'severity', 'title', 'detail', 'path')}) for n in ap.get('needs', []) if 'over-contract' in n['id']]
    own(lab, f"UPDATE purchase_orders SET received_at = '{AGO(8)}' WHERE id = {po['id']}")
    r['rc_needs_old'] = [n['id'] for n in C('GET', '/command/autopilot')[1].get('needs', []) if 'over-contract' in n['id']]
    own(lab, f"UPDATE purchase_orders SET received_at = '{AGO(0, 1)}' WHERE id = {po['id']}")
    ct = C('GET', '/supplier-contracts')[1]
    r['rc_contract'] = [(c['title'], c['status'], c['overCents'], [(o['ingredient'], o['paidCents'], o['agreedCents'], o['overCents']) for o in c['overcharges']])
                        for c in ct['contracts'] if c['supplierId'] == 981701]
    r['sc_after'] = (lambda y: [(s['name'], s['score'], s['reasons']) for s in y['suppliers']])(C('GET', '/suppliers/scorecard')[1])

keys = list(res['node'])
for k in keys:
    check(f'{k}: same answer', res['node'][k] == res['go'].get(k), (res['node'][k], res['go'].get(k)))
check('same steps', set(res['node']) == set(res['go']))

NOTE = 'Late deliveries are not counted: no order in this period has an expected delivery date.'
for lab in ('node', 'go'):
    e = res[lab]
    sc = e['sc'][1]
    check(f'{lab} scorecard: note, worst first', e['sc'][0] == 200 and sc['note'] == NOTE and sc['lateCounted'] is False and sc['days'] == 90
          and [s['name'] for s in sc['suppliers']] == ['C17 Fresh Farms', 'C17 Bakery', 'C17 Dairy Co'], sc)
    ff = sc['suppliers'][0]
    check(f'{lab} scorecard: short deliveries and price rises', ff['orders'] == 3 and ff['lines'] == 6 and ff['shortOrders'] == 2 and ff['shortLines'] == 2 and ff['shortPct'] == 33.3
          and ff['shortCents'] == 5*215 + 8*110 and ff['upCount'] == 2 and ff['compared'] == 2 and ff['avgPct'] == 13.8 and ff['score'] == 100 - 33 - 41
          and ff['reasons'] == ['2 of 3 deliveries short', 'prices up 14% (2 items)'] and ff['text'] == 'C17 Fresh Farms: 26 out of 100. 2 of 3 deliveries short, prices up 14% (2 items).', ff)
    bk, dc = sc['suppliers'][1], sc['suppliers'][2]
    check(f'{lab} scorecard: nothing received counts as short', bk['shortOrders'] == 1 and bk['score'] == 75 and bk['reasons'] == ['1 of 2 deliveries short'] and bk['avgPct'] is None, bk)
    check(f'{lab} scorecard: prices down', dc['score'] == 100 and dc['reasons'] == ['no short deliveries, prices down 3%'] and dc['text'] == 'C17 Dairy Co: 100 out of 100. No short deliveries, prices down 3%.', dc)
    check(f'{lab} scorecard: days', e['sc_30'] == (200, 30, [('C17 Bakery', 1, 50), ('C17 Fresh Farms', 1, 50), ('C17 Dairy Co', 1, 100)]) and e['sc_clamp'] == [30, 365, 90, 120], (e['sc_30'], e['sc_clamp']))
    check(f'{lab} scorecard: managers', (e['sc_mgr'], e['sc_staff'], e['sc_anon']) == (200, 403, 401), (e['sc_mgr'], e['sc_staff'], e['sc_anon']))

    check(f'{lab} quote: nothing seen yet; staff not recorded', e['qv_before'] == (False, True, 0) and e['qv_staff_first'] == (200, [], None, 120000) and e['qv_staff_not_kept'] == (False, True, 0), (e['qv_before'], e['qv_staff_first']))
    check(f'{lab} quote: first look kept', e['qv_first'] == (200, [], None, 120000) and e['qv_after_first'] == (True, False, 1) and e['qv_same'] == (200, [], None, 120000), (e['qv_first'], e['qv_after_first']))
    CH = [{'what': 'Price', 'was': '$1,200.00', 'now': '$1,350.00'}, {'what': 'Total', 'was': '$1,200.00', 'now': '$1,350.00'}]
    CT = 'Price: was $1,200.00, now $1,350.00. Total: was $1,200.00, now $1,350.00.'
    check(f'{lab} quote: staff see the change without recording', e['qv_staff_sees'] == (200, CH, CT, 135000), e['qv_staff_sees'])
    check(f'{lab} quote: the client sees what changed, and still on the next look', e['qv_change'] == (200, CH, CT, 135000) and e['qv_change_again'] == (200, CH, CT, 135000) and e['qv_views'] == (True, False, 4), (e['qv_change'], e['qv_views']))
    check(f'{lab} quote: shown for 7 days', e['qv_after_week'] == (200, [], None, 135000) and e['qv_within_week'] is True, e['qv_after_week'])
    many = e['qv_many']
    check(f'{lab} quote: several changes', e['qv_service_set'] == 200 and many[0] == 200 and [c['what'] for c in many[1]] == ['Service charge', 'Sales tax', 'Total']
          and many[1][0] == {'what': 'Service charge', 'was': 'None', 'now': '$243.00 (18%)'} and many[1][1]['was'] == 'None' and many[1][2]['was'] == '$1,350.00', many)
    check(f'{lab} quote: accepting clears it; the next change is from what was accepted', e['qv_accept'][0] == 200 and e['qv_accept'][1] == [] and e['qv_after_accept'][1] == []
          and [c['what'] for c in e['qv_since_accept'][1]] == ['Price', 'Service charge', 'Sales tax', 'Total'] and e['qv_since_accept'][1][0] == {'what': 'Price', 'was': '$1,350.00', 'now': '$1,400.00'}, e['qv_since_accept'])
    check(f'{lab} quote: the event shows the last look', e['qv_hold'] == (True, False, 9) and e['qv_rows'] == 9, (e['qv_hold'], e['qv_rows']))

    pl = e['pq_list'][1]
    check(f'{lab} price questions listed', e['pq_list'][0] == 200 and pl['open'] == 2 and [x['askedOn'] for x in pl['questions']][:2] == [D(-20), D(-3)], pl)
    check(f'{lab} answer: checks', e['pa_404'] == (404, {'error': 'Not found'}) and e['pa_empty'] == (400, {'error': 'answer: Write down what they said'}) and e['pa_none'][0] == 400
          and e['pa_dup'] == (400, {'error': 'Each item once'}) and e['pa_bad_ing'] == (400, {'error': 'Pick items from your ingredients'})
          and e['pa_bad_day'] == (400, {'error': 'Pick a valid date'}) and e['pa_past'] == (400, {'error': 'The agreed price has to last past today'}) and e['pa_neg'] == 400 and e['pa_staff'] == 403,
          (e['pa_404'], e['pa_empty'], e['pa_none'], e['pa_dup'], e['pa_bad_ing'], e['pa_bad_day'], e['pa_past'], e['pa_neg'], e['pa_staff']))
    ok_ = e['pa_ok'][1]
    check(f'{lab} answer saved as agreed prices', e['pa_ok'][0] == 200 and ok_['text'] == "Saved. 2 agreed prices are now on C17 Fresh Farms's contracts. A delivery charged more than that is flagged."
          and [(c['endsOn'], c['count']) for c in ok_['contracts']] == [(D(40), 1), (D(365), 1)] and ok_['question']['answered'] is True and ok_['question']['answeredBy'] == 'Pat Example'
          and [(p['name'], p['agreedCents'], p['until']) for p in ok_['question']['prices']] == [('C17 Tomatoes', 210, D(40)), ('C17 Onions', 100, D(365))], ok_)
    check(f'{lab} answer: once', e['pa_twice'] == (409, {'error': 'Their answer is already recorded. Change the agreed prices on the Supplier contracts page.'}), e['pa_twice'])
    check(f'{lab} answer without prices', e['pa_plain'][0] == 200 and e['pa_plain'][1]['text'] == 'Saved.' and e['pa_plain'][1]['contracts'] == [] and e['pq_list2'][1]['open'] == 0, e['pa_plain'])
    md = datetime.date.fromisoformat(D(-3)); asked = f"{['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][md.month-1]} {md.day}"
    check(f'{lab} answer: audited, contracts', e['pa_audit'] == 'C17 Fresh Farms: answer recorded, 2 agreed prices | C17 Fresh Farms: answer recorded'
          and e['pa_contracts'] == f'Agreed prices (asked {asked}) {TODAY} {D(40)} 14 981711 210 | Agreed prices (asked {asked}) {TODAY} {D(365)} 14 981712 100', (e['pa_audit'], e['pa_contracts']))
    rc = e['rc_over']
    md = datetime.date.fromisoformat(D(40)); until = f"{['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][md.month-1]} {md.day}"
    check(f'{lab} receive: over the agreed price flagged', rc[0] == 200 and rc[1]['ok'] is True and len(rc[1]['overContract']) == 1
          and rc[1]['overContract'][0]['ingredient'] == 'C17 Tomatoes' and rc[1]['overContract'][0]['overCents'] == 300
          and rc[1]['overContractText'] == f'1 item costs more than the agreed price, $3.00 extra on this delivery. C17 Tomatoes: charged $2.40 / lb, agreed $2.10 / lb until {until}.', rc)
    check(f'{lab} receive: under or other supplier plain', e['rc_ok'] == (200, {'ok': True}) and e['rc_other'] == (200, {'ok': True}), (e['rc_ok'], e['rc_other']))
    check(f'{lab} receive: Needs you for 7 days', e['rc_needs'] == [{'severity': 'soon', 'title': 'C17 Fresh Farms charged more than agreed',
          'detail': rc[1].get('overContractText', '') + ' See Purchasing, Supplier contracts.', 'path': '/command/#store/suppliers'}] and e['rc_needs_id'] == ['main:over-contract-PO'] and e['rc_needs_old'] == [], (e['rc_needs'], e['rc_needs_old']))
    check(f'{lab} the contract lists the overcharge', [x[3] for x in e['rc_contract']] == [[('C17 Tomatoes', 240, 210, 300)], []], e['rc_contract'])
done()
