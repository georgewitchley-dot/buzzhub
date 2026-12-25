"""Lane C round 9, Node vs Go: otweeks.js vs otweeks.go and the weekly owner report's new sections.
1. GET /api/staff/overtime/weeks?weeks=1..12 (managers and owners): overtime per person week by week (payroll's rules:
   hours past ot_weekly_hours in a payroll week at time and a half), the extra half, whether approved overtime requests
   covered it (fully / partly / not), team totals and overtime's share of labor cost. payroll_week_start is read the way
   payroll reads it (0 = Sunday since round 52; it used to count as Monday).
2. GET /api/staff/weekly-report: overtime, voids/refunds/comps that stood out, menu mix against the week before and
   labor by location (2+ locations), each only when there is something to say, plus the same lines in the text.
Checked against a small model of the rules."""
import datetime, json, os, subprocess, zoneinfo
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jlc9_n', '/tmp/jlc9_g'
login(N, '8642', JN); login(G, '8642', JG)
STAFF = [('Ann Sample', 'staff', '8971', 1500), ('Pat Example', 'staff', '8972', 2000), ('Kim Example', 'manager', '8974', 2500)]
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin, _ in STAFF:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)

TZ = zoneinfo.ZoneInfo('America/New_York')
TODAY = datetime.datetime.now(TZ).date().isoformat()
def add_days(d, n):
    return (datetime.date.fromisoformat(d) + datetime.timedelta(days=n)).isoformat()
def utc(day, hh, mm=0):
    t = datetime.datetime.fromisoformat(f'{day}T{hh:02d}:{mm:02d}:00').replace(tzinfo=TZ).astimezone(datetime.timezone.utc)
    return t.strftime('%Y-%m-%d %H:%M:%S')
WS = add_days(TODAY, -datetime.date.fromisoformat(TODAY).weekday())   # weeks start on Monday
LWS = add_days(WS, -7)      # last week
L2 = add_days(WS, -14)      # the week before

def sql_at(lab, slug, sql):
    nn = os.environ.get('NODE_VS_NODE')   # Node vs Node check of this test: the second server is Node too
    if lab == 'node' or nn:
        dd = DATA if lab == 'node' else os.environ.get('DATA2', DATA + '2')
        f = f'{dd}/buzzhub.db' if slug == 'main' else f'{dd}/locations/{slug}.db'
        js = ("const D=require('better-sqlite3');const db=new D(process.argv[1]);const s=db.prepare(process.argv[2]);"
              "const r=s.reader?s.all():s.run();console.log(JSON.stringify(r))")
        out = subprocess.run(['node', '-e', js, f, sql], cwd=NODE_DIR, capture_output=True, text=True)
        if out.returncode: raise RuntimeError(out.stderr)
        r = json.loads(out.stdout)
        return list(r[0].values())[0] if isinstance(r, list) and r else None
    schema = 'public' if slug == 'main' else 'loc_' + slug.replace('-', '_')
    out = subprocess.run(['psql', '-h', '/tmp', '-p', '54329', '-U', 'buzzhub', '-d', PGDB, '-Atc', f'SET search_path TO {schema}, public; {sql}'], capture_output=True, text=True)
    if out.returncode: raise RuntimeError(out.stderr)
    v = out.stdout.strip().split('\n')[-1] if out.stdout.strip() else None
    return int(v) if v and v.lstrip('-').isdigit() else v

RATES = {'Ann': 1500, 'Pat': 2000, 'Kim': 2500}
# shifts: (who, day, start hour, end hour)
SHIFTS = [('Pat', add_days(LWS, i), 9, 18) for i in range(5)]              # last week: 45 h, 5 h overtime
SHIFTS += [('Ann', add_days(LWS, i), 10, 18) for i in range(4)]            # last week: 32 h
SHIFTS += [('Ann', add_days(L2, i), 9, 18) for i in range(5)]              # the week before: 45 h, 5 h overtime
SHIFTS += [('Pat', add_days(L2, i), 10, 17) for i in range(6)]             # the week before: 42 h, 2 h overtime
# overtime requests: (who, day, hours, status)
REQS = [('Pat', add_days(LWS, 2), 5, 'approved'), ('Ann', add_days(L2, 1), 2, 'approved'), ('Ann', add_days(L2, 3), 4, 'declined'),
        ('Pat', add_days(L2, 4), 3, 'pending')]
