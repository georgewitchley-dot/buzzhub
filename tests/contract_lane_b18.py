"""Round 60, lane B: guest count on catering events, and clients asking for a change from the quote page
(caterhold.js / quoteseen.js / caterreq.js / autopilot.js vs their Go ports).

1. Guests: set on create, checked (1-10000, whole numbers), changed and cleared with PUT /client, carried over by Book
   again (or replaced / cleared by the copy). The event, invoice and quote page add guests and perGuestCents (total /
   guests, rounded); the invoice and quote page add guestsText ("For 60 guests · about $19.71 a guest"), the quote email
   puts it above the price, the calendar feed notes say "Guests: 60", and the quote page's "What changed" compares it
   ("Guests: was 60, now 75"), with no false change for events without guests.
2. POST /api/catering-quote/:token/request: the checks, 5 an hour per quote, refused for expired, released and past
   events; the quote page lists the requests and answers; Needs you until answered; GET /catering-holds/:id/requests and
   POST /catering-holds/requests/:id/reply (managers; emailed to the client through the fake mail server, a failed
   email keeps nothing; once only; audited).

This file runs a fake mail server on 127.0.0.1:$FAKE_MAIL_PORT (default 18292). Both servers must be started with
    BUZZHUB_TEST_PROVIDERS=1 MAIL_API_KEY=mk_test_fake MAIL_API_BASE=http://127.0.0.1:18292
(tests/run_all.sh does this for lane_b18)."""
import datetime, json, os, re, subprocess, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from contractlib import *
from tablekit import sqlite, pg

# ---------------- the fake mail server ----------------
PORT = int(os.environ.get('FAKE_MAIL_PORT', '18292'))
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
JN, JG = '/tmp/jb18_n', '/tmp/jb18_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '7382'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Ann Sample', 'role': 'staff', 'pin': '7381'}, jar=jar)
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
        v = re.sub(r'cat-request-\d+', 'cat-request-N', v)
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

