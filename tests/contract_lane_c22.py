"""Round 64, lane C: the petty cash box and the catering cancellation policy
(pettycash.js / monthbudget.js / autopilot.js / catercancel.js / caterhold.js / club.js vs their Go ports).

1. Petty cash: GET /petty-cash?month= (managers, accountants), POST /petty-cash/topup, POST /petty-cash/spend (with an
   optional receipt), PUT/DELETE /petty-cash/spend/:id (closed months refused), PUT/GET /petty-cash/spend/:id/receipt,
   POST /petty-cash/count (difference, a count sets the balance, alerted over $5), audits, spends in the monthly
   budgets (pettyCents), Needs you petty-receipts.
2. Catering cancellation policy: the catering_cancel_policy setting (validated), the policy text on the event invoice,
   the quote page and the invoice page; POST /catering-holds/:id/cancel (kept / to refund by the days left, released,
   audited, refunds through the existing refund), and POST /invoices/:id/cancel recording the same on invoices."""
import datetime, json, re
from contractlib import *
from tablekit import sqlite, pg

JN, JG = jarpath('/tmp/jc22_n'), jarpath('/tmp/jc22_g')
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '7392'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Ann Sample', 'role': 'staff', 'pin': '7391'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Lee Example', 'role': 'accountant', 'pin': '7394'}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro'}, jar=jar)

TODAY = call(N, 'GET', '/api/staff/petty-cash', jar=JN)[1]['today']
T = datetime.date.fromisoformat(TODAY)
D = lambda n: (T + datetime.timedelta(days=n)).isoformat()
CM = TODAY[:7]
PM = (T.replace(day=1) - datetime.timedelta(days=1)).isoformat()[:7]
EARLIER = D(-2) if D(-2)[:7] == CM else TODAY  # a past day this month, within the last 14 days

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def col(lab, sql):
    if lab == 'node': return [list(x.values())[0] for x in sqlite(sql)]
    v = pg(sql); return [x for x in v.split('\n') if x] if v else []
def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}')
IDS = ('id', 'holdId', 'createdAt', 'userId', 'acceptedAt', 'at', 'paymentId', 'doneAt', 'created_at', 'token', 'link', 'sent_at', 'accepted_at', 'paid_at')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    if isinstance(v, str):
        v = re.sub(r'https?://(localhost|127\.0\.0\.1):\d+', 'BASE', v)
        return re.sub(r'/(cpay|pay|quote|i)/[A-Za-z0-9_-]{16,}', r'/\1/TOKEN', v)
    return v

PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
POLICY = json.dumps([{'daysBefore': 14, 'keepPct': 50}, {'daysBefore': 30, 'keepPct': 0}, {'daysBefore': 0, 'keepPct': 100}])

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    MJ = jarpath(f'/tmp/jc22_{lab}_pat'); login(base, '7392', MJ)
    SJ = jarpath(f'/tmp/jc22_{lab}_ann'); login(base, '7391', SJ)
    AJ = jarpath(f'/tmp/jc22_{lab}_lee'); login(base, '7394', AJ)

    # ================= 1. petty cash =================
    r['empty'] = S('GET', '/petty-cash')
    r['roles'] = [C('GET', '/petty-cash', None, SJ)[0], C('GET', '/petty-cash', None, AJ)[0], C('GET', '/petty-cash', None, MJ)[0],
                  C('POST', '/petty-cash/topup', {'amountCents': 100}, SJ)[0], C('POST', '/petty-cash/topup', {'amountCents': 100}, AJ)[0],
                  C('POST', '/petty-cash/count', {'countedCents': 0}, SJ)[0], C('POST', '/petty-cash/spend', {'amountCents': 1, 'type': 'food', 'what': 'x'}, AJ)[0]]
    r['bad_month'] = [C('GET', f'/petty-cash?month={m}')[0] for m in ('2026-13', 'abc', '', '1999-12', f'{CM}&month={PM}')]
    r['bad_topup'] = [C('POST', '/petty-cash/topup', b) for b in ({}, {'amountCents': 0}, {'amountCents': 1.5}, {'amountCents': '100'}, {'amountCents': 10000001},
                                                                    {'amountCents': 100, 'note': 'x' * 201}, {'amountCents': 100, 'note': 5}, {'amountCents': True})]
    r['topup'] = S('POST', '/petty-cash/topup', {'amountCents': 20000, 'note': '  Opening float  '}, MJ)
    good = {'amountCents': 1250, 'type': 'food', 'what': 'Ice'}
    r['bad_spend'] = [C('POST', '/petty-cash/spend', {**good, **b}) for b in ({'type': None}, {'type': 'zzz'}, {'what': '  '}, {'what': 'w' * 81}, {'day': D(1)},
                                                                              {'day': 'abc'}, {'day': '2026-02-30'}, {'receipt': 'data:text/plain;base64,AAAA'},
                                                                              {'receipt': 'data:image/png;base64,AAAAAAAA'}, {'receipt': 5}, {'amountCents': -5}, {'note': 'n' * 201})]
    r['bad_rows'] = q(lab, "SELECT COUNT(*) FROM petty_cash WHERE kind = 'spend'")
    r['spend1'] = S('POST', '/petty-cash/spend', {**good, 'receipt': PNG, 'note': 'For the bar'})
    r['spend2'] = S('POST', '/petty-cash/spend', {'amountCents': 800, 'type': 'supplies', 'what': 'Paper towels', 'day': ''}, MJ)
    r['spend3'] = S('POST', '/petty-cash/spend', {'amountCents': 3000, 'type': 'repairs', 'what': 'Plumber', 'day': EARLIER})
    r['spend4'] = S('POST', '/petty-cash/spend', {'amountCents': 400, 'type': 'other', 'what': 'Stamps'})
    lst = C('GET', '/petty-cash')[1]['list']
    sp = {x['what']: x['id'] for x in lst if x['kind'] == 'spend'}
    r['needs1'] = sorted(strip((n['id'].split(':')[-1], n['severity'], n['title'], n['detail'], n['path'])) for n in C('GET', '/command/autopilot')[1]['needs'] if 'petty' in n['id'])
    r['receipt_put'] = [S('PUT', f"/petty-cash/spend/{sp['Paper towels']}/receipt", {'dataUrl': PNG}), C('PUT', f"/petty-cash/spend/{sp['Stamps']}/receipt", {'dataUrl': 'nope'}),
                        C('PUT', '/petty-cash/spend/999999/receipt', {'dataUrl': PNG}), C('PUT', f"/petty-cash/spend/{sp['Stamps']}/receipt", {'dataUrl': PNG}, SJ)[0]]
    g = C('GET', f"/petty-cash/spend/{sp['Ice']}/receipt")
    r['receipt_get'] = [g[0], C('GET', f"/petty-cash/spend/{sp['Stamps']}/receipt")[0], C('GET', f"/petty-cash/spend/{sp['Ice']}/receipt", None, AJ)[0],
                        C('GET', f"/petty-cash/spend/{sp['Ice']}/receipt", None, SJ)[0]]
    r['needs2'] = [n['id'].split(':')[-1] for n in C('GET', '/command/autopilot')[1]['needs'] if 'petty' in n['id']]
    r['edit'] = [S('PUT', f"/petty-cash/spend/{sp['Paper towels']}", {'amountCents': 900, 'what': 'Paper towels and soap', 'note': None}),
                 S('PUT', f"/petty-cash/spend/{sp['Stamps']}", {'type': 'supplies'}), C('PUT', f"/petty-cash/spend/{sp['Stamps']}", {'type': 'nope'}),
                 C('PUT', f"/petty-cash/spend/{sp['Stamps']}", {'day': D(2)}), C('PUT', '/petty-cash/spend/999999', {'amountCents': 5}),
                 C('PUT', f"/petty-cash/spend/{sp['Stamps']}", {'amountCents': 5}, SJ)[0]]
    r['view1'] = S('GET', '/petty-cash')
    # a count short by $2 (no alert), then over by $10 (alert); a count sets the balance
    bal = C('GET', '/petty-cash')[1]['balanceCents']
    r['count_bad'] = [C('POST', '/petty-cash/count', b) for b in ({}, {'countedCents': -1}, {'countedCents': 1.25}, {'countedCents': 10000001}, {'countedCents': '5'})]
    r['count1'] = S('POST', '/petty-cash/count', {'countedCents': bal - 200, 'note': 'Morning'})
    r['count2'] = S('POST', '/petty-cash/count', {'countedCents': bal - 200 + 1000})
    r['count3'] = S('POST', '/petty-cash/count', {'countedCents': bal + 800})
    r['after_count'] = S('POST', '/petty-cash/topup', {'amountCents': 5000})
    r['delete'] = [S('DELETE', f"/petty-cash/spend/{sp['Ice']}"), C('DELETE', f"/petty-cash/spend/{sp['Ice']}")[0], C('DELETE', f"/petty-cash/spend/{sp['Stamps']}", None, SJ)[0]]
    r['receipt_gone'] = q(lab, f"SELECT COUNT(*) FROM assets WHERE key = 'petty:{sp['Ice']}'")
    # closed month: a spend from last month can't be added, changed or removed
    own(lab, f"INSERT INTO petty_cash (id, kind, amount_cents, category, what, note, day, user_id) VALUES (994001, 'spend', 1500, 'drinks', 'Limes', '', '{PM}-15', 1)")
    r['prev'] = S('GET', f'/petty-cash?month={PM}')
    own(lab, f"INSERT INTO month_closes (month, closed_by, closed_by_name) VALUES ('{PM}', 1, 'Owner')")
    r['closed'] = [C('POST', '/petty-cash/spend', {**good, 'day': f'{PM}-20'}), C('PUT', '/petty-cash/spend/994001', {'amountCents': 1}),
                   C('PUT', f"/petty-cash/spend/{sp['Stamps']}", {'day': f'{PM}-20'}), C('DELETE', '/petty-cash/spend/994001')]
    r['view2'] = S('GET', '/petty-cash')
    r['view_acc'] = S('GET', '/petty-cash', None, AJ)
    # monthly budgets count petty cash spends
    C('PUT', '/budgets/monthly', {'repairs': 2000})
    bm = C('GET', '/budgets/monthly')[1]
    r['budgets'] = [(c['key'], c['spentCents'], c['pettyCents'], c['billsCents'], c['status']) for c in bm['categories']]
    r['budgets_prev'] = [(c['key'], c['pettyCents']) for c in C('GET', f'/budgets/monthly?month={PM}')[1]['categories'] if c['pettyCents']]
    r['audit_petty'] = col(lab, "SELECT action || ' | ' || detail FROM audit WHERE action LIKE 'petty.%' ORDER BY id")

    # ================= 2. catering cancellation policy =================
    bad = ['[]', 'x', '{"a":1}', json.dumps([{'daysBefore': i, 'keepPct': 0} for i in range(6)]), json.dumps([{'daysBefore': 3, 'keepPct': 0}, {'daysBefore': 3, 'keepPct': 50}]),
           json.dumps([{'daysBefore': 366, 'keepPct': 0}]), json.dumps([{'daysBefore': 3, 'keepPct': 101}]), json.dumps([{'daysBefore': 3, 'keepPct': 1.5}]),
           json.dumps([{'daysBefore': '3', 'keepPct': 1}]), json.dumps([5]), 'y' * 1001]
    r['policy_bad'] = [C('PUT', '/settings', {'catering_cancel_policy': v}) for v in bad]
    r['policy_default'] = C('GET', '/settings')[1].get('catering_cancel_policy', 'MISSING')
    # no policy: everything paid is to be refunded
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents, stock, low, active) VALUES (994001, 'C22 Rice', 'g', 0.3, 900000, 0, 1)")
    mk = lambda name, days, price: C('POST', '/catering-holds', {'name': name, 'eventDate': D(days), 'lines': [{'ingredientId': 994001, 'qty': 100}], 'clientName': 'Ann Sample'})[1]['id']
    pay = lambda hid, cents: C('POST', f'/catering-holds/{hid}/payments', {'amountCents': cents, 'method': 'Cash'})
    h0 = mk('C22 No policy lunch', 10, 0); C('PUT', f'/catering-holds/{h0}/price', {'priceCents': 50000}); pay(h0, 10000)
    r['inv_nopolicy'] = strip({k: C('GET', f'/catering-holds/{h0}/invoice')[1].get(k, 'MISSING') for k in ('cancelPolicyText', 'cancelled')})
    r['cancel_nopolicy'] = S('POST', f'/catering-holds/{h0}/cancel', {})
    r['policy_set'] = (lambda x: (x[0], x[1].get('catering_cancel_policy')))(C('PUT', '/settings', {'catering_cancel_policy': POLICY}))
    holds = {}
    for name, days, price, pays in [('C22 Far wedding', 40, 100000, [30000]), ('C22 Mid party', 20, 80000, [20000, 10000]), ('C22 Near lunch', 5, 60000, [25000]),
                                    ('C22 Unpaid dinner', 25, 40000, []), ('C22 Edge day', 14, 10000, [3333]), ('C22 Edge before', 13, 10000, [3333]),
                                    ('C22 Thirty', 30, 10000, [5000])]:
        hid = mk(name, days, price); C('PUT', f'/catering-holds/{hid}/price', {'priceCents': price})
        for p in pays: pay(hid, p)
        holds[name] = hid
    hm = holds['C22 Mid party']
    inv = C('GET', f'/catering-holds/{hm}/invoice')[1]
    tok = re.search(r'/quote/([A-Za-z0-9_-]+)', inv['quoteLink'] or '').group(1)
    r['inv_policy'] = strip({k: inv.get(k, 'MISSING') for k in ('cancelPolicyText', 'cancelled')})
    r['quote_before'] = strip({k: call(base, 'GET', f'/api/catering-quote/{tok}')[1].get(k, 'MISSING') for k in ('cancelPolicyText', 'cancelledText', 'event')})
    r['cancel_bad'] = [C('POST', f'/catering-holds/{hm}/cancel', {'reason': 'r' * 201}), C('POST', f'/catering-holds/{hm}/cancel', {'reason': 5}),
                       C('POST', '/catering-holds/999999/cancel', {}), C('POST', f'/catering-holds/{hm}/cancel', {}, SJ)[0]]
    r['cancels'] = {}
    for name, hid in holds.items():
        x = C('POST', f'/catering-holds/{hid}/cancel', {'reason': f'  Client changed plans ({name})  '} if name == 'C22 Mid party' else {}, MJ)
        r['cancels'][name] = (x[0], strip({k: x[1].get(k, 'MISSING') for k in ('status', 'cancel', 'cancelled', 'active', 'paidCents', 'owedCents')}))
    r['cancel_again'] = [C('POST', f"/catering-holds/{holds['C22 Far wedding']}/cancel", {}), C('POST', f"/catering-holds/{holds['C22 Mid party']}/release", {})]
    r['db_mid'] = col(lab, f"SELECT status || '|' || cancelled_on || '|' || cancel_reason || '|' || cancel_days_before || '|' || cancel_keep_pct || '|' || cancel_kept_cents || '|' || cancel_refund_cents FROM catering_holds WHERE id = {hm}")
    r['quote_after'] = strip({k: call(base, 'GET', f'/api/catering-quote/{tok}')[1].get(k, 'MISSING') for k in ('cancelPolicyText', 'cancelledText', 'event', 'canAccept', 'payLink')})
    # the refund goes through the existing refund on each payment (owners)
    mp = C('GET', f'/catering-holds/{hm}/invoice')[1]
    pays = [p['id'] for p in next(h for h in C('GET', '/catering-holds')[1]['done'] if h['id'] == hm)['payments']]
    r['refund1'] = (lambda x: (x[0], strip(x[1].get('cancelled')), strip(x[1].get('refund'))))(C('POST', f'/catering-holds/{hm}/payments/{pays[1]}/refund', {'amountCents': 10000, 'reason': 'Cancelled'}))
    r['refund2'] = (lambda x: (x[0], strip(x[1].get('cancelled'))))(C('POST', f'/catering-holds/{hm}/payments/{pays[0]}/refund', {'amountCents': 10000, 'reason': 'Cancelled'}))
    r['inv_after'] = strip({k: C('GET', f'/catering-holds/{hm}/invoice')[1].get(k, 'MISSING') for k in ('cancelPolicyText', 'cancelled', 'event', 'paidCents', 'balanceCents')})
    r['list_done'] = sorted((h['name'], h['status'], (h['cancelled'] or {}).get('text')) for h in C('GET', '/catering-holds')[1]['done'] if h['name'].startswith('C22'))
    r['audit_cancel'] = col(lab, "SELECT detail FROM audit WHERE action = 'catering.cancel' ORDER BY id")
    # invoices with a deposit (club.js)
    mki = lambda title, days, dep: C('POST', '/invoices', {'title': title, 'customerName': 'Pat Example', 'eventDate': D(days) if days is not None else '',
                                                            'lines': [{'name': 'Buffet', 'qty': 40, 'cents': 2500}], 'taxRate': 0, 'depositPct': dep})[1]['id']
    i1 = mki('C22 Gala', 20, 50); C('POST', f'/invoices/{i1}/send', {}); C('POST', f'/invoices/{i1}/payment', {'cents': 50000, 'method': 'cash'})
    C('POST', f'/invoices/{i1}/payment', {'cents': 10000, 'method': 'check'})
    i2 = mki('C22 No deposit', 3, 0); C('POST', f'/invoices/{i2}/send', {})
    i3 = mki('C22 No date', None, 25); C('POST', f'/invoices/{i3}/send', {}); C('POST', f'/invoices/{i3}/payment', {'cents': 5000, 'method': 'cash'})
    i4 = mki('C22 Paid', 3, 50); C('POST', f'/invoices/{i4}/send', {}); C('POST', f'/invoices/{i4}/payment', {'cents': 100000, 'method': 'card'})
    itok = lambda i: re.search(r'/i/([A-Za-z0-9_-]+)', next(x for x in C('GET', '/invoices')[1]['invoices'] if x['id'] == i)['link']).group(1)
    t1, t2 = itok(i1), itok(i2)
    PK = ('cancelPolicyText', 'cancelledText', 'status', 'depositCents', 'paidCents')
    r['pub_before'] = [strip({k: call(base, 'GET', f'/api/i/{t}')[1].get(k, 'MISSING') for k in PK}) for t in (t1, t2)]
    r['inv_cancel'] = [S('POST', f'/invoices/{i}/cancel', {}) for i in (i1, i2, i3, i4)] + [S('POST', f'/invoices/{i1}/cancel', {})]
    r['pub_after'] = [strip({k: call(base, 'GET', f'/api/i/{t}')[1].get(k, 'MISSING') for k in PK}) for t in (t1, t2)]
    r['inv_list'] = sorted((x['title'], x['status'], x.get('cancelledText', 'MISSING'), x.get('cancel_kept_cents', 'MISSING'), x.get('cancel_refund_cents', 'MISSING'))
                           for x in C('GET', '/invoices')[1]['invoices'] if x['title'].startswith('C22'))
    r['audit_inv'] = [re.sub(r'#\d+', '#N', d) for d in col(lab, "SELECT detail FROM audit WHERE action = 'invoice.cancel' ORDER BY id")]
    r['policy_clear'] = (lambda x: (x[0], x[1].get('catering_cancel_policy')))(C('PUT', '/settings', {'catering_cancel_policy': ''}))
    r['inv_cleared'] = C('GET', f'/catering-holds/{hm}/invoice')[1].get('cancelPolicyText', 'MISSING')

