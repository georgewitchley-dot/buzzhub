"""Round 57, lane C: copyweek.js vs copyweek.go (schedule templates: save a week's shifts under a name and use them for
any week, through the same copy logic as "Copy last week"; every real copy is recorded and can be undone once, taking
off the shifts that are unchanged and not started, telling the people the copy told) and certrenew.js vs certrenew.go
(staff send a photo of a renewed certificate; managers see it in Needs you and approve or reject it).
Alerts are seen through a manager's quiet hours (push_held keeps them)."""
import re, datetime, zoneinfo, base64
from contractlib import *
from tablekit import sqlite, pg, raw

JN, JG = '/tmp/jc15_n', '/tmp/jc15_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Ann Sample', 'staff', '7351'), ('Pat Example', 'staff', '7352'), ('Kim Sample', 'manager', '7353'), ('Lee Example', 'staff', '7354')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)

# ONE "today" for both servers (the business's local day, from Node), used wherever days are compared.
TODAY = call(N, 'GET', '/api/staff/shifts', jar=JN)[1]['today']
T = datetime.date.fromisoformat(TODAY)
monday = lambda d: d - datetime.timedelta(days=d.weekday())    # pay weeks start on Monday by default
iso = lambda d: d.isoformat()
at = lambda d, n: iso(d + datetime.timedelta(days=n))
THIS = monday(T)
W1, W2, W3, W4 = (THIS + datetime.timedelta(days=7 * k) for k in (2, 3, 4, 5))
md = lambda d: d.strftime('%b ') + str(d.day)
st = call(N, 'GET', '/api/staff/settings', jar=JN)[1]
NOW = datetime.datetime.now(zoneinfo.ZoneInfo(st.get('timezone') or 'America/New_York'))
hm = lambda mins: (NOW + datetime.timedelta(minutes=mins)).strftime('%H:%M')
QUIET = {'quietHours': {'on': True, 'start': hm(-120), 'end': hm(120)}}
YEST = at(T, -1)

PNG = 'data:image/png;base64,' + base64.b64encode(b'\x89PNG\r\n\x1a\n' + b'renewed-card' * 20).decode()

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

IDS = ('id', 'user_id', 'userId', 'copyId', 'templateId', 'certificateId', 'photo', 'at', 'createdAt', 'sentAt', 'undoneAt', 'photo_version', 'created_at', 'verified_by')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str): return re.sub(r'(cert-renewal-)\d+', r'\1N', v)
    return v

