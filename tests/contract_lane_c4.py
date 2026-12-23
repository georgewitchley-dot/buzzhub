"""Lane C round 4, Node vs Go:
1. schedcheck.js vs schedcheck.go: GET /schedule-check, the schedule for a week against the usual sales for each
   weekday and hour (last 8 weeks): people scheduled, sales per person, "Too few people" and "More people than sales".
2. binder.js vs binder.go: the allergens on the menu in the inspector binder (staff copy and the inspector's link),
   and summary.allergensNoInfo."""
import re, datetime, zoneinfo
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jlc4_n', '/tmp/jlc4_g'
login(N, '8642', JN); login(G, '8642', JG)
STAFF = [('Ann Sample', 'staff', '5961'), ('Pat Example', 'staff', '5962'), ('Lee Example', 'staff', '5963'), ('Kim Example', 'manager', '5964'), ('Sam Example', 'staff', '5965')]
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in STAFF:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)

TZ = zoneinfo.ZoneInfo('America/New_York')
def own(lab, sql):
    if lab == 'node': return sqlite(sql)
    return pg(sql)
def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def add_days(d, n):
    return (datetime.date.fromisoformat(d) + datetime.timedelta(days=n)).isoformat()
def utc(day, hh, mm=10):
    t = datetime.datetime.fromisoformat(f'{day}T{hh:02d}:{mm:02d}:00').replace(tzinfo=TZ).astimezone(datetime.timezone.utc)
    return t.strftime('%Y-%m-%d %H:%M:%S')
def wd(d):  # 0 = Sunday
    return (datetime.date.fromisoformat(d).weekday() + 1) % 7