n, g = res['node'], res['go']
for k in n:
    d = diff(n[k], g[k])
    check(f'same: {k}', not d, d[:5] if d else '')
e = n
check('roles', e['roles'] == [403, 200, 200, 403, 403, 403, 403], e['roles'])
check('bad month', e['bad_month'] == [400] * 5, e['bad_month'])
check('bad topup', [x[0] for x in e['bad_topup']] == [400] * 8 and e['bad_topup'][0][1]['error'] == 'Give an amount from $0.01 to $100,000'
      and e['bad_topup'][5][1]['error'] == 'Keep the note under 200 characters', e['bad_topup'])
check('bad spend', [x[0] for x in e['bad_spend']] == [400] * 12 and [x[1]['error'] for x in e['bad_spend']][:9] == [
      'Pick what kind of spending it was', 'Pick what kind of spending it was', 'Say what it was for', 'Keep what it was for under 80 characters', "The day can't be in the future",
      'Pick the day it was spent', 'Pick the day it was spent', 'Upload a photo or a PDF', 'That file is not valid (max 1 MB)'] and e['bad_rows'] == 0, e['bad_spend'])
check('topup', e['topup'][0] == 200 and e['topup'][1]['note'] == 'Opening float' and e['topup'][1]['balanceCents'] == 20000 and e['topup'][1]['by'] == 'Pat Example', e['topup'])
check('spends', e['spend1'][1]['receipt'] is True and e['spend1'][1]['balanceCents'] == 18750 and e['spend1'][1]['typeLabel'] == 'Food'
      and e['spend2'][1]['day'] == TODAY and e['spend3'][1]['day'] == EARLIER and e['spend4'][1]['balanceCents'] == 20000 - 1250 - 800 - 3000 - 400, (e['spend1'], e['spend4']))
