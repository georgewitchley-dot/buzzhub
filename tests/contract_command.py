"""command.js vs command.go: Command Center sign-in with email and password (/command), set up from Security."""
import re, uuid
from contractlib import *
from tablekit import *

JN, JG = '/tmp/j41c_n', '/tmp/j41c_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Mia Command', 'manager', '5891'), ('Ned Command', 'staff', '5892')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
tag = uuid.uuid4().hex[:6]
TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in ('id', 'userId')}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v

# Round 43: a check paid a minute ago and Mia on the clock for the last two hours, the same on both databases.
import datetime as _dt
_now = _dt.datetime.now(_dt.timezone.utc).replace(microsecond=0)
_ts = lambda m: (_now - _dt.timedelta(minutes=m)).strftime('%Y-%m-%d %H:%M:%S')
both(f"INSERT INTO orders (number, status, total_cents, tip_cents, source, customer_name, created_by, created_at, paid_at) VALUES (9901, 'paid', 2450, 300, 'online', 'Ann Sample', (SELECT id FROM users WHERE name = 'Mia Command'), '{_ts(20)}', '{_ts(1)}')")
both(f"INSERT INTO order_items (order_id, name, qty, price_cents) VALUES ((SELECT id FROM orders WHERE number = 9901), 'Soup', 2, 900)")
both(f"INSERT INTO shifts (user_id, clock_in) VALUES ((SELECT id FROM users WHERE name = 'Mia Command'), '{_ts(120)}')")
# Round 44: the same hour a week ago: a check, and Mia on a closed shift around it.
both(f"INSERT INTO orders (number, status, total_cents, tip_cents, source, created_by, created_at, paid_at) VALUES (9902, 'paid', 1800, 0, 'staff', (SELECT id FROM users WHERE name = 'Mia Command'), '{_ts(7*1440+10)}', '{_ts(7*1440+1)}')")
both(f"INSERT INTO shifts (user_id, clock_in, clock_out) VALUES ((SELECT id FROM users WHERE name = 'Mia Command'), '{_ts(7*1440+90)}', '{_ts(7*1440-60)}')")