DROP = {'updatedAt'}
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in DROP}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    return v

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    J = {}
    for name, role, pin in STAFF:
        J[name.split()[0]] = f'/tmp/jlc4_{lab}_{pin}'; login(base, pin, J[name.split()[0]])
    uid = {n.split()[0]: q(lab, f"SELECT id FROM users WHERE name = '{n}'") for n, _, _ in STAFF}
    C('PUT', '/settings', {'payroll_week_start': 1})

    # ================= 1. check the schedule =================
    own(lab, "DELETE FROM schedule")
    st, e = C('GET', '/schedule-check')
    r.append([st, e['shifts'], e['typicalCents'], e['few'], e['many'], e['weeks'], len(e['days']), [d['hours'] for d in e['days']]])   # nothing yet
    ws, this, frm, to = e['weekStart'], e['thisWeek'], e['from'], e['to']
    r.append([ws == add_days(this, 7), wd(ws) == 1, frm == add_days(to, -55)])
    # 8 weeks of sales: every day 3 checks at noon ($120), $10 at 3 PM, Fridays $200 at 6 PM, Sundays $50 at 9 AM; a void one
    rows = []; oid = 960000
    d = frm
    while d <= to:
        for hh, cents in [(12, 4000), (12, 4000), (12, 4000), (15, 1000)] + ([(18, 20000)] if wd(d) == 5 else []) + ([(9, 5000)] if wd(d) == 0 else []):
            oid += 1; rows.append(f"({oid}, {oid}, 'paid', {cents}, {cents}, 1, '{utc(d, hh)}', '{utc(d, hh)}')")
        d = add_days(d, 1)
    oid += 1; rows.append(f"({oid}, {oid}, 'void', 90000, 90000, 1, '{utc(to, 12)}', '{utc(to, 12)}')")
    own(lab, "INSERT INTO orders (id, number, status, subtotal_cents, total_cents, created_by, created_at, paid_at) VALUES " + ', '.join(rows))
    # next week: Ann and Pat 11-14 every day, Lee 14:30-16:00, Monday three more at 15-16, Friday nobody in the evening
    for i in range(7):
        day = add_days(ws, i)
        r.append(C('POST', '/schedule', {'userId': uid['Ann'], 'date': day, 'start': '11:00', 'end': '14:00'})[0])
        r.append(C('POST', '/schedule', {'userId': uid['Pat'], 'date': day, 'start': '11:00', 'end': '14:00'})[0])
        r.append(C('POST', '/schedule', {'userId': uid['Lee'], 'date': day, 'start': '14:30', 'end': '16:00'})[0])
    for who in ('Kim', 'Sam', 'Ann'):
        r.append(C('POST', '/schedule', {'userId': uid[who], 'date': ws, 'start': '15:00', 'end': '16:00'})[0])
    r.append(C('POST', '/schedule', {'userId': uid['Sam'], 'date': add_days(ws, 2), 'start': '12:00', 'end': '12:15'})[0])   # 15 minutes: not counted
    own(lab, f"INSERT INTO schedule (user_id, start_local, end_local) VALUES ({uid['Sam']}, '{add_days(ws, 5)} 22:00', '{add_days(ws, 6)} 01:30')")  # past midnight
    own(lab, f"INSERT INTO schedule (user_id, start_local, end_local) VALUES ({uid['Kim']}, '{add_days(ws, -1)} 23:00', '{ws} 02:00')")            # the night before
    own(lab, f"INSERT INTO schedule (user_id, start_local, end_local) VALUES ({uid['Kim']}, '{add_days(ws, 3)} 9:00', '{add_days(ws, 3)} 10:00')")  # bad stamp: skipped
    st, e = C('GET', '/schedule-check')
    r.append([st, e])
    for qs in (f'?weekStart={add_days(ws, 3)}', f'?weekStart={this}', '?weekStart=abc', '?weekStart=2026-02-30', f'?weekStart={add_days(ws, 7)}'):
        st, x = C('GET', '/schedule-check' + qs)
        r.append([st, x['weekStart'], x['shifts'], x['few'], x['many'], x['typicalCents']])
    r.append(C('GET', '/schedule-check', j=J['Ann'])[0])
    r.append(C('GET', '/schedule-check', j=J['Kim'])[0])
    # a Sunday week start
    C('PUT', '/settings', {'payroll_week_start': 0})
    st, x = C('GET', f'/schedule-check?weekStart={ws}')
    r.append([st, x['weekStart'], wd(x['weekStart']), x['shifts'], x['few'], x['many'], x['typicalCents'], [(dd['name'], len(dd['flags'])) for dd in x['days']]])
    C('PUT', '/settings', {'payroll_week_start': 1})

    # ================= 2. allergens in the inspector binder =================
    own(lab, "UPDATE menu_items SET active = 0")
    b = C('GET', '/inspector-binder?days=7')[1]
    r.append(strip({'summary': b['summary'], 'allergens': b['allergens']}))   # no dishes
    made = {}
    for name, cat, price in [('Ann Sample Burger', 'Mains', 1200), ('Garden Salad', 'Starters', 800), ('Fries', 'Sides', 400), ('Shrimp Bowl', 'Mains', 1500), ('Lemon Water', 'Drinks', 200)]:
        st, m = C('POST', '/menu', {'name': name, 'category': cat, 'price_cents': price})
        made[name] = m.get('id') if isinstance(m, dict) else None
        r.append(st)
    mid = lambda n: q(lab, f"SELECT id FROM menu_items WHERE name = '{n}' AND active = 1")
    r.append(C('PUT', f"/menu/{mid('Ann Sample Burger')}/details", {'allergens': ['wheat', 'milk', 'sesame'], 'diet': []}))
    r.append(C('PUT', f"/menu/{mid('Garden Salad')}/details", {'allergens': [], 'diet': ['vegan']}))
    r.append(C('PUT', f"/menu/{mid('Shrimp Bowl')}/details", {'allergens': ['shellfish', 'soy'], 'diet': []}))
    own(lab, f"UPDATE menu_items SET allergens = '[\"celery\", \"milk\", 5]' WHERE id = {mid('Lemon Water')}")   # an older odd value
    for days in (7, 30):
        b = C('GET', f'/inspector-binder?days={days}')[1]
        r.append(strip({'summary': b['summary'], 'allergens': b['allergens']}))
        r.append(b['allergens']['updatedAt'] is not None)
    r.append(C('GET', '/inspector-binder?days=7', j=J['Ann'])[0])
    st, link = C('POST', '/inspector-binder/links', {'days': 30, 'validDays': 1})
    st, pb = call(base, 'GET', f"/api/public/binder/{link['token']}")
    r.append((st, strip({'summary': pb['summary'], 'allergens': pb['allergens']})))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))

