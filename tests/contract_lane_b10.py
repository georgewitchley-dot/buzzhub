"""caterhold.js vs caterhold.go / caterfeed.go:
- Catering calendar feed: GET/POST/DELETE /catering-holds/feed (owners only, audited) and the public
  GET /cal/catering/<token>.ics (held and used events from 30 days ago, all-day, escaped and folded, same bytes on both);
- Pay the deposit online: payLink on the quote/invoice when online payments are set up, GET /cpay/<token> makes a
  payment (kind 'catering', deposit while nothing is paid, else the balance) and goes on to the shared pay page; when it
  is paid (here: pay-to-handle claim, confirmed by staff) it is recorded once as a catering payment;
- Catering on the prep list: cateringNeeds on GET /prep (combined per ingredient, stock vs needed, shortfalls)."""
import re, datetime, subprocess, uuid, os
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jb10l2_n', '/tmp/jb10l2_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Ann Sample', 'staff', '6981'), ('Pat Example', 'manager', '6982')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample; Bistro, Inc', 'pay_handles_enabled': '0'}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    for who, pin in [('ann', '6981'), ('pat', '6982')]:
        JAR[(lab, who)] = f'/tmp/jb10l2_{lab}_{who}'; login(base, pin, JAR[(lab, who)])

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

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'holdId', 'createdAt', 'doneAt', 'userId', 'at', 'ingredientId')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    if isinstance(v, str):
        v = re.sub(r'C-\d+', 'C-n', v)
        v = re.sub(r'https?://[^/\s]+', 'BASE', v)
        v = re.sub(r'webcal://[^/\s]+', 'WEBCAL', v)
        v = re.sub(r'/cal/catering/[A-Za-z0-9_-]+\.ics', '/cal/catering/TOKEN.ics', v)
        v = re.sub(r'/(cpay|pay)/[A-Za-z0-9_-]{16,}', r'/\1/TOKEN', v)
        return v
    return v

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    aj, pj = JAR[(lab, 'ann')], JAR[(lab, 'pat')]
    today = C('GET', '/catering-holds')[1]['today']
    T = datetime.date.fromisoformat(today)
    D = lambda n: (T + datetime.timedelta(days=n)).isoformat()

    # ---------------- calendar feed ----------------
    r['feed_off'] = S('GET', '/catering-holds/feed')
    r['feed_mgr'] = S('GET', '/catering-holds/feed', None, pj)[0]
    r['feed_staff'] = S('POST', '/catering-holds/feed', {}, aj)[0]
    r['feed_mgr_post'] = S('POST', '/catering-holds/feed', {}, pj)[0]
    on = C('POST', '/catering-holds/feed', {})
    r['feed_on'] = strip(on)
    url1 = on[1]['url']; tok1 = re.search(r'/cal/catering/([^.]+)\.ics', url1).group(1)
    r['feed_webcal'] = on[1]['webcal'].startswith('webcal://') and on[1]['webcal'].endswith(f'{tok1}.ics')
    r['feed_tok_len'] = len(tok1)
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents, stock, low, active) VALUES (969401, 'B10 Rice', 'g', 0.3, 3000, 0, 1), (969402, 'B10 Beans', 'g', 0.4, 500, 0, 1), (969403, 'B10 Herbs', 'bunch', 1, NULL, 0, 1)")
    own(lab, f"""INSERT INTO catering_holds (id, name, event_date, status, price_cents, prep_day_before, client_name, client_email, client_phone, client_note, add_tax, created_at) VALUES
      (969501, 'Smith wedding', '{D(1)}', 'held', 120000, 0, 'Ann Sample', 'ann@example.com', '555-0100', 'Buffet for 60; set up by 11:30, side door', 0, '2026-01-02 03:04:05'),
      (969502, 'Office lunch', '{D(2)}', 'held', NULL, 1, '', '', '', '', 0, '2026-01-03 03:04:05'),
      (969503, 'Lee party, with a name long enough to fold the summary line over seventy five octets ééé', '{D(1)}', 'held', 30000, 0, 'Pat Example', '', '', 'Line one
Line two \\ back', 0, '2026-01-04 03:04:05'),
      (969504, 'Old used', '{D(-10)}', 'used', 50000, 0, '', '', '', '', 0, '2026-01-05 03:04:05'),
      (969505, 'Too old', '{D(-31)}', 'used', NULL, 0, '', '', '', '', 0, '2026-01-06 03:04:05'),
      (969506, 'Released one', '{D(3)}', 'released', NULL, 0, '', '', '', '', 0, '2026-01-07 03:04:05'),
      (969507, 'Later event', '{D(9)}', 'held', NULL, 0, '', '', '', '', 0, '2026-01-08 03:04:05')""")
    own(lab, """INSERT INTO catering_hold_lines (hold_id, ingredient_id, name, unit, qty) VALUES
      (969501, 969401, 'B10 Rice', 'g', 1500), (969501, 969402, 'B10 Beans', 'g', 300), (969501, 969403, 'B10 Herbs', 'bunch', 4),
      (969502, 969401, 'B10 Rice', 'g', 700.5), (969502, 969402, 'B10 Beans', 'g', 250),
      (969503, 969401, 'B10 Rice', 'g', 200), (969507, 969401, 'B10 Rice', 'g', 900), (969504, 969401, 'B10 Rice', 'g', 100)""")
    own(lab, f"INSERT INTO catering_hold_payments (hold_id, amount_cents, paid_on, method) VALUES (969504, 50000, '{D(-12)}', 'Check'), (969503, 10000, '{D(-1)}', 'Cash')")
    ics = head(base, f'/cal/catering/{tok1}.ics')
    r['ics_status'] = ics[:2]
    r['ics'] = ics[3]
    r['ics_bad'] = head(base, '/cal/catering/nottherighttoken12345678.ics')[:2]
    r['ics_noext'] = head(base, f'/cal/catering/{tok1}')[0]
    again = C('POST', '/catering-holds/feed', {})
    tok2 = re.search(r'/cal/catering/([^.]+)\.ics', again[1]['url']).group(1)
    r['reset_new'] = tok2 != tok1
    r['ics_old'] = head(base, f'/cal/catering/{tok1}.ics')[0]
    r['ics_new'] = head(base, f'/cal/catering/{tok2}.ics')[0]
    r['feed_delete_mgr'] = S('DELETE', '/catering-holds/feed', None, pj)[0]
    r['feed_delete'] = S('DELETE', '/catering-holds/feed')
    r['feed_delete2'] = S('DELETE', '/catering-holds/feed')
    r['ics_off'] = head(base, f'/cal/catering/{tok2}.ics')[0]
    r['audit_feed'] = q(lab, "SELECT group_concat(detail, ' | ') FROM (SELECT detail FROM audit WHERE action = 'catering.feed' ORDER BY id) x")

    # ---------------- prep list ----------------
    pr = C('GET', f'/prep?date={D(1)}')
    r['prep_status'] = pr[0]
    r['prep_needs'] = strip(pr[1].get('cateringNeeds'))
    r['prep_needs_none'] = strip(C('GET', f'/prep?date={D(5)}')[1].get('cateringNeeds'))
    r['prep_staff'] = C('GET', f'/prep?date={D(1)}', None, aj)[0]

    # ---------------- pay online ----------------
    r['inv_nopay'] = (lambda v: (v['payLink'], v['payPart'], v['payCents']))(C('GET', '/catering-holds/969501/invoice')[1])
    r['tok_before'] = q(lab, "SELECT COUNT(*) FROM catering_holds WHERE pay_token IS NOT NULL")
    C('PUT', '/settings', {'pay_handles_enabled': '1', 'pay_cashapp': '$SampleShop'})
    inv = C('GET', '/catering-holds/969501/invoice')[1]
    r['inv_pay'] = strip((inv['payLink'], inv['payPart'], inv['payCents']))
    link = inv['payLink']; ptok = re.search(r'/cpay/([A-Za-z0-9_-]+)', link).group(1)
    r['inv_pay_same'] = C('GET', '/catering-holds/969501/invoice')[1]['payLink'] == link
    r['inv_nothing'] = C('GET', '/catering-holds/969502/invoice')[1]['payLink']
    r['inv_partpaid'] = strip((lambda v: (v['payPart'], v['payCents']))(C('GET', '/catering-holds/969503/invoice')[1]))
    r['inv_paid_up'] = C('GET', '/catering-holds/969504/invoice')[1]['payLink']
    h1 = head(base, f'/cpay/{ptok}')
    r['cpay1'] = (h1[0], strip(h1[2]))
    h2 = head(base, f'/cpay/{ptok}')
    r['cpay_reuse'] = h1[2] == h2[2] and h2[0] == 302
    r['cpay_rows'] = q(lab, "SELECT COUNT(*) FROM payments WHERE kind = 'catering'")
    r['cpay_row'] = q(lab, "SELECT amount_cents || ' ' || method || ' ' || status || ' ' || label || ' ' || meta || ' ' || COALESCE(email, '-') FROM payments WHERE kind = 'catering' ORDER BY id DESC LIMIT 1")
    paytok = re.search(r'/pay/([A-Za-z0-9_-]+)', h1[2]).group(1)
    pv = call(base, 'GET', f'/api/pay/{paytok}')
    r['paypage'] = (pv[0], pv[1].get('amountCents'), pv[1].get('descr'), strip(pv[1].get('lines')), pv[1].get('status'), strip(pv[1].get('successUrl')))
    r['cpay_bad'] = head(base, '/cpay/nosuchtoken1234567890abc')[:2]
    r['cpay_short'] = head(base, '/cpay/abc')[0]
    r['audit_link'] = q(lab, "SELECT detail FROM audit WHERE action = 'catering.pay_link' ORDER BY id DESC LIMIT 1")
    # the client says they paid by Cash App; staff confirm; it lands on the event once
    r['claim'] = call(base, 'POST', f'/api/pay/{paytok}/claim', {'app': 'cashapp', 'name': 'Ann Sample'})[0]
    pid = q(lab, "SELECT id FROM payments WHERE kind = 'catering' ORDER BY id DESC LIMIT 1")
    r['confirm'] = C('POST', f'/payments/{pid}/confirm', {})[0]
    r['confirm2'] = C('POST', f'/payments/{pid}/confirm', {})[0]
    hv = C('GET', '/catering-holds')[1]
    ev = next(x for x in hv['holds'] if x['name'] == 'Smith wedding')
    r['after_paid'] = strip((ev['paidCents'], ev['owedCents'], ev['depositCents'], [(p['amountCents'], p['method'], p['deposit'], p['by']) for p in ev['payments']]))
    r['hp_rows'] = q(lab, f"SELECT COUNT(*) FROM catering_hold_payments WHERE payment_id = {pid}")
    r['audit_paid'] = q(lab, "SELECT detail FROM audit WHERE action = 'catering.payment' ORDER BY id DESC LIMIT 1")
    # the hook again (e.g. a webhook retry) does not record it twice
    own(lab, f"UPDATE payments SET status = 'pending', claimed_at = '2026-01-01 00:00:00' WHERE id = {pid}")
    r['confirm3'] = C('POST', f'/payments/{pid}/confirm', {})[0]
    r['hp_rows2'] = q(lab, f"SELECT COUNT(*) FROM catering_hold_payments WHERE payment_id = {pid}")
    # now the link asks for the balance
    inv2 = C('GET', '/catering-holds/969501/invoice')[1]
    r['inv_balance'] = strip((inv2['payLink'] == link, inv2['payPart'], inv2['payCents'], inv2['kind']))
    h3 = head(base, f'/cpay/{ptok}')
    r['cpay_balance'] = (h3[0], h3[2] != h1[2])
    r['cpay_row2'] = q(lab, "SELECT amount_cents || ' ' || meta FROM payments WHERE kind = 'catering' ORDER BY id DESC LIMIT 1")
    # paid in full: nothing to pay
    C('POST', '/catering-holds/969501/payments', {'amountCents': 60000, 'method': 'Check'})
    r['cpay_full'] = head(base, f'/cpay/{ptok}')[:2] + (head(base, f'/cpay/{ptok}')[3],)
    r['inv_full'] = C('GET', '/catering-holds/969501/invoice')[1]['payLink']
    # released: no longer booked
    l3 = C('GET', '/catering-holds/969503/invoice')[1]['payLink']; t3 = re.search(r'/cpay/([A-Za-z0-9_-]+)', l3).group(1)
    C('POST', '/catering-holds/969503/release', {})
    r['cpay_released'] = head(base, f'/cpay/{t3}')[::3]
    # payments not set up: no link, plain 400
    C('PUT', '/settings', {'pay_handles_enabled': '0'})
    C('PUT', '/catering-holds/969507/price', {'priceCents': 9900})
    own(lab, "UPDATE catering_holds SET pay_token = 'b10tokenb10tokenb10token' WHERE id = 969507")
    r['inv_off'] = C('GET', '/catering-holds/969507/invoice')[1]['payLink']
    r['cpay_off'] = head(base, '/cpay/b10tokenb10tokenb10token')[::3]
    r['feed_list'] = S('GET', '/catering-holds/feed')

