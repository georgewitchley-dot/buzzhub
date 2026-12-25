"""Round 58, lane A: the old sales tax page's refund column (desk.js / desk.go), catering tax at the rate in effect on the
event day in the monthly report (salestax.js / salestax.go), and the sales tax filing reminder (taxfiling.js /
taxfiling.go).
- GET /sales-tax (owners) now counts refunds (the refunds table's `at`) in the month they were given, with refunded sales
  and refunded tax worked out from each refund's order (refund x order tax / order total, rounded), and a note. Months
  with only refunds are listed too.
- GET /reports/sales-tax: catering tax at the rate in effect on the event day (settings_history); invoices keep today's.
- Settings sales_tax_filing (off | monthly | quarterly | yearly) and sales_tax_due_day (1-28, default 20). GET
  /reports/sales-tax/periods, POST /reports/sales-tax/filed {period} (owners), POST /reports/sales-tax/remind-check
  (owners) runs the "sales tax reminder" job now; Needs you item salestax-<period>."""
import re, datetime
from contractlib import *
from tablekit import sqlite, pg, raw

JN, JG = '/tmp/ja16_n', '/tmp/ja16_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '7162'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Ann Sample', 'role': 'staff', 'pin': '7161'}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro', 'pay_handles_enabled': '0'}, jar=jar)

TODAY = call(N, 'GET', '/api/staff/catering-holds', jar=JN)[1]['today']
def addm(m, n):
    k = int(m[:4]) * 12 + int(m[5:7]) - 1 + n
    return f'{k // 12}-{k % 12 + 1:02d}'
