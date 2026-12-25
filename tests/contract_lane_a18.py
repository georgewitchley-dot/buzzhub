"""Round 60, lane A: expected delivery days on supplier orders (back.js / poexpect.js / supplierscore.js / autopilot.js),
the equipment replacement plan and warranty claim reminders (equipcare.js), each against its Go port.

Runs a fake mail server on 127.0.0.1:$FAKE_MAIL_PORT (default 18272). Both servers must be started with the TEST-ONLY
mail override (see contract_lane_c16.py and tests/README.md):
  BUZZHUB_TEST_PROVIDERS=1 MAIL_API_KEY=mk_test_fake MAIL_API_BASE=http://127.0.0.1:18272
1. Orders: expectedOn on create / send / PUT /purchase-orders/:id/expected, `late`, the supplier email's "Please deliver
   by", Needs you, one alert per late order (POST /purchase-orders/late-check), the scorecard counting late deliveries.
2. GET /equipment/replace-plan?year=: machines with a replace hint, machines whose expected life ends that year, the
   price (or none), suggested month, total.
3. Warranty claims with the vendor's email: reminders every 7 days after the last change or reminder, at most 4, off per
   claim, failed sends not counted, the sent emails log (kind warranty-claim), audit.
Alerts are seen through the owner's quiet hours (push_held keeps them)."""
import datetime, json, os, re, threading, zoneinfo
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from contractlib import *
from tablekit import sqlite, pg

# ---------------- the fake mail server ----------------
PORT = int(os.environ.get('FAKE_MAIL_PORT', '18272'))
LOG = []; FAIL = set(); LOCK = threading.Lock()

class Fake(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def reply(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0)
        raw_ = self.rfile.read(n).decode() if n else ''
        with LOCK:
            LOG.append({'path': self.path, 'body': json.loads(raw_) if raw_.strip() else None})
        if self.path != '/send': return self.reply(404, {'error': 'no route'})
        if 'mail' in FAIL: return self.reply(500, {'error': 'fake mail server is down'})
        return self.reply(200, {'id': f'msg{len(LOG)}'})

srv = ThreadingHTTPServer(('127.0.0.1', PORT), Fake)
threading.Thread(target=srv.serve_forever, daemon=True).start()

# ---------------- helpers ----------------
JN, JG = jarpath('/tmp/ja18_n'), jarpath('/tmp/ja18_g')
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '7182'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Ann Sample', 'role': 'staff', 'pin': '7181'}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro'}, jar=jar)

NOW = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0)
AGO = lambda days, hours=0: (NOW - datetime.timedelta(days=days, hours=hours)).strftime('%Y-%m-%d %H:%M:%S')
TODAY = call(N, 'GET', '/api/staff/catering-holds', jar=JN)[1]['today']
T = datetime.date.fromisoformat(TODAY)
D = lambda n: (T + datetime.timedelta(days=n)).isoformat()
Y = T.year
LNOW = datetime.datetime.now(zoneinfo.ZoneInfo('America/Chicago'))
hm = lambda mins: (LNOW + datetime.timedelta(minutes=mins)).strftime('%H:%M')
QUIET = {'quietHours': {'on': True, 'start': hm(-120), 'end': hm(120)}}

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}')
IDS = ('id', 'poId', 'lineId', 'po_id', 'created_by', 'createdAt', 'updatedAt', 'created_at', 'userId', 'equipmentId', 'at', 'ingredient_id')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    if isinstance(v, str):
        v = re.sub(r'https?://(localhost|127\.0\.0\.1):\d+', 'BASE', v)
        v = re.sub(r'/supplier-order/[A-Za-z0-9_-]+', '/supplier-order/TOKEN', v)  # round 62: the supplier's confirm link
        v = re.sub(r'(po-late-|stock-late-|Order #|order #|PO )\d+', r'\1N', v)
        return v
    return v