res = {}; RAW = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    uid = {n: q(lab, f"SELECT id FROM users WHERE name = '{n}'") for n in ['Ann Sample', 'Pat Example', 'Kim Sample', 'Lee Example']}
    AJ, PJ, KJ = f'/tmp/jc15_{lab}_ann', f'/tmp/jc15_{lab}_pat', f'/tmp/jc15_{lab}_kim'
    login(base, '7351', AJ); login(base, '7352', PJ); login(base, '7353', KJ)
    r.append(C('PUT', '/me/push-choices', QUIET, j=KJ)[0])
    held = lambda: q(lab, f"SELECT group_concat(title || ' | ' || body || ' | ' || url, ' || ') FROM (SELECT * FROM push_held WHERE user_id = {uid['Kim Sample']} ORDER BY id) x")
    audits = lambda pre: q(lab, f"SELECT group_concat(action || ': ' || detail, ' || ') FROM (SELECT * FROM audit WHERE action LIKE '{pre}%' ORDER BY id) x")
    add = lambda who, d, s, e, note=None: C('POST', '/schedule', {'userId': uid[who], 'date': d, 'start': s, 'end': e, **({'note': note} if note else {})})
    sid = lambda who, start: q(lab, f"SELECT id FROM schedule WHERE user_id = {uid[who]} AND start_local = '{start}'")

    # ---- the week to save (W1)
    add('Ann Sample', at(W1, 0), '09:00', '17:00', 'Host')       # Monday
    add('Ann Sample', at(W1, 2), '16:00', '23:00')               # Wednesday
    add('Pat Example', at(W1, 1), '10:00', '14:00')              # Tuesday
    add('Kim Sample', at(W1, 3), '08:00', '12:30')               # Thursday
    add('Ann Sample', at(W1, 3), '17:00', '22:00')               # Thursday evening
    add('Kim Sample', at(W1, 6), '18:00', '23:00')               # Sunday
    add('Lee Example', at(W1, 4), '12:00', '18:00')              # Friday
    add('Pat Example', at(W1, 5), '20:00', '23:00')              # Saturday, made overnight below
    r.append(C('PUT', f"/schedule/{sid('Pat Example', at(W1, 5) + ' 20:00')}", {'start': at(W1, 5) + ' 22:00', 'end': at(W1, 6) + ' 02:00'})[0])

    # ---- templates: save
    r.append(S('GET', '/schedule/templates'))                                                       # 1 none yet
    r.append(S('POST', '/schedule/templates', {'name': '  ', 'week': iso(W1)}))                     # 2 no name
    r.append(S('POST', '/schedule/templates', {'name': 'Holiday week', 'week': '2027-02-30'}))      # 3 bad day
    r.append(S('POST', '/schedule/templates', {'name': 'Empty', 'week': at(W4, 21)}))               # 4 nothing to save
    r.append(S('POST', '/schedule/templates', {'name': 'Holiday week', 'week': at(W1, 3)}))         # 5 saved
    r.append(S('POST', '/schedule/templates', {'name': 'holiday WEEK', 'week': iso(W1)}))           # 6 same name
    r.append(S('POST', '/schedule/templates', {'name': 'A quiet week', 'week': iso(W1)}))           # 7
    r.append(S('GET', '/schedule/templates', j=AJ)[0])                                              # 8 staff can't
    r.append(S('GET', '/schedule/templates'))                                                       # 9 list, by name
    TPL = q(lab, "SELECT id FROM schedule_templates WHERE name = 'Holiday week'")
    TPL2 = q(lab, "SELECT id FROM schedule_templates WHERE name = 'A quiet week'")

    # ---- the target week W2: Lee left, Ann is off on Wednesday, Pat not available Tuesdays, Kim already on Thursday
    own(lab, f"UPDATE users SET active = 0 WHERE id = {uid['Lee Example']}")
    own(lab, f"INSERT INTO time_off (user_id, start_date, end_date, reason, status) VALUES ({uid['Ann Sample']}, '{at(W2, 2)}', '{at(W2, 2)}', 'Wedding', 'approved')")
    own(lab, f"INSERT INTO availability (user_id, dow, available) VALUES ({uid['Pat Example']}, 2, 0)")
    add('Kim Sample', at(W2, 3), '08:00', '11:00')
    own(lab, f"UPDATE users SET hourly_cents = 1600 WHERE id = {uid['Ann Sample']}")
    own(lab, f"UPDATE users SET hourly_cents = 2000 WHERE id = {uid['Kim Sample']}")

    # ---- templates: use
    r.append(S('POST', f'/schedule/templates/{TPL}/apply', {'week': 'soon'}))                       # 10 bad week
    r.append(S('POST', '/schedule/templates/99999/apply', {'week': iso(W2)}))                       # 11 no template
    before = q(lab, 'SELECT COUNT(*) FROM schedule')
    r.append(S('POST', f'/schedule/templates/{TPL}/apply', {'week': at(W2, 4), 'dryRun': True}))    # 12 preview
    r.append(('preview saved nothing', q(lab, 'SELECT COUNT(*) FROM schedule') == before, q(lab, 'SELECT COUNT(*) FROM schedule_copies'), held()))
    out = C('POST', f'/schedule/templates/{TPL}/apply', {'week': iso(W2)})                         # 14 real
    r.append((out[0], strip(out[1]), out[1].get('copyId') is not None))
    COPY1 = out[1].get('copyId')
    r.append(('alert to Kim', held()))                                                              # 15
    r.append(S('POST', f'/schedule/templates/{TPL}/apply', {'week': iso(W2), 'dryRun': True}))      # 16 all there already
    r.append(S('GET', '/schedule/copies'))                                                          # 17

    # ---- undo: Ann's Monday has started, her Thursday was changed, Pat's Saturday was taken off; Kim's Sunday comes off
    own(lab, f"DELETE FROM push_held WHERE user_id = {uid['Kim Sample']}")
    r.append(C('PUT', f"/schedule/{sid('Ann Sample', at(W2, 3) + ' 17:00')}", {'start': '17:00', 'end': '21:00'})[0])
    r.append(C('DELETE', f"/schedule/{sid('Pat Example', at(W2, 5) + ' 22:00')}")[0])
    # Ann's copied Monday shift is moved to yesterday (on the schedule and in the copy's record): it has started
    own(lab, f"UPDATE schedule SET start_local = '{YEST} 09:00', end_local = '{YEST} 17:00' WHERE id = {sid('Ann Sample', at(W2, 0) + ' 09:00')}")
    own(lab, f"UPDATE schedule_copies SET rows = replace(rows, '\"start\":\"{at(W2, 0)} 09:00\",\"end\":\"{at(W2, 0)} 17:00\"', '\"start\":\"{YEST} 09:00\",\"end\":\"{YEST} 17:00\"')")
    r.append(S('GET', '/schedule/copies'))                                                          # 21
    r.append(S('POST', f'/schedule/copies/{COPY1}/undo', {}, j=AJ)[0])                             # 22 staff can't
    r.append(S('POST', '/schedule/copies/99999/undo', {}))                                         # 23 no copy
    r.append(S('POST', f'/schedule/copies/{COPY1}/undo', {}))                                      # 24 undo
    r.append(('alerts after undo', held(), q(lab, f"SELECT COUNT(*) FROM schedule WHERE substr(start_local, 1, 10) >= '{iso(W2)}' AND substr(start_local, 1, 10) <= '{at(W2, 6)}'")))
    r.append(S('POST', f'/schedule/copies/{COPY1}/undo', {}))                                      # 26 only once
    r.append(S('GET', '/schedule/copies'))                                                          # 27

    # ---- copy last week records a copy too; with notify off, undo tells nobody
    own(lab, f"DELETE FROM push_held WHERE user_id = {uid['Kim Sample']}")
    out = C('POST', '/schedule/copy-week', {'from': iso(W1), 'to': iso(W3), 'dryRun': True}); r.append((out[0], strip(out[1]), out[1].get('copyId', 'missing')))  # 28 preview: no copy id
    out = C('POST', '/schedule/copy-week', {'from': iso(W1), 'to': iso(W3), 'notify': False})      # 29
    r.append((out[0], strip(out[1]), out[1].get('copyId') is not None))
    r.append(S('POST', f"/schedule/copies/{out[1].get('copyId')}/undo", {}))                       # 30
    r.append(('no alerts when the copy sent none', held()))
    # a template used for a week with a different pay week start keeps the weekdays
    r.append(C('PUT', '/settings', {'payroll_week_start': 0})[0])
    r.append(S('POST', f'/schedule/templates/{TPL2}/apply', {'week': iso(W4), 'dryRun': True, 'notify': False}))  # 33
    r.append(C('PUT', '/settings', {'payroll_week_start': 1})[0])
    r.append(S('POST', f'/schedule/templates/{TPL2}/apply', {'week': iso(W4), 'notify': False})[1]['copied'])  # 35 nothing removed by the earlier undo

    # ---- delete a template
    r.append(S('DELETE', f'/schedule/templates/{TPL2}'))
    r.append(S('DELETE', f'/schedule/templates/{TPL2}'))
    r.append([t['name'] for t in C('GET', '/schedule/templates')[1]['templates']])
    r.append(('schedule audit', audits('schedule.template'), audits('schedule.copy_undo')))

    # ---- certificates: staff send a renewed one
    own(lab, f"DELETE FROM push_held WHERE user_id = {uid['Kim Sample']}")
    r.append(C('POST', '/certificates', {'userId': uid['Ann Sample'], 'kind': 'Food handler', 'number': 'FH-1', 'expires': at(T, -3)})[0])
    r.append(C('POST', '/certificates', {'userId': uid['Pat Example'], 'kind': 'Alcohol server', 'expires': at(T, 40)})[0])
    ann_cert = q(lab, f"SELECT id FROM certificates WHERE user_id = {uid['Ann Sample']}")
    pat_cert = q(lab, f"SELECT id FROM certificates WHERE user_id = {uid['Pat Example']}")
    own(lab, f"INSERT INTO desk_alerts (key) VALUES ('cert:{ann_cert}:expired')")
    R = lambda b, j=AJ: S('POST', '/me/certificates/renewal', b, j=j)
    r.append(R({'expires': at(T, 365), 'photo': PNG}))                                             # no kind
    r.append(R({'kind': 'Food handler', 'expires': '2027-13-01', 'photo': PNG}))                   # bad day
    r.append(R({'kind': 'Food handler', 'expires': TODAY, 'photo': PNG}))                          # not after today
    r.append(R({'kind': 'Food handler', 'expires': at(T, 365), 'photo': 'data:text/plain;base64,aGk='}))
    r.append(R({'kind': 'Food handler', 'expires': at(T, 365), 'photo': ''}))
    r.append(R({'kind': 'K' * 41, 'expires': at(T, 365), 'photo': PNG}))                         # kind too long
    r.append(R({'certificateId': pat_cert, 'expires': at(T, 365), 'photo': PNG}))                  # not hers
    r.append(R({'certificateId': ann_cert, 'expires': at(T, 365), 'photo': PNG}))                  # sent
    r.append(R({'kind': 'Food handler', 'expires': at(T, 300), 'photo': PNG}))                     # already waiting
    r.append(R({'kind': 'Alcohol server', 'expires': at(T, 700), 'photo': PNG}))                   # none on file
    r.append(R({'kind': 'Food handler', 'expires': at(T, 200), 'photo': PNG}, j=PJ))               # Pat: none of that kind
    r.append(('alert to managers', held()))
    r.append(S('GET', '/certificates/renewals', j=AJ)[0])
    r.append(S('GET', '/certificates/renewals'))
    needs = C('GET', '/command/autopilot')[1]['needs']
    r.append([strip(n) for n in needs if 'cert-renewal' in n['id']])
    REN = [x['id'] for x in C('GET', '/certificates/renewals')[1]['renewals']]
    RAW[lab] = (raw(base, f'/api/staff/certificates/renewals/{REN[0]}/photo', jar=jar), raw(base, f'/api/staff/certificates/renewals/{REN[0]}/photo', jar=AJ),
                raw(base, f'/api/staff/certificates/renewals/{REN[0]}/photo', jar=PJ)[0])
    # approve Ann's Food handler: the certificate's expiry, checked, photo, reminders start again
    r.append(S('POST', '/certificates/renewals/99999/approve', {}))
    r.append(S('POST', f'/certificates/renewals/{REN[0]}/approve', {}, j=AJ)[0])
    r.append(S('POST', f'/certificates/renewals/{REN[0]}/approve', {}))
    r.append(S('POST', f'/certificates/renewals/{REN[0]}/approve', {}))                             # already
    r.append(('cert after approve', q(lab, f"SELECT expires || ' ' || verified_by || ' ' || (CASE WHEN photo_version <> '0' THEN 1 ELSE 0 END) FROM certificates WHERE id = {ann_cert}") == f"{at(T, 365)} 1 1",
              q(lab, f"SELECT COUNT(*) FROM desk_alerts WHERE key LIKE 'cert:{ann_cert}:%'"), q(lab, f"SELECT COUNT(*) FROM assets WHERE key = 'cert:{ann_cert}'")))
    RAW[lab] += (raw(base, f'/api/staff/certificates/{ann_cert}/photo', jar=jar)[2] == RAW[lab][0][2],)
    # approve Ann's Alcohol server: a new certificate
    r.append(S('POST', f'/certificates/renewals/{REN[1]}/approve', {}))
    r.append([strip({k: v for k, v in c.items() if k not in ('daysLeft',)}) for c in C('GET', '/certificates', j=AJ)[1]['certificates']])
    # reject Pat's
    r.append(S('POST', f'/certificates/renewals/{REN[2]}/reject', {'reason': ' '}))
    r.append(S('POST', f'/certificates/renewals/{REN[2]}/reject', {'reason': 'The photo is blurry'}))
    r.append(S('POST', f'/certificates/renewals/{REN[2]}/approve', {}))
    r.append(S('GET', '/me/certificates/renewals', j=PJ))
    r.append(S('GET', '/me/certificates/renewals', j=AJ))
    r.append(S('GET', '/certificates/renewals'))
    r.append(('cert audit', audits('cert.renewal')))
    r.append(('pushes to the people', q(lab, f"SELECT COUNT(*) FROM push_held WHERE user_id = {uid['Kim Sample']}")))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