HK = ('name', 'guests', 'perGuestCents', 'totalCents', 'requestsOpen')
hv = lambda x: tuple(x.get(k, 'MISSING') for k in HK)
QK = ('guests', 'perGuestCents', 'guestsText', 'changes', 'changesText', 'requests', 'canRequest', 'totalCents')
qv = lambda y: (y[0],) + tuple(strip(y[1]).get(k, 'MISSING') for k in QK) if y[0] == 200 else y

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    MJ = f'/tmp/jb18_{lab}_pat'; login(base, '7382', MJ)
    SJ = f'/tmp/jb18_{lab}_ann'; login(base, '7381', SJ)
    mails()
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents, stock, low, active) VALUES (991801, 'B18 Rice', 'g', 0.3, 90000, 0, 1)")
    LN = [{'ingredientId': 991801, 'qty': 100}]
    hold = lambda i: next(x for x in (lambda d: d['holds'] + d['done'])(C('GET', '/catering-holds')[1]) if x['id'] == i)

    # ================= 1. guests =================
    mk = lambda b: C('POST', '/catering-holds', {'eventDate': D(20), 'lines': LN, **b})
    r['g_bad'] = [mk({'name': 'B18 Bad', 'guests': g}) for g in (0, 1.5, 10001, -3)]
    r['g_bad_type'] = mk({'name': 'B18 Bad', 'guests': '60'})[0]
    x = mk({'name': 'B18 Smith wedding', 'guests': 60, 'clientName': 'Ann Sample', 'clientEmail': 'ann@example.com', 'servicePct': 10, 'addTax': True})
    a = x[1]['id']
    r['g_create'] = (x[0], hv(x[1]))
    C('PUT', f'/catering-holds/{a}/price', {'priceCents': 100000})
    r['g_priced'] = hv(hold(a))
    inv = C('GET', f'/catering-holds/{a}/invoice')[1]
    r['g_invoice'] = (inv['guests'], inv['perGuestCents'], inv['guestsText'], inv['totalCents'])
    tok = re.search(r'/quote/([A-Za-z0-9_-]+)', inv['quoteLink']).group(1)
    P = lambda t=None: call(base, 'GET', f'/api/catering-quote/{t or tok}')
    r['q_first'] = qv(P())
    r['q_same'] = qv(P())
    r['g_put'] = S('PUT', f'/catering-holds/{a}/client', {'guests': 75})
    r['g_put'] = (r['g_put'][0], hv(r['g_put'][1]))
    r['q_guests_changed'] = qv(P())
    r['q_guests_still'] = qv(P())
    r['g_put_bad'] = [C('PUT', f'/catering-holds/{a}/client', {'guests': g}) for g in (0, 2.5)]
    r['g_clear'] = (lambda y: (y[0], hv(y[1])))(C('PUT', f'/catering-holds/{a}/client', {'guests': None}))
    r['q_cleared'] = qv(P())
    r['g_one'] = (lambda y: (y[0], hv(y[1])))(C('PUT', f'/catering-holds/{a}/client', {'guests': 1, 'clientNote': 'Buffet, set up by 11:30'}))
    r['g_one_invoice'] = C('GET', f'/catering-holds/{a}/invoice')[1]['guestsText']
    C('PUT', f'/catering-holds/{a}/client', {'guests': 75})
    r['g_audit'] = q(lab, "SELECT string_agg(detail, ' | ' ORDER BY id) FROM audit WHERE action = 'catering.client'") if lab == 'go' else \
        q(lab, "SELECT group_concat(detail, ' | ') FROM (SELECT detail FROM audit WHERE action = 'catering.client' ORDER BY id)")
    # an event without guests never shows a guest change, and its snapshot has no guests
    b = mk({'name': 'B18 Office lunch', 'clientName': 'Pat Example'})[1]['id']
    C('PUT', f'/catering-holds/{b}/price', {'priceCents': 50000})
    tokb = re.search(r'/quote/([A-Za-z0-9_-]+)', C('GET', f'/catering-holds/{b}/invoice')[1]['quoteLink']).group(1)
    r['q_none_first'] = qv(P(tokb))
    r['q_none_again'] = qv(P(tokb))
    r['q_none_snap'] = 'guests' in (q(lab, f'SELECT last FROM catering_quote_views WHERE hold_id = {b}') or '')
    # a snapshot from before this change (no guests key) on an event that has none: no change
    own(lab, f"""UPDATE catering_quote_views SET last = '{{"eventDate":"{D(20)}","lines":[{{"label":"Catering for B18 Office lunch, x","amountCents":50000}}],"subtotalCents":50000,"servicePct":0,"serviceCents":0,"taxCents":0,"totalCents":50000}}' WHERE hold_id = {b}""")
    r['q_none_old'] = (lambda y: (y[0], [c['what'] for c in y[1]['changes']]))(P(tokb))
    # Book again carries the guests, or takes new ones, or clears them
    cp = lambda body: (lambda y: (y[0], hv(y[1]) if y[0] == 200 else y[1]))(C('POST', f'/catering-holds/{a}/copy', {'eventDate': D(40), **body}))
    r['g_copy'] = cp({})
    r['g_copy_new'] = cp({'name': 'B18 Smith party', 'guests': 40})
    r['g_copy_none'] = cp({'name': 'B18 Smith dinner', 'guests': None})
    r['g_copy_bad'] = cp({'name': 'B18 Smith x', 'guests': 0})
    # the calendar feed notes
    feed = C('POST', '/catering-holds/feed', {})[1]
    lines = ics(feed['url'])
    r['g_feed'] = [l for l in lines if l.startswith('DESCRIPTION:') and ('Client: Ann Sample' in l or 'Client: Pat Example' in l)]
    # the quote email
    r['g_email'] = S('POST', f'/catering-holds/{a}/invoice/email', {})
    r['g_email_mail'] = mails()

    # ================= 2. asking for a change =================
    R = lambda body, t=None: (lambda y: (y[0], strip(y[1])))(call(base, 'POST', f'/api/catering-quote/{t or tok}/request', body))
    r['r_bad_link'] = R({'message': 'Hi'}, 'x' * 24)
    r['r_empty'] = R({'message': '   '})
    r['r_long'] = R({'message': 'x' * 1001})
    r['r_long_name'] = R({'message': 'Hi', 'name': 'y' * 81})
    r['r_bad_type'] = R({'message': 5})[0]
    r['r_ok'] = R({'message': '  Can we add a vegetarian option for 10 guests?  ', 'name': '  Ann   Sample '})
    r['r_ok2'] = R({'message': 'Could the tables be set by 11?'})
    r['r_page'] = qv(P())
    r['r_needs'] = sorted((n['id'].split(':')[-1].rsplit('-', 1)[0], n['severity'], n['title'], n['detail'], n['path']) for n in C('GET', '/command/autopilot', None, MJ)[1]['needs'] if 'cat-request' in n['id'])
    r['r_hold'] = hv(hold(a))
    lst = C('GET', f'/catering-holds/{a}/requests', None, MJ)
    r['r_list'] = (lst[0], strip(lst[1]))
    ids = [x['id'] for x in lst[1]['requests']]
    r['r_list_staff'] = C('GET', f'/catering-holds/{a}/requests', None, SJ)[0]
    r['r_list_404'] = S('GET', '/catering-holds/991899/requests', None, MJ)
    # 5 an hour per quote
    r['r_limit'] = [R({'message': f'Note {i}'}, tokb)[0] for i in range(6)]
    r['r_limit_msg'] = R({'message': 'One more'}, tokb)
    own(lab, f"UPDATE catering_quote_requests SET created_at = '2020-01-01 00:00:00' WHERE hold_id = {b}")
    r['r_limit_after'] = R({'message': 'An hour later'}, tokb)[0]
    # answering
    RP = lambda i, body, j=MJ: (lambda y: (y[0], strip(y[1])))(C('POST', f'/catering-holds/requests/{i}/reply', body, j))
    r['rp_staff'] = RP(ids[0], {'message': 'Yes'}, SJ)[0]
    r['rp_404'] = RP(991899, {'message': 'Yes'})
    r['rp_empty'] = RP(ids[0], {'message': ' '})
    r['rp_long'] = RP(ids[0], {'message': 'z' * 2001})
    FAIL.add('mail')
    r['rp_fail'] = RP(ids[0], {'message': 'Yes, we can do that.', 'emailClient': True})
    FAIL.discard('mail')
    r['rp_fail_kept'] = (q(lab, f'SELECT COUNT(*) FROM catering_quote_requests WHERE id = {ids[0]} AND replied_at IS NULL'), len(mails()))
    r['rp_ok'] = RP(ids[0], {'message': 'Yes, we can do that. It adds $50.', 'emailClient': True})
    r['rp_mail'] = mails()
    r['rp_again'] = RP(ids[0], {'message': 'Again'})
    r['rp_plain'] = RP(ids[1], {'message': 'Yes, by 11.'})
    r['rp_plain_mail'] = mails()
    noemail = [x['id'] for x in C('GET', f'/catering-holds/{b}/requests', None, MJ)[1]['requests']]
    r['rp_no_email'] = RP(noemail[0], {'message': 'Sure', 'emailClient': True})
    r['r_page_after'] = qv(P())
    r['r_needs_after'] = len([n for n in C('GET', '/command/autopilot', None, MJ)[1]['needs'] if 'cat-request' in n['id']])
    r['r_hold_after'] = hv(hold(a))
    r['r_audit'] = q(lab, "SELECT string_agg(action || ': ' || detail, ' | ' ORDER BY id) FROM audit WHERE action IN ('catering.change_request', 'catering.change_reply')") if lab == 'go' else \
        q(lab, "SELECT group_concat(action || ': ' || detail, ' | ') FROM (SELECT action, detail FROM audit WHERE action IN ('catering.change_request', 'catering.change_reply') ORDER BY id)")
    r['r_rows'] = q(lab, f"SELECT COUNT(*) || ' ' || SUM(reply_emailed) || ' ' || MIN(name) || ' ' || MAX(name) FROM catering_quote_requests WHERE hold_id = {a}")
    # refused for expired, released and past events
    own(lab, f"UPDATE catering_holds SET quote_valid_until = '{D(-1)}' WHERE id = {b}")
    r['r_expired'] = R({'message': 'Hi'}, tokb)
    r['r_expired_page'] = strip(P(tokb)[1])['canRequest']
    own(lab, f"UPDATE catering_holds SET quote_valid_until = NULL, event_date = '{D(-1)}' WHERE id = {b}")
    r['r_past'] = R({'message': 'Hi'}, tokb)
    own(lab, f"UPDATE catering_holds SET event_date = '{D(20)}' WHERE id = {b}")
    C('POST', f'/catering-holds/{b}/release', {})
    r['r_released'] = R({'message': 'Hi'}, tokb)
    r['r_released_page'] = strip(P(tokb)[1])['canRequest']