check('needs you: 3 without receipt', e['needs1'] == [['petty-receipts', 'info', '3 petty cash spends have no receipt', 'From the last 14 days. Add a photo of each receipt on the Petty cash page.', '/command/#sales/books']], e['needs1'])
check('receipt', e['receipt_put'][0][0] == 200 and e['receipt_put'][0][1]['receipt'] is True and e['receipt_put'][1][0] == 400 and e['receipt_put'][2][0] == 404
      and e['receipt_put'][3] == 403 and e['receipt_get'] == [200, 404, 200, 403] and e['needs2'] == [], (e['receipt_put'], e['receipt_get']))
check('edit', e['edit'][0][1]['amountCents'] == 900 and e['edit'][0][1]['what'] == 'Paper towels and soap' and e['edit'][1][1]['type'] == 'supplies'
      and [x[0] for x in e['edit'][2:5]] == [400, 400, 404] and e['edit'][5] == 403, e['edit'])
v1 = e['view1'][1]
check('view', v1['balanceCents'] == 20000 - 1250 - 900 - 3000 - 400 and v1['totals'] == {'toppedUpCents': 20000, 'spentCents': 5550, 'spends': 4, 'countDiffCents': 0}
      and [(t['key'], t['count'], t['cents']) for t in v1['byType']] == [('food', 1, 1250), ('supplies', 2, 1300), ('repairs', 1, 3000)] and v1['missingReceipts'] == 2, v1)
