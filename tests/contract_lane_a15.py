"""Round 57, lane A: catering quote expiry (caterhold.js / catquote.go), quote follow-up (catfollow.js / catfollow.go) and
the monthly sales tax report (salestax.js / salestax.go).
- A quote is valid for catering_quote_valid_days (default 14, 0 = never) days from the day its link was first made
  (quote_sent_on), or until the manager's own date (PUT /catering-holds/:id/quote-valid) or a renewal (POST .../quote-renew).
  After that the quote page says it expired and accepting gets 410. Accepted quotes never expire.
- One reminder per event catering_quote_followup_days (default 3, 0 = off) days after the quote was sent, if not accepted
  and not expired (email isn't set up in tests, so owners are told to get in touch themselves). POST
  /catering-holds/quote-followup-check answers who was reminded.
- GET /reports/sales-tax?from=YYYY-MM&to=YYYY-MM: per month taxable sales, tax on orders and on catering events, the
  rates in effect (settings_history), refunds apart, a text line; totals; CSV."""
import re, datetime
from contractlib import *
from tablekit import sqlite, pg, raw

JN, JG = '/tmp/ja15_n', '/tmp/ja15_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '7152'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Ann Sample', 'role': 'staff', 'pin': '7151'}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro', 'pay_handles_enabled': '0'}, jar=jar)

TODAY = call(N, 'GET', '/api/staff/catering-holds', jar=JN)[1]['today']
T = datetime.date.fromisoformat(TODAY)
D = lambda n: (T + datetime.timedelta(days=n)).isoformat()
def addm(m, n):
    k = int(m[:4]) * 12 + int(m[5:7]) - 1 + n
    return f'{k // 12}-{k % 12 + 1:02d}'
CM = TODAY[:7]; PM1 = addm(CM, -1); PM2 = addm(CM, -2)

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'holdId', 'createdAt', 'userId', 'ingredientId', 'doneAt', 'by')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    if isinstance(v, str):
        v = re.sub(r'https?://(localhost|127\.0\.0\.1):\d+', 'BASE', v)
        v = re.sub(r'/(cpay|pay|quote)/[A-Za-z0-9_-]{16,}', r'/\1/TOKEN', v)
        v = re.sub(r'quote C-\d+', 'quote C-N', v)
        return v
    return v
