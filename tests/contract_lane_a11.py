"""Lane A round 11, Node vs Go (business time zone UTC; cases depend on the current UTC hour):
1. Clock-in late/early note against the shift being clocked into: today's, or last night's that runs past midnight
   (the one covering now, otherwise the nearest). shiftStart says which. The time card lists last night's shift that is
   still going first in scheduledToday, marked lastNight.
2. Timesheet sign-off with Sunday pay weeks: when the person signed the old Monday week (the day after this week's
   Sunday) before the change, the sign-off prompt and the manager's timesheet view carry overlapsOldWeek {week, text}.
3. Labor target suggestion (GET /staff/labor-target/suggest, owner; also per location in GET /staff/locations/labor):
   the median labor % of the last 12 full pay weeks with sales, the range, weeks met, and plain wording."""
import os, re, datetime, zoneinfo
from contractlib import *
from tablekit import *

# The business time zone is UTC; LA11_TZ=Asia/Tokyo (say) moves the local clock to try the cases of other hours.
TZNAME = os.environ.get('LA11_TZ', 'UTC')
JN, JG = '/tmp/jla11_n', '/tmp/jla11_g'
JMN, JMG = '/tmp/jla11_mn', '/tmp/jla11_mg'
login(N, '8642', JN); login(G, '8642', JG)
STAFF = [('Ann Sample', 'staff', '7991'), ('Pat Example', 'staff', '7992'), ('Kim Example', 'staff', '7993'),
         ('Lee Example', 'staff', '7994'), ('Max Example', 'manager', '7995')]
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in STAFF:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': TZNAME, 'payroll_week_start': 0, 'ot_weekly_hours': 40, 'rest_min_hours': 0, 'labor_target_pct': 25, 'timesheet_signoff': '1'}, jar=jar)
login(N, '7995', JMN); login(G, '7995', JMG)

def own(lab, sql):
    if lab == 'node': return sqlite(sql)
    return pg(sql)
def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def add_days(d, n):
    return (datetime.date.fromisoformat(d) + datetime.timedelta(days=n)).isoformat()
def wd(d):  # 0 = Sunday
    return (datetime.date.fromisoformat(d).weekday() + 1) % 7
def label(d):
    t = datetime.date.fromisoformat(d)
    return f"{['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][wd(d)]} {t.strftime('%b')} {t.day}"

# ONE fixed "now" for both servers, so minute-level times are the same in the Node and Go halves
NOW = datetime.datetime.now(zoneinfo.ZoneInfo(TZNAME)).replace(tzinfo=None, second=0, microsecond=0)
TODAY = NOW.date().isoformat()
Y = add_days(TODAY, -1)
HM = lambda t: t.strftime('%H:%M')
MOD = NOW.hour * 60 + NOW.minute
NIGHT_CASE = MOD <= 22 * 60 + 30          # last night's 11:59 pm shift still runs for at least an hour
NIGHT_END = HM(NOW + datetime.timedelta(hours=3)) if NOW.hour <= 20 else '23:58'
MID_CASE = 4 <= NOW.hour <= 20            # shifts before and after now fit inside today
SUN = add_days(TODAY, -wd(TODAY))
LAST = add_days(SUN, -7)                  # last week's Sunday: the week to sign

def punch_info(r):
    """The punch answer without the exact minute count (the two halves run a minute or so apart)."""
    if not r or 'result' not in r or not r['result']: return r
    x = r['result']
    return {'action': x['action'], 'late': x['lateMinutes'] > 0, 'early': x['early'] > 0, 'shiftStart': x.get('shiftStart', 'missing')}
def mins(r):
    return (r['result']['lateMinutes'], r['result']['early'])

