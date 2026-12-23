"""Lane C round 2, Node vs Go:
1. recipescale.js vs recipescale.go: catering orders count what is already on order (subtractOnOrder). Only supplier orders
   that were sent and not received yet count, and only what is still to come in on each line. The plain shopping list
   shows what is on order too.
2. watchreports.js vs watchreports_trend.go: one person month by month (GET /watch-reports/staff/:id/trend)."""
import re, datetime
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jlc2_n', '/tmp/jlc2_g'
login(N, '8642', JN); login(G, '8642', JG)
STAFF = [('Ann Sample', 'staff', '5941'), ('Pat Example', 'staff', '5942'), ('Lee Example', 'manager', '5943')]
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in STAFF:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)

def own(lab, sql):
    if lab == 'node': return sqlite(sql)
    return pg(sql)
def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

DROP = {'id', 'poId', 'po_id', 'created_at', 'sent_at', 'sentAt', 'received_at', 'created_by', 'userId'}
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in DROP}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    return v

now = datetime.datetime.now(datetime.UTC).replace(tzinfo=None)
def month_back(n, day=15):
    i = now.year * 12 + now.month - 1 - n
    return f'{i // 12}-{i % 12 + 1:02d}-{day:02d} 12:00:00'

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    J = {}
    for name, role, pin in STAFF:
        J[name.split()[0]] = f'/tmp/jlc2_{lab}_{pin}'; login(base, pin, J[name.split()[0]])

    # ================= 1. catering: count what is already on order =================
    own(lab, "INSERT INTO suppliers (id, name, active) VALUES (952401, 'C2 Farm', 1), (952402, 'C2 Dairy', 1)")
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents, stock, supplier_id) VALUES"
             " (952501, 'C2 Flour', 'g', 0.2, 1000, 952401), (952502, 'C2 Milk', 'ml', 0.15, NULL, 952402), (952503, 'C2 Eggs', 'each', 30, 10, 952401),"
             " (952504, 'C2 Butter', 'g', 1.5, 0, 952402), (952505, 'C2 Sugar', 'g', 0.3, NULL, NULL), (952506, 'C2 Salt', 'g', 0.1, NULL, 952402)")
    own(lab, "INSERT INTO menu_items (id, name, category, price_cents) VALUES (952601, 'C2 Pancakes', 'C2 Brunch', 1100), (952602, 'C2 Cake', 'C2 Desserts', 900)")
    r.append(C('PUT', '/recipes/952601', {'lines': [{'ingredientId': 952501, 'qty': 400}, {'ingredientId': 952502, 'qty': 600}, {'ingredientId': 952503, 'qty': 3}]}))
    r.append(C('PUT', '/recipes/952602', {'lines': [{'ingredientId': 952501, 'qty': 300}, {'ingredientId': 952504, 'qty': 200}, {'ingredientId': 952505, 'qty': 250}]}))
    LINES = [{'itemId': 952601, 'portions': 10}, {'itemId': 952602, 'portions': 4}]   # flour 5200 g, milk 6000 ml, eggs 30, butter 800 g, sugar 1000 g

    def po(sup, lines):
        st, d = C('POST', '/purchase-orders', {'supplierId': sup, 'lines': [{'ingredientId': i, 'qty': qty} for i, qty in lines]})
        return d['id']
    sent1 = po(952401, [(952501, 2000), (952503, 12)])      # sent: 2000 g flour and 12 eggs to come
    sent2 = po(952402, [(952502, 1500), (952504, 300)])     # sent, then part of the milk already counted in by hand
    draft = po(952401, [(952501, 9000)])                    # a draft is not ordered yet
    recv = po(952402, [(952502, 9000)])                     # received: already in stock
    canc = po(952401, [(952503, 500)])                      # cancelled
    other = po(952402, [(952506, 50)])                      # sent, but only for an ingredient these dishes do not use: never listed
    for x in (sent1, sent2, recv, other):
        r.append(C('POST', f'/purchase-orders/{x}/send', {})[0])
    r.append(C('POST', f'/purchase-orders/{canc}/cancel', {})[0])
    lid = q(lab, f"SELECT id FROM po_lines WHERE po_id = {recv}")
    r.append(C('POST', f'/purchase-orders/{recv}/receive', {'lines': [{'lineId': lid, 'qty': 9000, 'costCents': 0.15}]})[0])
    own(lab, f"UPDATE po_lines SET received_qty = 400 WHERE po_id = {sent2} AND ingredient_id = 952502")
    own(lab, f"UPDATE po_lines SET received_qty = 999 WHERE po_id = {sent2} AND ingredient_id = 952504")   # more than ordered: nothing left to come
    own(lab, f"UPDATE purchase_orders SET sent_at = '2026-01-02 10:00:00' WHERE id IN ({sent1}, {sent2}, {other})")

    # the plain shopping list shows what is on order
    r.append(strip(C('POST', '/recipes/scale', {'lines': LINES})))
    # left out: works as before (onOrder null, nothing counted)
    r.append(strip(C('POST', '/recipes/scale/order', {'name': 'Ann Sample brunch', 'lines': LINES})))
    # on order only
    r.append(strip(C('POST', '/recipes/scale/order', {'subtractOnOrder': True, 'lines': LINES})))
    # on hand and on order
    r.append(strip(C('POST', '/recipes/scale/order', {'subtractOnHand': True, 'subtractOnOrder': True, 'name': 'Both', 'lines': LINES})))
    # small: everything covered by what is on order
    r.append(strip(C('POST', '/recipes/scale/order', {'subtractOnOrder': True, 'lines': [{'itemId': 952601, 'portions': 1}]})))
    r.append(strip(C('POST', '/recipes/scale/order', {'subtractOnOrder': False, 'subtractOnHand': True, 'lines': [{'itemId': 952601, 'portions': 1}]})))
    # the drafts just made are not "on order" either
    r.append(strip(C('POST', '/recipes/scale/order', {'subtractOnOrder': True, 'lines': [{'itemId': 952602, 'portions': 2}]})))
    r.append(C('POST', '/recipes/scale/order', {'subtractOnOrder': 'yes', 'lines': LINES}))
    r.append(C('POST', '/recipes/scale/order', {'subtractOnOrder': True, 'lines': LINES}, J['Ann'])[0])
    r.append(q(lab, "SELECT COUNT(*) n FROM purchase_orders WHERE status = 'draft'"))

    # ================= 2. one person month by month =================
    for sql in ("UPDATE orders SET created_by = NULL, customer_id = NULL", "DELETE FROM void_log", "DELETE FROM refunds"):
        own(lab, sql)
    C('POST', '/menu', {'name': 'C2 Plate', 'category': 'C2', 'price_cents': 1000})
    item = q(lab, "SELECT id FROM menu_items WHERE name = 'C2 Plate'")
    O = lambda j, extra=None: C('POST', '/orders', {'items': [{'itemId': item, 'qty': 2}], 'customerName': 'C2', **(extra or {})}, j)[1]['id']
    uid = {n.split()[0]: q(lab, f"SELECT id FROM users WHERE name = '{n}'") for n, _, _ in STAFF}

    # this month: Ann rings six with 10% off, Pat six plain, Lee six and comps three
    ann_now = [O(J['Ann'], {'discountPct': 10}) for _ in range(6)]
    pat_now = [O(J['Pat']) for _ in range(6)]
    lee_now = [O(J['Lee']) for _ in range(6)]
    for o in lee_now[:3]: r.append(C('POST', f'/orders/{o}/comp', {'amountCents': 500, 'reason': 'quality'}, J['Lee'])[0])
    # two months back: Ann rings six plain, Pat four with 10% off (Pat stands out that month)
    ann_old = [O(J['Ann']) for _ in range(6)]
    pat_old = [O(J['Pat'], {'discountPct': 10}) for _ in range(4)]
    for o in ann_old + pat_old:
        own(lab, f"UPDATE orders SET created_at = '{month_back(2)}' WHERE id = {o}")
    # last month: Ann rang nothing, but a refund she did then still shows (no share without sales)
    r.append(C('POST', f'/orders/{ann_now[0]}/pay', {'method': 'cash'}, J['Ann'])[0])
    r.append(C('POST', f'/orders/{ann_now[0]}/refund', {'amountCents': 300, 'reason': 'Cold food'}, J['Lee'])[0])
    own(lab, f"UPDATE refunds SET user_id = {uid['Ann']}, at = '{month_back(1)}'")
    # a void in five months back by Lee (beyond a 3-month view)
    v = O(J['Lee'])
    r.append(C('POST', f'/orders/{v}/void', {'reason': 'mistake'}, J['Lee'])[0])
    own(lab, f"UPDATE void_log SET at = '{month_back(5)}' WHERE order_id = {v}")
    own(lab, f"UPDATE orders SET created_at = '{month_back(5)}' WHERE id = {v}")

    for who in ('Ann', 'Pat', 'Lee'):
        r.append(strip(C('GET', f'/watch-reports/staff/{uid[who]}/trend')))
    r.append(strip(C('GET', f"/watch-reports/staff/{uid['Lee']}/trend?months=3")))
    r.append(strip(C('GET', f"/watch-reports/staff/{uid['Pat']}/trend?months=24")))
    for qs in ('months=0', 'months=abc', 'months=99', 'months=1', 'months=-4', 'months=2.7'):
        d = C('GET', f"/watch-reports/staff/{uid['Ann']}/trend?{qs}")[1]
        r.append((d['months'], len(d['trend'])))
    r.append(strip(C('GET', '/watch-reports/staff/99999999/trend?months=2')))
    r.append(C('GET', f"/watch-reports/staff/{uid['Ann']}/trend", j=J['Ann'])[0])
    r.append(C('GET', '/watch-reports/staff/abc/trend')[0])

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))