QK = ('quoteSentOn', 'quoteValidUntil', 'quoteValidSet', 'quoteExpired', 'quoteFollowupAt', 'quoteFollowupEmailed')
def qv(h): return {k: strip(h.get(k, 'MISSING')) for k in QK}
PK = ('validUntil', 'validDay', 'expired', 'expiredText', 'canAccept')
def pv(x): return (x[0], {k: x[1].get(k, 'MISSING') for k in PK}) if x[0] == 200 else strip(x)

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    MJ = f'/tmp/ja15_{lab}_pat'; login(base, '7152', MJ)
    SJ = f'/tmp/ja15_{lab}_ann'; login(base, '7151', SJ)
    hold = lambda i: next(x for x in (lambda d: d['holds'] + d['done'])(C('GET', '/catering-holds')[1]) if x['id'] == i)
    P = lambda m, t, b=None: (lambda x: (x[0], strip(x[1])))(call(base, m, f'/api/catering-quote/{t}' + ('/accept' if m == 'POST' else ''), b))
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents, stock, low, active) VALUES (989751, 'A15 Rice', 'g', 0.3, 30000, 0, 1)")
    LN = [{'ingredientId': 989751, 'qty': 100}]
    def event(name, day, email='ann@example.com', price=100000, tax=True):
        h = C('POST', '/catering-holds', {'name': name, 'eventDate': day, 'lines': LN, 'clientName': 'Ann Sample' if email else 'Pat Example', 'clientEmail': email,
                                          'addTax': tax, 'servicePct': 10})[1]['id']
        C('PUT', f'/catering-holds/{h}/price', {'priceCents': price})
        return h
    def link(h):
        inv = C('GET', f'/catering-holds/{h}/invoice')[1]
        return re.search(r'/quote/([A-Za-z0-9_-]+)', inv['quoteLink']).group(1), inv

    # ---------------- settings ----------------
    st = C('GET', '/settings')[1]
    r['set_defaults'] = (st.get('catering_quote_valid_days'), st.get('catering_quote_followup_days'))
    r['set_bad'] = [C('PUT', '/settings', b)[0] for b in ({'catering_quote_valid_days': '400'}, {'catering_quote_valid_days': '1.5'}, {'catering_quote_followup_days': '-1'}, {'catering_quote_followup_days': '61'})]
    r['set_mgr'] = C('PUT', '/settings', {'catering_quote_valid_days': '14', 'catering_quote_followup_days': '3'}, j=MJ)[0]

    # ---------------- 1. quote expiry ----------------
    a = event('A15 Smith wedding', D(20))
    r['before_link'] = qv(hold(a))
    tok, inv = link(a)
    r['inv'] = (inv['quoteValidUntil'] == D(14), inv['quoteExpired'])
    r['hold'] = qv(hold(a))
    r['hold_dates'] = (hold(a)['quoteSentOn'] == TODAY, hold(a)['quoteValidUntil'] == D(14))
    r['page'] = pv(P('GET', tok))
    r['page_day'] = P('GET', tok)[1]['validUntil'] == D(14)
    # sent 20 days ago: valid until 6 days ago, expired
    own(lab, f"UPDATE catering_holds SET quote_sent_on = '{D(-20)}' WHERE id = {a}")
    r['exp_hold'] = qv(hold(a))
    r['exp_page'] = pv(P('GET', tok))
    r['exp_accept'] = P('POST', tok, {'name': 'Ann Sample', 'agree': True})
    r['exp_accept_noname'] = P('POST', tok, {})
    r['exp_inv'] = (lambda v: (v['quoteValidUntil'] == D(-6), v['quoteExpired']))(C('GET', f'/catering-holds/{a}/invoice')[1])
    r['exp_db'] = q(lab, f"SELECT COUNT(*) FROM catering_quote_accepts WHERE hold_id = {a}")
    # the manager's own date
    r['valid_bad'] = [S('PUT', f'/catering-holds/{a}/quote-valid', b) for b in ({'validUntil': 'soon'}, {'validUntil': D(-1)}, {'validUntil': D(400)}, {'validUntil': '2026-02-30'})]
    r['valid_missing'] = C('PUT', f'/catering-holds/{a}/quote-valid', {})[0]
    r['valid_staff'] = C('PUT', f'/catering-holds/{a}/quote-valid', {'validUntil': D(5)}, j=SJ)[0]
    r['valid_404'] = S('PUT', '/catering-holds/999999/quote-valid', {'validUntil': D(5)})
    x = C('PUT', f'/catering-holds/{a}/quote-valid', {'validUntil': D(5)}, j=MJ)
    r['valid_set'] = (x[0], qv(x[1]), x[1]['quoteValidUntil'] == D(5))
    r['valid_page'] = pv(P('GET', tok))
    x = C('PUT', f'/catering-holds/{a}/quote-valid', {'validUntil': None})
    r['valid_clear'] = (x[0], qv(x[1]))
    x = C('POST', f'/catering-holds/{a}/quote-renew', {})
    r['renew'] = (x[0], qv(x[1]), x[1]['quoteValidUntil'] == D(14))
    r['renew_staff'] = C('POST', f'/catering-holds/{a}/quote-renew', {}, j=SJ)[0]
    r['renew_page'] = pv(P('GET', tok))
    r['audit'] = [strip(q(lab, f"SELECT group_concat(detail, ' | ') FROM (SELECT detail FROM audit WHERE action = '{k}' ORDER BY id) x")) for k in ('catering.quote_valid', 'catering.quote_renew')]
    r['audit_dates'] = q(lab, "SELECT group_concat(detail, ' | ') FROM (SELECT detail FROM audit WHERE action IN ('catering.quote_valid','catering.quote_renew') ORDER BY id) x")
    # an accepted quote never expires, and its date can't be changed
    e = event('A15 Garden party', D(25))
    etok, _ = link(e)
    r['acc_ok'] = P('POST', etok, {'name': 'Ann Sample', 'agree': True})[0]
    own(lab, f"UPDATE catering_holds SET quote_sent_on = '{D(-30)}' WHERE id = {e}")
    r['acc_hold'] = qv(hold(e))
    r['acc_page'] = pv(P('GET', etok))
    r['acc_valid'] = S('PUT', f'/catering-holds/{e}/quote-valid', {'validUntil': D(5)})
    r['acc_renew'] = S('POST', f'/catering-holds/{e}/quote-renew', {})
    # a released event: no longer booked
    f = event('A15 Cancelled lunch', D(15))
    link(f)
    C('POST', f'/catering-holds/{f}/release', {})
    r['rel_renew'] = S('POST', f'/catering-holds/{f}/quote-renew', {})

    # ---------------- 2. follow-up ----------------
    b = event('A15 Office lunch', D(10))              # sent today: not due yet
    link(b)
    c = event('A15 No email', D(12), email='')        # no client email: never
    link(c); own(lab, f"UPDATE catering_holds SET quote_sent_on = '{D(-5)}' WHERE id = {c}")
    d = event('A15 Old quote', D(30))                 # sent 25 days ago, expired 11 days ago: skipped while it is expired
    link(d); own(lab, f"UPDATE catering_holds SET quote_sent_on = '{D(-25)}' WHERE id = {d}")
    g = event('A15 Ancient quote', D(40))             # sent 40 days ago: outside the window
    link(g); own(lab, f"UPDATE catering_holds SET quote_sent_on = '{D(-40)}', quote_valid_until = '{D(10)}' WHERE id = {g}")
    p = event('A15 Past event', D(1), tax=False)      # the event is in the past
    link(p); own(lab, f"UPDATE catering_holds SET quote_sent_on = '{D(-6)}', event_date = '{D(-1)}' WHERE id = {p}")
    own(lab, f"UPDATE catering_holds SET quote_sent_on = '{D(-6)}' WHERE id = {f}")
    r['fu_staff'] = C('POST', '/catering-holds/quote-followup-check', {}, j=SJ)[0]
    x = C('POST', '/catering-holds/quote-followup-check', {}, j=MJ)
    r['fu_first'] = (x[0], strip(x[1]))
    r['fu_first_valid'] = [y['validUntil'] == D(14) for y in x[1]['reminded']]
    r['fu_again'] = S('POST', '/catering-holds/quote-followup-check', {})
    r['fu_hold'] = qv(hold(a))
    r['fu_db'] = q(lab, f"SELECT COUNT(*) || ' ' || MIN(quote_followup_emailed) FROM catering_holds WHERE quote_followup_at IS NOT NULL")
    r['fu_audit'] = q(lab, "SELECT group_concat(detail, ' | ') FROM (SELECT detail FROM audit WHERE action = 'catering.quote_followup' ORDER BY id) x")
    # quotes set to never expire: the old one is no longer expired, gets its reminder, and there is nothing to renew
    C('PUT', '/settings', {'catering_quote_valid_days': '0'})
    r['never_hold'] = qv(hold(d))
    r['never_renew'] = S('POST', f'/catering-holds/{d}/quote-renew', {})
    r['never_page'] = pv(P('GET', link(d)[0]))
    r['never_fu'] = S('POST', '/catering-holds/quote-followup-check', {})
    x = C('PUT', f'/catering-holds/{b}/quote-valid', {'validUntil': None})
    r['never_clear'] = (x[0], qv(x[1]))
    C('PUT', '/settings', {'catering_quote_valid_days': '14'})
    # follow-up off
    own(lab, f"UPDATE catering_holds SET quote_sent_on = '{D(-4)}' WHERE id = {b}")
    C('PUT', '/settings', {'catering_quote_followup_days': '0'})
    r['off_fu'] = S('POST', '/catering-holds/quote-followup-check', {})
    C('PUT', '/settings', {'catering_quote_followup_days': '3'})
    r['on_fu'] = S('POST', '/catering-holds/quote-followup-check', {})
    r['autopilot'] = [(j.get('name'), j.get('every')) for j in (C('GET', '/command/autopilot')[1].get('jobs') or []) if j.get('key') == 'catering-quote-followup']

    # ---------------- 3. monthly sales tax report ----------------
    C('PUT', '/settings', {'tax_rate': '8', 'catering_service_taxed': '0'})
    orders = [
        (9915001, 'paid', 10000, 0, 800, f'{PM2}-15 18:00:00'),
        (9915002, 'paid', 5000, 500, 360, f'{PM1}-01 03:00:00'),   # the evening before in Chicago: counts in PM2
        (9915003, 'void', 7000, 0, 1000, f'{PM1}-05 18:00:00'),    # voided: left out
        (9915004, 'paid', 2000, 0, 0, f'{PM1}-06 18:00:00'),       # no tax on it: non-taxable
        (9915005, 'open', 3000, 0, 240, None),                     # not paid: left out
        (9915006, 'paid', 4000, 0, 320, f'{TODAY} 18:00:00'),
    ]
    for num, status, sub, disc, tax, paid in orders:
        own(lab, f"INSERT INTO orders (number, status, subtotal_cents, tax_cents, total_cents, discount_cents, payment_method, paid_at, created_at) VALUES ({num}, '{status}', {sub}, {tax}, {sub - disc + tax}, {disc}, 'card', "
                 + (f"'{paid}'" if paid else 'NULL') + f", '{PM2}-01 12:00:00')")
    own(lab, f"INSERT INTO refunds (order_id, amount_cents, reason, method, at) VALUES (1, 1080, 'Cold soup', 'card', '{PM1}-10 18:00:00')")
    for name, day, status, price, tax, svc in [('A15 Board dinner', f'{PM1}-10', 'used', 50000, 1, 10), ('A15 Untaxed party', f'{PM1}-11', 'used', 40000, 0, 0),
                                               ('A15 Dropped event', f'{PM1}-12', 'released', 30000, 1, 0), ('A15 Late event', f'{PM2}-20', 'expired', 20000, 1, 0)]:
        own(lab, f"INSERT INTO catering_holds (name, event_date, status, price_cents, add_tax, service_pct) VALUES ('{name}', '{day}', '{status}', {price}, {tax}, {svc})")
    rep = lambda qs='', j=jar: (lambda x: (x[0], strip(x[1])))(call(base, 'GET', '/api/staff/reports/sales-tax' + qs, jar=j))
    x = rep()
    r['st_default'] = (x[0], x[1]['from'] == addm(CM, -11), x[1]['to'] == CM, len(x[1]['months']))
    r['st_default_body'] = x[1]
    x = rep(f'?from={PM2}&to={CM}', MJ)
    r['st_mgr'] = x
    r['st_staff'] = rep(f'?from={PM2}&to={CM}', SJ)[0]
    C('PUT', '/settings', {'catering_service_taxed': '1'})
    r['st_svc'] = rep(f'?from={PM1}&to={PM1}')
    r['st_bad'] = [rep(qs) for qs in ('?from=2026-13', '?from=26-01', f'?from={CM}&to={PM1}', f'?from={addm(CM, -24)}&to={CM}', f'?from={addm(CM, -30)}', '?to=2026-1')]
    r['st_24'] = rep(f'?from={addm(CM, -23)}&to={CM}')[0]
    code, ctype, body = raw(base, f'/api/staff/reports/sales-tax?from={PM2}&to={CM}&format=csv', jar)
    r['st_csv'] = (code, ctype, body.decode())

