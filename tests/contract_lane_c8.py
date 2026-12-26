"""Lane C round 8, Node vs Go: loclabor.js vs loclabor.go, GET /locations/labor (owners only).
Labor % by location, side by side: for each location the owner manages, today, this week so far and last week
(sales after discounts, void orders left out; labor = hours worked x pay rate with overtime past the weekly line at
time and a half), against each location's own labor target, the schedule's forecast for the days left this week,
worst first with one plain sentence per location. A second location ("Uptown") is created and both get seeded
orders, shifts and schedules. Checked against a small model of the rules."""
import datetime, json, math, os, subprocess, zoneinfo
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jlc8_n', '/tmp/jlc8_g'
login(N, '8642', JN); login(G, '8642', JG)
STAFF = [('Ann Sample', 'staff', '8961', 1500), ('Pat Example', 'staff', '8962', 2000), ('Sam Example', 'staff', '8963', 0),
         ('Kim Example', 'manager', '8964', 2500)]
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
LWS = add_days(WS, -7)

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

# ---- the seeded data, per location ----
# orders: (day, hour, subtotal, discount, status)
# shifts: (who, day, start hour, end hour)
# schedule (days after today this week): (who, day, 'HH:MM', 'HH:MM')
def plan(slug):
    orders, shifts, sched = [], [], []
    big = slug != 'main'
    # 8 weeks of usual sales before this week (for the schedule forecast) and last week
    d = add_days(TODAY, -56)
    while d < WS:
        orders.append((d, 12, 60000 if big else 40000, 0, 'paid'))
        d = add_days(d, 1)
    for i in range(7):
        day = add_days(LWS, i)
        if big:
            if i < 5: shifts.append(('Pat', day, 9, 18))          # 45 hours: 5 hours of overtime
        elif i < 4:
            shifts.append(('Ann', day, 10, 18))
    d = WS
    while d <= TODAY:
        if big:
            orders.append((d, 13, 75000, 0, 'paid'))
            shifts += [('Pat', d, 9, 18), ('Ann', d, 11, 17)]
        else:
            orders.append((d, 13, 50000, 0, 'paid'))
            # 6 hours a day (not 8): even on Sunday Ann's week is 42 hours, so main stays under its 25% target
            # whatever the weekday (with 8 hours, overtime from Saturday put main at 26%+ and the summary changed)
            shifts += [('Ann', d, 10, 16), ('Sam', d, 10, 14)]
        d = add_days(d, 1)
    if big:
        orders.append((TODAY, 14, 8000, 5000, 'paid'))   # $30 after the discount
        orders.append((TODAY, 15, 90000, 0, 'void'))
    d = add_days(TODAY, 1)
    while d < add_days(WS, 7):
        sched.append(('Pat' if big else 'Ann', d, '10:00', '18:00'))
        d = add_days(d, 1)
    return orders, shifts, sched

RATES = {'Ann': 1500, 'Pat': 2000, 'Sam': 0, 'Kim': 2500}
def model_period(slug, frm, to, target):
    orders, shifts, _ = plan(slug)
    sales = sum(s - dc for day, _, s, dc, st in orders if st != 'void' and frm <= day <= to)
    week_h, labor, no_rate = {}, 0, set()
    for who, day, a, b in sorted(shifts, key=lambda x: (x[1], x[2])):
        wk = add_days(day, -datetime.date.fromisoformat(day).weekday())
        if wk < add_days(frm, -datetime.date.fromisoformat(frm).weekday()) or day > to: continue
        h = b - a; before = week_h.get((who, wk), 0); week_h[(who, wk)] = before + h
        if day < frm: continue
        ot = max(0, before + h - 40) - max(0, before - 40)
        labor += round((h - ot) * RATES[who]) + round(ot * RATES[who] * 1.5)
        if not RATES[who]: no_rate.add(who)
    pct = math.floor(labor / sales * 1000 + 0.5) / 10 if sales else None
    return sales, labor, pct, (math.floor((pct - target) * 10 + 0.5) / 10 if pct is not None else None)

def jsnum(x):
    return str(int(x)) if x == int(x) else str(x)

