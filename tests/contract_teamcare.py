"""teamcare.js vs teamcare.go (round 32): the monthly anonymous staff survey on the clock-in screen, restroom rounds
(QR on the door, PIN to check, gaps by day), rest between shifts warnings, and the tip credit check."""
import re, datetime
from zoneinfo import ZoneInfo
from contractlib import *
from tablekit import *

JN, JG, SN, SG = '/tmp/j32_n', '/tmp/j32_g', '/tmp/j32_sn', '/tmp/j32_sg'
login(N, '8642', JN); login(G, '8642', JG)
PINS = ['5795', '5796', '5797', '5798']
for base, jar in [(N, JN), (G, JG)]:
    for i, pin in enumerate(PINS):
        call(base, 'POST', '/api/staff/users', {'name': ['Ana Server', 'Ben Cook', 'Cal Host', 'Dee Bar'][i], 'role': 'staff', 'pin': pin}, jar=jar)
login(N, '5795', SN); login(G, '5795', SG)

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'at', 'link', 'userId', 'questionId')
def strip(v, extra=()):
    if isinstance(v, dict): return {k: strip(x, extra) for k, x in v.items() if k not in IDS and k not in extra}
    if isinstance(v, list): return [strip(x, extra) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
def S(r, extra=()): return (r[0], strip(r[1], extra))
TZ = ZoneInfo('America/New_York')
def utc_of(day, hm):
    d = datetime.datetime.fromisoformat(f'{day}T{hm}:00').replace(tzinfo=TZ)
    return d.astimezone(datetime.timezone.utc).strftime('%Y-%m-%d %H:%M:%S')

GETS = ['/api/staff/staff-survey', '/api/staff/staff-survey?months=99', '/api/staff/rounds', '/api/staff/rounds?date=2026-02-30', '/api/staff/rest-gaps', '/api/staff/tip-credit',
        '/api/staff/rest-gaps?from=2026-01-01&to=2026-12-31', '/api/staff/rounds/99999/qr', '/api/spot/nope', '/api/spot/0123456789abcdef01234567']
for p in GETS: same_get(p, JN, JG)
same_get('/api/staff/staff-survey', SN, SG, 'staff cannot see survey')
same_get('/api/staff/tip-credit', SN, SG, 'staff cannot see tip credit')

res = {}
for base, jar, sj, lab in [(N, JN, SN, 'node'), (G, JG, SG, 'go')]:
    r = res[lab] = []
    today = call(base, 'GET', '/api/staff/mod?days=1', jar=jar)[1]['days'][0]['day']
    D = lambda n: (datetime.date.fromisoformat(today) + datetime.timedelta(days=n)).isoformat()
    uid = lambda name: q(lab, f"SELECT id FROM users WHERE name = '{name}'")
    ana, ben, cal, dee = uid('Ana Server'), uid('Ben Cook'), uid('Cal Host'), uid('Dee Bar')

    # ---- staff survey
    TC = lambda pin, body={}: call(base, 'POST', '/api/auth/timecard', {'pin': pin, **body})
    c, d = TC('5795'); r.append((c, strip(d['extra'].get('survey'))))
    qs = [x['id'] for x in d['extra']['survey']['questions']]
    RQ = lambda pin, body: call(base, 'POST', '/api/auth/timecard/request', {'pin': pin, 'kind': 'survey', **body})
    r.append(RQ('5795', {'answers': [{'questionId': qs[0], 'score': 4}]}))
    r.append(RQ('5795', {'answers': [{'questionId': qs[0], 'score': 4}, {'questionId': qs[0], 'score': 4}, {'questionId': qs[1], 'score': 3}]}))
    r.append(RQ('5795', {'answers': [{'questionId': q_, 'score': 6} for q_ in qs]}))
    r.append(RQ('5795', {'answers': [{'questionId': 99999, 'score': 3}, {'questionId': qs[1], 'score': 3}, {'questionId': qs[2], 'score': 3}]}))
    r.append(RQ('5795', {'answers': [{'questionId': qs[0], 'score': 4}, {'questionId': qs[1], 'score': 3}, {'questionId': qs[2], 'score': 5}], 'comment': '  More hands on Fridays  '}))
    r.append(RQ('5795', {'skip': True}))
    r.append((TC('5795')[1]['extra'].get('survey'),))
    r.append(RQ('5796', {'skip': True}))
    r.append(S(call(base, 'GET', '/api/staff/staff-survey?months=2', jar=jar)))
    r.append(RQ('5797', {'answers': [{'questionId': qs[0], 'score': 2}, {'questionId': qs[1], 'score': 2}, {'questionId': qs[2], 'score': 3}]}))
    r.append(RQ('5798', {'answers': [{'questionId': qs[0], 'score': 5}, {'questionId': qs[1], 'score': 4}, {'questionId': qs[2], 'score': 4}], 'comment': 'Walk-in door sticks'}))
    r.append(RQ('8642', {'answers': [{'questionId': qs[0], 'score': 1}, {'questionId': qs[1], 'score': 1}, {'questionId': qs[2], 'score': 1}]}))
    r.append(S(call(base, 'GET', '/api/staff/staff-survey?months=3', jar=jar)))
    own(lab, f"INSERT INTO survey_done (month, user_id, skipped) VALUES ('{D(-40)[:7]}', {ana}, 0)")
    own(lab, f"INSERT INTO survey_answers (month, question_id, score) VALUES ('{D(-40)[:7]}', {qs[0]}, 3)")
    r.append(S(call(base, 'GET', '/api/staff/staff-survey?months=3', jar=jar)))
    QP = lambda body: S(call(base, 'POST', '/api/staff/staff-survey/questions', body, jar=jar))
    r.append(QP({'text': 'ab'})); r.append(QP({'text': ' Do you feel safe at work? '})); r.append(QP({'text': 'Do you get your breaks?'})); r.append(QP({'text': 'One too many?'}))
    r.append(call(base, 'POST', '/api/staff/staff-survey/questions', {'text': 'Nope'}, jar=sj)[0])
    r.append(call(base, 'PUT', f'/api/staff/staff-survey/questions/{qs[2]}', {'active': False}, jar=jar)); r.append(call(base, 'PUT', '/api/staff/staff-survey/questions/99999', {'active': False}, jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/staff-survey/questions/{qs[1]}', {'text': 'Do you have the tools you need?'}, jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/staff-survey/questions/{qs[2]}', {'active': True}, jar=jar))
    r.append(S(call(base, 'GET', '/api/staff/staff-survey?months=1', jar=jar)))
    own(lab, f"DELETE FROM survey_done WHERE user_id = {ben}")
    r.append(S((200, TC('5796')[1]['extra'].get('survey'))))
    call(base, 'PUT', '/api/staff/settings', {'survey_enabled': '0'}, jar=jar)
    r.append((TC('5796')[1]['extra'].get('survey'),)); r.append(RQ('5796', {'skip': True}))
    r.append(S(call(base, 'GET', '/api/staff/staff-survey?months=1', jar=jar)))
    call(base, 'PUT', '/api/staff/settings', {'survey_enabled': '1'}, jar=jar)
    r.append(call(base, 'PUT', '/api/staff/settings', {'survey_enabled': 'yes'}, jar=jar)[0])

    # ---- restroom rounds
    RP = lambda body, j=jar: S(call(base, 'POST', '/api/staff/rounds', body, jar=j))
    r.append(RP({'name': 'X'}, sj)); r.append(RP({'name': ' '})); r.append(RP({'name': 'X', 'everyMin': 5})); r.append(RP({'name': 'X', 'from': '22:00', 'to': '11:00'})); r.append(RP({'name': 'X', 'from': '24:00'}))
    r.append(RP({'name': ' Men\'s room ', 'everyMin': 30, 'from': '10:00', 'to': '23:00'})); r.append(RP({'name': "Women's room"})); r.append(RP({'name': 'Patio', 'everyMin': 45, 'from': '00:00', 'to': '23:59'}))
    men = q(lab, "SELECT id FROM round_spots WHERE name = 'Men''s room'"); wom = q(lab, "SELECT id FROM round_spots WHERE name = 'Women''s room'"); pat = q(lab, "SELECT id FROM round_spots WHERE name = 'Patio'")
    tok = q(lab, f'SELECT token FROM round_spots WHERE id = {men}')
    r.append(call(base, 'PUT', f'/api/staff/rounds/{wom}', {'name': "Women's room", 'everyMin': 60, 'from': '11:00', 'to': '22:00'}, jar=jar)); r.append(call(base, 'PUT', '/api/staff/rounds/99999', {'name': 'Z'}, jar=jar)[0])
    y = D(-1)
    for hm, who, prob, note in [('10:20', ana, 0, ''), ('10:45', ben, 0, ''), ('12:30', ana, 1, 'Out of paper'), ('12:40', cal, 0, ''), ('22:50', ana, 0, ''), ('09:00', ana, 0, 'before open')]:
        own(lab, f"INSERT INTO round_checks (spot_id, user_id, problem, note, at) VALUES ({men}, {who}, {prob}, '{note}', '{utc_of(y, hm)}')")
    own(lab, f"INSERT INTO round_checks (spot_id, user_id, problem, note, at) VALUES ({wom}, {dee}, 0, '', '{utc_of(D(-2), '15:00')}')")
    r.append(S(call(base, 'GET', f'/api/staff/rounds?date={y}', jar=sj)))
    r.append(S(call(base, 'GET', f'/api/staff/rounds?date={D(-2)}', jar=jar)))
    r.append(S(call(base, 'GET', f'/api/staff/rounds?date={D(3)}', jar=jar)))
    CK = lambda sid, body, j=sj: S(call(base, 'POST', f'/api/staff/rounds/{sid}/check', body, jar=j), ('time',))
    r.append(CK(pat, {})); r.append(CK(pat, {'problem': True})); r.append(CK(pat, {'problem': True, 'note': ' Bin full '})); r.append(CK(99999, {}))
    r.append(S(call(base, 'GET', '/api/staff/rounds', jar=jar), ('minutesSince', 'status', 'gaps', 'longestGap', 'time')))
    r.append(S(call(base, 'GET', f'/api/spot/{tok}'), ('lastTime',)))
    r.append(call(base, 'POST', f'/api/spot/{tok}', {'pin': '0000'})); r.append(call(base, 'POST', f'/api/spot/{tok}', {'pin': 'x'}))
    r.append(S(call(base, 'POST', f'/api/spot/{tok}', {'pin': '5796'}), ('time',)))
    r.append(S(call(base, 'POST', f'/api/spot/{tok}', {'pin': '5796', 'problem': True}), ('time',)))
    r.append(call(base, 'POST', '/api/spot/0123456789abcdef01234567', {'pin': '5796'}))
    c, d = call(base, 'GET', f'/api/staff/rounds/{men}/qr', jar=jar); r.append((c, d['link'].endswith(f'/spot/{tok}'), d['svg'].startswith('<svg')))
    r.append(call(base, 'GET', f'/api/staff/rounds/{men}/qr', jar=sj)[0])
    r.append(call(base, 'DELETE', f'/api/staff/rounds/{wom}', jar=jar)); r.append(call(base, 'DELETE', f'/api/staff/rounds/{wom}', jar=jar)[0])
    r.append(call(base, 'GET', f"/api/spot/{q(lab, f'SELECT token FROM round_spots WHERE id = {wom}')}")[0])
    r.append(S(call(base, 'GET', f'/api/staff/rounds?date={y}', jar=jar)))

    # ---- rest between shifts
    SC = lambda u, day, s, e: call(base, 'POST', '/api/staff/schedule', {'userId': u, 'date': day, 'start': s, 'end': e}, jar=jar)
    r.append(SC(ana, D(5), '16:00', '23:30')); r.append(SC(ana, D(6), '07:00', '12:00')); r.append(SC(ana, D(4), '06:00', '14:00'))
    r.append(SC(ana, D(6), '18:00', '22:00')); r.append(SC(ben, D(5), '17:00', '23:00')); r.append(SC(ben, D(6), '09:30', '15:00'))
    r.append(SC(cal, D(8), '10:00', '14:00')); r.append(SC(cal, D(8), '10:00', '14:00'))
    r.append(S(call(base, 'GET', '/api/staff/rest-gaps', jar=jar))); r.append(S(call(base, 'GET', f'/api/staff/rest-gaps?from={D(6)}&to={D(6)}', jar=jar)))
    r.append(call(base, 'GET', f'/api/staff/rest-gaps?from={D(6)}&to={D(1)}', jar=jar)); r.append(call(base, 'GET', f'/api/staff/rest-gaps?from={D(0)}&to={D(90)}', jar=jar))
    r.append(call(base, 'GET', '/api/staff/rest-gaps', jar=sj)[0])
    call(base, 'PUT', '/api/staff/settings', {'rest_min_hours': '12'}, jar=jar)
    r.append(SC(dee, D(9), '18:00', '23:00')); r.append(SC(dee, D(10), '10:30', '16:00'))
    r.append(S(call(base, 'GET', f'/api/staff/rest-gaps?from={D(9)}&to={D(10)}', jar=jar)))
    call(base, 'PUT', '/api/staff/settings', {'rest_min_hours': '0'}, jar=jar)
    r.append(SC(dee, D(11), '08:00', '09:00')); r.append(S(call(base, 'GET', '/api/staff/rest-gaps', jar=jar)))
    r.append(call(base, 'PUT', '/api/staff/settings', {'rest_min_hours': '17'}, jar=jar)[0])
    call(base, 'PUT', '/api/staff/settings', {'rest_min_hours': '10'}, jar=jar)

    # ---- tip credit
    r.append(S(call(base, 'GET', '/api/staff/tip-credit', jar=jar)))
    call(base, 'PUT', '/api/staff/settings', {'min_wage_cents': '725'}, jar=jar)
    r.append(call(base, 'PUT', '/api/staff/settings', {'min_wage_cents': '-5'}, jar=jar)[0])
    for u_, rate in [(ana, 213), (ben, 1800), (cal, 500), (dee, 213)]: call(base, 'PUT', f'/api/staff/users/{u_}/wage', {'hourlyCents': rate}, jar=jar)
    wk = call(base, 'GET', f'/api/staff/tip-credit?week={D(-14)}', jar=jar)[1]['from']
    for u_, day, h_, tips in [(ana, 0, 8, 2000), (ana, 1, 8, 1500), (ana, 2, 9, 0), (ana, 3, 9, 0), (ana, 4, 9, 0), (ana, 5, 3, 0), (ben, 1, 8, 0), (cal, 2, 6, 6000), (dee, 3, 5, 0)]:
        d0 = (datetime.date.fromisoformat(wk) + datetime.timedelta(days=day)).isoformat()
        own(lab, f"INSERT INTO shifts (user_id, clock_in, clock_out, break_minutes, declared_tips_cents) VALUES ({u_}, '{utc_of(d0, '10:00')}', '{utc_of(d0, f'{10 + h_:02d}:00')}', 0, {tips})")
    first = call(base, 'GET', f'/api/staff/tip-credit?week={wk}', jar=jar)[1]['from']
    own(lab, f"INSERT INTO tip_payouts (user_id, period_from, period_to, hours, points, cents) VALUES ({dee}, '{first}', '{first}', 5, 5, 900)")
    for k in range(0, 8):
        r.append(S(call(base, 'GET', f'/api/staff/tip-credit?week={(datetime.date.fromisoformat(wk) + datetime.timedelta(days=k)).isoformat()}', jar=jar)))
    r.append(S(call(base, 'GET', '/api/staff/tip-credit?week=2026-13-01', jar=jar)))
    r.append(call(base, 'GET', f'/api/staff/tip-credit?week={wk}', jar=sj)[0])
    call(base, 'PUT', '/api/staff/settings', {'payroll_week_start': '0'}, jar=jar)
    r.append(S(call(base, 'GET', f'/api/staff/tip-credit?week={wk}', jar=jar)))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