for k in res['node']:
    check(f'{k}: same answer', res['node'][k] == res['go'].get(k), (res['node'][k], res['go'].get(k)))
check('same steps', set(res['node']) == set(res['go']))

n = res['node']
check('defaults 14 and 3, checked', n['set_defaults'] == ('14', '3') and n['set_bad'] == [400, 400, 400, 400] and n['set_mgr'] == 200, (n['set_defaults'], n['set_bad']))
check('no quote sent yet: no dates', n['before_link']['quoteSentOn'] is None and n['before_link']['quoteValidUntil'] is None and n['before_link']['quoteExpired'] is False, n['before_link'])
check('sent today, valid 14 days', n['hold_dates'] == (True, True) and n['inv'] == (True, False) and n['page_day'] and n['page'][1]['canAccept'] is True and n['page'][1]['expired'] is False, (n['hold'], n['page']))
check('expired after the date', n['exp_hold']['quoteExpired'] is True and n['exp_page'][1]['expired'] is True and n['exp_page'][1]['canAccept'] is False
      and n['exp_page'][1]['expiredText'].startswith('This quote expired on ') and n['exp_inv'] == (True, True), (n['exp_hold'], n['exp_page']))
check('accepting an expired quote: 410', n['exp_accept'][0] == 410 and n['exp_accept'][1]['error'].startswith('This quote expired on ') and n['exp_accept_noname'][0] == 410 and n['exp_db'] == 0, n['exp_accept'])
check('own date checked', [v[0] for v in n['valid_bad']] == [400, 400, 400, 400] and n['valid_missing'] == 400 and n['valid_staff'] == 403 and n['valid_404'][0] == 404, n['valid_bad'])
check('own date set by a manager', n['valid_set'][0] == 200 and n['valid_set'][2] and n['valid_set'][1]['quoteValidSet'] is True and n['valid_set'][1]['quoteExpired'] is False and n['valid_page'][1]['canAccept'] is True, n['valid_set'])
check('own date cleared: back to expired', n['valid_clear'][1]['quoteExpired'] is True and n['valid_clear'][1]['quoteValidSet'] is False, n['valid_clear'])
check('renewed for 14 days from today', n['renew'][0] == 200 and n['renew'][2] and n['renew'][1]['quoteValidSet'] is True and n['renew_staff'] == 403 and n['renew_page'][1]['canAccept'] is True, n['renew'])
check('audited', n['audit_dates'] == f'A15 Smith wedding ({D(20)}): quote valid until {D(5)} | A15 Smith wedding ({D(20)}): own date cleared, quote valid until {D(-6)} | A15 Smith wedding ({D(20)}): quote renewed, valid until {D(14)}', n['audit_dates'])
check('accepted quotes never expire', n['acc_ok'] == 200 and n['acc_hold']['quoteExpired'] is False and n['acc_page'][1]['expired'] is False
      and n['acc_valid'] == (409, {'error': 'The client already accepted this quote, so it does not expire.'}) and n['acc_renew'][0] == 409, (n['acc_hold'], n['acc_valid']))
