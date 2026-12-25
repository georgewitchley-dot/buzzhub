"""Round 58, lane C: test mail catcher (fakeproviders.js / notify.js), equipment warranties (warranty.js / owner.js) and
asking a supplier about a price rise (pricequestion.js), each against its Go port.

1. Emails really go out. This file runs a fake mail server on 127.0.0.1:$FAKE_MAIL_PORT (default 18182). Both servers
   must be started with the TEST-ONLY mail override:
     BUZZHUB_TEST_PROVIDERS=1 MAIL_API_KEY=mk_test_fake MAIL_API_BASE=http://127.0.0.1:18182
   (tests/run_all.sh does this for lane_c16). Then every email (emailGuest) is posted to <base>/send as JSON instead of
   going through SMTP. Checked: the round 57 quote follow-up email, the catering "How did we do?" email and the review
   ask after a 5-star rating: same to / subject / text on both servers (tokens and links stripped).
2. Equipment warranty: warrantyUntil / warrantyDaysLeft / underWarranty / warranty_note on the equipment answers, the
   "Still under warranty" answer when an issue or repair is logged, and the 30-day warning (POST /equipment/warranty-check,
   job "equipment warranty"), once per machine and end date.
3. POST /suppliers/:id/price-question: preview, the real send (at the fake mail server), the 7-day limit, askedOn on the
   price creep answer, and the refusals."""
import datetime, json, os, re, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from contractlib import *
from tablekit import sqlite, pg

# ---------------- the fake mail server ----------------
PORT = int(os.environ.get('FAKE_MAIL_PORT', '18182'))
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
            LOG.append({'path': self.path, 'auth': self.headers.get('Authorization', ''), 'body': json.loads(raw) if raw.strip() else None})
        if self.path != '/send': return self.reply(404, {'error': 'no route'})
        if 'mail' in FAIL: return self.reply(500, {'error': 'fake mail server is down'})
        return self.reply(200, {'id': f'msg{len(LOG)}'})

srv = ThreadingHTTPServer(('127.0.0.1', PORT), Fake)
threading.Thread(target=srv.serve_forever, daemon=True).start()

# ---------------- helpers ----------------
JN, JG = '/tmp/jc16_n', '/tmp/jc16_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '7262'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Ann Sample', 'role': 'staff', 'pin': '7261'}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro', 'pay_handles_enabled': '0', 'business_phone': ''}, jar=jar)

NOW = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0)
AGO = lambda days, hours=0: (NOW - datetime.timedelta(days=days, hours=hours)).strftime('%Y-%m-%d %H:%M:%S')
TODAY = call(N, 'GET', '/api/staff/catering-holds', jar=JN)[1]['today']
T = datetime.date.fromisoformat(TODAY)
D = lambda n: (T + datetime.timedelta(days=n)).isoformat()
MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
def wday(d):  # "Mar 3, 2027"
    x = datetime.date.fromisoformat(d); return f'{MON[x.month - 1]} {x.day}, {x.year}'
def sday(d):  # "Mar 3"
    x = datetime.date.fromisoformat(d); return f'{MON[x.month - 1]} {x.day}'

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'holdId', 'createdAt', 'userId', 'at', 'sentAt', 'respondedAt', 'reviewAskedAt', 'supplierId', 'ingredientId', 'alertedAt')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    if isinstance(v, str):
        v = re.sub(r'https?://(localhost|127\.0\.0\.1):\d+', 'BASE', v)
        v = re.sub(r'/(quote|rate-event)/[A-Za-z0-9_-]{16,}', r'/\1/TOKEN', v)
        v = re.sub(r'quote C-\d+', 'quote C-N', v)
        return v
    return v

def mails():
    """The emails the fake got since the last call: (path, auth, from, to, subject, text), links and tokens stripped."""
    with LOCK:
        out = [dict(x) for x in LOG]; LOG.clear()
    return [(x['path'], x['auth'], (x['body'] or {}).get('from'), (x['body'] or {}).get('to'), strip((x['body'] or {}).get('subject')), strip((x['body'] or {}).get('text')),
             bool((x['body'] or {}).get('html'))) for x in out]