check('photos: same bytes, manager and owner see it, others not', RAW['node'][0][2] == RAW['go'][0][2] and RAW['node'][0][:2] == RAW['go'][0][:2] == (200, 'image/png')
      and RAW['node'][1][0] == RAW['go'][1][0] == 200 and RAW['node'][2] == RAW['go'][2] == 404, (RAW['node'][0][:2], RAW['go'][0][:2], RAW['node'][2], RAW['go'][2]))
check('approved photo is the certificate photo', RAW['node'][3] and RAW['go'][3])

n = res['node']
def find(label):
    for x in n:
        if isinstance(x, tuple) and x and x[0] == label: return x
check('quiet hours on', n[0] == 200)
check('save checks', n[3][0] == 400 and n[4] == (400, {'error': 'week: Pick the week to save'}) and n[5] == (400, {'error': 'That week has no shifts to save'}), (n[3], n[4], n[5]))
check('saved', n[6][0] == 200 and n[6][1] == {'name': 'Holiday week', 'count': 8}, n[6])
check('same name', n[7][0] == 409 and 'already a template called "holiday WEEK"' in n[7][1]['error'], n[7])
check('staff cannot', n[9] == 403, n[9])
tp = n[10][1]['templates']
check('list by name', [t['name'] for t in tp] == ['A quiet week', 'Holiday week'], tp)
hol = tp[1]
check('template shifts', [(s['weekday'], s['name'], s['time'], s['overnight'], s['note']) for s in hol['shifts']] == [
    ('Mon', 'Ann Sample', '9 am–5 pm', 0, 'Host'), ('Tue', 'Pat Example', '10 am–2 pm', 0, None), ('Wed', 'Ann Sample', '4–11 pm', 0, None),
    ('Thu', 'Kim Sample', '8 am–12:30 pm', 0, None), ('Thu', 'Ann Sample', '5–10 pm', 0, None), ('Fri', 'Lee Example', '12–6 pm', 0, None), ('Sat', 'Pat Example', '10 pm–2 am (next day)', 1, None),
    ('Sun', 'Kim Sample', '6–11 pm', 0, None)] and hol['people'] == 4 and hol['fromWeek'] == iso(W1), hol)
