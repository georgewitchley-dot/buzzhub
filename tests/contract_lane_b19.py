"""Round 61, lane B: dietary needs on catering events, and the "your quote ends soon" email
(caterhold.js / caterdiet.js / quoteseen.js / catexpiry.js vs their Go ports).

1. Dietary needs: counts for vegetarian, vegan, gluten-free, dairy-free and nut allergy (whole numbers 0-10000) plus
   "other" (up to 300 characters). Checked (and refused when the counts add up to more than the guests), set on create,
   replaced or cleared with PUT /client, carried over by Book again (or replaced / cleared by the copy). The event,
   invoice, quote page and kitchen prep groups add dietary, dietaryText and dietaryAllergy; the quote email and the
   calendar notes add "Dietary needs: ..."; the quote page's "What changed" compares them ("Vegetarian: was 4, now 6"),
   with no false change for events without them or for older snapshots.
2. Quote expiry reminder: POST /catering-holds/quote-expiry-check emails the client once, 3 days before the quote ends,
   when it isn't accepted, released or past and the client has an email; kept per end day (a new end day can be
   reminded again); setting catering_quote_expiry_reminder; a failed email is tried again; the event shows
   quoteExpiryRemindedOn; the sent emails log has kind catering-quote-expiring.

This file runs a fake mail server on 127.0.0.1:$FAKE_MAIL_PORT (default 18382). Both servers must be started with
    BUZZHUB_TEST_PROVIDERS=1 MAIL_API_KEY=mk_test_fake MAIL_API_BASE=http://127.0.0.1:18382
(tests/run_all.sh does this for lane_b19)."""
import datetime, json, os, re, subprocess, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from contractlib import *
from tablekit import sqlite, pg

# ---------------- the fake mail server ----------------
PORT = int(os.environ.get('FAKE_MAIL_PORT', '18382'))
LOG = []; FAIL = set(); LOCK = threading.Lock()

class Fake(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def reply(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0)
        raw = self.rfile.read(n).decode() if n else ''
        with LOCK:
            LOG.append({'path': self.path, 'body': json.loads(raw) if raw.strip() else None})
        if self.path != '/send': return self.reply(404, {'error': 'no route'})
        if 'mail' in FAIL: return self.reply(500, {'error': 'fake mail server is down'})
        return self.reply(200, {'id': f'msg{len(LOG)}'})

srv = ThreadingHTTPServer(('127.0.0.1', PORT), Fake)
threading.Thread(target=srv.serve_forever, daemon=True).start()

# ---------------- helpers ----------------
JN, JG = '/tmp/jb19_n', '/tmp/jb19_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '7392'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Ann Sample', 'role': 'staff', 'pin': '7391'}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro', 'tax_rate': '8.25', 'business_phone': '555-0100',
                                              'pay_handles_enabled': '0', 'catering_quote_valid_days': '14'}, jar=jar)

TODAY = call(N, 'GET', '/api/staff/catering-holds', jar=JN)[1]['today']
T = datetime.date.fromisoformat(TODAY)
D = lambda n: (T + datetime.timedelta(days=n)).isoformat()
def dl(d):  # "Saturday, Jan 9"
    x = datetime.date.fromisoformat(d)
    return f"{['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'][x.weekday()]}, {['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][x.month - 1]} {x.day}"

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}')
IDS = ('id', 'holdId', 'createdAt', 'userId', 'at', 'repliedAt', 'doneAt', 'acceptedAt')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    if isinstance(v, str):
        v = re.sub(r'https?://(localhost|127\.0\.0\.1):\d+', 'BASE', v)
        v = re.sub(r'/(cpay|pay|quote)/[A-Za-z0-9_-]{16,}', r'/\1/TOKEN', v)
        v = re.sub(r'C-\d+', 'C-N', v)
        return v
    return v

def mails():
    """The emails the fake got since the last call: (to, subject, text), links and tokens stripped."""
    with LOCK:
        out = [dict(x) for x in LOG]; LOG.clear()
    return [((x['body'] or {}).get('to'), strip((x['body'] or {}).get('subject')), strip((x['body'] or {}).get('text'))) for x in out]

def ics(url):
    """The calendar file, lines unfolded."""
    raw = subprocess.run(['curl', '-s', url], capture_output=True).stdout.decode()
    return raw.replace('\r\n ', '').split('\r\n')