# orders: (id, who, day, subtotal, items [(name, qty, price)])
ORDERS = [(970000 + i, 'Ann', add_days(LWS, i), 5000, [('Fries', 2, 500)]) for i in range(4)]
ORDERS += [(970010 + i, 'Pat', add_days(LWS, i), 10000, [('Burger', 3, 1000)]) for i in range(4)]
ORDERS += [(970020 + i, 'Kim', add_days(L2, i), 5000, [('Burger', 1, 1000), ('Fries', 4, 500), ('Salad', 2, 800)]) for i in range(3)]
# void_log: (who, order id, kind, cents, day)
VOIDS = [('Ann', 970000 + i, 'void', 2000, add_days(LWS, i)) for i in range(3)] + [('Pat', 970010, 'comp', 500, LWS)]

res = {}
SLUG = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    J = {}
    for name, role, pin, _ in STAFF:
        J[name.split()[0]] = f'/tmp/jlc9_{lab}_{pin}'; login(base, pin, J[name.split()[0]])
    uid = {n.split()[0]: sql_at(lab, 'main', f"SELECT id FROM users WHERE name = '{n}'") for n, _, _, _ in STAFF}
    for n, _, _, cents in STAFF:
        r.append(C('PUT', f"/users/{uid[n.split()[0]]}/wage", {'hourlyCents': cents})[0])
    r.append(C('PUT', '/settings', {'payroll_week_start': 1, 'labor_target_pct': 25, 'ot_weekly_hours': 40})[0])
    for t in ('orders', 'order_items', 'shifts', 'schedule', 'premium_days', 'ot_requests', 'void_log', 'refunds', 'tip_payouts'):
        sql_at(lab, 'main', f'DELETE FROM {t}')

    r.append(C('GET', '/overtime/weeks'))                      # 0: nothing yet
    r.append(C('GET', '/overtime/weeks', j=J['Ann'])[0])       # 1: staff: no
    r.append(C('GET', '/overtime/weeks', j=J['Kim'])[0])       # 2: manager: yes
    r.append(C('GET', '/weekly-report', j=J['Kim'])[0])        # 3: the report stays owners only
    r.append(C('GET', f'/weekly-report?week={LWS}'))           # 4: report with nothing to say

    sql_at(lab, 'main', 'INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) VALUES ' + ', '.join(
        f"({uid[w]}, '{utc(day, a)}', '{utc(day, b)}', 0)" for w, day, a, b in SHIFTS))
    sql_at(lab, 'main', 'INSERT INTO ot_requests (user_id, day, hours, reason, status, at) VALUES ' + ', '.join(
        f"({uid[w]}, '{day}', {h}, 'busy', '{st}', '{utc(day, 8)}')" for w, day, h, st in REQS))
    sql_at(lab, 'main', 'INSERT INTO orders (id, number, status, subtotal_cents, discount_cents, total_cents, created_by, created_at, paid_at) VALUES ' + ', '.join(
        f"({oid}, {oid}, 'paid', {sub}, 0, {sub}, {uid[w]}, '{utc(day, 12)}', '{utc(day, 12, 30)}')" for oid, w, day, sub, _ in ORDERS))
    sql_at(lab, 'main', 'INSERT INTO order_items (order_id, item_id, name, qty, price_cents) VALUES ' + ', '.join(
        f"({oid}, NULL, '{n}', {q}, {p})" for oid, _, _, _, items in ORDERS for n, q, p in items))
    sql_at(lab, 'main', 'INSERT INTO void_log (kind, order_id, amount_cents, reason, user_id, at) VALUES ' + ', '.join(
        f"('{k}', {oid}, {c}, 'mistake', {uid[w]}, '{utc(day, 13)}')" for w, oid, k, c, day in VOIDS))

    r.append(C('GET', '/overtime/weeks'))                      # 5: 4 weeks
    r.append(C('GET', '/overtime/weeks?weeks=1'))              # 6: this week only
    r.append(C('GET', '/overtime/weeks?weeks=3'))              # 7
    r.append(C('GET', '/overtime/weeks?weeks=0'))              # 8: default 4
    r.append(C('GET', '/overtime/weeks?weeks=99'))             # 9: at most 12
    r.append(C('GET', '/overtime/weeks?weeks=abc'))            # 10: default 4
    r.append(C('GET', f'/weekly-report?week={LWS}'))           # 11: overtime, watch, menu mix
    r.append(C('GET', f'/weekly-report?week={L2}'))            # 12: the week before
    r.append(C('POST', '/weekly-report/send', {'week': LWS}))  # 13

    st, d = C('POST', '/locations', {'name': 'Uptown', 'type': 'restaurant', 'copyTeam': True})
    r.append(st)                                               # 14
    slug = SLUG[lab] = d.get('slug')
    sj = jar + '_up'
    subprocess.run(['cp', jarpath(jar), jarpath(sj)])
    r.append(C('POST', '/locations/switch', {'slug': slug}, j=sj)[0])                                         # 15
    r.append(C('PUT', '/settings', {'payroll_week_start': 1, 'labor_target_pct': 28, 'ot_weekly_hours': 40}, j=sj)[0])  # 16
    for t in ('orders', 'order_items', 'shifts', 'schedule', 'premium_days', 'ot_requests', 'void_log', 'refunds'):
        sql_at(lab, slug, f'DELETE FROM {t}')
    upat = sql_at(lab, slug, "SELECT id FROM users WHERE name = 'Pat Example'")
    sql_at(lab, slug, f"UPDATE users SET hourly_cents = 2000 WHERE id = {upat}")
    sql_at(lab, slug, 'INSERT INTO orders (id, number, status, subtotal_cents, discount_cents, total_cents, created_by, created_at, paid_at) VALUES ' + ', '.join(
        f"({980000 + i}, {980000 + i}, 'paid', 20000, 0, 20000, {upat}, '{utc(add_days(LWS, i), 12)}', '{utc(add_days(LWS, i), 12, 30)}')" for i in range(5)))
    sql_at(lab, slug, 'INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) VALUES ' + ', '.join(
        f"({upat}, '{utc(add_days(LWS, i), 9)}', '{utc(add_days(LWS, i), 17)}', 0)" for i in range(5)))
    r.append(C('GET', f'/weekly-report?week={LWS}'))           # 17: two locations
    r.append(C('GET', f'/weekly-report?week={LWS}', j=sj))     # 18: from Uptown
    r.append(C('PUT', '/settings', {'labor_target_pct': 5}, j=sj)[0])  # 19
    r.append(C('GET', f'/weekly-report?week={LWS}'))           # 20: Uptown over its target

    r.append(C('PUT', '/settings', {'payroll_week_start': 0})[0])     # 21: Sunday (payroll counts it as Sunday too)
    r.append(C('GET', '/overtime/weeks?weeks=2'))                     # 22
    r.append(C('PUT', '/settings', {'payroll_week_start': 3})[0])     # 23: Wednesday
    r.append(C('GET', '/overtime/weeks?weeks=3'))                     # 24
    r.append(C('PUT', '/settings', {'payroll_week_start': 1})[0])     # 25

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b) if a != b else '')
check('same number of steps', len(res['node']) == len(res['go']))