check('apply checks', n[11][0] == 400 and n[12] == (404, {'error': 'That template is not there any more'}), (n[11], n[12]))
p = n[13][1]
check('preview: skip reasons', [(x['name'], x['reason']) for x in p['skipped']] == [('Pat Example', 'Not available on Tuesdays'), ('Ann Sample', 'Has approved time off (Wedding)'),
    ('Kim Sample', 'Already has a shift starting then'), ('Lee Example', 'No longer on the team')], p['skipped'])
check('preview: shifts, overnight, cost, tell', p['copied'] == 4 and p['dryRun'] and p['toWeek'] == iso(W2) and p['template'] == 'Holiday week'
      and [x['day'] for x in p['shifts']] == [at(W2, 0), at(W2, 3), at(W2, 5), at(W2, 6)] and p['cost']['text'].startswith('This week would cost')
      and p['tellText'] == 'Ann, Pat and Kim each get one alert listing their own new shifts.', p)
check('preview saved nothing', n[14] == ('preview saved nothing', True, 0, None), n[14])
check('real: copy recorded', n[15][0] == 200 and n[15][2] and n[15][1]['tellText'] == 'Ann, Pat and Kim each got one alert listing their own new shifts.', n[15])
check('Kim told once', n[16] == ('alert to Kim', f'New shifts on the schedule | Your shifts for the week of {md(W2)}: Sun 6–11 pm | /my-shifts'), n[16])
check('again: all there', n[17][1]['copied'] == 0 and len(n[17][1]['skipped']) == 8, n[17])
c0 = n[18][1]['copies'][0]
check('recent copies', c0['text'] == f'Used the template "Holiday week" for the week of {md(W2)} (4 shifts)' and c0['canUndo'] and c0['undoable'] == 4 and c0['notified'] and c0['by'] == 'Owner'
      and c0['status'] == 'Undo takes off 4 shifts.', c0)