DK = ('name', 'guests', 'dietary', 'dietaryText', 'dietaryAllergy')
dv = lambda x: tuple(x.get(k, 'MISSING') for k in DK)
QK = ('guests', 'dietary', 'dietaryText', 'dietaryAllergy', 'changes', 'changesText')
qv = lambda y: (y[0],) + tuple(strip(y[1]).get(k, 'MISSING') for k in QK) if y[0] == 200 else y

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    MJ = f'/tmp/jb19_{lab}_pat'; login(base, '7392', MJ)
    SJ = f'/tmp/jb19_{lab}_ann'; login(base, '7391', SJ)
    mails()
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents, stock, low, active) VALUES (991901, 'B19 Rice', 'g', 0.3, 90000, 0, 1)")
    LN = [{'ingredientId': 991901, 'qty': 100}]
    hold = lambda i: next(x for x in (lambda d: d['holds'] + d['done'])(C('GET', '/catering-holds')[1]) if x['id'] == i)
    tokof = lambda i: re.search(r'/quote/([A-Za-z0-9_-]+)', C('GET', f'/catering-holds/{i}/invoice')[1]['quoteLink']).group(1)

    # ================= 1. dietary needs =================
    mk = lambda b, d=20: C('POST', '/catering-holds', {'eventDate': D(d), 'lines': LN, **b})
    r['d_bad'] = [mk({'name': 'B19 Bad', 'dietary': x}) for x in ('lots', [1], {'vegan': -1}, {'vegan': 1.5}, {'nutAllergy': 10001}, {'vegetarian': '4'},
                                                                   {'glutenFree': True}, {'dairyFree': 2, 'other': 5}, {'other': 'x' * 301})]
    r['d_bad_sum'] = mk({'name': 'B19 Bad', 'guests': 10, 'dietary': {'vegetarian': 8, 'vegan': 3}})
    r['d_bad_sum1'] = mk({'name': 'B19 Bad', 'guests': 1, 'dietary': {'nutAllergy': 2}})
    r['d_bad_rows'] = q(lab, "SELECT COUNT(*) FROM catering_holds WHERE name = 'B19 Bad'")
    r['d_trim'] = (lambda y: (y[0], dv(y[1])))(mk({'name': 'B19 Trim', 'dietary': {'other': '  ' + 'y' * 300 + '  ', 'vegan': None}}))
    x = mk({'name': 'B19 Smith wedding', 'guests': 60, 'clientName': 'Ann Sample', 'clientEmail': 'ann@example.com',
            'dietary': {'vegetarian': 4, 'vegan': 2, 'glutenFree': 0, 'unknown': 9}})
    a = x[1]['id']
    r['d_create'] = (x[0], dv(x[1]))
    C('PUT', f'/catering-holds/{a}/price', {'priceCents': 100000})
    r['d_hold'] = dv(hold(a))
    inv = C('GET', f'/catering-holds/{a}/invoice')[1]
    r['d_invoice'] = dv(inv)
    tok = tokof(a)
    P = lambda t=None: call(base, 'GET', f'/api/catering-quote/{t or tok}')
    r['q_first'] = qv(P())
    r['q_same'] = qv(P())
    y = C('PUT', f'/catering-holds/{a}/client', {'dietary': {'vegetarian': 6, 'vegan': 2, 'nutAllergy': 1, 'other': 'Shellfish allergy for one guest'}})
    r['d_put'] = (y[0], dv(y[1]))
    r['q_changed'] = qv(P())
    r['q_still'] = qv(P())
    # the counts can't add up to more than the guests, whichever of the two changes
    r['d_put_guests_low'] = C('PUT', f'/catering-holds/{a}/client', {'guests': 5})
    r['d_put_diet_high'] = C('PUT', f'/catering-holds/{a}/client', {'guests': 9, 'dietary': {'vegetarian': 10}})
    r['d_put_both'] = (lambda y: (y[0], dv(y[1])))(C('PUT', f'/catering-holds/{a}/client', {'guests': 9, 'dietary': {'vegetarian': 6, 'vegan': 2, 'nutAllergy': 1}}))
    r['d_put_bad'] = [C('PUT', f'/catering-holds/{a}/client', {'dietary': x}) for x in ({'dairyFree': -2}, {'other': 'z' * 301}, 7)]
    r['d_put_guests_clear'] = (lambda y: (y[0], dv(y[1])))(C('PUT', f'/catering-holds/{a}/client', {'guests': None}))
    r['d_clear'] = (lambda y: (y[0], dv(y[1])))(C('PUT', f'/catering-holds/{a}/client', {'dietary': None, 'guests': 60}))
    r['q_cleared'] = qv(P())
    r['d_empty'] = (lambda y: (y[0], dv(y[1])))(C('PUT', f'/catering-holds/{a}/client', {'dietary': {'vegan': 0, 'other': '   '}}))
    r['d_other_allergy'] = (lambda y: (y[0], dv(y[1])))(C('PUT', f'/catering-holds/{a}/client', {'dietary': {'other': 'One guest is ALLERGIC to sesame'}}))
    r['d_final'] = (lambda y: (y[0], dv(y[1])))(C('PUT', f'/catering-holds/{a}/client', {'dietary': {'vegetarian': 6, 'dairyFree': 3, 'other': 'No pork'}}))
    r['q_final'] = qv(P())
    r['d_audit'] = q(lab, "SELECT string_agg(detail, ' | ' ORDER BY id) FROM audit WHERE action = 'catering.client'") if lab == 'go' else \
        q(lab, "SELECT group_concat(detail, ' | ') FROM (SELECT detail FROM audit WHERE action = 'catering.client' ORDER BY id)")
    # an event without dietary needs never shows a change, and its snapshot has none
    b = mk({'name': 'B19 Office lunch', 'clientName': 'Pat Example', 'dietary': {}})[1]['id']
    r['d_none'] = dv(hold(b))
    C('PUT', f'/catering-holds/{b}/price', {'priceCents': 50000})
    tokb = tokof(b)
    r['q_none_first'] = qv(P(tokb))
    r['q_none_again'] = qv(P(tokb))
    r['q_none_snap'] = 'dietary' in (q(lab, f'SELECT last FROM catering_quote_views WHERE hold_id = {b}') or '')
    # a snapshot from before this change (no dietary key) on an event that has none: no change
    own(lab, f"""UPDATE catering_quote_views SET last = '{{"eventDate":"{D(20)}","lines":[{{"label":"Catering for B19 Office lunch, x","amountCents":50000}}],"subtotalCents":50000,"servicePct":0,"serviceCents":0,"taxCents":0,"totalCents":50000}}' WHERE hold_id = {b}""")
    r['q_none_old'] = (lambda y: (y[0], [c['what'] for c in y[1]['changes']]))(P(tokb))
    # Book again carries them, or takes new ones, or clears them
    cp = lambda body: (lambda y: (y[0], dv(y[1]) if y[0] == 200 else y[1]))(C('POST', f'/catering-holds/{a}/copy', {'eventDate': D(40), **body}))
    r['d_copy'] = cp({})
    r['d_copy_new'] = cp({'name': 'B19 Smith party', 'dietary': {'glutenFree': 5}})
    r['d_copy_none'] = cp({'name': 'B19 Smith dinner', 'dietary': None})
    r['d_copy_few'] = cp({'name': 'B19 Smith x', 'guests': 3})
    r['d_copy_bad'] = cp({'name': 'B19 Smith x', 'dietary': {'vegan': 'two'}})
    # the kitchen prep groups for the event day
    prep = C('GET', f'/prep?date={D(20)}')[1]
    r['d_prep'] = sorted((g['name'], g.get('dietary', 'MISSING'), g.get('dietaryText', 'MISSING'), g.get('dietaryAllergy', 'MISSING')) for g in prep['catering'])
    # the calendar feed notes
    feed = C('POST', '/catering-holds/feed', {})[1]
    lines = ics(feed['url'])
    r['d_feed'] = sorted(l for l in lines if l.startswith('DESCRIPTION:') and ('Client: Ann Sample' in l or 'Client: Pat Example' in l))
    # the quote email
    r['d_email'] = S('POST', f'/catering-holds/{a}/invoice/email', {})
    r['d_email_mail'] = mails()
    r['d_email_none'] = S('POST', f'/catering-holds/{b}/invoice/email', {})  # no client email

    # ================= 2. quote expiry reminder =================
    def ev(name, email='ann@example.com', d=30, price=80000, client='Ann Sample'):
        i = mk({'name': name, 'clientName': client, 'clientEmail': email}, d)[1]['id']
        C('PUT', f'/catering-holds/{i}/price', {'priceCents': price})
        tokof(i)
        return i
    CHK = lambda j=jar: (lambda y: (y[0], strip(y[1])))(C('POST', '/catering-holds/quote-expiry-check', {}, j))
    VAL = lambda i, d: C('PUT', f'/catering-holds/{i}/quote-valid', {'validUntil': D(d) if d is not None else None})[0]
    r['x_first'] = CHK()   # the events above end in 14 days: nothing yet
    e1 = ev('B19 Garden party')
    r['x_five'] = (VAL(e1, 5), CHK())
    r['x_three'] = (VAL(e1, 3), CHK())
    r['x_three_mail'] = mails()
    r['x_three_hold'] = hold(e1)['quoteExpiryRemindedOn']
    r['x_again'] = CHK()
    r['x_again_mail'] = mails()
    # moving the end day later starts over (nothing yet, it is too far off)
    r['x_extend'] = (VAL(e1, 10), hold(e1)['quoteExpiryRemindedOn'], CHK())
    # an end day of tomorrow that is moved to 3 days from now gets a second reminder for the new day
    e2 = ev('B19 Birthday lunch', client='Pat Example', email='pat@example.com')
    r['x_tomorrow'] = (VAL(e2, 1), CHK())
    r['x_tomorrow_mail'] = mails()
    r['x_moved'] = (VAL(e2, 3), hold(e2)['quoteExpiryRemindedOn'], CHK())
    r['x_moved_mail'] = mails()
    r['x_moved_hold'] = hold(e2)['quoteExpiryRemindedOn']
    # not for accepted, released, past events or clients without an email
    e3 = ev('B19 Accepted')
    VAL(e3, 2)
    r['x_accept'] = call(base, 'POST', f'/api/catering-quote/{tokof(e3)}/accept', {'name': 'Ann Sample', 'agree': True})[0]
    own(lab, f"UPDATE catering_holds SET quote_valid_until = '{D(2)}' WHERE id = {e3}")
    e4 = ev('B19 Released'); VAL(e4, 2); C('POST', f'/catering-holds/{e4}/release', {})
    e5 = ev('B19 Past'); VAL(e5, 2); own(lab, f"UPDATE catering_holds SET event_date = '{D(-1)}' WHERE id = {e5}")
    e6 = ev('B19 No email', email=''); VAL(e6, 2)
    e7 = ev('B19 Expired'); own(lab, f"UPDATE catering_holds SET quote_valid_until = '{D(-1)}' WHERE id = {e7}")
    r['x_skipped'] = CHK()
    r['x_skipped_mail'] = mails()
    # the setting turns it off
    e8 = ev('B19 Retirement', client='Pat Example', email='pat@example.com', d=25)
    VAL(e8, 0)
    r['x_setting_bad'] = C('PUT', '/settings', {'catering_quote_expiry_reminder': 'yes'})[0]
    r['x_setting_off'] = C('PUT', '/settings', {'catering_quote_expiry_reminder': '0'})[0]
    r['x_off'] = CHK()
    r['x_off_setting'] = C('GET', '/settings')[1].get('catering_quote_expiry_reminder')
    C('PUT', '/settings', {'catering_quote_expiry_reminder': '1'})
    # a failed email is tried again next time
    FAIL.add('mail')
    r['x_fail'] = CHK()
    FAIL.discard('mail')
    r['x_fail_hold'] = hold(e8)['quoteExpiryRemindedOn']
    mails()
    r['x_retry'] = CHK()
    r['x_retry_mail'] = mails()
    r['x_staff'] = C('POST', '/catering-holds/quote-expiry-check', {}, SJ)[0]
    r['x_manager'] = CHK(MJ)[0]
    r['x_audit'] = q(lab, "SELECT string_agg(detail, ' | ' ORDER BY id) FROM audit WHERE action = 'catering.quote_expiry_reminder'") if lab == 'go' else \
        q(lab, "SELECT group_concat(detail, ' | ') FROM (SELECT detail FROM audit WHERE action = 'catering.quote_expiry_reminder' ORDER BY id)")
    r['x_log'] = q(lab, "SELECT COUNT(*) || ' ' || SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) FROM email_log WHERE kind = 'catering-quote-expiring'")
    r['x_list_field'] = sorted((x['name'], x['quoteExpiryRemindedOn']) for x in C('GET', '/catering-holds')[1]['holds'] if x['name'].startswith('B19 '))