check('wages and settings saved', res['node'][:4] == [200, 200, 200, 200], res['node'][:4])
R = res['node'][4:]   # the numbered steps below
check('who can see it: staff no, manager yes, report owners only', R[1] == 403 and R[2] == 200 and R[3] == 403, R[1:4])
e = R[0][1]
check('nothing yet: 4 empty weeks', R[0][0] == 200 and e['weeks'] == 4 and len(e['byWeek']) == 4 and e['period']['people'] == [] and e['period']['team']['people'] == 0
      and e['byWeek'][0]['start'] == WS and e['byWeek'][-1]['start'] == add_days(WS, -21) and e['weekStartsOn'] == 1 and e['to'] == TODAY, e)
rep0 = R[4][1]
check('report with nothing to say: no new sections, text unchanged', all(rep0[k] is None for k in ('overtime', 'watch', 'menuMix', 'locations'))
      and 'Overtime' not in rep0['text'] and 'Menu mix' not in rep0['text'], rep0)

w = R[5][1]
by = {x['start']: x for x in w['byWeek']}
lw, l2 = by[LWS], by[L2]
def person(lst, first):
    return next(x for x in lst if x['name'].startswith(first))
pat = person(lw['people'], 'Pat')
check('last week: only Pat had overtime', [x['name'] for x in lw['people']] == ['Pat Example'], lw['people'])
check('Pat last week: 5 h overtime, full and extra cost, fully approved ahead',
      (pat['hours'], pat['overtime'], pat['overtimeCostCents'], pat['extraCents'], pat['approvedHours'], pat['covered']) == (45, 5, 15000, 5000, 5, 'fully'), pat)