res = {}
SLUG = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    J = {}
    for name, role, pin, _ in STAFF:
        J[name.split()[0]] = f'/tmp/jlc8_{lab}_{pin}'; login(base, pin, J[name.split()[0]])
    uid = {n.split()[0]: sql_at(lab, 'main', f"SELECT id FROM users WHERE name = '{n}'") for n, _, _, _ in STAFF}
    for n, _, _, cents in STAFF:
        r.append(C('PUT', f"/users/{uid[n.split()[0]]}/wage", {'hourlyCents': cents})[0])
    r.append(C('PUT', '/settings', {'payroll_week_start': 1, 'labor_target_pct': 25, 'ot_weekly_hours': 40})[0])
    for t in ('orders', 'shifts', 'schedule', 'premium_days'):
        sql_at(lab, 'main', f'DELETE FROM {t}')

    r.append(C('GET', '/locations/labor'))                         # one location, nothing yet
    r.append(C('GET', '/locations/labor', j=J['Ann'])[0])            # staff: no
    r.append(C('GET', '/locations/labor', j=J['Kim'])[0])            # manager: no

    st, d = C('POST', '/locations', {'name': 'Uptown', 'type': 'restaurant', 'copyTeam': True})
    r.append((st, d))
    slug = SLUG[lab] = d.get('slug')
    sj = jar + '_up'
    subprocess.run(['cp', jarpath(jar), jarpath(sj)])
    r.append(C('POST', '/locations/switch', {'slug': slug}, j=sj)[0])
    r.append(C('PUT', '/settings', {'payroll_week_start': 1, 'labor_target_pct': 28, 'ot_weekly_hours': 40}, j=sj)[0])
    for t in ('orders', 'shifts', 'schedule', 'premium_days'):
        sql_at(lab, slug, f'DELETE FROM {t}')
    r.append(C('GET', '/locations/labor'))                         # two locations, nothing yet

    for loc in ('main', slug):
        ids = {n.split()[0]: sql_at(lab, loc, f"SELECT id FROM users WHERE name = '{n}'") for n, _, _, _ in STAFF}
        for n, _, _, cents in STAFF:
            sql_at(lab, loc, f"UPDATE users SET hourly_cents = {cents} WHERE id = {ids[n.split()[0]]}")
        orders, shifts, sched = plan(loc)
        oid = 960000
        rows = []
        for day, hh, sub, disc, status in orders:
            oid += 1
            rows.append(f"({oid}, {oid}, '{status}', {sub}, {disc}, {sub - disc}, 1, '{utc(day, hh)}', '{utc(day, hh, 30)}')")
        sql_at(lab, loc, 'INSERT INTO orders (id, number, status, subtotal_cents, discount_cents, total_cents, created_by, created_at, paid_at) VALUES ' + ', '.join(rows))
        sql_at(lab, loc, 'INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) VALUES ' + ', '.join(
            f"({ids[w]}, '{utc(day, a)}', '{utc(day, b)}', 0)" for w, day, a, b in shifts))
        if sched:
            sql_at(lab, loc, 'INSERT INTO schedule (user_id, start_local, end_local) VALUES ' + ', '.join(
                f"({ids[w]}, '{day} {a}', '{day} {b}')" for w, day, a, b in sched))
    r.append(C('GET', '/locations/labor'))                         # from main
    r.append(C('GET', '/locations/labor', j=sj))                   # from Uptown
    # Uptown's labor target raised to 60: now under; main is first
    r.append(C('PUT', '/settings', {'labor_target_pct': 60}, j=sj)[0])
    r.append(C('GET', '/locations/labor'))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b) if a != b else '')
check('same number of steps', len(res['node']) == len(res['go']))

R = res['node']
slug = SLUG['node']
check('Uptown slug', slug == 'uptown' and SLUG['go'] == 'uptown', SLUG)
one = R[5]
check('one location: listed with no sales yet', one[0] == 200 and len(one[1]['locations']) == 1 and one[1]['locations'][0]['line'] == 'Test has no sales or labor yet this week.'
      and one[1]['summary'] == 'No sales yet this week at any location.', one)