srv.shutdown()
keys = list(res['node'])
for k in keys:
    check(f'{k}: same answer', res['node'][k] == res['go'].get(k), (res['node'][k], res['go'].get(k)))
check('same steps', set(res['node']) == set(res['go']))
e = res['node']

# 1
FULL = lambda **k: {'vegetarian': 0, 'vegan': 0, 'glutenFree': 0, 'dairyFree': 0, 'nutAllergy': 0, 'other': '', **k}
check('dietary: bad values refused', [y for y in e['d_bad']] == [
    (400, {'error': 'Give the dietary needs as counts'}), (400, {'error': 'Give the dietary needs as counts'}),
    (400, {'error': 'Give the vegan count as a whole number from 0 to 10000'}), (400, {'error': 'Give the vegan count as a whole number from 0 to 10000'}),
    (400, {'error': 'Give the nut allergy count as a whole number from 0 to 10000'}), (400, {'error': 'Give the vegetarian count as a whole number from 0 to 10000'}),
    (400, {'error': 'Give the gluten-free count as a whole number from 0 to 10000'}), (400, {'error': 'Write the other dietary needs as text'}),
    (400, {'error': 'Keep the other dietary needs to 300 characters or fewer'})], e['d_bad'])
check('dietary: more than the guests refused', e['d_bad_sum'] == (400, {'error': 'The dietary counts add up to 11, more than the 10 guests. Lower the counts or change the guest count.'})
      and e['d_bad_sum1'] == (400, {'error': 'The dietary counts add up to 2, more than the 1 guest. Lower the counts or change the guest count.'}) and e['d_bad_rows'] == 0,
      (e['d_bad_sum'], e['d_bad_sum1'], e['d_bad_rows']))
