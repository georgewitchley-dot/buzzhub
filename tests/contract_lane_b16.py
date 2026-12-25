"""Round 58, lane B: copyweek.js vs copyweek.go, shiftrules.js / schededit.go, desk.js / desk.go and certrenew.
1. Undoing a copy into a posted week logs each removal right away (schedule_changes, notice and predictability pay)
   like deleting one shift, but people only get the one "Shifts removed from the schedule" alert.
2. Templates on a schedule: PUT /schedule/templates/:id/auto, the "schedule templates" job (run now with
   POST /schedule/templates/auto-check), one preview alert two days before, never the same week twice, a week already
   filled by hand is skipped, Needs you when shifts were left out.
3. Certificate reminders (POST /certificates/reminders/check runs them now) link to the renewal form for that
   certificate, or say a renewal is waiting (and managers are not told again).
Alerts are seen through a manager's quiet hours (push_held keeps them)."""
import re, datetime, zoneinfo, base64
from contractlib import *
from tablekit import sqlite, pg

JN, JG = '/tmp/jb16_n', '/tmp/jb16_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Ann Sample', 'staff', '7361'), ('Pat Example', 'staff', '7362'), ('Kim Sample', 'manager', '7363')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)

TODAY = call(N, 'GET', '/api/staff/shifts', jar=JN)[1]['today']
T = datetime.date.fromisoformat(TODAY)
iso = lambda d: d.isoformat()
at = lambda d, n: iso(d + datetime.timedelta(days=n))
D = lambda n: T + datetime.timedelta(days=n)
THIS = T - datetime.timedelta(days=T.weekday())     # pay weeks start on Monday by default
W = THIS + datetime.timedelta(days=7)                 # next week: posted
SRC = THIS + datetime.timedelta(days=21)              # the week copied from
st = call(N, 'GET', '/api/staff/settings', jar=JN)[1]
NOW = datetime.datetime.now(zoneinfo.ZoneInfo(st.get('timezone') or 'America/New_York'))
hm = lambda mins: (NOW + datetime.timedelta(minutes=mins)).strftime('%H:%M')
QUIET = {'quietHours': {'on': True, 'start': hm(-120), 'end': hm(120)}}
PNG = 'data:image/png;base64,' + base64.b64encode(b'\x89PNG\r\n\x1a\n' + b'renewed-card' * 20).decode()
# part 2: the pay week starts on the weekday two days from today, so the next week starts in 2 days (preview day)
PWS_DOW = D(2).isoweekday() % 7
PWS = D(-5)                                           # this pay week then
A = D(9); B = D(16)                                   # 2 weeks ahead now, and the next one
FAR = D(37)                                           # the week the template is saved from (a pay week then)

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