R = res['node']
k = 2 + 4 + 1 + 1   # recipes (2), sends (4), cancel, receive; then the plain list
shop = {s['name']: s for s in R[k][1]['shopping']}
check('shopping list: flour 2000 g on order (draft not counted)', shop['C2 Flour']['onOrder'] == 2000, shop['C2 Flour'])
check('shopping list: milk 1100 ml still to come (received one not counted)', shop['C2 Milk']['onOrder'] == 1100, shop['C2 Milk'])
check('shopping list: butter fully counted in, nothing to come', shop['C2 Butter']['onOrder'] == 0, shop['C2 Butter'])
plain = R[k + 1][1]
check('left out: nothing counted', plain['subtractOnOrder'] is False and plain['countedOrders'] == [] and
      all(l['onOrder'] is None for o in plain['orders'] for l in o['lines']), plain)
oo = R[k + 2][1]
lines = {l['name']: l for o in oo['orders'] for l in o['lines']}
check('on order: flour ordered 5200 - 2000', lines['C2 Flour']['qty'] == 3200 and lines['C2 Flour']['onOrder'] == 2000, lines['C2 Flour'])
check('on order: eggs 30 - 12', lines['C2 Eggs']['qty'] == 18, lines['C2 Eggs'])
check('on order: milk 6000 - 1100', lines['C2 Milk']['qty'] == 4900, lines['C2 Milk'])
check('on order: two sent orders counted', len(oo['countedOrders']) == 2 and [c['supplier'] for c in oo['countedOrders']] == ['C2 Farm', 'C2 Dairy'], oo['countedOrders'])
check('note says what is on order was used', oo['orders'][0]['notes'] == 'For catering: catering order (after using what is already on order)', oo['orders'])
both_ = R[k + 3][1]
check('both: note names both', both_['orders'][0]['notes'] == 'For catering: Both (after using what is on hand and what is already on order)', both_['orders'])
fl = [l for o in both_['orders'] for l in o['lines'] if l['name'] == 'C2 Flour'][0]
check('both: flour 5200 - 1000 on hand - 2000 on order', fl['qty'] == 2200, fl)
sm = R[k + 4][1]
check('small: all covered by what is on order', sorted(x['name'] for x in sm['covered']) == ['C2 Eggs', 'C2 Flour', 'C2 Milk'] and sm['orders'] == [], sm)
sh = R[k + 5][1]
check('on hand only: all covered (milk has stock since the order came in)', sh['orders'] == [] and len(sh['covered']) == 3 and sh['subtractOnOrder'] is False, sh)
dr = R[k + 6][1]
check('drafts made earlier are not counted as on order', [l['name'] for o in dr['orders'] for l in o['lines']] == ['C2 Butter'] and
      [c['supplier'] for c in dr['countedOrders']] == ['C2 Farm'], dr)
