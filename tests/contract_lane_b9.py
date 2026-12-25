"""caterhold.js vs caterhold.go:
- The client on a catering event (name, email, phone, note; optional), set on create, carried over by Book again and
  changed with PUT /catering-holds/:id/client, plus "add sales tax" (tax_rate, like orders);
- GET /catering-holds/:id/invoice (quote / invoice / paid, number C-<id>, deposit due, balance) and
  POST /catering-holds/:id/invoice/email (refused when there's no price, no client email or email isn't set up);
- Book again reminder: catering_repeat_days before a past event's one-year mark, once per event (repeats in the list,
  POST /catering-holds/repeat-check)."""
import re, datetime
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jb9l2_n', '/tmp/jb9l2_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Ann Sample', 'staff', '6971'), ('Pat Example', 'manager', '6972')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago', 'tax_rate': 8.875, 'business_address': '1 Sample Street', 'business_phone': '555-0100'}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    for who, pin in [('ann', '6971'), ('pat', '6972')]:
        JAR[(lab, who)] = f'/tmp/jb9l2_{lab}_{who}'; login(base, pin, JAR[(lab, who)])

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'holdId', 'createdAt', 'doneAt', 'userId', 'at', 'ingredientId')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    if isinstance(v, str) and re.fullmatch(r'https?://[^/]+/quote/[A-Za-z0-9_-]+', v): return 'QUOTE-LINK'  # random token, own port (round 56)
    if isinstance(v, str) and re.fullmatch(r'C-\d+', v): return 'C-n'
    if isinstance(v, str): return re.sub(r'C-\d+', 'C-n', v)
    return v