check('dietary: other is trimmed', e['d_trim'] == (200, ('B19 Trim', None, FULL(other='y' * 300), 'Other: ' + 'y' * 300, False)), e['d_trim'])
check('dietary: on create', e['d_create'] == (200, ('B19 Smith wedding', 60, FULL(vegetarian=4, vegan=2), '4 vegetarian, 2 vegan', False)) and e['d_hold'] == e['d_create'][1]
      and e['d_invoice'][1:] == e['d_create'][1][1:], (e['d_create'], e['d_hold'], e['d_invoice']))
check('dietary: on the quote page, nothing changed yet', e['q_first'] == (200, 60, FULL(vegetarian=4, vegan=2), '4 vegetarian, 2 vegan', False, [], None) and e['q_same'] == e['q_first'], e['q_first'])
ALL = FULL(vegetarian=6, vegan=2, nutAllergy=1, other='Shellfish allergy for one guest')
check('dietary: replaced with PUT /client, allergy flagged', e['d_put'] == (200, ('B19 Smith wedding', 60, ALL, '6 vegetarian, 2 vegan, 1 nut allergy. Other: Shellfish allergy for one guest', True)), e['d_put'])
CH = [{'what': 'Vegetarian', 'was': '4', 'now': '6'}, {'what': 'Nut allergy', 'was': '0', 'now': '1'}, {'what': 'Other dietary needs', 'was': 'None', 'now': 'Shellfish allergy for one guest'}]
check('dietary: "What changed"', e['q_changed'][5:] == (CH, 'Vegetarian: was 4, now 6. Nut allergy: was 0, now 1. Other dietary needs: was None, now Shellfish allergy for one guest.')
      and e['q_still'][5] == CH, (e['q_changed'], e['q_still']))