check('count', [x[0] for x in e['count_bad']] == [400] * 5 and e['count1'][1]['diffCents'] == -200 and e['count1'][1]['alerted'] is False
      and e['count2'][1]['diffCents'] == 1000 and e['count2'][1]['alerted'] is True and e['count3'][1]['diffCents'] == 0 and e['count3'][1]['balanceCents'] == 14450 + 800
      and e['after_count'][1]['balanceCents'] == 14450 + 800 + 5000, (e['count1'], e['count2'], e['count3']))
check('delete', e['delete'][0][0] == 200 and e['delete'][0][1]['balanceCents'] == 14450 + 800 + 5000 and e['delete'][1:] == [404, 403] and e['receipt_gone'] == 0, e['delete'])
check('closed month', [x[0] for x in e['closed']] == [409] * 4 and e['closed'][0][1]['error'].endswith('is closed. The owner can reopen it in Books.'), e['closed'])
check('budgets', ('repairs', 3000, 3000, 0, 'over') in e['budgets'] and ('supplies', 1300, 1300, 0, 'none') in e['budgets'] and e['budgets_prev'] == [('drinks', 1500)], (e['budgets'], e['budgets_prev']))
check('accountant view', e['view_acc'] == e['view2'], '')
check('audits', len(e['audit_petty']) == 13 and e['audit_petty'][0] == 'petty.topup | $200.00: Opening float' and 'petty.count | Counted $142.50, expected $144.50: short by $2.00 (Morning)' in e['audit_petty'], e['audit_petty'])
check('policy refused', all(x[0] == 400 for x in e['policy_bad']) and e['policy_default'] == '', e['policy_bad'])
check('no policy: refund all', e['inv_nopolicy'] == {'cancelPolicyText': None, 'cancelled': None} and e['cancel_nopolicy'][1]['cancel']['keptCents'] == 0
      and e['cancel_nopolicy'][1]['cancel']['refundCents'] == 10000 and e['cancel_nopolicy'][1]['cancelled']['text'].endswith(': $0.00 kept, $100.00 to refund'), e['cancel_nopolicy'])