CM = TODAY[:7]; PM1 = addm(CM, -1); PM2 = addm(CM, -2); PM3 = addm(CM, -3)
DAY = int(TODAY[8:10])

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}Z?$')
IDS = ('id', 'holdId', 'createdAt', 'userId', 'at')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    if isinstance(v, str): return re.sub(r'https?://(localhost|127\.0\.0\.1):\d+', 'BASE', v)
    return v

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    MJ = f'/tmp/ja16_{lab}_pat'; login(base, '7162', MJ)
    SJ = f'/tmp/ja16_{lab}_ann'; login(base, '7161', SJ)

    # ---------------- 1. the old sales tax page counts refunds ----------------
    for num, sub, disc, tax, tip, paid in [(9916001, 10000, 0, 800, 0, f'{PM1}-05 18:00:00'), (9916002, 5000, 500, 360, 1000, f'{PM1}-06 18:00:00'),
                                          (9916003, 3000, 0, 0, 0, f'{PM1}-07 18:00:00')]:
        own(lab, f"INSERT INTO orders (number, status, subtotal_cents, tax_cents, tip_cents, total_cents, discount_cents, payment_method, paid_at, created_at) VALUES ({num}, 'paid', {sub}, {tax}, {tip}, {sub - disc + tax + tip}, {disc}, 'card', '{paid}', '{paid}')")
    oid = lambda n: q(lab, f'SELECT id FROM orders WHERE number = {n}')
    r['rf_a'] = C('POST', f'/orders/{oid(9916001)}/refund', {'amountCents': 5400, 'reason': 'Cold soup'})[0]
    r['rf_b'] = C('POST', f'/orders/{oid(9916002)}/refund', {'amountCents': 1000, 'reason': 'Wrong side'})[0]
    r['rf_c'] = C('POST', f'/orders/{oid(9916003)}/refund', {'amountCents': 500, 'reason': 'Late'})[0]
    # a refund three months ago, in a month with no orders
    own(lab, f"INSERT INTO refunds (order_id, amount_cents, reason, method, at) VALUES ({oid(9916001)}, 1080, 'Old one', 'card', '{PM3}-10 18:00:00')")
    rng = f'?period=custom&from={PM3}-01&to={TODAY}'
    r['old'] = S('GET', '/sales-tax' + rng)
    r['old_staff'] = C('GET', '/sales-tax' + rng, j=SJ)[0]
    r['old_mgr'] = C('GET', '/sales-tax' + rng, j=MJ)[0]
    r['old_csv'] = raw(base, '/api/staff/sales-tax' + rng + '&format=csv', jar)[2].decode()

    # ---------------- 2. catering tax at the rate on the event day ----------------
    own(lab, f"INSERT INTO settings_history (key, old_value, new_value, user_name, at) VALUES ('tax_rate', '8.875', '9', 'Owner', '{PM1}-15 18:00:00')")
    C('PUT', '/settings', {'tax_rate': '8', 'catering_service_taxed': '0'})
    for name, day, price, svc in [('A16 Early dinner', f'{PM1}-10', 50000, 10), ('A16 Late dinner', f'{PM1}-20', 20000, 0), ('A16 Old lunch', f'{PM2}-12', 10000, 0)]:
        own(lab, f"INSERT INTO catering_holds (name, event_date, status, price_cents, add_tax, service_pct) VALUES ('{name}', '{day}', 'used', {price}, 1, {svc})")
    rep = S('GET', f'/reports/sales-tax?from={PM2}&to={CM}')
    r['st'] = rep
    C('PUT', '/settings', {'catering_service_taxed': '1'})
    r['st_svc'] = S('GET', f'/reports/sales-tax?from={PM1}&to={PM1}')
    C('PUT', '/settings', {'catering_service_taxed': '0'})
    early = q(lab, "SELECT id FROM catering_holds WHERE name = 'A16 Early dinner'")
    inv = C('GET', f'/catering-holds/{early}/invoice')[1]
    r['inv'] = {k: inv.get(k, 'MISSING') for k in ('priceCents', 'taxCents', 'serviceCents', 'totalCents')}
    r['st_csv'] = raw(base, f'/api/staff/reports/sales-tax?from={PM2}&to={CM}&format=csv', jar)[2].decode()

    # ---------------- 3. filing reminder ----------------
    st = C('GET', '/settings')[1]
    r['set_defaults'] = (st.get('sales_tax_filing'), st.get('sales_tax_due_day'))
    r['set_bad'] = [S('PUT', '/settings', b) for b in ({'sales_tax_filing': 'weekly'}, {'sales_tax_due_day': '0'}, {'sales_tax_due_day': '29'}, {'sales_tax_due_day': '1.5'})]
    r['off_periods'] = S('GET', '/reports/sales-tax/periods')
    r['off_check'] = S('POST', '/reports/sales-tax/remind-check', {})
    r['off_needs'] = [n['id'] for n in C('GET', '/command/autopilot')[1].get('needs', []) if 'salestax' in n['id']]
    # monthly; the previous month is due on a day 3 days from now (when the month allows): the early reminder
    if DAY + 3 <= 28:
        r['set_early'] = C('PUT', '/settings', {'sales_tax_filing': 'monthly', 'sales_tax_due_day': str(DAY + 3)}, j=MJ)[0]
        r['early_needs0'] = [{k: n[k] for k in ('id', 'severity', 'title', 'detail', 'path')} for n in C('GET', '/command/autopilot')[1].get('needs', []) if 'salestax' in n['id']]
        r['early_staff'] = C('POST', '/reports/sales-tax/remind-check', {}, j=MJ)[0]
        r['early'] = S('POST', '/reports/sales-tax/remind-check', {})
        r['early_again'] = S('POST', '/reports/sales-tax/remind-check', {})
        r['early_periods'] = S('GET', '/reports/sales-tax/periods', j=MJ)
    else:
        r['set_early'] = None
    # the due date is today (or up to 3 days ago late in the month): the due-day reminder
    C('PUT', '/settings', {'sales_tax_filing': 'monthly', 'sales_tax_due_day': str(min(DAY, 28))})
    r['due'] = S('POST', '/reports/sales-tax/remind-check', {})
    r['due_again'] = S('POST', '/reports/sales-tax/remind-check', {})
    r['due_db'] = q(lab, f"SELECT COUNT(*) FROM sales_tax_filings WHERE period = '{PM1}' AND due_at IS NOT NULL AND filed_at IS NULL")
    r['due_needs'] = [{k: n[k] for k in ('id', 'severity', 'title', 'detail', 'path')} for n in C('GET', '/command/autopilot')[1].get('needs', []) if 'salestax' in n['id']]
    r['periods'] = S('GET', '/reports/sales-tax/periods')
    # marking it filed
    r['filed_staff'] = C('POST', '/reports/sales-tax/filed', {'period': PM1}, j=SJ)[0]
    r['filed_mgr'] = C('POST', '/reports/sales-tax/filed', {'period': PM1}, j=MJ)[0]
    r['filed_bad'] = [S('POST', '/reports/sales-tax/filed', b) for b in ({}, {'period': 'nope'}, {'period': '2026-13'}, {'period': '2026-Q5'}, {'period': 7})]
    r['filed_open'] = S('POST', '/reports/sales-tax/filed', {'period': CM})
    r['filed'] = S('POST', '/reports/sales-tax/filed', {'period': PM1})
    r['filed_again'] = S('POST', '/reports/sales-tax/filed', {'period': PM1})
    r['filed_old'] = S('POST', '/reports/sales-tax/filed', {'period': PM3})
    r['filed_audit'] = q(lab, "SELECT group_concat(detail, ' | ') FROM (SELECT detail FROM audit WHERE action = 'salestax.filed' ORDER BY id) x")
    r['after_needs'] = [n['id'] for n in C('GET', '/command/autopilot')[1].get('needs', []) if 'salestax' in n['id']]
    r['after_check'] = S('POST', '/reports/sales-tax/remind-check', {})
    r['after_periods'] = S('GET', '/reports/sales-tax/periods')
    # quarterly and yearly
    C('PUT', '/settings', {'sales_tax_filing': 'quarterly', 'sales_tax_due_day': '20'})
    r['quarterly'] = S('GET', '/reports/sales-tax/periods')
    r['quarterly_check'] = S('POST', '/reports/sales-tax/remind-check', {})
    C('PUT', '/settings', {'sales_tax_filing': 'yearly'})
    r['yearly'] = S('GET', '/reports/sales-tax/periods')
    r['yearly_filed'] = S('POST', '/reports/sales-tax/filed', {'period': str(int(TODAY[:4]) - 1)})
    r['yearly_after'] = S('GET', '/reports/sales-tax/periods')
    r['periods_staff'] = C('GET', '/reports/sales-tax/periods', j=SJ)[0]
    r['autopilot'] = [(j.get('name'), j.get('every'), j.get('group')) for j in (C('GET', '/command/autopilot')[1].get('jobs') or []) if j.get('key') == 'sales-tax-reminder']
    C('PUT', '/settings', {'sales_tax_filing': 'off'})