res = {}; raw = {}
for base, jar, mjar, lab in [(N, JN, JMN, 'node'), (G, JG, JMG, 'go')]:
    r = res[lab] = []; w = raw[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    TC = lambda pin, action='check': call(base, 'POST', '/api/auth/timecard', {'pin': pin, 'action': action})
    uid = {n.split()[0]: q(lab, f"SELECT id FROM users WHERE name = '{n}'") for n, _, _ in STAFF}
    for t in ['schedule', 'shifts', 'orders', 'timesheet_signoffs']:
        own(lab, f"DELETE FROM {t}")
    r.append(C('GET', '/mod?days=1')[1]['days'][0]['day'] == TODAY)

    # ---- 1. late / early against the shift being clocked into
    if NIGHT_CASE:
        # Ann: last night 11:59 pm until later today, clocks in now: late against last night's start
        own(lab, f"INSERT INTO schedule (user_id, start_local, end_local, role_note) VALUES ({uid['Ann']}, '{Y} 23:59', '{TODAY} {NIGHT_END}', 'Night bar')")
    if MID_CASE:
        # Pat: last night 8 pm-1 am (over), and today in 40 minutes: early against today's
        own(lab, f"INSERT INTO schedule (user_id, start_local, end_local) VALUES ({uid['Pat']}, '{Y} 20:00', '{TODAY} 01:00')")
        own(lab, f"INSERT INTO schedule (user_id, start_local, end_local, role_note) VALUES ({uid['Pat']}, '{TODAY} {HM(NOW + datetime.timedelta(minutes=40))}', '{TODAY} {HM(NOW + datetime.timedelta(hours=3))}', 'Floor')")
        # Kim: a morning shift that ended an hour ago and an evening one in 30 minutes: the evening one is nearer
        own(lab, f"INSERT INTO schedule (user_id, start_local, end_local) VALUES ({uid['Kim']}, '{TODAY} {HM(NOW - datetime.timedelta(hours=3))}', '{TODAY} {HM(NOW - datetime.timedelta(hours=1))}')")
        own(lab, f"INSERT INTO schedule (user_id, start_local, end_local) VALUES ({uid['Kim']}, '{TODAY} {HM(NOW + datetime.timedelta(minutes=30))}', '{TODAY} {HM(NOW + datetime.timedelta(hours=2))}')")
    st, ann = TC('7991', 'in'); w['ann'] = ann
    r.append([st, punch_info(ann), ann['card']['scheduledToday']])
    st, pat = TC('7992', 'in'); w['pat'] = pat
    r.append([st, punch_info(pat), pat['card']['scheduledToday']])
    st, kim = TC('7993', 'in'); w['kim'] = kim
    r.append([st, punch_info(kim)])
    st, lee = TC('7994', 'in')
    r.append([st, punch_info(lee), lee['result']['lateMinutes'], lee['result']['early'], lee['card']['scheduledToday']])
    st, a2 = TC('7991')  # the time card again with only a check
    r.append([st, a2['card']['scheduledToday'], a2['result']])
    for t in ['schedule', 'shifts']:
        own(lab, f"DELETE FROM {t}")

    # ---- 2. timesheet sign-off after the change to Sunday weeks
    for who, day in [('Ann', 1), ('Pat', 2), ('Kim', 3)]:
        d = add_days(LAST, day)
        own(lab, f"INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) VALUES ({uid[who]}, '{d} 10:00:00', '{d} 16:00:00', 0)")
    # Ann signed the old Monday week before the change; Kim signed the week before that (no overlap note)
    own(lab, f"INSERT INTO timesheet_signoffs (week, user_id, ok, note, hours, at) VALUES ('{add_days(LAST, 1)}', {uid['Ann']}, 1, '', 6, '{add_days(LAST, 8)} 09:00:00')")
    own(lab, f"INSERT INTO timesheet_signoffs (week, user_id, ok, note, hours, at) VALUES ('{add_days(LAST, -6)}', {uid['Kim']}, 1, '', 6, '{add_days(LAST, 1)} 09:00:00')")
    for pin in ['7991', '7992', '7993']:
        st, x = TC(pin)
        t = x['extra']['timesheet']
        r.append([st, t and (t['week'], t['to'], t['hours'], t.get('overlapsOldWeek', 'missing'))])
    st, ts = C('GET', '/timesheets')
    r.append([st, ts['week'], [(p['name'], p['status'], p.get('overlapsOldWeek', 'missing')) for p in ts['list']]])
    st, sg = call(base, 'POST', '/api/auth/timecard/request', {'pin': '7991', 'kind': 'timesheet', 'ok': True})
    r.append(st)
    st, x = TC('7991'); r.append([st, x['extra']['timesheet']])
    st, ts = C('GET', '/timesheets')
    r.append([st, [(p['name'], p['status'], p.get('overlapsOldWeek', 'missing')) for p in ts['list']]])
    # Monday weeks: no note at all
    C('PUT', '/settings', {'payroll_week_start': 1})
    st, ts = C('GET', '/timesheets')
    r.append([st, ts['week'], [(p['name'], p['status'], p.get('overlapsOldWeek', 'missing')) for p in ts['list']]])
    C('PUT', '/settings', {'payroll_week_start': 0})
    for t in ['shifts', 'timesheet_signoffs']:
        own(lab, f"DELETE FROM {t}")

    # ---- 3. labor target suggestion
    own(lab, f"UPDATE users SET hourly_cents = 2000 WHERE id = {uid['Ann']}")
    st, empty = C('GET', '/labor-target/suggest')
    r.append([st, empty])
    PCTS = [24, 28, 29, 30, 30, 30, 31, 30, 32, 34, 29, 31]   # oldest week first; $1,000 sales each week, $20 an hour
    for k, p in zip(range(12, 0, -1), PCTS):
        d = add_days(add_days(SUN, -7 * k), 1)
        mins_worked = p * 30          # p% of $1,000 at $20 an hour = p/2 hours
        end = (datetime.datetime.fromisoformat(f'{d} 06:00:00') + datetime.timedelta(minutes=mins_worked)).strftime('%Y-%m-%d %H:%M:%S')
        own(lab, f"INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes) VALUES ({uid['Ann']}, '{d} 06:00:00', '{end}', 0)")
        own(lab, f"INSERT INTO orders (id, number, status, subtotal_cents, total_cents, created_by, created_at, paid_at) VALUES ({960000 + k}, {9600 + k}, 'paid', 100000, 100000, 1, '{d} 12:00:00', '{d} 12:30:00')")
    st, s1 = C('GET', '/labor-target/suggest'); r.append([st, s1])
    st, ll = C('GET', '/locations/labor'); r.append([st, [l.get('suggest', 'missing') for l in ll['locations']]])
    st, s403 = C('GET', '/labor-target/suggest', j=mjar); r.append(st)
    C('PUT', '/settings', {'labor_target_pct': 30})
    st, s2 = C('GET', '/labor-target/suggest'); r.append([st, s2['text'], s2['metWeeks'], s2['overWeeks'], s2['suggestedPct']])
    C('PUT', '/settings', {'labor_target_pct': 35})
    st, s3 = C('GET', '/labor-target/suggest'); r.append([st, s3['text']])
    C('PUT', '/settings', {'labor_target_pct': 25})
    own(lab, "DELETE FROM orders WHERE id > 960003")   # only 3 weeks with sales left
    st, s4 = C('GET', '/labor-target/suggest'); r.append([st, s4['weeksWithSales'], s4['suggestedPct'], s4['text']])
    own(lab, "DELETE FROM orders"); own(lab, "DELETE FROM shifts")

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))

