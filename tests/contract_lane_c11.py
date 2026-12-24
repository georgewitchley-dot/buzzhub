"""Lane C round 11: waste by person and by shift (GET /waste/people?days=7|30|90): cost, entries, share, top reasons,
items and shifts (weekday + daypart), waste per hour worked against the team, and the "check in" mark (at least twice
the team's rate per hour worked and at least 3 entries)."""
import re, datetime
from zoneinfo import ZoneInfo
from contractlib import *
from tablekit import *

JN, JG, SN, SG, MN, MG = '/tmp/jc11_n', '/tmp/jc11_g', '/tmp/jc11_sn', '/tmp/jc11_sg', '/tmp/jc11_mn', '/tmp/jc11_mg'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Ann Sample', 'role': 'staff', 'pin': '5795'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'staff', 'pin': '5796'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Lee Sample', 'role': 'staff', 'pin': '5798'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Sam Sample', 'role': 'manager', 'pin': '5797'}, jar=jar)
login(N, '5795', SN); login(G, '5795', SG); login(N, '5797', MN); login(G, '5797', MG)
LABS = [(N, JN, SN, MN, 'node'), (G, JG, SG, MG, 'go')]

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)
IDS = ('id', 'userId')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    return v
def S(r): return (r[0], strip(r[1]))
def dd(a, b, path=''):
    if isinstance(a, dict) and isinstance(b, dict):
        return [x for k in sorted(set(a) | set(b)) for x in dd(a.get(k), b.get(k), f'{path}.{k}')]
    if isinstance(a, (list, tuple)) and isinstance(b, (list, tuple)):
        return ([f'{path}: {len(a)} vs {len(b)} items'] if len(a) != len(b) else []) + [x for i, (u, v) in enumerate(zip(a, b)) for x in dd(u, v, f'{path}[{i}]')]
    return [] if a == b else [f'{path}: node {a!r} vs go {b!r}']
def same(name, a, b): check(name, a == b, dd(a, b)[:6])

UTC = datetime.timezone.utc
TZ = 'America/New_York'
# Every row sits at an exact local wall time worked out once here, so both servers get the same strings and the
# weekday and daypart of each row do not depend on when the suite runs.
T = datetime.datetime.now(ZoneInfo(TZ)).strftime('%Y-%m-%d')
def add_days(d, n): return (datetime.date.fromisoformat(d) + datetime.timedelta(days=n)).isoformat()
def at(days_back, hm):
    t = datetime.datetime.fromisoformat(f'{add_days(T, -days_back)}T{hm}:00').replace(tzinfo=ZoneInfo(TZ))
    return t.astimezone(UTC).strftime('%Y-%m-%d %H:%M:%S')
WD = lambda days_back: datetime.date.fromisoformat(add_days(T, -days_back)).strftime('%A')
# Ann's four dinners tie on cost and count, so her top shift is the one earliest in the week (Sunday first)
ANN_TOP = WD(min([1, 2, 3, 4], key=lambda k: (datetime.date.fromisoformat(add_days(T, -k)).weekday() + 1) % 7))