def mails():
    """The emails the fake got since the last call: (to, subject, text)."""
    with LOCK:
        out = [dict(x) for x in LOG]; LOG.clear()
    b = lambda x: x['body'] or {}
    return [(b(x).get('to'), strip(b(x).get('subject')), strip(b(x).get('text'))) for x in out]

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    PJ, AJ = jarpath(f'/tmp/ja18_{lab}_pat'), jarpath(f'/tmp/ja18_{lab}_ann')
    login(base, '7182', PJ); login(base, '7181', AJ)
    owner = q(lab, "SELECT id FROM users WHERE role = 'owner' ORDER BY id LIMIT 1")
    r['quiet'] = C('PUT', '/me/push-choices', QUIET)[0]
    held = lambda: q(lab, f"SELECT group_concat(title || ' | ' || body || ' | ' || url, ' || ') FROM (SELECT * FROM push_held WHERE user_id = {owner} ORDER BY id) x")
    clear = lambda: own(lab, f"DELETE FROM push_held WHERE user_id = {owner}")
    audits = lambda pre: q(lab, f"SELECT group_concat(action || ': ' || detail, ' || ') FROM (SELECT * FROM audit WHERE action LIKE '{pre}%' ORDER BY id) x")
    needs = lambda key: [strip({k: n[k] for k in ('id', 'severity', 'title', 'detail', 'path')}) for n in C('GET', '/command/autopilot')[1]['needs'] if key in n['id']]
    mails()

    # ================= 1. expected delivery days =================
    own(lab, "INSERT INTO suppliers (id, name, email, active) VALUES (981801, 'A18 Fresh Farms', 'farm@example.com', 1), (981802, 'A18 Bakery', NULL, 1)")
    own(lab, """INSERT INTO ingredients (id, name, unit, cost_cents, stock, low, active, supplier_id) VALUES (981811, 'A18 Tomatoes', 'lb', 200, 0, 0, 1, 981801),
      (981812, 'A18 Bread', 'each', 250, 0, 0, 1, 981802)""")
    TOM = [{'ingredientId': 981811, 'qty': 10}]
    BRD = [{'ingredientId': 981812, 'qty': 20}]
    po = lambda body: C('POST', '/purchase-orders', body)
    a = po({'supplierId': 981801, 'lines': TOM, 'expectedOn': D(2)})
    r['create'] = (a[0], strip({k: a[1].get(k) for k in ('status', 'expectedOn', 'late', 'expected_on', 'totalCents', 'unusual')}))
    PA = a[1]['id']
    r['create_bad'] = [S('POST', '/purchase-orders', {'supplierId': 981801, 'lines': TOM, 'expectedOn': x}) for x in ('2026-02-30', 'soon', 5)]
    r['create_bad_count'] = q(lab, "SELECT COUNT(*) FROM purchase_orders WHERE supplier_id = 981801")
    r['create_none'] = [(lambda x: (x[0], x[1].get('expectedOn'), x[1].get('late')))(po({'supplierId': 981801, 'lines': TOM, 'expectedOn': v})) for v in (None, '')]
    r['create_plain'] = (lambda x: (x[0], x[1].get('expectedOn'), x[1].get('late')))(po({'supplierId': 981802, 'lines': BRD}))
    PB = q(lab, "SELECT MAX(id) FROM purchase_orders WHERE supplier_id = 981802")
    r['create_nosup'] = S('POST', '/purchase-orders', {'supplierId': 999999, 'lines': TOM, 'expectedOn': D(1)})
    # change it later
    r['put'] = S('PUT', f'/purchase-orders/{PB}/expected', {'expectedOn': D(-1)})
    r['put_bad'] = [S('PUT', f'/purchase-orders/{PB}/expected', b) for b in ({'expectedOn': 'x'}, {'expectedOn': '2026-13-01'}, {})]
    r['put_404'] = S('PUT', '/purchase-orders/99999/expected', {'expectedOn': D(1)})
    r['put_staff'] = S('PUT', f'/purchase-orders/{PB}/expected', {'expectedOn': D(1)}, j=AJ)[0]
    r['put_mgr'] = S('PUT', f'/purchase-orders/{PB}/expected', {'expectedOn': D(-1)}, j=PJ)
    # send with a date: the supplier email says when
    r['send'] = S('POST', f'/purchase-orders/{PA}/send', {'email': True, 'expectedOn': D(-3)})
    r['send_mail'] = mails()
    r['send_again'] = S('POST', f'/purchase-orders/{PA}/send', {'expectedOn': D(1)})
    r['send_bad'] = S('POST', f'/purchase-orders/{PB}/send', {'expectedOn': 'Friday'})
    r['send_bad_status'] = q(lab, f"SELECT status FROM purchase_orders WHERE id = {PB}")
    r['list'] = [(o['status'], o['expectedOn'], o['late']) for o in C('GET', '/purchase-orders')[1]['orders'] if o['supplier_id'] in (981801, 981802)]
    r['needs'] = needs('po-late')
    clear()
    r['check'] = S('POST', '/purchase-orders/late-check', {})
    r['check_alerts'] = held()
    clear()
    r['check_again'] = S('POST', '/purchase-orders/late-check', {})
    r['check_again_alerts'] = held()
    r['check_staff'] = S('POST', '/purchase-orders/late-check', {}, j=AJ)[0]
    # a new date can be warned about again
    C('PUT', f'/purchase-orders/{PB}/expected', {'expectedOn': D(-4)})
    r['check_new_date'] = S('POST', '/purchase-orders/late-check', {})
    r['check_new_date_alerts'] = held()
    # receiving or cancelling ends it
    line = q(lab, f"SELECT id FROM po_lines WHERE po_id = {PA}")
    r['receive'] = S('POST', f'/purchase-orders/{PA}/receive', {'lines': [{'lineId': line, 'qty': 10, 'costCents': 200}]})
    C('POST', f'/purchase-orders/{PB}/cancel', {})
    r['put_cancelled'] = S('PUT', f'/purchase-orders/{PB}/expected', {'expectedOn': D(3)})
    r['needs_after'] = needs('po-late')
    r['po_audit'] = audits('po.expected')
    # the scorecard: received after the expected day is late
    r['sc_received_late'] = (lambda s: [(x['name'], x['orders'], x['lateOrders'], x['latePct'], x['score'], x['reasons']) for x in s['suppliers']] + [s['lateCounted'], s['note']])(C('GET', '/suppliers/scorecard')[1])
    pos = [(981821, 981802, 10, D(-13)), (981822, 981802, 20, D(-19)), (981823, 981802, 30, None), (981824, 981802, 40, D(-38)),
           (981825, 981801, 5, D(-3)), (981826, 981801, 15, None)]
    own(lab, 'INSERT INTO purchase_orders (id, supplier_id, status, created_at, received_at, expected_on) VALUES '
        + ', '.join(f"({i}, {s}, 'received', '{AGO(d + 1)}', '{AGO(d)}', {repr(e) if e else 'NULL'})" for i, s, d, e in pos))
    own(lab, 'INSERT INTO po_lines (po_id, ingredient_id, qty, cost_cents, received_qty) VALUES ' + ', '.join(f'({i}, {981812 if s == 981802 else 981811}, 10, {250 if s == 981802 else 200}, 10)' for i, s, d, e in pos))
    r['sc'] = S('GET', '/suppliers/scorecard')
    r['sc_30'] = (lambda s: [(x['name'], x['orders'], x['lateOrders'], x['score']) for x in s['suppliers']] + [s['lateCounted']])(C('GET', '/suppliers/scorecard?days=30')[1])

    # ================= 2. replacement plan =================
    C('PUT', '/settings', {'equipment_life_years': 8, 'equipment_replace_pct': 50})
    eq = lambda b: C('POST', '/equipment', b)[0]
    r['eq'] = [eq({'name': 'Ice machine', 'serial': 'IM-4471', 'warrantyUntil': D(100), 'purchaseCents': 200000, 'purchasedOn': D(-3 * 365)}),
               eq({'name': 'Fryer', 'purchasedOn': D(-9 * 365 - 3)}),
               eq({'name': 'Walk-in cooler', 'purchaseCents': 900000, 'purchasedOn': f'{Y + 1 - 8}-05-10'}),
               eq({'name': 'Mixer', 'purchaseCents': 50000}),
               eq({'name': 'Range', 'purchaseCents': 400000, 'purchasedOn': f'{Y + 2 - 8}-02-01'})]
    E = {n: q(lab, f"SELECT id FROM equipment WHERE name = '{n}'") for n in ('Ice machine', 'Fryer', 'Walk-in cooler', 'Mixer', 'Range')}
    own(lab, f"INSERT INTO equipment_events (equipment_id, kind, notes, cost_cents, status, at) VALUES ({E['Ice machine']}, 'repair', 'Compressor', 124000, 'done', '{AGO(20)}')")
    r['plan'] = S('GET', '/equipment/replace-plan')
    r['plan_y'] = S('GET', f'/equipment/replace-plan?year={Y}')[1] == r['plan'][1]
    r['plan_y1'] = S('GET', f'/equipment/replace-plan?year={Y + 1}')
    r['plan_y2'] = S('GET', f'/equipment/replace-plan?year={Y + 2}')
    r['plan_bad'] = [S('GET', f'/equipment/replace-plan?year={y}') for y in (Y - 1, Y + 11, 'abc', '2027.0')]
    r['plan_mgr'] = C('GET', '/equipment/replace-plan', j=PJ)[0]
    r['plan_staff'] = C('GET', '/equipment/replace-plan', j=AJ)[0]
    C('PUT', '/settings', {'equipment_life_years': 0})
    r['plan_no_life'] = (lambda x: (x['count'], x['totalCents'], x['noPriceCount'], x['text'], [i['name'] for i in x['items']]))(C('GET', f'/equipment/replace-plan?year={Y + 1}')[1])
    C('PUT', '/settings', {'equipment_replace_pct': 0})
    r['plan_none'] = S('GET', f'/equipment/replace-plan?year={Y + 3}')

    # ================= 3. warranty claim reminders =================
    ICE, FRY, WALK, MIX = E['Ice machine'], E['Fryer'], E['Walk-in cooler'], E['Mixer']
    cl = lambda eid, b: C('POST', f'/equipment/{eid}/claims', b)
    r['claim_a'] = (lambda x: (x[0], strip(x[1])))(cl(ICE, {'issue': 'Not making ice', 'claimNumber': 'WC-2001', 'vendorContact': 'Cool Air Repair', 'vendorEmail': 'claims@coolair.example', 'openedOn': D(-10)}))
    r['claim_b'] = (lambda x: (x[0], strip(x[1])))(cl(FRY, {'issue': 'Thermostat', 'vendorEmail': 'help@fryco.example', 'openedOn': D(-3)}))
    r['claim_c'] = cl(WALK, {'issue': 'Door seal', 'openedOn': D(-20)})[0]
    r['claim_d'] = (lambda x: (x[0], strip(x[1].get('claim'))))(cl(MIX, {'issue': 'Gearbox', 'vendorEmail': 'mix@example.com', 'openedOn': D(-30), 'remind': False}))
    r['claim_bad'] = [S('POST', f'/equipment/{ICE}/claims', b) for b in ({'issue': 'x', 'vendorEmail': 'nope'}, {'issue': 'x', 'remind': 'yes'})]
    cid = lambda issue: q(lab, f"SELECT id FROM equipment_claims WHERE issue = '{issue}'")
    A, B, Cc, Dd = cid('Not making ice'), cid('Thermostat'), cid('Door seal'), cid('Gearbox')
    r['claims'] = S('GET', '/equipment/claims')
    r['remind'] = S('POST', '/equipment-claims/remind-check', {})
    r['remind_mail'] = mails()
    r['remind_again'] = S('POST', '/equipment-claims/remind-check', {})
    r['remind_view'] = S('GET', f'/equipment/{ICE}')[1].get('claims')
    # a week later: the second one
    own(lab, f"UPDATE equipment_claims SET last_reminder_on = '{D(-7)}' WHERE id = {A}")
    r['remind_2'] = S('POST', '/equipment-claims/remind-check', {})
    r['remind_2_mail'] = mails()
    # the fake mail server fails: nothing is counted, it tries again next time
    own(lab, f"UPDATE equipment_claims SET last_reminder_on = '{D(-8)}' WHERE id = {A}")
    FAIL.add('mail')
    r['remind_fail'] = S('POST', '/equipment-claims/remind-check', {})
    r['remind_fail_mail'] = len(mails())
    FAIL.discard('mail')
    r['remind_fail_state'] = q(lab, f"SELECT reminders_sent || ' ' || last_reminder_on FROM equipment_claims WHERE id = {A}")
    r['remind_3'] = S('POST', '/equipment-claims/remind-check', {})
    mails()
    own(lab, f"UPDATE equipment_claims SET last_reminder_on = '{D(-7)}' WHERE id = {A}")
    r['remind_4'] = S('POST', '/equipment-claims/remind-check', {})
    r['remind_4_mail'] = mails()
    own(lab, f"UPDATE equipment_claims SET last_reminder_on = '{D(-30)}' WHERE id = {A}")
    r['remind_max'] = S('POST', '/equipment-claims/remind-check', {})
    r['remind_max_view'] = (lambda x: (x['remindersSent'], x['nextReminderOn'], x['reminderText'] is not None))(next(c for c in C('GET', '/equipment/claims')[1]['claims'] if c['issue'] == 'Not making ice'))
    # turned off, then on again; a change restarts the 7 days
    r['put_off'] = S('PUT', f'/equipment-claims/{B}', {'remind': False})
    own(lab, f"UPDATE equipment_claims SET changed_on = '{D(-9)}' WHERE id = {B}")
    r['off_none'] = S('POST', '/equipment-claims/remind-check', {})
    r['put_on'] = S('PUT', f'/equipment-claims/{B}', {'remind': True, 'status': 'waiting'})
    r['on_not_yet'] = S('POST', '/equipment-claims/remind-check', {})
    own(lab, f"UPDATE equipment_claims SET changed_on = '{D(-7)}' WHERE id = {B}")
    r['on_due'] = S('POST', '/equipment-claims/remind-check', {})
    r['on_due_mail'] = mails()
    r['put_bad_email'] = S('PUT', f'/equipment-claims/{B}', {'vendorEmail': 'bad'})
    r['put_clear_email'] = S('PUT', f'/equipment-claims/{B}', {'vendorEmail': ''})
    r['put_add_email'] = S('PUT', f'/equipment-claims/{Cc}', {'vendorEmail': 'seals@example.com', 'note': 'Asked by phone'})
    own(lab, f"UPDATE equipment_claims SET changed_on = '{D(-7)}' WHERE id = {Cc}")
    r['closed_none'] = (C('PUT', f'/equipment-claims/{Cc}', {'status': 'closed'})[0], S('POST', '/equipment-claims/remind-check', {}))
    r['remind_staff'] = S('POST', '/equipment-claims/remind-check', {}, j=AJ)[0]
    r['remind_mgr'] = S('POST', '/equipment-claims/remind-check', {}, j=PJ)
    r['claims_end'] = S('GET', '/equipment/claims')
    r['email_log'] = [(e['to'], e['subject'], e['status']) for e in C('GET', '/emails?kind=warranty-claim')[1].get('emails', [])]
    r['claim_audit'] = audits('equipment.claim')