GETS = ['/api/staff/catering-holds']
for p in GETS: same_get(p, JN, JG)

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    aj, pj = JAR[(lab, 'ann')], JAR[(lab, 'pat')]
    today = C('GET', '/catering-holds')[1]['today']
    T = datetime.date.fromisoformat(today)
    D = lambda n: (T + datetime.timedelta(days=n)).isoformat()

    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents, stock, low, active) VALUES (969201, 'B9 Rice', 'g', 0.3, 9000, 0, 1), (969202, 'B9 Beans', 'g', 0.4, 5000, 0, 1)")
    L = [{'ingredientId': 969201, 'qty': 1000}, {'ingredientId': 969202, 'qty': 500}]
    base_ev = {'name': 'Smith wedding', 'eventDate': D(5), 'lines': L}
    # ---- create with client fields ----
    r['bad_email'] = S('POST', '/catering-holds', {**base_ev, 'clientEmail': 'ann@'})
    r['long_name'] = S('POST', '/catering-holds', {**base_ev, 'clientName': 'x' * 81})
    r['bad_phone'] = S('POST', '/catering-holds', {**base_ev, 'clientPhone': 'call me'})
    r['long_note'] = S('POST', '/catering-holds', {**base_ev, 'clientNote': 'n' * 501})
    r['bad_type'] = S('POST', '/catering-holds', {**base_ev, 'clientName': 5})[0]
    c1 = C('POST', '/catering-holds', {**base_ev, 'clientName': '  Ann Sample ', 'clientEmail': 'ann@example.com', 'clientPhone': '(555) 010-1234', 'clientNote': 'Buffet for 60'})
    r['create'] = strip(c1)
    h1 = c1[1]['id']
    r['create_plain'] = S('POST', '/catering-holds', {'name': 'Office lunch', 'eventDate': D(2), 'lines': L})
    h2 = C('GET', '/catering-holds')[1]['holds'][0]['id']
    # ---- invoice: no price yet ----
    r['inv_noprice'] = S('GET', f'/catering-holds/{h1}/invoice')
    r['inv_notfound'] = S('GET', '/catering-holds/9699999/invoice')[0]
    r['inv_staff'] = S('GET', f'/catering-holds/{h1}/invoice', None, aj)[0]
    r['inv_mgr'] = S('GET', f'/catering-holds/{h1}/invoice', None, pj)[0]
    r['email_noprice'] = S('POST', f'/catering-holds/{h1}/invoice/email', {})
    # ---- price, tax on, quote ----
    C('PUT', f'/catering-holds/{h1}/price', {'priceCents': 200000})
    r['client_staff'] = S('PUT', f'/catering-holds/{h1}/client', {'addTax': True}, aj)[0]
    r['client_nothing'] = S('PUT', f'/catering-holds/{h1}/client', {})
    r['client_404'] = S('PUT', '/catering-holds/9699999/client', {'addTax': True})[0]
    r['client_tax'] = S('PUT', f'/catering-holds/{h1}/client', {'addTax': True})
    r['inv_quote'] = S('GET', f'/catering-holds/{h1}/invoice')
    r['email_quote'] = S('POST', f'/catering-holds/{h1}/invoice/email', {})
    r['email_staff'] = S('POST', f'/catering-holds/{h1}/invoice/email', {}, aj)[0]
    # ---- deposit, invoice ----
    r['pay1'] = S('POST', f'/catering-holds/{h1}/payments', {'amountCents': 50000, 'method': 'Card'})
    r['inv_invoice'] = S('GET', f'/catering-holds/{h1}/invoice')
    r['pay_over'] = S('POST', f'/catering-holds/{h1}/payments', {'amountCents': 167751})
    r['tax_off_ok'] = S('PUT', f'/catering-holds/{h1}/client', {'addTax': False})[1]['owedCents']
    C('PUT', f'/catering-holds/{h1}/client', {'addTax': True})
    r['pay2'] = S('POST', f'/catering-holds/{h1}/payments', {'amountCents': 167750, 'method': 'Check'})
    r['inv_paid'] = S('GET', f'/catering-holds/{h1}/invoice')
    r['tax_off_over'] = S('PUT', f'/catering-holds/{h1}/client', {'addTax': False})
    r['price_under'] = S('PUT', f'/catering-holds/{h1}/price', {'priceCents': 199000})
    r['price_same'] = S('PUT', f'/catering-holds/{h1}/price', {'priceCents': 200000})[0]
    # ---- client update: partial, clear ----
    r['client_partial'] = S('PUT', f'/catering-holds/{h2}/client', {'clientName': 'Pat Example', 'clientPhone': '555 0102'})
    r['client_bad_email'] = S('PUT', f'/catering-holds/{h2}/client', {'clientEmail': 'pat at example'})
    r['email_noemail'] = (C('PUT', f'/catering-holds/{h2}/price', {'priceCents': 30000})[0], S('POST', f'/catering-holds/{h2}/invoice/email', {}))
    r['client_clear'] = S('PUT', f'/catering-holds/{h2}/client', {'clientPhone': ''})
    r['audit_client'] = q(lab, "SELECT detail FROM audit WHERE action = 'catering.client' ORDER BY id DESC LIMIT 1")
    r['inv_h2'] = S('GET', f'/catering-holds/{h2}/invoice')
    # ---- copy carries the client and the tax choice ----
    r['copy'] = S('POST', f'/catering-holds/{h1}/copy', {'eventDate': D(40)})
    # ---- book again reminders ----
    r['set_bad'] = S('PUT', '/settings', {'catering_repeat_days': 91})[0]
    r['set_neg'] = S('PUT', '/settings', {'catering_repeat_days': -1})[0]
    ny = lambda d: d.replace(year=d.year - 1)
    ago = lambda n: ny(T + datetime.timedelta(days=n)).isoformat()  # one-year mark n days from today
    own(lab, f"""INSERT INTO catering_holds (id, name, event_date, status, price_cents, client_name, client_email, client_phone) VALUES
      (969301, 'Jones party', '{ago(10)}', 'used', 120000, 'Ann Sample', 'ann@example.com', '555-0111'),
      (969302, 'Lee lunch', '{ago(3)}', 'used', NULL, '', '', '555-0122'),
      (969303, 'Kim dinner', '{ago(20)}', 'used', 50000, '', '', ''),
      (969304, 'Smith wedding', '{ago(8)}', 'used', 90000, 'Ann Sample', 'ann@example.com', ''),
      (969305, 'Gone event', '{ago(5)}', 'released', NULL, '', '', ''),
      (969306, 'Far event', '{ago(45)}', 'used', NULL, '', '', ''),
      (969307, 'Past mark', '{ago(-2)}', 'used', NULL, '', '', ''),
      (969308, 'Today mark', '{ago(0)}', 'used', NULL, 'Pat Example', '', ''),
      (969309, 'Old held', '{ago(30)}', 'held', NULL, '', '', ''),
      (969310, 'Kim dinner (again)', '{D(-40)}', 'used', NULL, '', '', '')""")
    lst = C('GET', '/catering-holds')[1]
    r['repeats'] = strip(lst['repeats']); r['repeat_days'] = lst['repeatDays']
    r['check1'] = (lambda x: (x[0], x[1].get('reminded'), strip(x[1].get('repeats'))))(C('POST', '/catering-holds/repeat-check', {}))
    r['check2'] = C('POST', '/catering-holds/repeat-check', {})[1].get('reminded')
    r['check_staff'] = C('POST', '/catering-holds/repeat-check', {}, aj)[0]
    r['audit_repeat'] = q(lab, "SELECT COUNT(*) FROM audit WHERE action = 'catering.repeat_reminder'")
    r['audit_repeat_one'] = q(lab, "SELECT detail FROM audit WHERE action = 'catering.repeat_reminder' AND detail LIKE 'Jones party%'")
    r['warned'] = q(lab, "SELECT COUNT(*) FROM catering_holds WHERE repeat_warned_at IS NOT NULL")
    # booking again takes it off the list
    own(lab, "INSERT INTO catering_hold_lines (hold_id, ingredient_id, name, unit, qty) VALUES (969303, 969201, 'B9 Rice', 'g', 100)")
    r['kim_before'] = [x['name'] for x in C('GET', '/catering-holds')[1]['repeats']]
    r['kim_copy'] = C('POST', '/catering-holds/969303/copy', {'eventDate': D(15)})[0]
    r['kim_after'] = [x['name'] for x in C('GET', '/catering-holds')[1]['repeats']]
    r['set_10'] = S('PUT', '/settings', {'catering_repeat_days': 10})[0]
    r['repeats_10'] = [x['name'] for x in C('GET', '/catering-holds')[1]['repeats']]
    r['set_0'] = S('PUT', '/settings', {'catering_repeat_days': 0})[0]
    r['repeats_0'] = (lambda d: (d['repeatDays'], d['repeats']))(C('GET', '/catering-holds')[1])
    r['check_off'] = C('POST', '/catering-holds/repeat-check', {})[1].get('reminded')
    C('PUT', '/settings', {'catering_repeat_days': 30})
    r['list'] = strip(C('GET', '/catering-holds')[1])