IDS = ('id', 'user_id', 'userId', 'copyId', 'templateId', 'certificateId', 'at', 'createdAt', 'undoneAt', 'createdAt')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str): return re.sub(r'(template-auto-|renew=|sched-auto-|cert-|mycert-)\d+', r'\1N', v)
    return v

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    uid = {n: q(lab, f"SELECT id FROM users WHERE name = '{n}'") for n in ['Ann Sample', 'Pat Example', 'Kim Sample']}
    AJ, KJ = f'/tmp/jb16_{lab}_ann', f'/tmp/jb16_{lab}_kim'
    login(base, '7361', AJ); login(base, '7363', KJ)
    r.append(C('PUT', '/me/push-choices', QUIET, j=KJ)[0])
    held = lambda: q(lab, f"SELECT group_concat(title || ' | ' || body || ' | ' || url, ' || ') FROM (SELECT * FROM push_held WHERE user_id = {uid['Kim Sample']} ORDER BY id) x")
    clear = lambda: own(lab, f"DELETE FROM push_held WHERE user_id = {uid['Kim Sample']}")
    audits = lambda pre: q(lab, f"SELECT group_concat(action || ': ' || detail, ' || ') FROM (SELECT * FROM audit WHERE action LIKE '{pre}%' ORDER BY id) x")
    add = lambda who, d, s, e: C('POST', '/schedule', {'userId': uid[who], 'date': d, 'start': s, 'end': e})
    changes = lambda: q(lab, "SELECT group_concat(kind || ' ' || shift_day || ' ' || before_text || '>' || after_text || ' ' || CAST(ROUND(hours_delta * 100) AS INTEGER) || ' late ' || late || ' $' || premium_cents, ' || ') FROM (SELECT * FROM schedule_changes ORDER BY id) x")
    for n, c in [('Ann Sample', 1500), ('Pat Example', 1600), ('Kim Sample', 2000)]:
        own(lab, f"UPDATE users SET hourly_cents = {c} WHERE id = {uid[n]}")

    # ===== 1. undo logs a posted week's removals =====
    r.append(C('PUT', '/settings', {'fair_notice_days': 14, 'fair_premium_cents': 2500})[0])
    add('Ann Sample', at(W, 0), '09:00', '17:00')
    add('Ann Sample', at(SRC, 1), '10:00', '16:00')
    add('Kim Sample', at(SRC, 2), '08:00', '12:00')
    add('Pat Example', at(SRC, 4), '17:00', '22:00')
    r.append(S('POST', '/schedule-posts', {'weekStart': iso(W), 'confirm': True})[0])
    out = C('POST', '/schedule/copy-week', {'from': iso(SRC), 'to': iso(W)})
    r.append((out[0], out[1].get('copied')))
    COPY = out[1].get('copyId')
    r.append(S('GET', f'/fair-schedule?weekStart={iso(W)}')[1]['totals'])               # the check logs the added shifts
    clear()
    r.append(S('POST', f'/schedule/copies/{COPY}/undo', {}))                             # removals logged now, with pay
    r.append(('changes after undo', changes()))
    r.append(('one alert, no "Your schedule changed"', held()))
    r.append(S('GET', f'/fair-schedule?weekStart={iso(W)}')[1]['totals'])               # nothing logged twice
    # a single delete in the same week logs the same way (and does send its own alert)
    clear()
    r.append(S('DELETE', f"/schedule/{q(lab, f'''SELECT id FROM schedule WHERE user_id = {uid['Ann Sample']} AND start_local = '{at(W, 0)} 09:00' ''')}"))
    r.append(('changes after delete', changes()))
    # a copy into a week that isn't posted: nothing logged
    out = C('POST', '/schedule/copy-week', {'from': iso(SRC), 'to': at(SRC, 7), 'notify': False})
    r.append(S('POST', f"/schedule/copies/{out[1].get('copyId')}/undo", {}))
    r.append(C('PUT', '/settings', {'fair_notice_days': 0, 'fair_premium_cents': 0})[0])

    # ===== 2. templates on a schedule =====
    r.append(C('PUT', '/settings', {'payroll_week_start': PWS_DOW})[0])
    add('Ann Sample', at(FAR, 0), '07:00', '15:00')
    add('Kim Sample', at(FAR, 1), '07:00', '13:00')
    add('Pat Example', at(FAR, 3), '07:00', '12:00')
    add('Ann Sample', at(FAR, 5), '07:00', '11:00')
    r.append(S('POST', '/schedule/templates', {'name': 'Holiday week', 'week': iso(FAR)}))
    r.append(S('POST', '/schedule/templates', {'name': 'Quiet week', 'week': iso(FAR)}))
    TPL = q(lab, "SELECT id FROM schedule_templates WHERE name = 'Holiday week'")
    TPL2 = q(lab, "SELECT id FROM schedule_templates WHERE name = 'Quiet week'")
    r.append(S('PUT', f'/schedule/templates/{TPL}/auto', {'on': True, 'weeksAhead': 5}))      # 1-4
    r.append(S('PUT', f'/schedule/templates/{TPL}/auto', {'on': True, 'weeksAhead': 0}))
    r.append(S('PUT', f'/schedule/templates/{TPL}/auto', {'weeksAhead': 2}))                   # on is needed
    r.append(S('PUT', '/schedule/templates/99999/auto', {'on': True}))
    r.append(S('PUT', f'/schedule/templates/{TPL}/auto', {'on': True}, j=AJ)[0])               # staff can't
    r.append(S('POST', '/schedule/templates/auto-check', {}, j=AJ)[0])
    r.append(S('GET', '/schedule/templates'))                                                  # both off
    r.append(S('PUT', f'/schedule/templates/{TPL}/auto', {'on': True}))                         # default 2 weeks, alerts on
    # Pat has time off on the Thursday-ish day of week A: left out
    own(lab, f"INSERT INTO time_off (user_id, start_date, end_date, reason, status) VALUES ({uid['Pat Example']}, '{at(A, 3)}', '{at(A, 3)}', 'Trip', 'approved')")
    clear()
    r.append(S('POST', '/schedule/templates/auto-check', {}))                                  # applies to A, previews B
    r.append(('alerts after auto', held()))
    r.append(('rows in A', q(lab, f"SELECT COUNT(*) FROM schedule WHERE substr(start_local, 1, 10) >= '{iso(A)}' AND substr(start_local, 1, 10) <= '{at(A, 6)}'")))
    clear()
    r.append(S('POST', '/schedule/templates/auto-check', {}))                                  # nothing twice
    r.append(('no more alerts', held()))
    r.append(S('GET', '/schedule/templates'))
    needs = C('GET', '/command/autopilot')[1]['needs']
    r.append([strip(n) for n in needs if 'template-auto' in n['id']])
    cps = C('GET', '/schedule/copies')[1]['copies']
    r.append(strip(cps[0]))
    r.append(S('POST', f"/schedule/copies/{cps[0]['id']}/undo", {})[1]['text'])
    r.append(S('POST', '/schedule/templates/auto-check', {}))                                  # undone, still never again
    # a week already filled by hand is left alone
    r.append(S('POST', f'/schedule/templates/{TPL2}/apply', {'week': iso(D(2)), 'notify': False})[1]['copied'])
    r.append(S('PUT', f'/schedule/templates/{TPL2}/auto', {'on': True, 'weeksAhead': 1, 'notify': False}))
    r.append(S('POST', '/schedule/templates/auto-check', {}))
    r.append(('runs', q(lab, "SELECT group_concat(t.name || ' ' || r.week || ' ' || r.status || ' ' || r.added, ' || ') FROM (SELECT * FROM schedule_template_runs ORDER BY template_id, week) r JOIN schedule_templates t ON t.id = r.template_id")))
    r.append(S('PUT', f'/schedule/templates/{TPL}/auto', {'on': False}))
    r.append(S('GET', '/schedule/templates'))
    r.append(('template audit', audits('schedule.template_auto')))
    r.append(S('DELETE', f'/schedule/templates/{TPL2}'))
    r.append(('auto row gone', q(lab, f'SELECT COUNT(*) FROM schedule_template_auto WHERE template_id = {TPL2}')))
    r.append(C('PUT', '/settings', {'payroll_week_start': 1})[0])

    # ===== 3. certificate reminders =====
    r.append(C('POST', '/certificates', {'userId': uid['Kim Sample'], 'kind': 'Food handler', 'expires': at(T, 7)})[0])
    r.append(C('POST', '/certificates', {'userId': uid['Kim Sample'], 'kind': 'Alcohol server', 'expires': at(T, 30)})[0])
    r.append(C('POST', '/certificates', {'userId': uid['Ann Sample'], 'kind': 'Food handler', 'expires': TODAY})[0])
    r.append(C('POST', '/certificates', {'userId': uid['Pat Example'], 'kind': 'Allergen awareness', 'expires': at(T, -2)})[0])
    alc = q(lab, f"SELECT id FROM certificates WHERE user_id = {uid['Kim Sample']} AND kind = 'Alcohol server'")
    fh = q(lab, f"SELECT id FROM certificates WHERE user_id = {uid['Kim Sample']} AND kind = 'Food handler'")
    r.append(S('POST', '/me/certificates/renewal', {'certificateId': alc, 'expires': at(T, 700), 'photo': PNG}, j=KJ)[0])
    # Pat sent a renewal for a kind with no certificate id on file yet: still counts as waiting
    own(lab, f"INSERT INTO cert_renewals (user_id, certificate_id, kind, expires) VALUES ({uid['Pat Example']}, NULL, 'Allergen awareness', '{at(T, 300)}')")
    clear()
    r.append(S('POST', '/certificates/reminders/check', {}, j=AJ)[0])
    out = C('POST', '/certificates/reminders/check', {})
    r.append((out[0], strip(out[1])))
    ann = q(lab, f"SELECT id FROM certificates WHERE user_id = {uid['Ann Sample']}")
    r.append(('links', [x['person']['url'] for x in out[1]['sent']] == ['/certificates', f'/certificates?renew={ann}', f'/certificates?renew={fh}', '/certificates']))
    r.append(('reminder alerts', held()))
    r.append(S('POST', '/certificates/reminders/check', {}))                                  # once each
    r.append(('reminder keys', sorted(re.sub(r'\d+', 'N', k) for k in (q(lab, "SELECT group_concat(key, ',') FROM (SELECT key FROM desk_alerts WHERE key LIKE 'cert:%' ORDER BY key) x") or '').split(','))))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))