TXT = 'Cancel 30+ days before: full refund of the deposit. 14–29 days: half kept. Under 14 days: deposit kept.'
check('policy text', e['policy_set'] == (200, POLICY) and e['inv_policy']['cancelPolicyText'] == TXT and e['quote_before']['cancelPolicyText'] == TXT, e['inv_policy'])
check('cancel refusals', [x[0] for x in e['cancel_bad'][:3]] == [400, 400, 404] and e['cancel_bad'][3] == 403, e['cancel_bad'])
cs = {k: (v[1]['cancel']['keepPct'], v[1]['cancel']['keptCents'], v[1]['cancel']['refundCents']) for k, v in e['cancels'].items()}
check('cancel splits', cs == {'C22 Far wedding': (0, 0, 30000), 'C22 Mid party': (50, 10000, 20000), 'C22 Near lunch': (100, 25000, 0), 'C22 Unpaid dinner': (50, 0, 0),
                              'C22 Edge day': (50, 1667, 1666), 'C22 Edge before': (100, 3333, 0), 'C22 Thirty': (0, 0, 5000)}, cs)
check('cancel released', all(v[0] == 200 and v[1]['status'] == 'released' for v in e['cancels'].values()) and [x[0] for x in e['cancel_again']] == [409, 409], e['cancel_again'])
check('cancel messages', e['cancels']['C22 Mid party'][1]['cancel']['message'] == 'The event is cancelled. Keep $100.00 and refund $200.00: use Refund on the payments below.'
      and e['cancels']['C22 Near lunch'][1]['cancel']['message'] == 'The event is cancelled. The $250.00 paid is kept under your cancellation policy.', e['cancels'])