check('dietary: guests and counts checked together', e['d_put_guests_low'] == (400, {'error': 'The dietary counts add up to 9, more than the 5 guests. Lower the counts or change the guest count.'})
      and e['d_put_diet_high'] == (400, {'error': 'The dietary counts add up to 10, more than the 9 guests. Lower the counts or change the guest count.'})
      and e['d_put_both'] == (200, ('B19 Smith wedding', 9, FULL(vegetarian=6, vegan=2, nutAllergy=1), '6 vegetarian, 2 vegan, 1 nut allergy', True))
      and [y[0] for y in e['d_put_bad']] == [400, 400, 400] and e['d_put_guests_clear'][1][1] is None, (e['d_put_guests_low'], e['d_put_diet_high'], e['d_put_both'], e['d_put_bad']))
check('dietary: cleared', e['d_clear'] == (200, ('B19 Smith wedding', 60, None, None, False)) and e['d_empty'] == e['d_clear']
      and [c['what'] for c in e['q_cleared'][5]] == ['Vegetarian', 'Vegan', 'Nut allergy', 'Other dietary needs'], (e['d_clear'], e['d_empty'], e['q_cleared']))
check('dietary: an allergy in the other text', e['d_other_allergy'][1][4] is True and e['d_final'] == (200, ('B19 Smith wedding', 60, FULL(vegetarian=6, dairyFree=3, other='No pork'), '6 vegetarian, 3 dairy-free. Other: No pork', False)),
      (e['d_other_allergy'], e['d_final']))