check('bad subtractOnOrder refused', R[k + 7][0] == 400, R[k + 7])
check('staff cannot make catering orders', R[k + 8] == 403, R[k + 8])

T = [x for x in R if isinstance(x, (tuple, list)) and len(x) == 2 and isinstance(x[1], dict) and 'trend' in x[1]]
ann, pat, lee = T[0][1], T[1][1], T[2][1]
check('twelve months, oldest first, current month partial', len(ann['trend']) == 12 and ann['trend'][-1]['partial'] and not ann['trend'][0]['partial'], ann['trend'][-1])
check('Ann stands out for discounts this month', ann['trend'][-1]['discount']['flag'] and ann['trend'][-1]['flagged'], ann['trend'][-1])
last = ann['trend'][-2]
check('a month with a refund but no sales has no share', not last['hasSales'] and last['refund']['count'] == 1 and last['refund']['pct'] is None, last)
check('empty month: no share, team share still shown', ann['trend'][0]['discount']['pct'] is None and ann['trend'][0]['salesCents'] == 0, ann['trend'][0])
check('Pat stood out two months back', pat['trend'][-3]['discount']['flag'] and pat['flaggedMonths'] == 1, pat['trend'][-3])
check('Lee: comps this month', lee['trend'][-1]['comp']['count'] == 3, lee['trend'][-1])
check('Lee: the old void is in the 12-month view', lee['trend'][-6]['void']['count'] == 1, lee['trend'][-6])
check('staff cannot see the trend', R[-2] == 403, R[-2])
done()