check('quote page after', e['quote_after']['cancelledText'] and e['quote_after']['cancelledText'].endswith(': $100.00 kept, $200.00 to refund') and e['quote_after']['canAccept'] is False, e['quote_after'])
check('refunds', e['refund1'][1]['refundLeftCents'] == 10000 and 'still to refund' in e['refund1'][1]['text'] and e['refund2'][1]['refundLeftCents'] == 0
      and e['refund2'][1]['text'].endswith('$100.00 kept, $200.00 refunded'), (e['refund1'], e['refund2']))
check('db', e['db_mid'] == [f'released|{TODAY}|Client changed plans (C22 Mid party)|20|50|10000|20000'], e['db_mid'])
check('audit cancel', f'C22 Mid party ({D(20)}): cancelled 20 days before, $100.00 kept, $200.00 to refund: Client changed plans (C22 Mid party)' in e['audit_cancel'], e['audit_cancel'])
ic = e['inv_cancel']
check('invoice cancel', ic[0][1]['cancel']['keptCents'] == 25000 and ic[0][1]['cancel']['refundCents'] == 35000 and ic[1][1]['cancel']['paidCents'] == 0
      and ic[2][1]['cancel']['keepPct'] == 100 and ic[2][1]['cancel']['keptCents'] == 5000 and ic[3][1] == {'ok': True, 'cancel': None} and ic[4][1] == {'ok': True, 'cancel': None}, ic)
check('invoice pages', e['pub_before'][0]['cancelPolicyText'] == TXT and e['pub_before'][1]['cancelPolicyText'] is None and e['pub_after'][0]['cancelledText'].endswith(': $250.00 kept, $350.00 to refund'), e['pub_after'])
check('invoice audits', e['audit_inv'] == ['#N: $250.00 kept, $350.00 to refund', '#N', '#N: $50.00 kept, $0.00 to refund', '#N', '#N'], e['audit_inv'])
check('policy cleared', e['policy_clear'] == (200, '') and e['inv_cleared'] is None, e['policy_clear'])
done()