srv.shutdown()
keys = list(res['node'])
for k in keys:
    check(f'{k}: same answer', res['node'][k] == res['go'].get(k), (res['node'][k], res['go'].get(k)))
check('same steps', set(res['node']) == set(res['go']))
e = res['node']

# 1
GB = 'Give the number of guests as a whole number from 1 to 10000'
check('guests: bad counts refused', [y[0] for y in e['g_bad']] == [400] * 4 and all(y[1] == {'error': GB} for y in e['g_bad']) and e['g_bad_type'] == 400
      and [y[0] for y in e['g_put_bad']] == [400, 400] and e['g_copy_bad'] == (400, {'error': GB}), (e['g_bad'], e['g_put_bad'], e['g_copy_bad']))
check('guests: on create, no per guest without a price', e['g_create'] == (200, ('B18 Smith wedding', 60, None, None, 0)), e['g_create'])
# $1,000 + 10% service + 8.25% tax on the price = $1,182.50; / 60 = $19.708 -> $19.71
check('guests: per guest once priced', e['g_priced'] == ('B18 Smith wedding', 60, 1971, 118250, 0), e['g_priced'])
check('guests: on the invoice', e['g_invoice'] == (60, 1971, 'For 60 guests · about $19.71 a guest', 118250), e['g_invoice'])
check('guests: on the quote page, nothing changed yet', e['q_first'] == (200, 60, 1971, 'For 60 guests · about $19.71 a guest', [], None, [], True, 118250) and e['q_same'] == e['q_first'], (e['q_first'], e['q_same']))
check('guests: changed with PUT /client', e['g_put'] == (200, ('B18 Smith wedding', 75, 1577, 118250, 0)), e['g_put'])
check('guests: "What changed" shows the guests', e['q_guests_changed'][4:6] == ([{'what': 'Guests', 'was': '60', 'now': '75'}], 'Guests: was 60, now 75.')
      and e['q_guests_changed'][3] == 'For 75 guests · about $15.77 a guest' and e['q_guests_still'][4] == [{'what': 'Guests', 'was': '60', 'now': '75'}], (e['q_guests_changed'], e['q_guests_still']))