check('released event: 409', n['rel_renew'] == (409, {'error': 'This event is no longer booked'}), n['rel_renew'])
fu = n['fu_first'][1]
check('follow-up: only the Smith wedding is due', n['fu_first'][0] == 200 and fu['count'] == 1 and [y['name'] for y in fu['reminded']] == ['A15 Smith wedding'] and fu['reminded'][0]['emailed'] is False
      and n['fu_first_valid'] == [True] and n['fu_staff'] == 403, fu)
check('follow-up text tells the owner to get in touch', fu['reminded'][0]['text'].startswith("Ann Sample hasn't accepted the quote for A15 Smith wedding on ") and 'Email isn\'t set up, so get in touch with them yourself: ann@example.com.' in fu['reminded'][0]['text'], fu)
check('follow-up only once', n['fu_again'][1]['count'] == 0 and n['fu_hold']['quoteFollowupAt'] == 'TS' and n['fu_hold']['quoteFollowupEmailed'] is False and n['fu_db'] == '1 0', (n['fu_again'], n['fu_db']))
check('follow-up audited', n['fu_audit'] == f'A15 Smith wedding ({D(20)}): quote not accepted yet, email is not set up so the client was not emailed', n['fu_audit'])
check('never expire: no date, nothing to renew, old quote reminded', n['never_hold']['quoteValidUntil'] is None and n['never_hold']['quoteExpired'] is False
      and n['never_renew'] == (409, {'error': 'Quotes are set to never expire, so there is nothing to renew.'}) and n['never_page'][1]['validUntil'] is None
      and [y['name'] for y in n['never_fu'][1]['reminded']] == ['A15 Old quote'] and n['never_fu'][1]['reminded'][0]['validUntil'] is None, (n['never_hold'], n['never_fu']))