EQK = ('name', 'vendor', 'warranty_until', 'warranty_note', 'warranty_warned_for', 'warrantyOk', 'warrantyUntil', 'warrantyDaysLeft', 'underWarranty')
eqv = lambda e: tuple(e.get(k, 'MISSING') for k in EQK)

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    MJ = f'/tmp/jc16_{lab}_pat'; login(base, '7262', MJ)
    SJ = f'/tmp/jc16_{lab}_ann'; login(base, '7261', SJ)
    mails()

    # ================= 1. emails at the fake mail server =================
    r['email_on'] = C('GET', '/catering-holds/feedback')[1].get('emailEnabled')
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents, stock, low, active) VALUES (989651, 'C16 Rice', 'g', 0.3, 30000, 0, 1)")
    LN = [{'ingredientId': 989651, 'qty': 100}]
    def event(name, day):
        h = C('POST', '/catering-holds', {'name': name, 'eventDate': day, 'lines': LN, 'clientName': 'Ann Sample', 'clientEmail': 'ann@example.com', 'addTax': True, 'servicePct': 10})[1]['id']
        C('PUT', f'/catering-holds/{h}/price', {'priceCents': 100000})
        return h
    # the quote follow-up (round 57): sent 4 days ago, not accepted
    a = event('C16 Office lunch', D(10))
    C('GET', f'/catering-holds/{a}/invoice')
    own(lab, f"UPDATE catering_holds SET quote_sent_on = '{D(-4)}' WHERE id = {a}")
    x = S('POST', '/catering-holds/quote-followup-check', {}, MJ)
    r['fu'] = (x[0], x[1].get('emailEnabled'), x[1].get('count'), [(y['name'], y['emailed'], y['text']) for y in x[1].get('reminded', [])])
    r['fu_mail'] = mails()
    r['fu_db'] = q(lab, f"SELECT quote_followup_emailed FROM catering_holds WHERE id = {a}")
    r['fu_again'] = (S('POST', '/catering-holds/quote-followup-check', {}, MJ)[1].get('count'), mails())
    # the "How did we do?" email after the event
    b = event('C16 Gala', D(5))
    own(lab, f"UPDATE catering_holds SET event_date = '{D(-2)}' WHERE id = {b}")
    x = C('POST', '/catering-holds/feedback-check', {}, MJ)
    r['fb'] = (x[0], x[1].get('made'), x[1].get('sent'))
    r['fb_mail'] = mails()
    item = next(i for i in C('GET', '/catering-holds/feedback')[1]['items'] if i['name'] == 'C16 Gala')
    r['fb_item'] = (item['status'], strip(item['link']))
    tok = item['link'].rsplit('/', 1)[1].split('?')[0]
    # a 5-star rating 3 days ago: the review ask goes out by email
    C('PUT', '/settings', {'review_url': 'https://g.page/r/sample-bistro/review'})
    r['rate'] = call(base, 'POST', f'/api/catering-rate/{tok}', {'rating': 5})
    own(lab, f"UPDATE catering_hold_feedback SET responded_at = '{AGO(3)}' WHERE hold_id = {b}")
    x = C('POST', '/catering-holds/feedback-check', {}, MJ)
    r['ra'] = (x[0], x[1].get('asked'), x[1].get('reviewSent'))
    r['ra_mail'] = mails()
    r['ra_item'] = next((i['reviewAsk'], i['status']) for i in C('GET', '/catering-holds/feedback')[1]['items'] if i['name'] == 'C16 Gala')
    r['fb_audit'] = q(lab, "SELECT string_agg(detail, ' | ' ORDER BY id) FROM audit WHERE action IN ('catering.feedback_sent', 'catering.review_ask', 'catering.quote_followup')") if lab == 'go' else \
        q(lab, "SELECT group_concat(detail, ' | ') FROM (SELECT detail FROM audit WHERE action IN ('catering.feedback_sent', 'catering.review_ask', 'catering.quote_followup') ORDER BY id)")

    # ================= 2. equipment warranty =================
    def add(name, until, vendor=None, phone=None, note=None):
        body = {'name': name, 'warrantyUntil': until or ''}
        if vendor: body['vendor'] = vendor
        if phone: body['vendorPhone'] = phone
        if note: body['warrantyNote'] = note
        return C('POST', '/equipment', body, MJ)
    r['eq_add'] = [add('C16 Walk-in cooler', D(20), 'Cool Air Repair', '555-0100', 'Parts and labor, not the door seals')[0],
                   add('C16 Fryer', D(-3), 'Fry Pros')[0], add('C16 Mixer', D(200), 'Mix Co')[0], add('C16 Ice machine', None)[0],
                   add('C16 Dish machine', D(0))[0]]
    r['eq_add_bad'] = (C('POST', '/equipment', {'name': 'C16 Bad', 'warrantyNote': 'x' * 301}, MJ)[0], C('POST', '/equipment', {'name': 'C16 Bad', 'warrantyUntil': 'soon'}, MJ)[0],
                       C('POST', '/equipment', {'name': 'C16 Staff'}, SJ)[0])
    eqs = {e['name']: e for e in C('GET', '/equipment')[1] if e['name'].startswith('C16')}
    r['eq_list'] = {k: eqv(v) for k, v in eqs.items()}
    cooler, fryer, dish = eqs['C16 Walk-in cooler']['id'], eqs['C16 Fryer']['id'], eqs['C16 Dish machine']['id']
    one = C('GET', f'/equipment/{cooler}')[1]
    r['eq_one'] = eqv(one)
    ev = lambda i, kind, j=MJ, **kw: C('POST', f'/equipment/{i}/events', {'kind': kind, **kw}, j)
    r['eq_issue_staff'] = ev(cooler, 'issue', SJ, notes='Not cold')
    r['eq_repair'] = ev(cooler, 'repair', notes='New fan', costCents=0)
    r['eq_note'] = ev(cooler, 'note', notes='Cleaned')
    r['eq_service'] = ev(cooler, 'service')
    r['eq_issue_ended'] = ev(fryer, 'issue', notes='Oil leak')
    r['eq_repair_today'] = ev(dish, 'repair', notes='Pump')
    # the 30-day warning
    r['wc_staff'] = C('POST', '/equipment/warranty-check', {}, SJ)[0]
    x = C('POST', '/equipment/warranty-check', {}, MJ)
    r['wc'] = (x[0], x[1].get('days'), x[1].get('count'), [(w['name'], w['warrantyUntil'], w['daysLeft'], w['text']) for w in x[1].get('warned', [])])
    r['wc_again'] = C('POST', '/equipment/warranty-check', {}, MJ)[1].get('count')
    r['wc_db'] = sorted((e['name'], e['warranty_warned_for']) for e in C('GET', '/equipment')[1] if e['name'].startswith('C16'))
    # a new end date is warned about again
    r['eq_put'] = C('PUT', f'/equipment/{cooler}', {'name': 'C16 Walk-in cooler', 'vendor': 'Cool Air Repair', 'vendorPhone': '555-0100', 'warrantyUntil': D(25), 'warrantyNote': 'Parts only'}, MJ)[0]
    x = C('POST', '/equipment/warranty-check', {}, MJ)
    r['wc_new'] = (x[1].get('count'), [w['text'] for w in x[1].get('warned', [])])
    r['eq_after_put'] = eqv(C('GET', f'/equipment/{cooler}')[1])
    r['wc_audit'] = q(lab, "SELECT COUNT(*) FROM audit WHERE action = 'equipment.warranty_soon'")
    r['wc_job'] = [(j.get('name'), j.get('every'), j.get('group')) for j in (C('GET', '/command/autopilot')[1].get('jobs') or []) if j.get('key') == 'equipment-warranty']

    # ================= 3. ask a supplier about a price rise =================
    own(lab, "INSERT INTO suppliers (id, name, email, active) VALUES (989601, 'C16 Fresh Farms', 'orders@freshfarms.example', 1), (989602, 'C16 Dairy Co', NULL, 1), (989603, 'C16 Bread Bros', 'hi@bread.example', 1)")
    own(lab, """INSERT INTO ingredients (id, name, unit, cost_cents, stock, low, active) VALUES (989611, 'C16 Tomatoes', 'lb', 230, 0, 0, 1),
      (989612, 'C16 Basil', 'bunch', 126, 0, 0, 1), (989613, 'C16 Onions', 'lb', 90, 0, 0, 1), (989614, 'C16 Milk', 'gal', 310, 0, 0, 1), (989615, 'C16 Rolls', 'dozen', 100, 0, 0, 1)""")
    pos = [(989701, 989601, 60), (989702, 989601, 10), (989703, 989602, 50), (989704, 989602, 5), (989705, 989603, 20)]
    own(lab, 'INSERT INTO purchase_orders (id, supplier_id, status, created_at, received_at) VALUES '
        + ', '.join(f"({i}, {s}, 'received', '{AGO(d + 1)}', '{AGO(d)}')" for i, s, d in pos))
    lines = [(989701, 989611, 30, 200), (989701, 989612, 5, 120), (989701, 989613, 50, 100), (989702, 989611, 30, 230), (989702, 989612, 5, 126), (989702, 989613, 50, 90),
             (989703, 989614, 10, 300), (989704, 989614, 10, 310), (989705, 989615, 10, 100)]
    own(lab, 'INSERT INTO po_lines (po_id, ingredient_id, qty, cost_cents, received_qty) VALUES ' + ', '.join(f'({p}, {g}, {qy}, {c}, {qy})' for p, g, qy, c in lines))
    PQ = lambda i, b, j=MJ: S('POST', f'/suppliers/{i}/price-question', b, j)
    r['pq_staff'] = PQ(989601, {'preview': True}, SJ)[0]
    r['pq_anon'] = call(base, 'POST', '/api/staff/suppliers/989601/price-question', {'preview': True})[0]
    r['pq_unknown'] = PQ(989699, {'preview': True})
    r['pq_nothing'] = PQ(989603, {'preview': True})
    r['pq_bad'] = [PQ(989601, b)[0] for b in ({'days': 3}, {'note': 'x' * 501}, {'preview': 'yes'})]
    r['pq_dairy_preview'] = PQ(989602, {'preview': True})
    r['pq_dairy_send'] = PQ(989602, {})
    r['pq_preview'] = PQ(989601, {'preview': True, 'note': 'We have ordered from you for years and would like to keep doing so.'})
    r['pq_preview_30'] = (PQ(989601, {'preview': True, 'days': 75}), PQ(989601, {'preview': True, 'days': 30}))
    r['pq_preview_mail'] = mails()
    FAIL.add('mail')
    r['pq_fail'] = PQ(989601, {})
    FAIL.discard('mail')
    r['pq_fail_rows'] = (q(lab, 'SELECT COUNT(*) FROM supplier_price_questions'), len(mails()))
    r['pq_send'] = PQ(989601, {'note': 'Thank you for the quick deliveries.'})
    r['pq_mail'] = mails()
    r['pq_again'] = PQ(989601, {})
    r['pq_creep'] = [(s['name'], s.get('askedOn', 'MISSING')) for s in C('GET', '/suppliers/price-creep')[1]['suppliers']]
    own(lab, f"UPDATE supplier_price_questions SET asked_on = '{D(-6)}'")
    r['pq_6'] = PQ(989601, {})
    own(lab, f"UPDATE supplier_price_questions SET asked_on = '{D(-7)}'")
    r['pq_7'] = PQ(989601, {})
    r['pq_7_mail'] = [(m[3], m[4]) for m in mails()]
    r['pq_rows'] = q(lab, "SELECT COUNT(*) || ' ' || MAX(asked_on) || ' ' || MIN(items) || ' ' || MIN(to_email) FROM supplier_price_questions")
    r['pq_audit'] = q(lab, "SELECT COUNT(*) FROM audit WHERE action = 'supplier.price_question'")
    r['pq_audit_detail'] = q(lab, "SELECT detail FROM audit WHERE action = 'supplier.price_question' ORDER BY id DESC LIMIT 1")