check('staff and managers cannot see it', R[6] == 403 and R[7] == 403, (R[6], R[7]))
two0 = R[11][1]
check('two locations listed before any data', [l['slug'] for l in two0['locations']] == ['main', 'uptown'], two0)

full = R[12][1]
by = {l['slug']: l for l in full['locations']}
check('worst first: Uptown, then main', [l['slug'] for l in full['locations']] == ['uptown', 'main'], [l['slug'] for l in full['locations']])
check('current location flagged', by['main']['current'] and not by['uptown']['current'] and full['current'] == 'main', full['current'])
check('each location keeps its own target', by['main']['targetPct'] == 25 and by['uptown']['targetPct'] == 28)
for loc, target in [('main', 25), ('uptown', 28)]:
    L = by[loc]
    for key, frm, to in [('today', TODAY, TODAY), ('week', WS, TODAY), ('lastWeek', LWS, add_days(WS, -1))]:
        sales, labor, pct, over = model_period(loc, frm, to, target)
        got = L[key]
        check(f'{loc} {key}: sales, labor, labor %, points from target', (got['from'], got['to'], got['salesCents'], got['laborCents'], got['pct'], got['overBy']) == (frm, to, sales, labor, pct, over),
              (got, (sales, labor, pct, over)))
    name = 'Test' if loc == 'main' else 'Uptown'
    w = L['week']
    want = (f"{name} is at {jsnum(w['pct'])}% labor this week, " + (f"{jsnum(w['overBy'])} point{'' if w['overBy'] == 1 else 's'} over its target." if w['overBy'] > 0
            else f"{jsnum(-w['overBy'])} point{'' if w['overBy'] == -1 else 's'} under its target." if w['overBy'] < 0 else 'right on its target.'))
    check(f'{loc}: plain sentence', L['line'] == want, (L['line'], want))
    left = (datetime.date.fromisoformat(add_days(WS, 6)) - datetime.date.fromisoformat(TODAY)).days
    if left:
        rest = L['rest']
        check(f'{loc}: schedule forecast for the {left} days left', rest['days'] == left and rest['hours'] == 8 * left and rest['laborCents'] > 0 and rest['salesCents'] > 0, rest)
        proj = math.floor((w['laborCents'] + rest['laborCents']) / (w['salesCents'] + rest['salesCents']) * 1000 + 0.5) / 10
        check(f'{loc}: projected week labor %', L['projectedPct'] == proj and L['forecast'] == f"If the schedule holds, {name} ends the week near {jsnum(proj)}% labor (target {target}%).", (L['projectedPct'], proj, L['forecast']))
    else:
        check(f'{loc}: last day of the week: no forecast', L['rest'] is None and L['projectedPct'] is None and L['forecast'] is None, L)
check('main: Sam has no pay rate', by['main']['week']['noRate'] == ['Sam Example'], by['main']['week']['noRate'])
check('Uptown: last week has 5 hours of overtime', by['uptown']['lastWeek']['overtimeHours'] == 5 and by['uptown']['lastWeek']['hours'] == 45, by['uptown']['lastWeek'])
want_over = sum(1 for loc, t in [('main', 25), ('uptown', 28)] if model_period(loc, WS, TODAY, t)[3] > 0)
check('model: Uptown over, main under, on any weekday', want_over == 1 and model_period('main', WS, TODAY, 25)[3] < 0, want_over)
check('summary: one over', full['summary'] == '1 of 2 locations is over its labor target this week.' and full['over'] == want_over, full['summary'])
up = R[13][1]
check('asked from Uptown: same numbers, Uptown is current', up['current'] == 'uptown' and [l['current'] for l in up['locations']] == [True, False]
      and [l['week'] for l in up['locations']] == [l['week'] for l in full['locations']], up['current'])
check('model: Uptown under 60 too', model_period('uptown', WS, TODAY, 60)[3] < 0)
after = R[15][1]
check('Uptown target 60: main first, every location at or under', [l['slug'] for l in after['locations']] == ['main', 'uptown'] and after['summary'] == 'Every location is at or under its labor target this week.'
      and after['over'] == 0, (after['summary'], [l['slug'] for l in after['locations']]))
done()