keys = list(res['node'])
for k in keys:
    check(f'{k}: same answer', res['node'][k] == res['go'].get(k), (res['node'][k], res['go'].get(k)))
check('same steps', set(res['node']) == set(res['go']))
e = res['node']
check('bad client fields refused', [e[k][0] for k in ('bad_email', 'long_name', 'bad_phone', 'long_note')] == [400] * 4 and e['bad_type'] == 400,
      [e[k] for k in ('bad_email', 'long_name', 'bad_phone', 'long_note', 'bad_type')])
cr = e['create'][1]
check('create keeps client, trimmed', (cr['clientName'], cr['clientEmail'], cr['clientPhone'], cr['clientNote'], cr['addTax']) == ('Ann Sample', 'ann@example.com', '(555) 010-1234', 'Buffet for 60', False), cr)
check('plain create: empty client', e['create_plain'][1]['clientName'] == '' and e['create_plain'][1]['repeatWarnedAt'] is None, e['create_plain'])
inv = e['inv_noprice'][1]
check('invoice without price: quote, nothing due', inv['kind'] == 'quote' and inv['hasPrice'] is False and inv['lines'] == [] and inv['totalCents'] == 0 and inv['balanceCents'] == 0, inv)
check('invoice business from settings', inv['business'] == {'name': 'Test', 'address': '1 Sample Street', 'phone': '555-0100'}, inv['business'])
check('invoice 404 / staff 403 / manager ok', (e['inv_notfound'], e['inv_staff'], e['inv_mgr']) == (404, 403, 200), (e['inv_notfound'], e['inv_staff'], e['inv_mgr']))
check('email without price refused', e['email_noprice'][0] == 400, e['email_noprice'])
check('client: staff 403, nothing 400, 404', (e['client_staff'], e['client_nothing'][0], e['client_404']) == (403, 400, 404), (e['client_staff'], e['client_nothing'], e['client_404']))
ct = e['client_tax'][1]
check('tax added: 8.875% of $2000 = $177.50', ct['taxCents'] == 17750 and ct['totalCents'] == 217750 and ct['owedCents'] == 217750, ct)
q1 = e['inv_quote'][1]
check('quote: deposit 50% of total, due 3 days before', q1['kind'] == 'quote' and q1['taxRate'] == 8.875 and q1['deposit']['dueCents'] == 108875 and q1['deposit']['pct'] == 50
      and q1['deposit']['dueOn'] == (datetime.date.fromisoformat(q1['event']['eventDate']) - datetime.timedelta(days=3)).isoformat() and q1['balanceCents'] == 217750, q1)