check('dietary: audited', 'B19 Smith wedding (%s): dietary needs: 6 vegetarian, 2 vegan, 1 nut allergy. Other: Shellfish allergy for one guest | ' % D(20) in e['d_audit']
      and 'B19 Smith wedding (%s): 60 guests, no dietary needs' % D(20) in e['d_audit'], e['d_audit'])
check('dietary: none, no false change', e['d_none'] == ('B19 Office lunch', None, None, None, False) and e['q_none_first'][1:] == (None, None, None, False, [], None)
      and e['q_none_again'][5] == [] and e['q_none_snap'] is False and e['q_none_old'][1] == [], (e['d_none'], e['q_none_first'], e['q_none_snap'], e['q_none_old']))
check('dietary: Book again carries them, or takes new ones, or clears them', e['d_copy'] == (200, ('B19 Smith wedding (again)', 60, FULL(vegetarian=6, dairyFree=3, other='No pork'), '6 vegetarian, 3 dairy-free. Other: No pork', False))
      and e['d_copy_new'] == (200, ('B19 Smith party', 60, FULL(glutenFree=5), '5 gluten-free', False)) and e['d_copy_none'] == (200, ('B19 Smith dinner', 60, None, None, False))
      and e['d_copy_few'] == (400, {'error': 'The dietary counts add up to 9, more than the 3 guests. Lower the counts or change the guest count.'})
      and e['d_copy_bad'] == (400, {'error': 'Give the vegan count as a whole number from 0 to 10000'}), (e['d_copy'], e['d_copy_new'], e['d_copy_none'], e['d_copy_few'], e['d_copy_bad']))
check('dietary: on the kitchen prep groups', ('B19 Smith wedding', FULL(vegetarian=6, dairyFree=3, other='No pork'), '6 vegetarian, 3 dairy-free. Other: No pork', False) in e['d_prep']
      and ('B19 Office lunch', None, None, False) in e['d_prep'], e['d_prep'])
fd = e['d_feed']
check('dietary: calendar notes', sum('Dietary needs: 6 vegetarian\\, 3 dairy-free. Other: No pork' in l for l in fd) == 2 and sum('Dietary needs: 5 gluten-free' in l for l in fd) == 1
      and sum('Dietary' in l for l in fd) == 3 and all('Guests: 60\\nDietary needs: ' in l for l in fd if 'Dietary' in l), fd)
gm = e['d_email_mail']
check('dietary: in the quote email', e['d_email'][0] == 200 and len(gm) == 1 and gm[0][0] == 'ann@example.com'
      and '\n\nFor 60 guests · about $16.67 a guest\nDietary needs: 6 vegetarian, 3 dairy-free. Other: No pork\nPrice: $1000.00\n' in gm[0][2]
      and e['d_email_none'][0] == 400, (e['d_email'], gm))