check('guests: cleared', e['g_clear'] == (200, ('B18 Smith wedding', None, None, 118250, 0)) and e['q_cleared'][1:6] == (None, None, None, [{'what': 'Guests', 'was': '75', 'now': 'None'}], 'Guests: was 75, now None.'),
      (e['g_clear'], e['q_cleared']))
check('guests: one guest', e['g_one'] == (200, ('B18 Smith wedding', 1, 118250, 118250, 0)) and e['g_one_invoice'] == 'For 1 guest · about $1182.50 a guest', (e['g_one'], e['g_one_invoice']))
check('guests: audited', e['g_audit'] == 'B18 Smith wedding (%s): 75 guests | B18 Smith wedding (%s): no guest count | B18 Smith wedding (%s): client details, 1 guest | B18 Smith wedding (%s): 75 guests' % ((D(20),) * 4), e['g_audit'])
check('guests: none, no false change', e['q_none_first'][1:7] == (None, None, None, [], None, []) and e['q_none_again'][4] == [] and e['q_none_snap'] is False and e['q_none_old'][1] == [],
      (e['q_none_first'], e['q_none_again'], e['q_none_snap'], e['q_none_old']))
check('guests: Book again carries them, or takes new ones, or clears them', e['g_copy'] == (200, ('B18 Smith wedding (again)', 75, 1577, 118250, 0))
      and e['g_copy_new'] == (200, ('B18 Smith party', 40, 2956, 118250, 0)) and e['g_copy_none'] == (200, ('B18 Smith dinner', None, None, 118250, 0)), (e['g_copy'], e['g_copy_new'], e['g_copy_none']))