res = {}
for base, jar, sj, mj, lab in LABS:
    r = res[lab] = []
    G_ = lambda path='', j=jar: S(call(base, 'GET', '/api/staff/waste/people' + path, jar=j))
    ann, pat, lee, sam = (q(lab, f"SELECT id FROM users WHERE name = '{n}'") for n in ('Ann Sample', 'Pat Example', 'Lee Sample', 'Sam Sample'))
    # 0-5: nothing logged; any days value other than 7, 30 or 90 means 30; staff cannot see it, managers can
    r.append(G_()); r.append(G_('?days=7')); r.append(G_('?days=45')); r.append(G_('?days=abc'))
    r.append(call(base, 'GET', '/api/staff/waste/people', jar=sj)[0]); r.append(call(base, 'GET', '/api/staff/waste/people?days=90', jar=mj)[0])
    rows = [
        # Ann: four Salmon (expired) at dinner in the last week ($120), one Fries (dropped) at lunch 20 days back
        (ann, 'Salmon', 'expired', 3000, at(1, '19:00')), (ann, 'Salmon', 'expired', 3000, at(2, '19:30')), (ann, 'Salmon', 'dropped', 3000, at(3, '20:15')),
        (ann, 'Salmon', 'expired', 3000, at(4, '17:00')), (ann, 'Fries', 'dropped', 400, at(20, '12:00')),
        # Pat: two small drops at lunch
        (pat, 'Fries', 'dropped', 500, at(2, '12:30')), (pat, 'Bread', 'other', 500, at(5, '11:00')),
        # Lee: three small items at breakfast, one late at night 60 days back
        (lee, 'Eggs', 'expired', 300, at(1, '07:00')), (lee, 'Eggs', 'over-prepped', 300, at(2, '08:00')), (lee, 'Milk', 'expired', 300, at(3, '10:59')),
        (lee, 'Milk', 'other', 1250, at(60, '23:10')),
        # Sam: three entries but no clock-in hours: no per-hour figure, never marked
        (sam, 'Lobster', 'returned', 5000, at(1, '18:00')), (sam, 'Lobster', 'overcooked', 5000, at(2, '18:00')), (sam, 'Steak', 'overcooked', 2000, at(3, '15:00')),
        # no name on it, and one too old for 90 days
        (None, 'Lemons', 'expired', 700, at(2, '16:59')), (ann, 'Salmon', 'expired', 9999, at(100, '19:00')),
    ]
    own(lab, 'INSERT INTO waste_log (user_id, name, qty, unit, reason, cost_cents, at) VALUES ' + ', '.join(f"({'NULL' if u is None else u}, '{n}', 1, NULL, '{rs}', {c}, '{a}')" for u, n, rs, c, a in rows))
    # hours: Ann 10 h, Pat 40 h (one open shift does not count), Lee 30 h with a 30-minute break, Sam none
    sh = [(ann, at(3, '09:00'), at(3, '19:00'), 0), (pat, at(4, '08:00'), at(4, '18:00'), 0), (pat, at(3, '08:00'), at(3, '18:00'), 0), (pat, at(2, '08:00'), at(2, '18:00'), 0),
          (pat, at(1, '08:00'), at(1, '18:00'), 0), (lee, at(4, '06:00'), at(4, '16:30'), 30), (lee, at(2, '06:00'), at(2, '16:00'), 0), (lee, at(1, '06:00'), at(1, '16:00'), 0),
          (ann, at(20, '09:00'), at(20, '19:00'), 0)]
    own(lab, 'INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) VALUES ' + ', '.join(f"({u}, '{a}', '{b}', {k})" for u, a, b, k in sh))
    own(lab, f"INSERT INTO shifts (user_id, clock_in, break_minutes) VALUES ({pat}, '{at(0, '00:30')}', 0)")
    # 6-8: 7, 30 and 90 days
    r.append(G_('?days=7')); r.append(G_('?days=30')); r.append(G_('?days=90'))
    # 9: the same waste in another time zone: dayparts and weekdays follow the business clock
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'Asia/Kolkata'}, jar=jar)
    r.append(G_('?days=30', mj))
    call(base, 'PUT', '/api/staff/settings', {'timezone': TZ}, jar=jar)
    # 10: a deleted person's waste still counts under their name ("Unknown" when the user row is gone)
    own(lab, f'DELETE FROM users WHERE id = {lee}')
    r.append(G_('?days=7'))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    same(f'waste people step {i}: same answer', a, b)