check('never expire: clearing the own date', n['never_clear'][0] == 200 and n['never_clear'][1]['quoteValidUntil'] is None, n['never_clear'])
check('follow-up off, then on', n['off_fu'][1] == {'days': 0, 'emailEnabled': False, 'count': 0, 'reminded': []} and [y['name'] for y in n['on_fu'][1]['reminded']] == ['A15 Office lunch'], (n['off_fu'], n['on_fu']))
check('job listed', n['autopilot'] == [('Catering quote follow-up', '1h')], n['autopilot'])

st = n['st_mgr'][1]
mo = {m['month']: m for m in st['months']}
check('report: managers yes, staff no', n['st_mgr'][0] == 200 and n['st_staff'] == 403 and n['st_default'] == (200, True, True, 12), (n['st_mgr'][0], n['st_staff'], n['st_default']))
# round 58: catering tax is at the rate in effect on the event day (8.875% before today's change to 8%)
check('PM2: two orders (one late evening in Chicago), the let-go catering event', mo[PM2]['orders'] == 2 and mo[PM2]['taxableCents'] == 14500 and mo[PM2]['orderTaxCents'] == 1160
      and mo[PM2]['cateringEvents'] == 1 and mo[PM2]['cateringTaxableCents'] == 20000 and mo[PM2]['cateringTaxCents'] == 1775 and mo[PM2]['taxCents'] == 2935 and mo[PM2]['totalTaxableCents'] == 34500, mo[PM2])