fd = e['g_feed']
check('guests: calendar notes', len(fd) == 5 and sum('Guests: 75' in l for l in fd) == 2 and sum('Guests: 40' in l for l in fd) == 1 and sum('Guests' in l for l in fd) == 3
      and all('Client: Ann Sample\\nEmail: ann@example.com\\nGuests: ' in l for l in fd if 'Guests' in l), fd)
gm = e['g_email_mail']
check('guests: in the quote email above the price', e['g_email'][0] == 200 and len(gm) == 1 and gm[0][0] == 'ann@example.com'
      and '\n\nFor 75 guests · about $15.77 a guest\nPrice: $1000.00\n' in gm[0][2], (e['g_email'], gm))

# 2
check('request: checks', e['r_bad_link'] == (404, {'error': 'This quote link is not valid. Ask us for a new one.'}) and e['r_empty'] == (400, {'error': 'Write what you would like to change.'})
      and e['r_long'] == (400, {'error': 'Keep your message under 1000 characters'}) and e['r_long_name'] == (400, {'error': 'Keep your name under 80 characters'}) and e['r_bad_type'] == 400,
      (e['r_bad_link'], e['r_empty'], e['r_long'], e['r_long_name'], e['r_bad_type']))
ok1 = e['r_ok']
check('request: kept and answered with the list', ok1[0] == 200 and ok1[1]['ok'] is True and ok1[1]['text'] == 'Thank you! We got your message and will get back to you soon.'
      and ok1[1]['request'] == {'message': 'Can we add a vegetarian option for 10 guests?', 'name': 'Ann Sample', 'reply': None}
      and len(e['r_ok2'][1]['requests']) == 2 and e['r_ok2'][1]['request']['name'] == '', (ok1, e['r_ok2']))
check('request: the quote page lists them', e['r_page'][6] == [{'message': 'Can we add a vegetarian option for 10 guests?', 'name': 'Ann Sample', 'reply': None},
      {'message': 'Could the tables be set by 11?', 'name': '', 'reply': None}] and e['r_page'][7] is True, e['r_page'])
check('request: Needs you', e['r_needs'] == [('cat-request', 'soon', 'Ann Sample asked for a change to B18 Smith wedding', f'"Can we add a vegetarian option for 10 guests?" The event is on {D(20)}. Answer it on the Scale for catering page.', '/command/#store/catering'),
      ('cat-request', 'soon', 'Ann Sample asked for a change to B18 Smith wedding', f'"Could the tables be set by 11?" The event is on {D(20)}. Answer it on the Scale for catering page.', '/command/#store/catering')]
      and e['r_hold'][4] == 2, (e['r_needs'], e['r_hold']))