for k in res['node']:
    check(f'{k}: same answer', res['node'][k] == res['go'].get(k), (res['node'][k], res['go'].get(k)))
check('same steps', set(res['node']) == set(res['go']))

for lab in ('node', 'go'):
    e = res[lab]
    check(f'{lab} create', e['create'][0] == 200 and e['create'][1]['expectedOn'] == D(2) and e['create'][1]['late'] is False, e['create'])
    check(f'{lab} create errors', [x[0] for x in e['create_bad']] == [400, 400, 400] and e['create_bad_count'] == 1, (e['create_bad'], e['create_bad_count']))
    check(f'{lab} no date', e['create_none'] == [(200, None, False), (200, None, False)] and e['create_plain'] == (200, None, False), (e['create_none'], e['create_plain']))
    check(f'{lab} put', e['put'] == (200, {'ok': True, 'expectedOn': D(-1), 'late': True}) and [x[0] for x in e['put_bad']] == [400, 400, 400] and e['put_404'][0] == 404
          and e['put_staff'] == 403 and e['put_mgr'][0] == 200, (e['put'], e['put_bad'], e['put_404']))
    sm = e['send_mail']
    check(f'{lab} send: email says when', e['send'][0] == 200 and len(sm) == 1 and sm[0][0] == 'farm@example.com' and 'Please deliver by ' in sm[0][2]
          and e['send_again'][0] == 409 and e['send_bad'][0] == 400 and e['send_bad_status'] == 'draft', (e['send'], sm, e['send_again'], e['send_bad']))
    check(f'{lab} list', (('sent', D(-3), True)) in e['list'] and ('draft', D(-1), True) in e['list'] and ('draft', None, False) in e['list'], e['list'])
    nd = e['needs']
    check(f'{lab} Needs you', len(nd) == 2 and nd[0]['title'] == 'Order #N from A18 Fresh Farms was due 3 days ago' and nd[1]['title'] == 'Order #N from A18 Bakery was due yesterday'
          and nd[0]['severity'] == 'soon' and nd[0]['path'] == '/command/#store/orders' and 'It was never sent' in nd[1]['detail'] and 'Expected ' in nd[0]['detail'], nd)
    check(f'{lab} one alert per order', e['check'][1]['count'] == 2 and re.search(r'order #\d+ is late', e['check_alerts'] or '') and (e['check_alerts'] or '').count('/purchasing') == 2
          and e['check_again'][1]['count'] == 0 and e['check_again_alerts'] is None and e['check_staff'] == 403, (e['check'], e['check_alerts'], e['check_again']))
    check(f'{lab} new date warned again', e['check_new_date'][1]['count'] == 1 and 'was due 4 days ago' in (e['check_new_date_alerts'] or ''), (e['check_new_date'], e['check_new_date_alerts']))
    check(f'{lab} received / cancelled', e['receive'][0] == 200 and e['put_cancelled'] == (409, {'error': 'This order was cancelled'}) and e['needs_after'] == [], (e['put_cancelled'], e['needs_after']))
    srl = e['sc_received_late']
    check(f'{lab} scorecard: received after the expected day', srl[0][:5] == ('A18 Fresh Farms', 1, 1, 100.0, 70) and srl[0][5] == ['1 of 1 order came late'] and srl[1] is True, srl)
    sc = e['sc'][1]
    bk = next(x for x in sc['suppliers'] if x['name'] == 'A18 Bakery'); ff = next(x for x in sc['suppliers'] if x['name'] == 'A18 Fresh Farms')
    check(f'{lab} scorecard: late counted', sc['lateCounted'] is True and bk['orders'] == 4 and bk['lateOrders'] == 1 and bk['latePct'] == 25.0 and bk['score'] == 70
          and bk['reasons'] == ['1 of 4 orders came late'] and ff['orders'] == 3 and ff['lateOrders'] == 1 and ff['score'] == 100 - 30 and 'late' in sc['note'], sc)
    check(f'{lab} scorecard: 30 days', e['sc_30'][-1] is True, e['sc_30'])
    p0 = e['plan'][1]
    check(f'{lab} plan this year', e['plan'][0] == 200 and p0['year'] == Y and [i['name'] for i in p0['items']] == ['Fryer', 'Ice machine'] and p0['totalCents'] == 200000
          and p0['noPriceCount'] == 1 and p0['items'][0]['needsPrice'] is True and p0['items'][0]['purchaseCents'] is None and e['plan_y'] is True
          and p0['text'] == f'2 machines to replace in {Y}, $2,000 in all (1 without a price yet).', p0)
    p1 = e['plan_y1'][1]
    walk = next(i for i in p1['items'] if i['name'] == 'Walk-in cooler')
    check(f'{lab} plan next year', [i['name'] for i in p1['items']] == ['Fryer', 'Ice machine', 'Walk-in cooler'] and walk['month'] == 5 and walk['monthName'] == 'May'
          and walk['why'] == f'Its expected life of 8 years ends in May {Y + 1}.' and p1['totalCents'] == 1100000 and p1['items'][0]['month'] == 1, p1)
    check(f'{lab} plan in 2 years', [i['name'] for i in e['plan_y2'][1]['items']] == ['Fryer', 'Ice machine', 'Range'], e['plan_y2'])
    check(f'{lab} plan errors', [x[0] for x in e['plan_bad']] == [400] * 4 and e['plan_mgr'] == 200 and e['plan_staff'] == 403, e['plan_bad'])
    check(f'{lab} plan without settings', e['plan_no_life'][4] == ['Ice machine'] and e['plan_none'][1]['count'] == 0 and e['plan_none'][1]['text'] == f'Nothing to replace in {Y + 3}.', (e['plan_no_life'], e['plan_none']))
    ca = e['claim_a'][1]['claim']
    check(f'{lab} claim with vendor email', ca['vendorEmail'] == 'claims@coolair.example' and ca['remind'] is True and ca['remindersSent'] == 0 and ca['nextReminderOn'] == D(-3)
          and ca['reminderText'] is None and e['claim_d'][1]['remind'] is False and e['claim_d'][1]['nextReminderOn'] is None and [x[0] for x in e['claim_bad']] == [400, 400], (ca, e['claim_d'], e['claim_bad']))
    rm = e['remind_mail']
    check(f'{lab} first reminder', e['remind'][1]['count'] == 1 and len(rm) == 1 and rm[0][0] == 'claims@coolair.example' and rm[0][1] == 'Sample Bistro: Warranty claim WC-2001 for our Ice machine'
          and 'Serial number: IM-4471' in rm[0][2] and 'Claim number: WC-2001' in rm[0][2] and 'The issue: Not making ice' in rm[0][2] and 'reminder 2' not in rm[0][2]
          and e['remind_again'][1]['count'] == 0, (e['remind'], rm, e['remind_again']))
    rv = next(c for c in e['remind_view'] if c['issue'] == 'Not making ice')
    check(f'{lab} last reminder shown', rv['remindersSent'] == 1 and rv['lastReminderOn'] == TODAY and rv['nextReminderOn'] == D(7) and rv['reminderText'].endswith('(1 of 4)'), rv)
    check(f'{lab} second reminder', e['remind_2'][1]['count'] == 1 and 'This is reminder 2 of 4.' in e['remind_2_mail'][0][2], e['remind_2_mail'])
    check(f'{lab} failed send not counted', e['remind_fail'][1]['count'] == 0 and e['remind_fail_mail'] == 1 and e['remind_fail_state'] == f'2 {D(-8)}' and e['remind_3'][1]['count'] == 1, (e['remind_fail'], e['remind_fail_state']))
    check(f'{lab} at most 4', e['remind_4'][1]['count'] == 1 and 'reminder 4 of 4' in e['remind_4_mail'][0][2] and e['remind_max'][1]['count'] == 0 and e['remind_max_view'] == (4, None, True), (e['remind_4'], e['remind_max'], e['remind_max_view']))
    check(f'{lab} off and on', e['put_off'][0] == 200 and e['put_off'][1]['claim']['remind'] is False and e['off_none'][1]['count'] == 0 and e['put_on'][1]['claim']['status'] == 'waiting'
          and e['on_not_yet'][1]['count'] == 0 and e['on_due'][1]['count'] == 1 and e['on_due_mail'][0][0] == 'help@fryco.example', (e['put_off'], e['off_none'], e['on_due']))
    check(f'{lab} vendor email edits', e['put_bad_email'][0] == 400 and e['put_clear_email'][1]['claim']['vendorEmail'] is None and e['put_clear_email'][1]['claim']['nextReminderOn'] is None
          and e['put_add_email'][1]['claim']['status'] == 'open' and e['closed_none'] == (200, (200, {'count': 0, 'sent': [], 'emailEnabled': True})), (e['put_bad_email'], e['put_clear_email'], e['closed_none']))
    check(f'{lab} managers only', e['remind_staff'] == 403 and e['remind_mgr'][0] == 200, e['remind_staff'])
    check(f'{lab} sent emails log', len(e['email_log']) == 6 and sum(1 for x in e['email_log'] if x[2] == 'failed') == 1, e['email_log'])
    au = e['claim_audit'] or ''
    check(f'{lab} audit', au.count('equipment.claim_reminder') == 5 and 'Ice machine: reminder 4 of 4 sent' in au and 'reminders off' in au and 'reminders on' in au, au)
done()