check('PM1: void and unpaid left out, untaxed order, refund apart, released and untaxed events left out', mo[PM1]['orders'] == 1 and mo[PM1]['exemptCents'] == 2000 and mo[PM1]['orderTaxCents'] == 0
      and mo[PM1]['refunds'] == 1 and mo[PM1]['refundsCents'] == 1080 and mo[PM1]['cateringEvents'] == 1 and mo[PM1]['cateringTaxableCents'] == 50000 and mo[PM1]['cateringTaxCents'] == 4438, mo[PM1])
check('rates: 8.875 before, 8 from this month', mo[PM1]['rates'] == [8.875] and mo[CM]['rates'] == [8.875, 8] and st['totals']['rates'] == [8.875, 8] and st['rate'] == 8, (mo[PM1]['rates'], mo[CM]['rates']))
check('text line', mo[PM1]['text'] == f"{mo[PM1]['label']}: taxable sales $500.00, tax $44.38 (orders $0.00, catering $44.38) at 8.875%. Refunds given: $10.80.", mo[PM1]['text'])
check('this month: future catering events not counted', mo[CM]['orders'] == 1 and mo[CM]['orderTaxCents'] == 320 and mo[CM]['cateringEvents'] == 0, mo[CM])
check('totals', st['totals']['taxCents'] == 2935 + 4438 + 320 and st['totals']['orders'] == 4, st['totals'])
sv = n['st_svc'][1]['months'][0]
check('tax on the service charge when that is on', sv['cateringTaxableCents'] == 55000 and sv['cateringTaxCents'] == 4881 and n['st_svc'][1]['serviceTaxed'] is True, sv)
check('bad months: 400', [x[0] for x in n['st_bad']] == [400] * 6 and n['st_24'] == 200 and n['st_bad'][2][1] == {'error': 'Pick a start month on or before the end month'}
      and n['st_bad'][3][1] == {'error': 'Pick at most 24 months'}, n['st_bad'])
csv = n['st_csv']
check('CSV', csv[0] == 200 and csv[1] == 'text/csv' and csv[2].splitlines()[0].startswith('Month,Orders,') and csv[2].splitlines()[-1].startswith('Total,4,') and len(csv[2].splitlines()) == 5, csv)
done()