c1 = n[21][1]['copies'][0]
check('after changes', c1['undoable'] == 1 and c1['canUndo'] and c1['status'] == 'Undo takes off 1 shift (3 changed, started or already gone stay).', c1)
check('undo guards', n[22] == 403 and n[23] == (404, {'error': 'That copy is not there any more'}), (n[22], n[23]))
u = n[24][1]
check('undo keeps changed, gone and started', [(x['name'], x['day']) for x in u['removed']] == [('Kim Sample', at(W2, 6))] and [x['reason'] for x in u['kept']] == ['Already started', 'Changed since the copy', 'Already taken off the schedule']
      and u['text'] == 'Took 1 shift off the schedule; 3 stay.' and u['tellText'] == 'Kim got one alert listing their removed shifts.', u)
check('Kim told about the removed shift', n[25][1] == f'Shifts removed from the schedule | Taken off your schedule for the week of {md(W2)}: Sun 6–11 pm | /my-shifts', n[25])
check('undo only once', n[26] == (409, {'error': 'That copy was already undone'}), n[26])
check('list says undone', n[27][1]['copies'][0]['undone'] and n[27][1]['copies'][0]['status'] == 'Undone: 1 shift taken off, 3 kept.', n[27][1]['copies'][0])
check('copy-week preview has no copy', n[28][2] is None and n[28][1]['copied'] == 6, n[28])
check('copy-week recorded', n[29][2] and n[29][1]['copied'] == 6, n[29])
u2 = n[30][1]
check('undo copy-week', len(u2['removed']) == 6 and u2['kept'] == [] and u2['tellText'] == 'The copy sent no alerts, so nobody gets one now.' and u2['text'] == 'Took 6 shifts off the schedule.', u2)
check('no alert', n[31] == ('no alerts when the copy sent none', None), n[31])
p3 = n[33][1]
check('sunday weeks keep weekdays', [(x['day'], x['name']) for x in p3['shifts']][:2] == [(at(W4, -1), 'Kim Sample'), (at(W4, 0), 'Ann Sample')] and p3['toWeek'] == at(W4, -1), p3)
check('template delete', n[36] == (200, {'ok': True}) and n[37] == (404, {'error': 'That template is not there any more'}) and n[38] == ['Holiday week'], n[36:39])
check('schedule audit', 'schedule.template_save: Saved the week of' in n[39][1] and 'schedule.template_apply: Added 4 shifts from the template "Holiday week" to the week of' in n[39][1]
      and 'schedule.template_delete: Deleted the template "A quiet week"' in n[39][1] and n[39][2].startswith('schedule.copy_undo: Undid the copy into the week of'), n[39])