labor_lw = 40 * 2000 + 15000 + 32 * 1500
check('last week: team totals and share of labor', lw['team'] == {'people': 1, 'overtime': 5, 'overtimeCostCents': 15000, 'extraCents': 5000, 'laborCents': labor_lw,
      'overtimePct': round(15000 * 1000 / labor_lw) / 10, 'fully': 1, 'partly': 0, 'not': 0}, lw['team'])
ann2, pat2 = person(l2['people'], 'Ann'), person(l2['people'], 'Pat')
check('the week before: Ann first (more overtime), partly approved; Pat not approved (pending and declined do not count)',
      [x['name'] for x in l2['people']] == ['Ann Sample', 'Pat Example'] and (ann2['overtime'], ann2['covered'], ann2['approvedHours']) == (5, 'partly', 2)
      and (pat2['overtime'], pat2['covered'], pat2['approvedHours'], pat2['overtimeCostCents']) == (2, 'not', 0, 6000), l2['people'])
check('this week so far is partial', by[WS]['partial'] == (add_days(WS, 6) > TODAY) and by[WS]['to'] == TODAY, by[WS])
pp = w['period']
check('period: both people, 12 h, by week', pp['team']['overtime'] == 12 and pp['team']['people'] == 2
      and person(pp['people'], 'Pat')['byWeek'] == [{'start': add_days(WS, -21), 'overtime': 0, 'overtimeCostCents': 0, 'covered': None},
                                                    {'start': L2, 'overtime': 2, 'overtimeCostCents': 6000, 'covered': 'not'},
                                                    {'start': LWS, 'overtime': 5, 'overtimeCostCents': 15000, 'covered': 'fully'},
                                                    {'start': WS, 'overtime': 0, 'overtimeCostCents': 0, 'covered': None}], pp)
check('period coverage: Pat has 5 h approved for 7 h (partly)', person(pp['people'], 'Pat')['covered'] == 'partly', person(pp['people'], 'Pat'))
check('weeks=1: this week only', R[6][1]['weeks'] == 1 and [x['start'] for x in R[6][1]['byWeek']] == [WS], R[6][1]['byWeek'])
check('weeks=3', R[7][1]['weeks'] == 3 and R[7][1]['from'] == L2, R[7][1]['from'])
check('weeks=0 and abc: 4; 99: 12', R[8][1]['weeks'] == 4 and R[10][1]['weeks'] == 4 and R[9][1]['weeks'] == 12 and len(R[9][1]['byWeek']) == 12)