# Round 49: yesterday's weekday a year ago (365 days back), for the morning push's "Last year" line.
both(f"INSERT INTO orders (number, status, total_cents, tip_cents, source, created_by, created_at, paid_at) VALUES (9904, 'paid', 4100, 0, 'staff', (SELECT id FROM users WHERE name = 'Mia Command'), '{_ts(365*1440+10)}', '{_ts(365*1440+1)}')")
# Round 47: the same weekday a year ago (52 weeks back), a check a minute after this time of day.
both(f"INSERT INTO orders (number, status, total_cents, tip_cents, source, created_by, created_at, paid_at) VALUES (9903, 'paid', 5200, 0, 'staff', (SELECT id FROM users WHERE name = 'Mia Command'), '{_ts(364*1440+10)}', '{_ts(364*1440+1)}')")

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    mj, sj, pj = f'/tmp/j41c_{lab}_m', f'/tmp/j41c_{lab}_s', f'/tmp/j41c_{lab}_p'
    login(base, '5891', mj); login(base, '5892', sj)
    C = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j))
    P = lambda b, j=pj: (lambda x: (x[0], strip(x[1])))(call(base, 'POST', '/api/auth/password', b, jar=j))
    oe, me = f'owner-{tag}@example.com', f'mia-{tag}@example.com'
    r.append(C('GET', '/me/login'))
    r.append(C('GET', '/me/login', j=sj)[0])
    r.append(C('PUT', '/me/login', {'email': 'nope', 'password': 'long-enough-pass', 'pin': '8642'}))
    r.append(C('PUT', '/me/login', {'email': oe, 'password': '', 'pin': '8642'}))
    r.append(C('PUT', '/me/login', {'email': oe, 'password': 'short', 'pin': '8642'}))
    r.append(C('PUT', '/me/login', {'email': oe, 'password': oe, 'pin': '8642'}))
    r.append(C('PUT', '/me/login', {'email': oe.upper(), 'password': 'Owner-pass-2026', 'pin': '8642'}))
    r.append(C('GET', '/me/login'))
    r.append(C('PUT', '/me/login', {'email': oe, 'password': 'Mia-pass-2026x', 'pin': '5891'}, j=mj))
    r.append(C('PUT', '/me/login', {'email': me, 'password': 'Mia-pass-2026x', 'pin': '5891'}, j=mj))
    r.append(C('PUT', '/me/login', {'email': me, 'pin': '5891'}, j=mj))
    r.append(P({'email': oe, 'password': 'wrong-password'}))
    r.append(P({'email': 'nobody@example.com', 'password': 'Owner-pass-2026'}))
    r.append(P({'email': oe.upper(), 'password': 'Owner-pass-2026'}))
    r.append(call(base, 'GET', '/api/auth/me', jar=pj)[1].get('user', {}).get('name'))
    r.append(C('GET', '/command-logins'))
    r.append(C('GET', '/command-logins', j=mj)[0])
    r.append(C('POST', '/command-logins/enabled', {'on': False}, j=mj)[0])
    r.append(C('POST', '/command-logins/enabled', {'on': False}))
    r.append(P({'email': me, 'password': 'Mia-pass-2026x'}, f'/tmp/j41c_{lab}_q'))
    r.append(C('GET', '/me/login', j=mj)[1]['enabled'])
    r.append(C('POST', '/command-logins/enabled', {'on': True}))
    r.append(P({'email': me, 'password': 'Mia-pass-2026x'}, f'/tmp/j41c_{lab}_q'))
    mid = [p for p in call(base, 'GET', '/api/staff/command-logins', jar=jar)[1] if p['name'] == 'Mia Command'][0]['userId']
    r.append(C('DELETE', f'/users/{mid}/login'))
    r.append(C('GET', '/me/login', j=mj)[0])
    r.append(P({'email': me, 'password': 'Mia-pass-2026x'}, f'/tmp/j41c_{lab}_q'))
    r.append(C('DELETE', '/users/99999999/login')[0])
    r.append(C('DELETE', '/me/login'))
    r.append(C('GET', '/me/login'))
    r.append(P({'email': oe, 'password': 'Owner-pass-2026'}, f'/tmp/j41c_{lab}_q'))
    # The overview: sales, products on and off, online ordering, best sellers, customers
    r.append(C('GET', '/command/overview', j=sj)[0])
    call(base, 'POST', '/api/staff/menu', {'name': f'Cmd Pie {tag}', 'category': 'Cmd', 'price_cents': 650}, jar=jar)
    pie = [x for x in call(base, 'GET', '/api/staff/menu', jar=jar)[1] if x['name'] == f'Cmd Pie {tag}'][0]['id']
    call(base, 'PUT', f'/api/staff/menu/{pie}', {'active': False}, jar=jar)
    st, ov = call(base, 'GET', '/api/staff/command/overview', jar=jar)
    r.append(st)
    r.append(sorted(ov.keys()))
    r.append(sorted(ov['sales'].keys()))
    r.append([len(ov['days']), ov['days'][-1]['d'] == ov['today'], sorted(ov['days'][0].keys())])
    r.append(sorted(ov['products'].keys()))
    r.append([strip(x) for x in ov['products']['offItems'] if x['name'] == f'Cmd Pie {tag}'])
    r.append(ov['products']['active'] + ov['products']['off'] == ov['products']['total'])
    r.append(sorted(ov['online'].keys()))
    r.append(sorted(ov['customers'].keys()))
    r.append(ov['sales']['month']['cents'] >= ov['sales']['week']['cents'] >= ov['sales']['today']['cents'])
    call(base, 'POST', '/api/staff/rush/pause', {'minutes': 30}, jar=jar)
    o = call(base, 'GET', '/api/staff/command/overview', jar=jar)[1]['online']
    r.append([o['level'], o['manual'], o['until'] is not None])
    call(base, 'POST', '/api/staff/rush/pause', {'minutes': 0}, jar=jar)
    r.append(call(base, 'GET', '/api/staff/command/overview', jar=jar)[1]['online']['manual'])
    # Last close, price rules and the Watchkeel link
    r.append(strip(call(base, 'GET', '/api/staff/command/overview', jar=jar)[1]['close']))
    tid = call(base, 'POST', '/api/staff/checklist-templates', {'name': 'Cmd close', 'kind': 'close', 'items': [{'text': 'Lock up'}, {'text': 'Lights off'}]}, jar=jar)[1].get('id')
    call(base, 'POST', f'/api/staff/checklists/{tid}/check', {'index': 0, 'done': True}, jar=jar)
    c1 = call(base, 'GET', '/api/staff/command/overview', jar=jar)[1]['close']
    r.append([[x for x in c1['checklists'] if x['name'] == 'Cmd close'], c1['day'] is not None])
    call(base, 'POST', f'/api/staff/checklists/{tid}/check', {'index': 1, 'done': True}, jar=jar)
    call(base, 'POST', '/api/staff/cash/open', {'openingCents': 10000}, jar=jar)
    r.append(call(base, 'POST', '/api/staff/cash/close', {'countedCents': 9800}, jar=jar)[0])
    c2 = call(base, 'GET', '/api/staff/command/overview', jar=jar)[1]['close']
    r.append([[strip(x) for x in c2['checklists'] if x['name'] == 'Cmd close'], strip(c2['drawer'])])
    r.append(call(base, 'POST', '/api/staff/price-rules', {'name': f'Cmd HH {tag}', 'days': [0,1,2,3,4,5,6], 'start': '00:00', 'end': '23:59', 'kind': 'pct', 'value': 10, 'itemIds': [], 'categories': ['Cmd']}, jar=jar))
    rules = call(base, 'GET', '/api/staff/command/overview', jar=jar)[1]['priceRules']
    hh = [x for x in rules if x['name'] == f'Cmd HH {tag}']
    r.append(strip(hh))
    if hh:
        r.append(call(base, 'POST', f"/api/staff/command/price-rules/{hh[0]['id']}/active", {'on': False}, jar=jar)[0])
        r.append([strip(x) for x in call(base, 'GET', '/api/staff/command/overview', jar=jar)[1]['priceRules'] if x['name'] == f'Cmd HH {tag}'])
    r.append(call(base, 'POST', '/api/staff/command/price-rules/99999999/active', {'on': True}, jar=jar)[0])
    r.append(call(base, 'POST', '/api/staff/command/price-rules/1/active', {'on': True}, jar=sj)[0])
    # Round 45: daily sales goals and When you sell
    r.append(C('GET', '/command/goals', j=sj)[0])
    r.append(C('GET', '/command/goals'))
    r.append(C('PUT', '/command/goals', {'goals': [{'wd': 1, 'cents': 50000}]}, j=mj)[0])
    r.append(C('PUT', '/command/goals', {'goals': [{'wd': 1, 'cents': 1}, {'wd': 1, 'cents': 2}]}))
    r.append(C('PUT', '/command/goals', {'goals': [{'wd': 7, 'cents': 1}]})[0])
    r.append(C('PUT', '/command/goals', {'goals': [{'wd': 1, 'cents': -5}]})[0])
    r.append(C('PUT', '/command/goals', {'goals': []})[0])
    r.append(C('PUT', '/command/goals', {'goals': [{'wd': w, 'cents': 40000 + w * 1000} for w in range(7)]}))
    st, hg = call(base, 'GET', '/api/staff/command/hours', jar=jar)
    r.append([st, hg['goalDay'] >= 40000, sum(x['goal'] for x in hg['hours']) in (0, hg['goalDay'], hg['goalDay'] - 1, hg['goalDay'] + 1, hg['goalDay'] - 2, hg['goalDay'] + 2), hg['soFar']['goal'] == sum(x['goal'] for x in hg['hours'] if x['h'] <= hg['hourNow'])])
    r.append(C('PUT', '/command/goals', {'goals': [{'wd': 3, 'cents': 0}]}))
    # Round 46: the last days against their goals, and the morning push about yesterday
    r.append(C('GET', '/command/goals/results', j=sj)[0])
    st, g1 = C('GET', '/command/goals/results')
    r.append([st, len(g1['days']), [sorted(x.keys()) for x in g1['days']][:1], [(x['weekday'], x['goalCents'], x['salesCents'], x['checks'], x['today'], x['hit']) for x in g1['days']], g1['streak'], g1['hitDays'], g1['goalDays'], g1['lastPush']])
    st, c1 = C('POST', '/command/goals/results/check', {})
    r.append([st, c1['sent'], (c1['lastPush'] or {}).get('text'), (c1['lastPush'] or {}).get('day')])
    r.append(C('POST', '/command/goals/results/check', {})[1]['sent'])
    for q in ('?days=28', '?days=99', '?days=0', '?days=x'):
        st, gq = C('GET', f'/command/goals/results{q}')
        r.append([st, len(gq['days']), gq['days'][-1]['today'], gq['streak']])
    # Round 47: suggested goals and the same day last year
    r.append(C('GET', '/command/goals/suggest', j=sj)[0])
    for q in ('', '?weeks=4&pct=10', '?weeks=99&pct=99', '?weeks=0&pct=-99', '?weeks=x&pct=y', '?pct=-5'):
        r.append(C('GET', f'/command/goals/suggest{q}'))
    st, ly = C('GET', '/command/hours')
    r.append([st, ly['lastYear'], sum(x['lastYear'] for x in ly['hours'])])
    st, gl = C('GET', '/command/goals/results')
    r.append([st, [x['lastYearCents'] for x in gl['days']]])
    # Round 50: suggest goals from the same weeks last year
    for q in ('?from=lastyear&weeks=2&pct=0', '?from=lastyear&weeks=1&pct=10', '?from=other&weeks=2'):
        st, sl = C('GET', f'/command/goals/suggest{q}')
        r.append(['sug-ly', st, sl['from'], sl['firstDay'], sl['lastDay'], [(g['days'], g['avgCents'], g['cents']) for g in sl['goals']]])
    # Round 49: the morning push names the same weekday a year ago (a goal on every weekday so yesterday has one)
    C('PUT', '/command/goals', {'goals': [{'wd': w, 'cents': 40000 + w * 1000} for w in range(7)]})
    both("DELETE FROM command_goal_results")
    st, c2 = C('POST', '/command/goals/results/check', {})
    r.append(['lastyear-push', st, c2['sent'], (c2['lastPush'] or {}).get('text')])
    # Round 48: goals for one date, and a week against last year
    import datetime as _d2
    today = ly['today']; td = _d2.date.fromisoformat(today)
    later = (td + _d2.timedelta(days=3)).isoformat(); past = (td - _d2.timedelta(days=1)).isoformat(); far = (td + _d2.timedelta(days=400)).isoformat()
    r.append(C('PUT', '/command/goals/day', {'day': later, 'cents': 50000}, j=sj)[0])
    for b in ({'day': later, 'cents': 50000, 'note': '  Game day  '}, {'day': later, 'cents': 60000}, {'day': today, 'cents': 123400, 'note': 'Holiday'},
              {'day': past, 'cents': 100}, {'day': far, 'cents': 100}, {'day': '2026-02-30', 'cents': 100}, {'day': 'soon', 'cents': 100},
              {'day': later, 'cents': -1}, {'day': later}, {'day': later, 'cents': 100, 'note': 'x' * 81}):
        st, gd = C('PUT', '/command/goals/day', b)
        r.append([st, gd.get('days') if st == 200 else gd])
    st, hd = C('GET', '/command/hours')
    r.append([st, hd['goalDay'], sum(x['goal'] for x in hd['hours']) > 0])
    st, gl = C('GET', '/command/goals/results')
    r.append([st, [(x['note'], x['goalCents']) for x in gl['days']]])
    r.append(C('GET', '/command/goals'))
    for d in (later, later, 'soon', today):
        r.append(C('DELETE', f'/command/goals/day/{d}'))
    r.append(C('DELETE', f'/command/goals/day/{later}', j=sj)[0])
    r.append(C('GET', '/command/week-vs-last-year', j=sj)[0])
    for q in ('', '?ago=1', '?ago=99', '?ago=x', '?ago=52'):
        r.append(C('GET', f'/command/week-vs-last-year{q}'))
    r.append(C('GET', '/command/heatmap', j=sj)[0])
    for q in ('', '?weeks=4', '?weeks=99', '?weeks=0', '?weeks=x'):
        st, hm = call(base, 'GET', f'/api/staff/command/heatmap{q}', jar=jar)
        r.append([st, hm['weeks'], hm['from'], hm['to'], [d['count'] for d in hm['days']], sorted(hm['cells'], key=lambda c: (c['wd'], c['h'])), hm['max']])
    # sales by the hour
    st, hc = call(base, 'GET', '/api/staff/command/hours', jar=jar)
    r.append([st, sorted(hc.keys()), len(hc['hours']), sorted(hc['hours'][0].keys()), hc['weekday'], hc['weeks'], hc['soFar']['cents'] == sum(x['cents'] for x in hc['hours'] if x['h'] <= hc['hourNow']), sum(x['cents'] for x in hc['hours'])])
    r.append(call(base, 'GET', '/api/staff/command/hours', jar=sj)[0])
    # each person's Today widgets
    r.append(call(base, 'DELETE', '/api/staff/command/layout', jar=jar)[1])
    r.append(call(base, 'PUT', '/api/staff/command/layout', {'sections': [{'id': 'hours'}, {'id': 'needs', 'hidden': True}, {'id': 'close'}]}, jar=jar))
    r.append(call(base, 'GET', '/api/staff/command/layout', jar=jar))
    r.append(call(base, 'PUT', '/api/staff/command/layout', {'sections': [{'id': 'hours'}, {'id': 'hours'}]}, jar=jar))
    r.append(call(base, 'PUT', '/api/staff/command/layout', {'sections': [{'id': 'hours', 'hidden': True}]}, jar=jar))
    r.append(call(base, 'PUT', '/api/staff/command/layout', {'sections': [{'id': 'nope'}]}, jar=jar)[0])
    r.append(call(base, 'PUT', '/api/staff/command/layout', {'sections': []}, jar=jar)[0])
    r.append(call(base, 'GET', '/api/staff/command/layout', jar=sj)[0])
    r.append(call(base, 'DELETE', '/api/staff/command/layout', jar=jar))
    # Round 43: people on the clock each hour, one hour's checks, the owner's standard layout for the team.
    st, hc = call(base, 'GET', '/api/staff/command/hours', jar=jar)
    r.append([st, [x['staff'] for x in hc['hours'] if x['h'] <= hc['hourNow']][-3:]])
    st, one = call(base, 'GET', f"/api/staff/command/hours/{hc['hourNow']}", jar=jar)
    r.append([st, strip({k: v for k, v in one.items() if k not in ('h', 'today')})])
    r.append(call(base, 'GET', '/api/staff/command/hours/24', jar=jar))
    r.append(call(base, 'GET', '/api/staff/command/hours/abc', jar=jar))
    r.append(call(base, 'GET', '/api/staff/command/hours/3', jar=sj)[0])
    r.append(call(base, 'PUT', '/api/staff/command/layout/standard', {'sections': [{'id': 'kpi'}, {'id': 'needs'}, {'id': 'hours', 'hidden': True}]}, jar=mj)[0])
    r.append(call(base, 'PUT', '/api/staff/command/layout/standard', {'sections': [{'id': 'kpi'}, {'id': 'kpi'}]}, jar=jar))
    r.append(call(base, 'PUT', '/api/staff/command/layout/standard', {'sections': [{'id': 'kpi'}, {'id': 'needs'}, {'id': 'hours', 'hidden': True}]}, jar=jar))
    r.append(call(base, 'GET', '/api/staff/command/layout', jar=mj))
    r.append(call(base, 'PUT', '/api/staff/command/layout', {'sections': [{'id': 'close'}]}, jar=mj))
    r.append(call(base, 'DELETE', '/api/staff/command/layout', jar=mj))
    r.append(call(base, 'DELETE', '/api/staff/command/layout/standard', jar=mj)[0])
    r.append(call(base, 'DELETE', '/api/staff/command/layout/standard', jar=jar))
    r.append(call(base, 'GET', '/api/staff/command/layout', jar=mj))