# 2
check('expiry: nothing while quotes end later', e['x_first'] == (200, {'on': True, 'days': 3, 'emailEnabled': True, 'count': 0, 'reminded': []}) and e['x_five'] == (200, e['x_first']), (e['x_first'], e['x_five']))
check('expiry: reminded 3 days before', e['x_three'] == (200, (200, {'on': True, 'days': 3, 'emailEnabled': True, 'count': 1, 'reminded': [
    {'name': 'B19 Garden party', 'eventDate': D(30), 'clientName': 'Ann Sample', 'clientEmail': 'ann@example.com', 'validUntil': D(3),
     'text': f'Emailed Ann Sample that the quote for B19 Garden party ends on {dl(D(3))}.'}]})) and e['x_three_hold'] == TODAY, (e['x_three'], e['x_three_hold']))
check('expiry: the email', e['x_three_mail'] == [('ann@example.com', f'Sample Bistro: Your quote for B19 Garden party ends on {dl(D(3))}',
      f'Hi Ann,\n\nYour quote C-N for B19 Garden party on {dl(D(30))} ends on {dl(D(3))}. If you would like to go ahead, you can see it and accept it online with the button below before then.\n\n'
      'Questions? Just reply or call us at 555-0100.\n\nSee and accept the quote: BASE/quote/TOKEN')], e['x_three_mail'])
check('expiry: once', e['x_again'][1]['count'] == 0 and e['x_again_mail'] == [], e['x_again'])
check('expiry: a later end day starts over', e['x_extend'] == (200, None, (200, {'on': True, 'days': 3, 'emailEnabled': True, 'count': 0, 'reminded': []})), e['x_extend'])
check('expiry: again for a new end day', e['x_tomorrow'][1][1]['count'] == 1 and len(e['x_tomorrow_mail']) == 1 and e['x_tomorrow_mail'][0][1] == f'Sample Bistro: Your quote for B19 Birthday lunch ends on {dl(D(1))}'
      and e['x_moved'][1] is None and e['x_moved'][2][1]['count'] == 1 and e['x_moved_mail'][0][1] == f'Sample Bistro: Your quote for B19 Birthday lunch ends on {dl(D(3))}' and e['x_moved_hold'] == TODAY,
      (e['x_tomorrow'], e['x_moved'], e['x_moved_mail']))
check('expiry: not for accepted, released, past, expired or no email', e['x_accept'] == 200 and e['x_skipped'][1]['count'] == 0 and e['x_skipped_mail'] == [], (e['x_accept'], e['x_skipped']))
check('expiry: the setting', e['x_setting_bad'] == 400 and e['x_setting_off'] == 200 and e['x_off'] == (200, {'on': False, 'days': 3, 'emailEnabled': True, 'count': 0, 'reminded': []})
      and e['x_off_setting'] == '0', (e['x_setting_bad'], e['x_off']))
check('expiry: a failed email is tried again', e['x_fail'][1]['count'] == 0 and e['x_fail_hold'] is None and e['x_retry'][1]['count'] == 1
      and e['x_retry_mail'] == [('pat@example.com', f'Sample Bistro: Your quote for B19 Retirement ends on {dl(D(0))}',
      f'Hi Pat,\n\nYour quote C-N for B19 Retirement on {dl(D(25))} ends on {dl(D(0))}. If you would like to go ahead, you can see it and accept it online with the button below before then.\n\n'
      'Questions? Just reply or call us at 555-0100.\n\nSee and accept the quote: BASE/quote/TOKEN')], (e['x_fail'], e['x_retry'], e['x_retry_mail']))
check('expiry: managers only', e['x_staff'] == 403 and e['x_manager'] == 200, (e['x_staff'], e['x_manager']))
check('expiry: audited and logged', e['x_audit'] == f'B19 Garden party ({D(30)}): the client was emailed that the quote ends on {D(3)} | B19 Birthday lunch ({D(30)}): the client was emailed that the quote ends on {D(1)} | '
      f'B19 Birthday lunch ({D(30)}): the client was emailed that the quote ends on {D(3)} | B19 Retirement ({D(25)}): the client was emailed that the quote ends on {D(0)}'
      and e['x_log'] == '5 4', (e['x_audit'], e['x_log']))
check('expiry: on the list', ('B19 Garden party', None) in e['x_list_field'] and ('B19 Birthday lunch', TODAY) in e['x_list_field'] and ('B19 Retirement', TODAY) in e['x_list_field'], e['x_list_field'])
done()