keys = list(res['node'])
for k in keys:
    check(f'{k}: same answer', res['node'][k] == res['go'].get(k), (res['node'][k], res['go'].get(k)))
check('same steps', set(res['node']) == set(res['go']))
e = res['node']
check('feed off at first', e['feed_off'] == (200, {'on': False, 'url': None, 'webcal': None}), e['feed_off'])
check('feed owners only', (e['feed_mgr'], e['feed_staff'], e['feed_mgr_post'], e['feed_delete_mgr']) == (403, 403, 403, 403), (e['feed_mgr'], e['feed_staff'], e['feed_mgr_post']))
check('feed on: link and webcal', e['feed_on'][0] == 200 and e['feed_on'][1]['url'] == 'BASE/cal/catering/TOKEN.ics' and e['feed_webcal'] and e['feed_tok_len'] == 32, e['feed_on'])
ics = e['ics']
check('ics served as calendar', e['ics_status'] == (200, 'text/calendar; charset=utf-8'), e['ics_status'])
check('ics: CRLF, begins and ends', ics.startswith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n') and ics.endswith('END:VCALENDAR\r\n') and '\n' not in ics.replace('\r\n', ''), ics[:80])
check('ics: lines at most 75 octets', all(len(l.encode()) <= 75 for l in ics.split('\r\n')), [l for l in ics.split('\r\n') if len(l.encode()) > 75])
un = ics.replace('\r\n ', '')
check('ics: escaped business name', 'X-WR-CALNAME:Sample\\; Bistro\\, Inc catering' in un, un[:300])
check('ics: held and used from 30 days, not released or too old', un.count('BEGIN:VEVENT') == 5 and 'Too old' not in un and 'Released one' not in un, un.count('BEGIN:VEVENT'))
check('ics: summary with money owed', 'SUMMARY:Catering: Smith wedding ($1200.00 owed)' in un and 'SUMMARY:Catering: Old used (paid)' in un and 'SUMMARY:Catering: Office lunch\r\n' in un, un)
check('ics: all-day dates, stable stamp and uid', f"DTSTART;VALUE=DATE:{e['ics'].split('DTSTART;VALUE=DATE:')[1][:8]}" in un and 'DTSTAMP:20260102T030405Z' in un and 'UID:catering-969501-main@buzzhub' in un, un[:600])
check('ics: notes', 'DESCRIPTION:Client: Ann Sample\\nPhone: 555-0100\\nEmail: ann@example.com\\nPrep on the day.\\nTotal $1200.00\\, paid $0.00\\, $1200.00 still owed.\\nSet aside: 1500 g B10 Rice\\, 300 g B10 Beans\\, 4 bunch B10 Herbs\\nNote: Buffet for 60\\; set up by 11:30\\, side door' in un
      and 'Prep the day before (' in un and 'Line one\\nLine two \\\\ back' in un, un)
check('ics: bad token 404, no .ics 404', e['ics_bad'][0] == 404 and e['ics_noext'] == 404, (e['ics_bad'], e['ics_noext']))
check('reset: new link, old one stops', e['reset_new'] and e['ics_old'] == 404 and e['ics_new'] == 200, (e['reset_new'], e['ics_old'], e['ics_new']))
check('turn off', e['feed_delete'] == (200, {'on': False, 'url': None, 'webcal': None}) and e['ics_off'] == 404, (e['feed_delete'], e['ics_off']))
check('feed audited', e['audit_feed'] == 'calendar link turned on | calendar link reset, the old link stopped working | calendar link turned off', e['audit_feed'])
pn = e['prep_needs']
check('prep needs: status, staff can see', e['prep_status'] == 200 and e['prep_staff'] == 200, (e['prep_status'], e['prep_staff']))
check('prep needs: events on the day and the next day', [x['name'] for x in pn['events']] == ['Smith wedding', 'Lee party, with a name long enough to fold the summary line over seventy five octets ééé', 'Office lunch'] and pn['events'][2]['dayBefore'] is True, pn['events'])
rice = pn['ingredients'][0]
check('prep needs: rice combined, set aside for later event, short', rice['name'] == 'B10 Rice' and rice['qty'] == 2400.5 and rice['onHand'] == 3000 and rice['setAside'] == 900 and rice['available'] == 2100 and rice['short'] is True and rice['shortBy'] == 300.5, rice)
check('prep needs: rice sentence', rice['sentence'] == 'B10 Rice: 2400.5 g for Smith wedding, Lee party, with a name long enough to fold the summary line over seventy five octets ééé and Office lunch. 3000 g on hand, 900 g of it set aside for other events. Short by 300.5 g.', rice['sentence'])
beans = pn['ingredients'][1]; herbs = pn['ingredients'][2]
check('prep needs: beans short by 50, herbs not counted', beans['qty'] == 550 and beans['shortBy'] == 50 and herbs['tracked'] is False and herbs['onHand'] is None and 'check it by hand' in herbs['sentence'], (beans, herbs))
check('prep needs: summary sentence', pn['shortCount'] == 2 and pn['sentence'].startswith('3 catering events to prep on ') and pn['sentence'].endswith('Office lunch (the next day). 2 ingredients are short.'), pn['sentence'])
check('prep needs: none', e['prep_needs_none']['events'] == [] and e['prep_needs_none']['sentence'].startswith('No catering to prep on '), e['prep_needs_none'])
check('no pay link while payments are off', e['inv_nopay'] == (None, None, 0) and e['tok_before'] == 0, e['inv_nopay'])
check('pay link: deposit 50%', e['inv_pay'] == ['BASE/cpay/TOKEN', 'deposit', 60000] and e['inv_pay_same'], e['inv_pay'])
check('no link without price / when paid up; balance when part paid', e['inv_nothing'] is None and e['inv_paid_up'] is None and e['inv_partpaid'] == ['balance', 20000], (e['inv_nothing'], e['inv_paid_up'], e['inv_partpaid']))
check('cpay: redirect to the pay page, reused', e['cpay1'] == (302, 'BASE/pay/TOKEN') and e['cpay_reuse'] and e['cpay_rows'] == 1, (e['cpay1'], e['cpay_reuse'], e['cpay_rows']))
check('cpay: payment row', e['cpay_row'] == '60000 card pending Smith wedding deposit {"holdId":969501,"part":"deposit"} ann@example.com', e['cpay_row'])
check('pay page shows it', e['paypage'][:3] == (200, 60000, 'Smith wedding deposit') and e['paypage'][4] == 'pending' and e['paypage'][5] == 'BASE/go', e['paypage'])
check('cpay: bad link 404 plain', e['cpay_bad'] == (404, 'text/plain; charset=utf-8') and e['cpay_short'] == 404, (e['cpay_bad'], e['cpay_short']))
check('cpay audited', e['audit_link'].startswith('Smith wedding (') and e['audit_link'].endswith('): deposit $600.00 opened'), e['audit_link'])
check('claim and confirm', (e['claim'], e['confirm'], e['confirm2']) == (200, 200, 409), (e['claim'], e['confirm'], e['confirm2']))
check('paid online: recorded as the deposit', e['after_paid'] == [60000, 60000, 60000, [[60000, 'Cash App', True, None]]] and e['hp_rows'] == 1, e['after_paid'])
check('paid online audited', e['audit_paid'].endswith(': deposit $600.00 paid online by Cash App'), e['audit_paid'])
check('recorded once', e['confirm3'] == 200 and e['hp_rows2'] == 1, (e['confirm3'], e['hp_rows2']))
check('then the balance', e['inv_balance'] == [True, 'balance', 60000, 'invoice'] and e['cpay_balance'] == (302, True) and e['cpay_row2'] == '60000 {"holdId":969501,"part":"balance"}', (e['inv_balance'], e['cpay_balance'], e['cpay_row2']))
check('paid in full: 400, no link', e['cpay_full'] == (400, 'text/plain; charset=utf-8', 'Nothing is owed for this event. Thank you!') and e['inv_full'] is None, (e['cpay_full'], e['inv_full']))
check('released: 400', e['cpay_released'] == (400, 'This event is no longer booked. Contact us.'), e['cpay_released'])
check('payments off: no link, plain 400', e['inv_off'] is None and e['cpay_off'] == (400, 'Online payment is not set up. Contact us to pay.'), (e['inv_off'], e['cpay_off']))
done()
