"""Round 44, lane A: copyweek.js vs copyweek.go. After a real copy each person gets ONE alert listing their new shifts
(option notify, default true; not for a week that is already over), and the preview and the result say who is told
and what the target week's wages come to after the copy, against the same week last year or else the last 4 weeks'
average week, with the labor target. Alerts are seen through a manager's quiet hours (push_held keeps them)."""
import re, datetime, zoneinfo
from contractlib import *
from tablekit import sqlite, pg

JN, JG = '/tmp/ja14_n', '/tmp/ja14_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Ann Sample', 'staff', '7141'), ('Pat Example', 'staff', '7142'), ('Kim Sample', 'manager', '7143')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)

# ONE "today" for both servers (the business's local day, from Node), used wherever days are compared.
TODAY = call(N, 'GET', '/api/staff/shifts', jar=JN)[1]['today']
T = datetime.date.fromisoformat(TODAY)
monday = lambda d: d - datetime.timedelta(days=d.weekday())    # pay weeks start on Monday by default
iso = lambda d: d.isoformat()
THIS = monday(T)
W1, W2, W3 = THIS + datetime.timedelta(days=14), THIS + datetime.timedelta(days=21), THIS + datetime.timedelta(days=28)
PAST = THIS - datetime.timedelta(days=14)
md = lambda d: d.strftime('%b ') + str(d.day)
# Kim's quiet hours run from 2 hours ago to 2 hours from now (business time), so her alerts are kept in push_held
st = call(N, 'GET', '/api/staff/settings', jar=JN)[1]
NOW = datetime.datetime.now(zoneinfo.ZoneInfo(st.get('timezone') or 'America/New_York'))
hm = lambda mins: (NOW + datetime.timedelta(minutes=mins)).strftime('%H:%M')
QUIET = {'quietHours': {'on': True, 'start': hm(-120), 'end': hm(120)}}

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

IDS = ('id', 'user_id', 'userId')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    return v

def at(d, n): return iso(d + datetime.timedelta(days=n))

res = {}; QST = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    uid = {n: q(lab, f"SELECT id FROM users WHERE name = '{n}'") for n in ['Ann Sample', 'Pat Example', 'Kim Sample']}
    add = lambda who, d, s, e: C('POST', '/schedule', {'userId': uid[who], 'date': d, 'start': s, 'end': e})
    own(lab, f"UPDATE users SET hourly_cents = 1600 WHERE id = {uid['Ann Sample']}")
    own(lab, f"UPDATE users SET hourly_cents = 2000 WHERE id = {uid['Kim Sample']}")
    own(lab, f"UPDATE users SET hourly_cents = 0 WHERE id = {uid['Pat Example']}")
    KJ = f'/tmp/ja14_{lab}_kim'; login(base, '7143', KJ)
    QST[lab] = C('PUT', '/me/push-choices', QUIET, j=KJ)[0]
    held = lambda: q(lab, f"SELECT COUNT(*) FROM push_held WHERE user_id = {uid['Kim Sample']}")
    held_body = lambda: q(lab, f"SELECT title || ' | ' || body || ' | ' || tag || ' | ' || url FROM push_held WHERE user_id = {uid['Kim Sample']} ORDER BY id DESC LIMIT 1")

    # ---- the source week
    add('Ann Sample', at(W1, 0), '09:00', '17:00')     # Monday
    add('Ann Sample', at(W1, 2), '16:00', '23:00')     # Wednesday
    add('Pat Example', at(W1, 1), '10:00', '14:00')    # Tuesday (no pay rate)
    add('Kim Sample', at(W1, 3), '08:00', '12:30')     # Thursday
    add('Kim Sample', at(W1, 6), '18:00', '23:00')     # Sunday
    add('Ann Sample', at(PAST - datetime.timedelta(days=7), 0), '09:00', '13:00')

    # ---- checks
    r.append(S('POST', '/schedule/copy-week', {'from': iso(W1), 'to': iso(W2), 'notify': 'yes'}))
    before = q(lab, 'SELECT COUNT(*) FROM schedule')
    r.append(S('POST', '/schedule/copy-week', {'from': iso(W1), 'to': iso(W2), 'dryRun': True}))           # no sales to compare yet
    r.append(('preview saved nothing', q(lab, 'SELECT COUNT(*) FROM schedule') == before, held()))
    # sales in the last 4 full weeks: $2,000 a week on average
    for k, cents in [(1, 150000), (2, 250000), (3, 200000), (4, 200000)]:
        own(lab, f"INSERT INTO orders (number, status, subtotal_cents, tax_cents, total_cents, discount_cents, payment_method, paid_at, created_at) VALUES ({9440 + k}, 'paid', {cents}, 0, {cents}, 0, 'card', '{at(THIS, -7 * k + 2)} 18:00:00', '{at(THIS, -7 * k + 2)} 17:30:00')")
    r.append(S('POST', '/schedule/copy-week', {'from': iso(W1), 'to': iso(W2), 'dryRun': True}))
    r.append(S('POST', '/schedule/copy-week', {'from': iso(W1), 'to': iso(W2), 'dryRun': True, 'notify': False}))
    # sales in the same week last year win over the recent average
    ly = W2 - datetime.timedelta(days=364)
    own(lab, f"INSERT INTO orders (number, status, subtotal_cents, tax_cents, total_cents, discount_cents, payment_method, paid_at, created_at) VALUES (9450, 'paid', 160000, 0, 160000, 10000, 'card', '{at(ly, 1)} 18:00:00', '{at(ly, 1)} 17:30:00')")
    own(lab, f"INSERT INTO orders (number, status, subtotal_cents, tax_cents, total_cents, discount_cents, payment_method, paid_at, created_at) VALUES (9451, 'void', 900000, 0, 900000, 0, 'card', '{at(ly, 2)} 18:00:00', '{at(ly, 2)} 17:30:00')")
    r.append(S('POST', '/schedule/copy-week', {'from': iso(W1), 'to': iso(W2), 'dryRun': True}))
    r.append(('preview sent no alert', held()))
    # the real copy: one alert each
    r.append(S('POST', '/schedule/copy-week', {'from': iso(W1), 'to': iso(W2)}))
    r.append(('alerts kept for Kim', held(), held_body()))
    r.append(S('POST', '/schedule/copy-week', {'from': iso(W1), 'to': iso(W2), 'dryRun': True}))           # all there already
    # notify off: copied, nobody told
    own(lab, f"DELETE FROM push_held WHERE user_id = {uid['Kim Sample']}")
    r.append(S('POST', '/schedule/copy-week', {'from': iso(W1), 'to': iso(W3), 'notify': False}))
    r.append(('no alert with notify off', held()))
    # a week that is already over: nobody is told
    r.append(S('POST', '/schedule/copy-week', {'from': iso(PAST - datetime.timedelta(days=7)), 'to': iso(PAST), 'dryRun': True}))
    r.append(S('POST', '/schedule/copy-week', {'from': iso(PAST - datetime.timedelta(days=7)), 'to': iso(PAST)}))
    r.append(('no alert for a past week', held()))
    # nothing to copy
    r.append(S('POST', '/schedule/copy-week', {'from': at(W3, 21), 'to': at(W3, 28), 'dryRun': True}))
    # a higher labor target changes the sentence
    r.append(C('PUT', '/settings', {'labor_target_pct': 40})[0])
    r.append(S('POST', '/schedule/copy-week', {'from': iso(W1), 'to': at(W3, 7), 'dryRun': True})[1]['cost'])
    r.append(C('PUT', '/settings', {'labor_target_pct': 25})[0])

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))