R = res['node']
check('test clock matches the server day', R[0] is True, R[0])
near = lambda v, e: abs(v - e) <= 1
for lab in ['node', 'go']:
    W = raw[lab]
    if NIGHT_CASE:
        late, early = mins(W['ann'])
        exp = MOD + 1  # since 11:59 pm last night
        if exp > 5:
            check(f'{lab}: Ann is {exp} min late for last night\'s shift', near(late, exp) and early == 0, (late, early))
    if MID_CASE:
        check(f'{lab}: Pat is 40 min early for today\'s shift', mins(W['pat'])[0] == 0 and near(mins(W['pat'])[1], 40), mins(W['pat']))
        check(f'{lab}: Kim is 30 min early for the evening shift', mins(W['kim'])[0] == 0 and near(mins(W['kim'])[1], 30), mins(W['kim']))
if NIGHT_CASE:
    check("Ann: the note is against last night's 11:59 pm start", R[1][1]['shiftStart'] == f'{Y} 23:59', R[1])
    check("Ann: the time card shows last night's shift, marked", R[1][2] == [{'start': '23:59', 'end': NIGHT_END, 'nextDay': True, 'position': 'Night bar', 'lastNight': True}], R[1][2])
    check("Ann: still there on a plain check", R[5][1] == R[1][2] and R[5][2] is None, R[5])
if MID_CASE:
    ps = HM(NOW + datetime.timedelta(minutes=40))
    check("Pat: the note is against today's shift, not last night's", R[2][1] == {'action': 'in', 'late': False, 'early': True, 'shiftStart': f'{TODAY} {ps}'}, R[2][1])
    check("Pat: last night's shift is over, so the time card shows today's only",
          R[2][2] == [{'start': ps, 'end': HM(NOW + datetime.timedelta(hours=3)), 'nextDay': False, 'position': 'Floor', 'lastNight': False}], R[2][2])
    check("Kim: the nearer evening shift is used", R[3][1]['shiftStart'] == f"{TODAY} {HM(NOW + datetime.timedelta(minutes=30))}", R[3])