for k in res['node']:
    check(f'{k}: same answer', res['node'][k] == res['go'].get(k), (res['node'][k], res['go'].get(k)))
check('same steps', set(res['node']) == set(res['go']))

n = res['node']
# 1. the old page
mo = {m['month']: m for m in n['old'][1]['months']}
check('refunds made', (n['rf_a'], n['rf_b'], n['rf_c']) == (200, 200, 200), (n['rf_a'], n['rf_b'], n['rf_c']))
check('old page: owners only', n['old'][0] == 200 and n['old_staff'] == 403 and n['old_mgr'] == 403, (n['old'][0], n['old_staff'], n['old_mgr']))
check('old page: this month has the three refunds, tax from each order', mo[CM]['refunds'] == 3 and mo[CM]['refundsCents'] == 6900
      and mo[CM]['refundTaxCents'] == 400 + 61 + 0 and mo[CM]['refundSalesCents'] == 5000 + 768 + 500 and mo[CM]['orders'] == 0, mo.get(CM))
check('old page: a month with only a refund is listed', mo[PM3]['refunds'] == 1 and mo[PM3]['refundsCents'] == 1080 and mo[PM3]['refundTaxCents'] == 80
      and mo[PM3]['refundSalesCents'] == 1000 and mo[PM3]['orders'] == 0, mo.get(PM3))
check('old page: sales not reduced', mo[PM1]['orders'] == 3 and mo[PM1]['taxCents'] == 1160 and mo[PM1]['refundsCents'] == 0, mo.get(PM1))
t = n['old'][1]['totals']
check('old page: totals and note', t['refundsCents'] == 7980 and t['refundTaxCents'] == 541 and t['refunds'] == 4 and 'rounded to the cent' in n['old'][1]['note'], (t, n['old'][1].get('note')))
check('old page CSV has refunded sales and tax', n['old_csv'].splitlines()[0].endswith('Refunds,Refunded sales,Refunded tax') and n['old_csv'].splitlines()[-1].endswith(',79.80,72.68,5.41'), n['old_csv'])

# 2. catering at the event day's rate
sm = {m['month']: m for m in n['st'][1]['months']}
check('catering: 8.875% before the change, 9% after it', sm[PM1]['cateringEvents'] == 2 and sm[PM1]['cateringTaxCents'] == 4438 + 1800 and sm[PM1]['rates'] == [8.875, 9], sm[PM1])
check('catering: an older event at the old rate', sm[PM2]['cateringTaxCents'] == 888 and sm[PM2]['rates'] == [8.875], sm[PM2])
check('catering: rates this month', sm[CM]['rates'] == [9, 8] and n['st'][1]['rate'] == 8, sm[CM]['rates'])
sv = n['st_svc'][1]['months'][0]
check('catering: service charge taxed at the event day rate too', sv['cateringTaxableCents'] == 55000 + 20000 and sv['cateringTaxCents'] == 4881 + 1800, sv)
check('invoice keeps today\'s rate', n['inv']['taxCents'] == 4000, n['inv'])

# 3. filing
check('filing defaults off and 20, checked', n['set_defaults'] == ('off', '20') and [x[0] for x in n['set_bad']] == [400] * 4, (n['set_defaults'], n['set_bad']))
check('off: nothing', n['off_periods'][1] == {'filing': 'off', 'dueDay': 20, 'periods': [], 'next': None, 'text': 'Filing reminders are off.'}
      and n['off_check'][1]['reminded'] == [] and n['off_needs'] == [], (n['off_periods'], n['off_check']))