srv.shutdown()
keys = list(res['node'])
for k in keys:
    check(f'{k}: same answer', res['node'][k] == res['go'].get(k), (res['node'][k], res['go'].get(k)))
check('same steps', set(res['node']) == set(res['go']))
e = res['node']

# 1
check('mail: the test mail server is switched on for this run (see the top of this file)', e['email_on'] is True, e['email_on'])
fm = e['fu_mail']
check('mail: the quote follow-up is really sent', e['fu'][:3] == (200, True, 1) and e['fu'][3][0][:2] == ('C16 Office lunch', True) and e['fu_db'] == 1
      and len(fm) == 1 and fm[0][:5] == ('/send', 'Bearer mk_test_fake', '"Sample Bistro" <test@localhost>', 'ann@example.com', 'Sample Bistro: Your quote for C16 Office lunch')
      and fm[0][5].startswith('Hi Ann,\n\nJust checking in on your quote C-N for C16 Office lunch on ') and 'It is valid until ' in fm[0][5]
      and fm[0][5].endswith('See and accept the quote: BASE/quote/TOKEN') and fm[0][6], (e['fu'], fm))
check('mail: the follow-up goes once', e['fu_again'] == (0, []), e['fu_again'])
bm = e['fb_mail']
check('mail: the "How did we do?" email is really sent', e['fb'] == (200, 1, 1) and len(bm) == 1 and bm[0][3:5] == ('ann@example.com', 'Sample Bistro: How did we do, Ann?')
      and bm[0][5].startswith('Hi Ann,\n\nThank you for having us cater C16 Gala on ') and bm[0][5].endswith('Rate your catering: BASE/rate-event/TOKEN') and e['fb_item'] == ('sent', 'BASE/rate-event/TOKEN'), (e['fb'], bm, e['fb_item']))