check('quote number', q1['number'] == 'C-n' and q1['client']['name'] == 'Ann Sample', q1)
check('email not set up refused', e['email_quote'][0] == 400 and 'set up' in e['email_quote'][1]['error'], e['email_quote'])
check('email: staff 403', e['email_staff'] == 403, e['email_staff'])
i2 = e['inv_invoice'][1]
check('after deposit: invoice', i2['kind'] == 'invoice' and i2['paidCents'] == 50000 and i2['balanceCents'] == 167750 and i2['deposit']['dueCents'] == 0 and i2['deposit']['paidCents'] == 50000
      and i2['payments'][0]['method'] == 'Card' and i2['payments'][0]['deposit'] is True, i2)
check('payment over balance with tax refused', e['pay_over'][0] == 409, e['pay_over'])
check('tax off: owed is price less paid', e['tax_off_ok'] == 150000, e['tax_off_ok'])
check('pay the rest with tax', e['pay2'][0] == 200 and e['pay2'][1]['owedCents'] == 0, e['pay2'])
i3 = e['inv_paid'][1]
check('paid in full: paid', i3['kind'] == 'paid' and i3['balanceCents'] == 0 and len(i3['payments']) == 2, i3)
check('tax off refused when paid is more', e['tax_off_over'][0] == 409, e['tax_off_over'])
check('price under paid (with tax) refused', e['price_under'][0] == 409 and e['price_same'] == 200, (e['price_under'], e['price_same']))
cp = e['client_partial'][1]
check('partial client update', cp['clientName'] == 'Pat Example' and cp['clientPhone'] == '555 0102' and cp['clientEmail'] == '', cp)
check('bad email on update refused', e['client_bad_email'][0] == 400, e['client_bad_email'])
check('email without client email refused', e['email_noemail'][1][0] == 400 and 'email address' in e['email_noemail'][1][1]['error'], e['email_noemail'])
check('clear a field', e['client_clear'][1]['clientPhone'] == '' and e['client_clear'][1]['clientName'] == 'Pat Example', e['client_clear'])
check('audit client', e['audit_client'].endswith(': client details'), e['audit_client'])
check('no tax by default', e['inv_h2'][1]['taxCents'] == 0 and e['inv_h2'][1]['totalCents'] == 30000 and e['inv_h2'][1]['taxRate'] == 0, e['inv_h2'])
cc = e['copy'][1]
check('copy carries client and tax', cc['clientName'] == 'Ann Sample' and cc['clientEmail'] == 'ann@example.com' and cc['clientNote'] == 'Buffet for 60' and cc['addTax'] is True and cc['taxCents'] == 17750 and cc['paidCents'] == 0, cc)
check('repeat setting range', e['set_bad'] == 400 and e['set_neg'] == 400, (e['set_bad'], e['set_neg']))
names = [x['name'] for x in e['repeats']]
check('repeats: within 30 days, not released/booked again/past', names == ['Today mark', 'Lee lunch', 'Jones party', 'Kim dinner', 'Old held'] and e['repeat_days'] == 30, e['repeats'])
check('repeat check: 5 reminded, then none', e['check1'][1] == 5 and e['check2'] == 0 and e['check_staff'] == 403 and e['audit_repeat'] == 5 and e['warned'] == 5, (e['check1'][:2], e['check2'], e['check_staff'], e['audit_repeat'], e['warned']))
check('audit detail', e['audit_repeat_one'] and e['audit_repeat_one'].startswith('Jones party (') and ': a year on ' in e['audit_repeat_one'], e['audit_repeat_one'])
check('booking again takes it off', 'Kim dinner' in e['kim_before'] and e['kim_copy'] == 200 and 'Kim dinner' not in e['kim_after'], (e['kim_before'], e['kim_after']))
check('10 days', e['repeats_10'] == ['Today mark', 'Lee lunch', 'Jones party'], e['repeats_10'])
check('0 = off', e['repeats_0'] == (0, []) and e['check_off'] == 0, (e['repeats_0'], e['check_off']))
for p in GETS: same_get(p, JN, JG)
done()