R = res['node']
check('nothing scheduled yet: no flags', R[0][0] == 200 and R[0][1] == 0 and R[0][3] == 0 and R[0][4] == 0 and R[0][6] == 7, R[0])
check('defaults to next week, Monday start, 8 weeks of sales', R[1] == [True, True, True], R[1])
k = 2 + 21 + 3 + 1
full = R[k][1]
check('every shift added', all(x == 200 for x in R[2:k]), R[2:k])
days = full['days']
mon, wed, fri, sat, sun = days[0], days[2], days[4], days[5], days[6]
cell = lambda d, h: next((c for c in d['hours'] if c['h'] == h), None)
check('shifts this week: 21 + 3 + 1 + the past-midnight one', full['shifts'] == 26, full['shifts'])
check('noon: 2 people, usual $120', cell(wed, 12)['people'] == 2 and cell(wed, 12)['cents'] == 12000 and cell(wed, 12)['perPerson'] == 6000, cell(wed, 12))
check('a 15-minute shift does not count', cell(wed, 12)['people'] == 2, wed)
check('14:30 to 16:00 counts in 2 PM (30 minutes) and 3 PM; 11 to 14 stops before 2 PM', cell(wed, 14)['people'] == 1 and cell(wed, 13)['people'] == 2 and cell(wed, 15)['people'] == 1, (cell(wed, 14), cell(wed, 15)))
check('Monday 3 PM: 4 people for $10 is more people than sales', cell(mon, 15)['people'] == 4 and cell(mon, 15)['flag'] == 'many', cell(mon, 15))
check('the night before counts on Monday 0-1 AM', cell(mon, 0) and cell(mon, 0)['people'] == 1 and cell(mon, 1)['people'] == 1 and cell(mon, 2) is None, mon['hours'][:3])
check('Friday 6 PM: $200 with nobody is too few people', cell(fri, 18)['people'] == 0 and cell(fri, 18)['flag'] == 'few' and cell(fri, 18)['perPerson'] is None, cell(fri, 18))
check('past midnight runs into Sunday', cell(sat, 23)['people'] == 1 and cell(sun, 0)['people'] == 1 and cell(sun, 1)['people'] == 1, sun['hours'][:3])
check('flags grouped by day with labels', [f['label'] for f in fri['flags'] if f['h'] == 18] == ['Too few people'] and [f['label'] for f in mon['flags'] if f['h'] == 15] == ['More people than sales'], (fri['flags'], mon['flags']))
check('flag counts', full['few'] == sum(1 for d in days for f in d['flags'] if f['flag'] == 'few') and full['many'] == sum(1 for d in days for f in d['flags'] if f['flag'] == 'many'), full)
check('typical sales per person', isinstance(full['typicalCents'], int) and full['typicalCents'] > 0 and full['busiestCents'] == 20000, full)
check('people per day', mon['people'] == 5 and wed['people'] == 4, (mon['people'], wed['people']))
o = R[k + 1:k + 6]
check('mid-week date goes to its Monday', o[0][1] == full['weekStart'], o[0])
check('this week: only the Sunday night shift', o[1][2] == 1, o[1])
check('bad dates mean next week', o[2][1] == full['weekStart'] and o[3][1] == full['weekStart'], o[2:4])
check('staff cannot check, a manager can', R[k + 6] == 403 and R[k + 7] == 200, R[k + 6:k + 8])
check('a Sunday week start', R[k + 8][2] == 0, R[k + 8])
a0 = R[k + 9]
check('no dishes: empty chart', a0['allergens']['dishes'] == [] and a0['allergens']['used'] == [] and a0['summary']['allergensNoInfo'] == 0, a0)
b7 = R[k + 9 + 9]
al = b7['allergens']
check('only allergens used, in the usual order, odd ones last', al['used'] == ['milk', 'shellfish', 'wheat', 'soy', 'sesame', 'celery'], al['used'])
check('dishes by category then name, no ids or prices', [m['name'] for m in al['dishes']] == ['Lemon Water', 'Ann Sample Burger', 'Shrimp Bowl', 'Fries', 'Garden Salad']
      and all(set(m) == {'name', 'category', 'allergens', 'noInfo'} for m in al['dishes']), al['dishes'])
check('Fries has no allergen info; the vegan salad does', al['noInfo'] == 1 and b7['summary']['allergensNoInfo'] == 1 and [m['name'] for m in al['dishes'] if m['noInfo']] == ['Fries'], al)
check('allergen info change time recorded', R[k + 9 + 10] is True, R[k + 9 + 10])
check('staff cannot open the binder', R[k + 9 + 13] == 403, R[k + 9 + 13])
pub = R[k + 9 + 14]
check('inspector copy has the allergens too', pub[0] == 200 and pub[1]['allergens'] == strip(al) and pub[1]['summary']['allergensNoInfo'] == 1, pub)
done()