n = res['node']
def find(label):
    for x in n:
        if isinstance(x, tuple) and x and x[0] == label: return x
check('quiet hours on', n[0] == 200)
undo = [x for x in n if isinstance(x, tuple) and len(x) == 2 and isinstance(x[1], dict) and 'notice' in x[1] and 'removed' in x[1]]
check('undo of a posted week is logged with pay', undo and undo[0][1]['posted'] is True and undo[0][1]['premiumCents'] == 7500 and 'already posted' in (undo[0][1]['notice'] or ''), undo[:1])
check('undo of a week not posted logs nothing', len(undo) > 1 and undo[1][1]['posted'] is False and undo[1][1]['notice'] is None, undo[1:2])
ch = find('changes after undo')[1] or ''
check('three removals logged as late with pay', ch.count('removed') == 3 and ch.count('$2500') == 6, ch)
al = find('one alert, no "Your schedule changed"')[1] or ''
check('only the copy undo alert', 'Shifts removed from the schedule' in al and 'Your schedule changed' not in al, al)
cd = find('changes after delete')[1] or ''
check('delete logs one more removal', cd.count('removed') == 4, cd)
aa = find('alerts after auto')[1] or ''
check('auto: new shifts alert and one preview', 'New shifts on the schedule' in aa and aa.count('schedule template') == 1 and 'will be added to the week of' in aa, aa)
check('nothing twice', find('no more alerts')[1] is None, find('no more alerts'))
runs = find('runs')[1] or ''
check('runs: applied, previewed and by hand', 'applied' in runs and 'previewed' in runs and 'manual' in runs, runs)
check('links to the renewal form', find('links')[1] is True)
ra = find('reminder alerts')[1] or ''
check('waiting renewal: no manager alert for it', 'Your renewal is waiting for a manager to check' in ra and "Kim Sample's Alcohol server" not in ra and "Kim Sample's Food handler" in ra, ra)
done()