k = 42
check('renewal: needs a kind', n[k] == (400, {'error': 'Pick which certificate you renewed'}), n[k])
check('renewal: bad day', n[k + 1] == (400, {'error': 'expires: Pick the new expiry date'}), n[k + 1])
check('renewal: after today', n[k + 2] == (400, {'error': 'The new expiry date has to be after today'}), n[k + 2])
check('renewal: photo type', n[k + 3] == (400, {'error': 'Upload a photo or a PDF'}), n[k + 3])
check('renewal: no photo', n[k + 4] == (400, {'error': 'photo: Add a photo of the renewed certificate'}), n[k + 4])
check('renewal: kind too long', n[k + 5][0] == 400, n[k + 5])
check('renewal: not hers', n[k + 6] == (404, {'error': 'That certificate is not on file for you'}), n[k + 6])
check('renewal: sent', n[k + 7] == (200, {'kind': 'Food handler', 'text': 'Sent. A manager will check it and update your certificate.'}), n[k + 7])
check('renewal: one at a time', n[k + 8] == (409, {'error': 'You already sent a renewed Food handler. A manager will look at it soon.'}), n[k + 8])
check('managers told', n[k + 11][1] and n[k + 11][1].count('renewed certificate') == 3 and 'Ann Sample sent a renewed Food handler, good until' in n[k + 11][1], n[k + 11])
check('pending list', n[k + 12] == 403 and [(x['name'], x['kind'], x['oldExpires']) for x in n[k + 13][1]['renewals']] == [('Ann Sample', 'Food handler', at(T, -3)), ('Ann Sample', 'Alcohol server', None), ('Pat Example', 'Food handler', None)], n[k + 13])
check('needs you', [x['title'] for x in n[k + 14]] == ['Ann Sample sent a renewed Food handler', 'Ann Sample sent a renewed Alcohol server', 'Pat Example sent a renewed Food handler'], n[k + 14])
check('approve guards', n[k + 15] == (404, {'error': 'That renewal is not there any more'}) and n[k + 16] == 403 and n[k + 17][1]['text'] == f"Ann Sample's Food handler is now good until {at(T, 365)}."
      and n[k + 18] == (409, {'error': 'That renewal was already approved'}), n[k + 15:k + 19])
check('certificate updated, reminders reset, photo kept', n[k + 19] == ('cert after approve', True, 0, 1), n[k + 19])
check('new certificate for a kind not on file', sorted((c['kind'], c['expires'], c['verified_name']) for c in n[k + 21]) == [('Alcohol server', at(T, 700), 'Owner'), ('Food handler', at(T, 365), 'Owner')], n[k + 21])
check('reject needs a reason', n[k + 22] == (400, {'error': 'reason: Say why, so they know what to fix'}) and n[k + 23] == (200, {'ok': True, 'text': 'Pat gets an alert with your reason.'})
      and n[k + 24] == (409, {'error': 'That renewal was already rejected'}), n[k + 22:k + 25])
check('Pat sees why', [(x['status'], x['reason']) for x in n[k + 25][1]['renewals']] == [('rejected', 'The photo is blurry')], n[k + 25])
check('nothing pending', n[k + 27][1]['renewals'] == [], n[k + 27])
check('cert audit', n[k + 28][1].count('cert.renewal_send') == 3 and "cert.renewal_reject: Pat Example's Food handler: The photo is blurry" in n[k + 28][1], n[k + 28])
done()