check('waste people: same number of steps', len(res['node']) == len(res['go']))
n = res['node']
check('waste people: empty to start', n[0][0] == 200 and n[0][1]['people'] == [] and n[0][1]['days'] == 30 and n[1][1]['days'] == 7 and n[2][1]['days'] == 30 and n[3][1]['days'] == 30, n[0:4])
check('waste people: managers only', n[4] == 403 and n[5] == 200, (n[4], n[5]))
d7 = n[6][1]; by = {p['name']: p for p in d7['people']}
check('waste people: 7 days holds four people, most first', [p['name'] for p in d7['people']] == ['Ann Sample', 'Sam Sample', 'Pat Example', 'Lee Sample'], [p['name'] for p in d7['people']])
check('waste people: team totals', d7['team']['totalCents'] == 26600 and d7['team']['count'] == 13 and d7['team']['peopleCents'] == 25900 and d7['unassigned'] == {'cents': 700, 'count': 1}
      and d7['team']['hours'] == 80 and d7['team']['centsPerHour'] == 324, (d7['team'], d7['unassigned']))
a = by['Ann Sample']
check('waste people: Ann totals and share', a['totalCents'] == 12000 and a['count'] == 4 and a['sharePct'] == 45.1 and a['hours'] == 10 and a['centsPerHour'] == 1200, a)
check('waste people: Ann top reason, item and shift', a['topReasons'][0] == {'reason': 'expired', 'cents': 9000, 'count': 3} and a['topItems'][0] == {'name': 'Salmon', 'cents': 12000, 'count': 4, 'reason': 'expired'}
      and all(s['daypart'] == 'dinner' for s in a['shifts']) and a['shifts'][0]['weekday'] == ANN_TOP, a)
check('waste people: Ann is marked, with a kind word', a['flag'] is True and a['flagText'].startswith("Worth a friendly check-in: $12.00 per hour worked is at least twice the team's") and 'training' in a['flagText'], a['flagText'])
check('waste people: the sentence', a['text'] == f"Ann Sample logged $120 of waste in the last 7 days (4 entries, 45.1% of all waste), mostly Salmon (expired). Most of it was logged on {ANN_TOP} dinner shifts. That is $12.00 for every hour worked (10 hours).", a['text'])
s = by['Sam Sample']
check('waste people: no hours, no per-hour figure and no mark', s['hours'] is None and s['centsPerHour'] is None and s['flag'] is False and 'no per-hour figure' in s['text'], s)
l = by['Lee Sample']
check('waste people: breaks come off the hours; breakfast up to 10:59', l['hours'] == 30 and l['flag'] is False and all(x['daypart'] == 'breakfast' for x in l['shifts']), l)
check('waste people: under 3 entries is never marked', by['Pat Example']['count'] == 2 and by['Pat Example']['flag'] is False and d7['team']['flagged'] == 1, by['Pat Example'])
d30 = {p['name']: p for p in n[7][1]['people']}
check('waste people: 30 days adds the older lunch and the older shift', d30['Ann Sample']['totalCents'] == 12400 and d30['Ann Sample']['hours'] == 20 and d30['Ann Sample']['shifts'][-1]['daypart'] in ('dinner', 'lunch'), d30['Ann Sample'])
d90 = {p['name']: p for p in n[8][1]['people']}
check('waste people: 90 days adds the late one but not the 100-day one', d90['Lee Sample']['totalCents'] == 2150 and d90['Lee Sample']['shifts'][0]['daypart'] == 'late' and d90['Ann Sample']['totalCents'] == 12400, (d90['Lee Sample'], d90['Ann Sample']['totalCents']))
check('waste people: another time zone moves the dayparts', [x['daypart'] for x in {p['name']: p for p in n[9][1]['people']}['Ann Sample']['shifts']] != [x['daypart'] for x in d30['Ann Sample']['shifts']], n[9][1]['people'][0]['shifts'])
check('waste people: a deleted person shows as Unknown', any(p['name'] == 'Unknown' and p['totalCents'] == 900 for p in n[10][1]['people']), [p['name'] for p in n[10][1]['people']])
check('waste people: the page explains the measure and that logging is good', 'per hour worked' in d7['measure'] and 'good habit' in d7['note'])
done()