check('Lee: no shift, no note', R[4][1] == {'action': 'in', 'late': False, 'early': False, 'shiftStart': None} and R[4][2:] == [0, 0, []], R[4])

OLD = add_days(LAST, 1)
ann_txt = f'Your pay week now starts on Sunday, so this week is counted Sunday to Saturday. You signed {label(OLD)}–{label(add_days(OLD, 6))} before the change.'
check('sign-off prompt: Ann gets the one-line note', R[6] == [200, (LAST, add_days(LAST, 6), 6, {'week': OLD, 'text': ann_txt})], R[6])
check('sign-off prompt: Pat has no old sign-off, no note', R[7] == [200, (LAST, add_days(LAST, 6), 6, None)], R[7])
check('sign-off prompt: Kim signed an older week, no note', R[8] == [200, (LAST, add_days(LAST, 6), 6, None)], R[8])
mgr_txt = f'Pay weeks now start on Sunday, so this week is counted Sunday to Saturday. Ann Sample signed {label(OLD)}–{label(add_days(OLD, 6))} before the change.'
check("manager's view: the note on Ann's row", R[9] == [200, LAST, [('Ann Sample', 'waiting', {'week': OLD, 'text': mgr_txt}), ('Kim Example', 'waiting', None), ('Pat Example', 'waiting', None)]], R[9])
check('Ann signs the Sunday week', R[10] == 200, R[10])
check('then nothing to sign', R[11] == [200, None], R[11])
check("then no note on Ann's signed row", R[12] == [200, [('Ann Sample', 'signed', None), ('Kim Example', 'waiting', None), ('Pat Example', 'waiting', None)]], R[12])
check('Monday weeks: no note', R[13][0] == 200 and all(x[2] is None for x in R[13][2]), R[13])

E = R[14][1]
check('no sales: nothing to suggest', R[14][0] == 200 and E['suggestedPct'] is None and E['weeksWithSales'] == 0 and len(E['weeks']) == 12
      and E['weeks'][-1]['from'] == add_days(SUN, -7) and E['weeks'][0]['from'] == add_days(SUN, -84)
      and E['text'] == 'There are no sales in the last 12 weeks yet, so there is nothing to suggest a labor target from.', E)
S1 = R[15][1]
check('12 weeks: 24-34%, usually 30%', R[15][0] == 200 and (S1['lowPct'], S1['highPct'], S1['suggestedPct'], S1['stretchPct'], S1['metWeeks'], S1['overWeeks'], S1['weeksWithSales']) == (24, 34, 30, 28, 1, 11, 12),
      {k: v for k, v in S1.items() if k != 'weeks'})
check('12 weeks: plain wording', S1['text'] == 'Your last 12 weeks ran at 24–34% labor, usually 30%. Your target is 25%, which you met in 1 of 12 weeks. A target of 30% would be realistic; 28% would be a stretch.', S1['text'])
check('weekly labor % as expected', [w['pct'] for w in S1['weeks']] == [24, 28, 29, 30, 30, 30, 31, 30, 32, 34, 29, 31], [w['pct'] for w in S1['weeks']])
check('locations/labor carries the suggestion', R[16][0] == 200 and len(R[16][1]) == 1 and R[16][1][0]['suggestedPct'] == 30 and R[16][1][0]['text'] == S1['text'], R[16])
check('managers cannot see it (owners only)', R[17] == 403, R[17])
check('target 30%: it fits', R[18] == [200, 'Your last 12 weeks ran at 24–34% labor, usually 30%. Your target is 30%, which you met in 8 of 12 weeks. That target fits how you really run.', 8, 4, 30], R[18])
check('target 35%: you usually beat it', R[19] == [200, 'Your last 12 weeks ran at 24–34% labor, usually 30%. Your target is 35%, which you met in 12 of 12 weeks. You usually beat it, so a target of 30% would match how you really run.'], R[19])
check('3 weeks with sales: not enough', R[20] == [200, 3, None, 'Only 3 of the last 12 weeks had sales. After 4 weeks with sales, this suggests a labor target.'], R[20])
done()