PL = {m['month']: m for m in n['st'][1]['months']}
pm1_tax = n['periods'][1]['periods'][1]['taxCents']
if n['set_early'] is not None:
    e = n['early'][1]['reminded']
    check('early reminder: once, 5 days before', n['early_staff'] == 403 and len(e) == 1 and e[0]['reminder'] == 'early' and e[0]['period'] == PM1
          and re.fullmatch(r'Sales tax for \w{3} \d{4} is due \w{3} \d+: \$[\d,]+\.\d\d collected\.', e[0]['text']) and n['early_again'][1]['reminded'] == [], (n['early'], n['early_again']))
    check('early: Needs you from 5 days before', len(n['early_needs0']) == 1 and n['early_needs0'][0]['id'] == f'main:salestax-{PM1}' and n['early_needs0'][0]['severity'] == 'soon'
          and n['early_needs0'][0]['path'] == '/command/#sales/tax', n['early_needs0'])
    check('early: period list says due', n['early_periods'][1]['periods'][1]['status'] == 'due' and n['early_periods'][1]['periods'][1]['remindedEarly'] is True, n['early_periods'])
d = n['due'][1]['reminded']
check('due reminder: once', len(d) == 1 and d[0]['reminder'] == 'due' and d[0]['period'] == PM1 and d[0]['taxCents'] == pm1_tax and n['due_again'][1]['reminded'] == [] and n['due_db'] == 1, (n['due'], n['due_again']))
check('due text', d[0]['text'].startswith('Sales tax for ') and (' is due today (' in d[0]['text'] or ' was due ' in d[0]['text']), d[0]['text'])
check('due: Needs you', len(n['due_needs']) == 1 and n['due_needs'][0]['id'] == f'main:salestax-{PM1}' and n['due_needs'][0]['detail'].endswith('collected. File it, then mark it as filed on the Sales tax page.'), n['due_needs'])
P = n['periods'][1]
check('periods: monthly, this month and 5 before', P['filing'] == 'monthly' and len(P['periods']) == 6 and [p['period'] for p in P['periods']] == [CM, PM1, PM2, PM3, addm(CM, -4), addm(CM, -5)]
      and P['periods'][0]['status'] == 'open' and P['periods'][0]['ended'] is False and P['next']['period'] == PM1 and P['periods'][1]['dueOn'] == f'{CM}-{min(DAY, 28):02d}', P)
check('periods: total is the report total', pm1_tax == PL[PM1]['taxCents'] and P['periods'][2]['taxCents'] == PL[PM2]['taxCents'], (pm1_tax, PL[PM1]['taxCents']))
check('filed: owners only, checked', n['filed_staff'] == 403 and n['filed_mgr'] == 403 and [x[0] for x in n['filed_bad']] == [400] * 5
      and n['filed_open'][0] == 409 and n['filed_open'][1]['error'].endswith("isn't over yet, so it can't be filed."), (n['filed_bad'], n['filed_open']))
check('filed', n['filed'][0] == 200 and n['filed'][1]['filed'] is True and n['filed'][1]['status'] == 'filed' and n['filed'][1]['filedBy'] == 'Owner' and n['filed'][1]['filedAt'] == 'TS'
      and n['filed'][1]['taxCents'] == pm1_tax and n['filed_again'][0] == 409 and n['filed_again'][1]['error'].endswith('is already marked as filed.') and n['filed_old'][0] == 200, (n['filed'], n['filed_again']))
check('filed: audited', n['filed_audit'].count('marked as filed') == 2, n['filed_audit'])
check('filed: Needs you gone, no more reminders, next is this month', n['after_needs'] == [] and n['after_check'][1]['reminded'] == [] and n['after_periods'][1]['next']['period'] == CM, (n['after_needs'], n['after_periods'][1]['next']))
Q = n['quarterly'][1]
check('quarterly periods', len(Q['periods']) == 4 and all(re.fullmatch(r'\d{4}-Q[1-4]', p['period']) for p in Q['periods']) and '–' in Q['periods'][0]['label'] and Q['periods'][0]['dueOn'].endswith('-20'), Q['periods'][:2])
Y = n['yearly'][1]
check('yearly periods', [p['period'] for p in Y['periods']] == [TODAY[:4], str(int(TODAY[:4]) - 1), str(int(TODAY[:4]) - 2)] and Y['periods'][1]['dueOn'] == f'{TODAY[:4]}-01-20', Y['periods'])
check('yearly: last year filed', n['yearly_filed'][0] == 200 and n['yearly_after'][1]['periods'][1]['filed'] is True and n['periods_staff'] == 403, n['yearly_filed'])
check('job listed', n['autopilot'] == [('Sales tax reminder', '1h', 'Money and suppliers')], n['autopilot'])
done()