am = e['ra_mail']
check('mail: the review ask after 5 stars is really sent', e['rate'] == (200, {'ok': True, 'review': 'https://g.page/r/sample-bistro/review'}) and e['ra'] == (200, 1, 1) and len(am) == 1
      and am[0][3:6] == ('ann@example.com', 'Sample Bistro: Thank you, Ann!', 'Hi Ann,\n\nThank you for the kind words about C16 Gala. If you have a minute, a short Google review helps other people find us, and it means a lot to our team.\n\nLeave us a review: https://g.page/r/sample-bistro/review')
      and e['ra_item'] == ('asked', 'rated'), (e['rate'], e['ra'], am, e['ra_item']))
check('mail: audited as emailed', e['fb_audit'].count('reminder emailed to the client') == 1 and e['fb_audit'].count('"How did we do?" emailed to the client') == 1 and e['fb_audit'].count('asked the client for a review by email') == 1, e['fb_audit'])

# 2
L = e['eq_list']
check('warranty: added with a note; bad input refused; managers only', e['eq_add'] == [200] * 5 and e['eq_add_bad'] == (400, 400, 403), (e['eq_add'], e['eq_add_bad']))
check('warranty: the equipment answer', L['C16 Walk-in cooler'] == ('C16 Walk-in cooler', 'Cool Air Repair', D(20), 'Parts and labor, not the door seals', None, True, D(20), 20, True)
      and L['C16 Fryer'] == ('C16 Fryer', 'Fry Pros', D(-3), None, None, False, D(-3), -3, False)
      and L['C16 Ice machine'] == ('C16 Ice machine', None, None, None, None, None, None, None, False)
      and L['C16 Dish machine'][5:] == (True, D(0), 0, True) and e['eq_one'] == L['C16 Walk-in cooler'], (L, e['eq_one']))