hrs, one = res['node'][-14], res['node'][-13]
check('someone counted on the clock this hour', hrs[0] == 200 and hrs[1][-1] >= 1, hrs)
check('the same hour last week', one[1]['lastWeek']['checks'] >= 1 and 'Mia Command' in one[1]['lastWeek']['staff'], one)
check("this hour's check and Mia listed", one[0] == 200 and one[1]['checks'] >= 1 and 'Mia Command' in one[1]['staff'], one)
for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
gl = [x for x in res['node'] if isinstance(x, list) and len(x) == 4 and x[1] is True and x[0] == 200]
check('goal spread over the hours', any(x[3] for x in gl), gl)
hmx = [x for x in res['node'] if isinstance(x, list) and len(x) == 7 and x[0] == 200]
check('heatmap has sales and weeks', len(hmx) == 5 and hmx[0][1] == 8 and hmx[1][1] == 4 and hmx[2][1] == 26 and hmx[3][1] == 8 and hmx[0][6] > 0, hmx[:2])
gres = [x for x in res['node'] if isinstance(x, list) and len(x) == 8 and x[0] == 200 and isinstance(x[1], int) and x[1] == 7]
check('goal results show 7 days ending today', len(gres) >= 1 and gres[0][3][-1][4] is True, gres[:1])
check('day counts for ?days', [x[1] for x in res['node'] if isinstance(x, list) and len(x) == 4 and x[0] == 200 and isinstance(x[2], bool)][-4:] == [28, 28, 7, 7], None)
lyv = [x for x in res['node'] if isinstance(x, list) and len(x) == 3 and isinstance(x[1], dict) and 'soFar' in x[1]]
check('last year found', len(lyv) == 1 and lyv[0][1]['cents'] >= 5200 and lyv[0][1]['checks'] >= 1 and lyv[0][2] == lyv[0][1]['cents'], lyv)
sug = [x[1] for x in res['node'] if isinstance(x, tuple) and isinstance(x[1], dict) and 'avgCents' in str(x[1])]
check('suggest weeks and pct clamp', [(g['weeks'], g['pct']) for g in sug] == [(8, 5), (4, 10), (26, 50), (8, -50), (8, 5), (8, -5)] and all(g['cents'] % 100 == 0 for x in sug for g in x['goals']), [(g['weeks'], g['pct']) for g in sug])
gdn = [x for x in res['node'] if isinstance(x, list) and len(x) == 3 and x[0] == 200 and x[1] == 123400]
check('special day goal used today', len(gdn) == 1 and gdn[0][2] is True, gdn)
wk = [x[1] for x in res['node'] if isinstance(x, tuple) and isinstance(x[1], dict) and 'weekStart' in x[1]]
check('week vs last year', len(wk) == 5 and [w['ago'] for w in wk] == [0, 1, 52, 0, 52] and wk[0]['totals']['lastYearCents'] >= 5200 and len(wk[0]['days']) == 7, [w.get('ago') for w in wk])
lyp = [x for x in res['node'] if isinstance(x, list) and x and x[0] == 'lastyear-push']
check('morning push says last year', len(lyp) == 1 and lyp[0][2] == 1 and 'Last year: $41.00' in (lyp[0][3] or ''), lyp)
sly = [x for x in res['node'] if isinstance(x, list) and x and x[0] == 'sug-ly']
check('suggest from last year', len(sly) == 3 and [x[2] for x in sly] == ['lastyear', 'lastyear', 'recent'] and sly[0][3] < sly[2][3] and sum(g[0] for g in sly[0][5]) >= 1 and any(g[1] > 0 and g[2] % 100 == 0 for g in sly[0][5]), sly)
check('same number of steps', len(res['node']) == len(res['go']))
done()