rep = R[11][1]
check('report keeps its old fields', all(k in rep for k in ('business', 'from', 'to', 'now', 'prev', 'changePct', 'billsDue', 'text')) and rep['from'] == LWS)
ot = rep['overtime']
check('report overtime: Pat, 5 h, $150', ot and ot['team']['overtime'] == 5 and ot['team']['overtimeCostCents'] == 15000 and [p['name'] for p in ot['people']] == ['Pat Example'], ot)
wa = rep['watch']
check('report watch: Ann stood out for voids', wa == {'people': [{'userId': wa['people'][0]['userId'], 'name': 'Ann Sample', 'flagged': ['void'], 'void': 3, 'refund': 0, 'comp': 0, 'cents': 6000}]}, wa)
mx = rep['menuMix']
check('report menu mix: Burger gained, Salad and Fries lost', mx and [x['name'] for x in mx['gainers']] == ['Burger'] and [x['name'] for x in mx['losers']] == ['Salad', 'Fries']
      and mx['gainers'][0]['moneyShare'] == 75 and mx['gainers'][0]['prevMoneyShare'] == 21.7, mx)
check('report locations: one location, no section', rep['locations'] is None)
pct = round(15000 * 1000 / labor_lw) / 10
want = [f"Overtime: 5 hours for 1 person, $150.00 at time and a half ({pct}% of labor cost). Pat Example 5 h, approved ahead.",
        "Voids, refunds and comps: 1 person stood out (Ann Sample: voids). See Staff watch.",
        f"Menu mix vs the week before (share of sales): up: Burger +{mx['gainers'][0]['moneyPoints']} points; down: Salad {mx['losers'][0]['moneyPoints']} points, Fries {mx['losers'][1]['moneyPoints']} points."]
check('report text: the new lines at the end', rep['text'].endswith('\n\n' + '\n'.join(want)), (rep['text'], want))
check('report text: the old part unchanged', rep['text'].startswith(f"Week of {LWS} to {add_days(LWS, 6)}\nSales: "), rep['text'])
r2 = R[12][1]
check('the week before: Ann partly, Pat not approved ahead', 'Ann Sample 5 h, partly approved ahead; Pat Example 2 h, not approved ahead.' in r2['text'], r2['text'])
check('send works', R[13][0] == 200, R[13])

two = R[17][1]['locations']
check('two locations: this one first, both with last week', two and [l['current'] for l in two] == [True, False] and two[1]['name'] == 'Uptown'
      and two[1]['salesCents'] == 100000 and two[1]['laborCents'] == 80000 and two[1]['pct'] == 80 and two[1]['targetPct'] == 28, two)
check('two locations: text line', 'Labor by location: Test ' in R[17][1]['text'] and 'Uptown 80% (52 points over its 28% target).' in R[17][1]['text'], R[17][1]['text'])
up = R[18][1]['locations']
check('from Uptown: Uptown first', up and [l['name'] for l in up] == ['Uptown', 'Test'] and up[0]['current'], up)
check('target change shows', R[20][1]['locations'][1]['targetPct'] == 5 and R[20][1]['locations'][1]['overBy'] == 75, R[20][1]['locations'])

s0 = R[22][1]
check('payroll week start 0: counted from Sunday like payroll', s0['weekStartsOn'] == 0 and s0['byWeek'][0]['start'] == add_days(TODAY, -((datetime.date.fromisoformat(TODAY).weekday() + 1) % 7)), (s0['weekStartsOn'], s0['byWeek'][0]['start']))
s3 = R[24][1]
d0 = datetime.date.fromisoformat(TODAY)
wed = add_days(TODAY, -((d0.isoweekday() % 7 - 3) % 7))
check('payroll week start 3: weeks start on Wednesday', s3['weekStartsOn'] == 3 and s3['byWeek'][0]['start'] == wed and s3['from'] == add_days(wed, -14), (s3['byWeek'][0]['start'], wed))
done()