WT = f'Still under warranty until {wday(D(20))} — call Cool Air Repair (555-0100) before paying for a repair. Warranty note: Parts and labor, not the door seals'
check('warranty: logging an issue or a repair says so', e['eq_issue_staff'] == (200, {'ok': True, 'warranty': WT}) and e['eq_repair'] == (200, {'ok': True, 'warranty': WT})
      and e['eq_note'] == (200, {'ok': True}) and e['eq_service'] == (200, {'ok': True}) and e['eq_issue_ended'] == (200, {'ok': True})
      and e['eq_repair_today'] == (200, {'ok': True, 'warranty': f'Still under warranty until {wday(D(0))} — call the vendor before paying for a repair.'}),
      (e['eq_issue_staff'], e['eq_repair'], e['eq_note'], e['eq_issue_ended'], e['eq_repair_today']))
check('warranty: told 30 days before it ends, soonest first', e['wc_staff'] == 403 and e['wc'] == (200, 30, 2, [
    ('C16 Dish machine', D(0), 0, f"C16 Dish machine: the warranty ends on {wday(D(0))} (today). If anything isn't working right, call the vendor before then."),
    ('C16 Walk-in cooler', D(20), 20, f"C16 Walk-in cooler: the warranty ends on {wday(D(20))} (in 20 days). If anything isn't working right, call Cool Air Repair (555-0100) before then.")]), e['wc'])
check('warranty: once per machine and end date', e['wc_again'] == 0 and e['wc_db'] == [('C16 Dish machine', D(0)), ('C16 Fryer', None), ('C16 Ice machine', None), ('C16 Mixer', None), ('C16 Walk-in cooler', D(20))], (e['wc_again'], e['wc_db']))
check('warranty: a new end date is told again', e['eq_put'] == 200 and e['wc_new'] == (1, [f"C16 Walk-in cooler: the warranty ends on {wday(D(25))} (in 25 days). If anything isn't working right, call Cool Air Repair (555-0100) before then."])
      and e['eq_after_put'] == ('C16 Walk-in cooler', 'Cool Air Repair', D(25), 'Parts only', D(25), True, D(25), 25, True) and e['wc_audit'] == 3, (e['wc_new'], e['eq_after_put'], e['wc_audit']))
check('warranty: autopilot job', e['wc_job'] == [('Warranty ending soon', '1h', 'Safety and upkeep')], e['wc_job'])