rl = e['r_list'][1]
check('request: staff list', e['r_list'][0] == 200 and rl['openCount'] == 2 and rl['emailEnabled'] is True and rl['clientEmail'] == 'ann@example.com'
      and [(x['who'], x['answered'], x['repliedBy'], x['replyEmailed']) for x in rl['requests']] == [('Ann Sample', False, None, False), ('Ann Sample', False, None, False)]
      and e['r_list_staff'] == 403 and e['r_list_404'] == (404, {'error': 'Not found'}), (e['r_list'], e['r_list_staff'], e['r_list_404']))
check('request: 5 an hour per quote', e['r_limit'] == [200] * 5 + [429] and e['r_limit_msg'] == (429, {'error': 'You have sent a lot of messages in the last hour. Wait a little, or call us.'})
      and e['r_limit_after'] == 200, (e['r_limit'], e['r_limit_msg'], e['r_limit_after']))
check('reply: checks', e['rp_staff'] == 403 and e['rp_404'] == (404, {'error': 'Not found'}) and e['rp_empty'] == (400, {'error': 'Write your answer'})
      and e['rp_long'] == (400, {'error': 'Keep your answer under 2000 characters'}) and e['rp_no_email'] == (400, {'error': "Add the client's email address first"}),
      (e['rp_staff'], e['rp_404'], e['rp_empty'], e['rp_long'], e['rp_no_email']))
check('reply: a failed email keeps nothing', e['rp_fail'] == (502, {'error': "The email couldn't be sent. Try again in a minute."}) and e['rp_fail_kept'] == (1, 1), (e['rp_fail'], e['rp_fail_kept']))
rp = e['rp_ok'][1]
check('reply: saved and emailed', e['rp_ok'][0] == 200 and rp['ok'] is True and rp['emailed'] is True and rp['openCount'] == 1
      and rp['request']['answered'] is True and rp['request']['repliedBy'] == 'Pat Example' and rp['request']['replyEmailed'] is True and rp['request']['reply'] == 'Yes, we can do that. It adds $50.', rp)
check('reply: the email to the client', e['rp_mail'] == [('ann@example.com', 'Sample Bistro: About your quote for B18 Smith wedding',
      f"Hi Ann Sample,\n\nYou asked about B18 Smith wedding on {dl(D(20))}:\n\"Can we add a vegetarian option for 10 guests?\"\n\nYes, we can do that. It adds $50.\n\n"
      "You can see your quote with the button below. Questions? Call us at 555-0100.\n\nSee your quote: BASE/quote/TOKEN")], e['rp_mail'])
check('reply: once; without email', e['rp_again'] == (409, {'error': 'This request is already answered.'}) and e['rp_plain'][0] == 200 and e['rp_plain'][1]['emailed'] is False
      and e['rp_plain'][1]['openCount'] == 0 and e['rp_plain_mail'] == [], (e['rp_again'], e['rp_plain']))
check('reply: the client sees the answers; Needs you cleared', [x['reply'] for x in e['r_page_after'][6]] == ['Yes, we can do that. It adds $50.', 'Yes, by 11.']
      and e['r_needs_after'] == 6 and e['r_hold_after'][4] == 0, (e['r_page_after'], e['r_needs_after'], e['r_hold_after']))
check('request: audited', e['r_audit'].startswith(f'catering.change_request: B18 Smith wedding ({D(20)}): Ann Sample asked for a change: Can we add a vegetarian option for 10 guests? | ')
      and f"catering.change_reply: B18 Smith wedding ({D(20)}): answered Ann Sample's request, emailed to the client | catering.change_reply: B18 Smith wedding ({D(20)}): answered Ann Sample's request" in e['r_audit']
      and e['r_rows'] == '2 1  Ann Sample', (e['r_audit'], e['r_rows']))
check('request: refused for expired, past and released events', e['r_expired'][0] == 410 and e['r_expired'][1]['error'].startswith('This quote expired on ') and e['r_expired_page'] is False
      and e['r_past'] == (409, {'error': 'This event has already happened. Contact us.'}) and e['r_released'] == (409, {'error': 'This event is no longer booked. Contact us.'})
      and e['r_released_page'] is False, (e['r_expired'], e['r_past'], e['r_released']))
done()