check('quiet hours set on both', QST == {'node': 200, 'go': 200}, QST)
n = res['node']
check('notify must be true or false', n[0][0] == 400, n[0])
p0 = n[1][1]
check('preview: 5 shifts', p0['copied'] == 5 and p0['dryRun'] is True, p0)
check('preview: no sales to compare', p0['cost']['basis'] is None and p0['cost']['pct'] is None
      and p0['cost']['text'] == 'This week would cost about $430 in wages. There are no sales from the same week last year or the last 4 weeks to compare with. Pat Example has no pay rate, so the real cost is higher.', p0['cost'])
check('preview: wages = 15 h x $16 + 9.5 h x $20', p0['cost']['laborCents'] == 43000 and p0['cost']['hours'] == 28.5 and p0['cost']['noRate'] == ['Pat Example'], p0['cost'])
check('preview: who is told', p0['tellText'] == 'Ann, Pat and Kim each get one alert listing their own new shifts.'
      and [x['text'] for x in p0['tell']] == [f'Your shifts for the week of {md(W2)}: Mon 9 am–5 pm, Wed 4–11 pm', f'Your shifts for the week of {md(W2)}: Tue 10 am–2 pm',
                                                f'Your shifts for the week of {md(W2)}: Thu 8 am–12:30 pm, Sun 6–11 pm'], p0)
check('preview saved nothing, told nobody', n[2] == ('preview saved nothing', True, 0), n[2])
check('recent 4 weeks', n[3][1]['cost']['basis'] == 'recent' and n[3][1]['cost']['salesCents'] == 200000 and n[3][1]['cost']['pct'] == 22
      and n[3][1]['cost']['text'].startswith('This week would cost about $430 in wages, about 22% of usual sales (the last 4 weeks); your target is 25%.'), n[3][1]['cost'])
check('notify off in the preview', n[4][1]['tell'] == [] and n[4][1]['tellText'] == 'Nobody gets an alert.' and n[4][1]['notify'] is False, n[4][1])
check('same week last year (after discounts, voids left out)', n[5][1]['cost']['basis'] == 'lastYear' and n[5][1]['cost']['salesCents'] == 150000 and n[5][1]['cost']['pct'] == 29, n[5][1]['cost'])
check('no alert from the preview', n[6] == ('preview sent no alert', 0), n[6])
check('real copy says who got one', n[7][1]['tellText'] == 'Ann, Pat and Kim each got one alert listing their own new shifts.' and n[7][1]['cost']['text'].startswith('This week will cost'), n[7][1])
check('one alert kept for Kim with her shifts', n[8] == ('alerts kept for Kim', 1, f'New shifts on the schedule | Your shifts for the week of {md(W2)}: Thu 8 am–12:30 pm, Sun 6–11 pm | schedule | /my-shifts'), n[8])
check('cost after everything is already there', n[9][1]['copied'] == 0 and n[9][1]['tellText'] is None and n[9][1]['cost']['laborCents'] == n[7][1]['cost']['laborCents'], n[9][1])
check('notify off', n[10][1]['copied'] == 5 and n[10][1]['tellText'] == 'Nobody gets an alert.' and n[11] == ('no alert with notify off', 0), (n[10], n[11]))
check('past week', n[12][1]['tellText'] == 'That week is over, so nobody gets an alert.' and n[14] == ('no alert for a past week', 0), (n[12], n[14]))
check('nothing to copy', n[15][1]['copied'] == 0 and n[15][1]['cost']['text'] == 'This week has no paid hours on the schedule after the copy.', n[15][1])
check('target 40', n[17]['targetPct'] == 40 and 'your target is 40%' in n[17]['text'], n[17])
done()