# 3
BODY = ('Hello C16 Fresh Farms,\n\nWe have been going over our deliveries from you in the last 90 days and noticed that these prices have gone up:\n\n'
        '- C16 Tomatoes: was $2.00 / lb, now $2.30 / lb (up 15%)\n- C16 Basil: was $1.20 / bunch, now $1.26 / bunch (up 5%)\n\n'
        'Could you let us know what is behind the increase, and whether there is anything you can do on these prices?')
check('price question: managers only; unknown supplier; nothing went up; bad input', e['pq_staff'] == 403 and e['pq_anon'] == 401 and e['pq_unknown'] == (404, {'error': 'Not found'})
      and e['pq_nothing'] == (409, {'error': 'Nothing from C16 Bread Bros costs more than 90 days ago, so there is nothing to ask about.'}) and e['pq_bad'] == [400, 400, 400],
      (e['pq_staff'], e['pq_anon'], e['pq_unknown'], e['pq_nothing'], e['pq_bad']))
check('price question: no email on file', e['pq_dairy_preview'] == (200, {'to': None, 'subject': 'A question about our prices',
      'body': 'Hello C16 Dairy Co,\n\nWe have been going over our deliveries from you in the last 90 days and noticed that this price has gone up:\n\n- C16 Milk: was $3.00 / gal, now $3.10 / gal (up 3.3%)\n\n'
              'Could you let us know what is behind the increase, and whether there is anything you can do on this price?\n\nThank you,\nSample Bistro'})
      and e['pq_dairy_send'] == (409, {'error': 'This supplier has no email on file.'}), (e['pq_dairy_preview'], e['pq_dairy_send']))
check('price question: preview lists each rise, with the note, and sends nothing', e['pq_preview'] == (200, {'to': 'orders@freshfarms.example', 'subject': 'A question about our prices',
      'body': BODY + '\n\nWe have ordered from you for years and would like to keep doing so.\n\nThank you,\nSample Bistro'})
      and e['pq_preview_30'][0][1]['body'].startswith('Hello C16 Fresh Farms,\n\nWe have been going over our deliveries from you in the last 75 days and noticed that these prices have gone up:\n\n- C16 Tomatoes: was $2.00')
      and e['pq_preview_30'][1] == (409, {'error': 'Nothing from C16 Fresh Farms costs more than 30 days ago, so there is nothing to ask about.'})
      and e['pq_preview_mail'] == [], (e['pq_preview'], e['pq_preview_30'], e['pq_preview_mail']))
check('price question: a failed send says so and records nothing', e['pq_fail'] == (502, {'error': 'The email could not be sent. Try again in a minute.'}) and e['pq_fail_rows'] == (0, 1), (e['pq_fail'], e['pq_fail_rows']))
pm = e['pq_mail']
check('price question: really emailed to the supplier', e['pq_send'] == (200, {'ok': True, 'to': 'orders@freshfarms.example', 'subject': 'A question about our prices', 'askedOn': TODAY})
      and len(pm) == 1 and pm[0][1:5] == ('Bearer mk_test_fake', '"Sample Bistro" <test@localhost>', 'orders@freshfarms.example', 'Sample Bistro: A question about our prices')
      and pm[0][5].startswith(BODY + '\n\nThank you for the quick deliveries.\n\nThank you,\nSample Bistro\n\nSample Bistro: '), (e['pq_send'], pm))
check('price question: once a week per supplier', e['pq_again'] == (409, {'error': f'You already asked C16 Fresh Farms about prices on {sday(TODAY)}. You can ask again from {sday(D(7))}.'})
      and e['pq_6'] == (409, {'error': f'You already asked C16 Fresh Farms about prices on {sday(D(-6))}. You can ask again from {sday(D(1))}.'})
      and e['pq_7'][0] == 200 and e['pq_7_mail'] == [('orders@freshfarms.example', 'Sample Bistro: A question about our prices')], (e['pq_again'], e['pq_6'], e['pq_7']))
check('price question: askedOn on the price creep answer', e['pq_creep'] == [('C16 Fresh Farms', TODAY), ('C16 Dairy Co', None), ('C16 Bread Bros', None)], e['pq_creep'])
check('price question: recorded and audited', e['pq_rows'] == f'2 {TODAY} 2 orders@freshfarms.example' and e['pq_audit'] == 2
      and e['pq_audit_detail'] == 'C16 Fresh Farms: asked about 2 price rises (orders@freshfarms.example)', (e['pq_rows'], e['pq_audit'], e['pq_audit_detail']))
done()
