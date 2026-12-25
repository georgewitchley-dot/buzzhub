"""Round 59, lane B: copyweek.js vs copyweek.go, equipcare.js vs equipcare.go (with owner.js / owner.go).
1. Copying a week and using a template leave out shifts that start on a day the business is closed (office closures),
   with the reason "Closed that day (<reason>)"; an overnight shift starting the day before is kept.
2. Repair or replace: purchase price and day on equipment, repairs in the last 12 months, the replace hint
   (equipment_replace_pct, equipment_life_years) and one alert to owners per machine (POST /equipment/replace-check).
3. Warranty claims: open, change status, list, Needs you after 14 quiet days, warning after the warranty ended.
Alerts are seen through the owner's quiet hours (push_held keeps them)."""
import re, datetime, zoneinfo
from contractlib import *
from tablekit import sqlite, pg

JN, JG = '/tmp/jb17_n', '/tmp/jb17_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Ann Sample', 'staff', '7471'), ('Pat Example', 'staff', '7472'), ('Kim Sample', 'manager', '7473')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)

TODAY = call(N, 'GET', '/api/staff/shifts', jar=JN)[1]['today']
T = datetime.date.fromisoformat(TODAY)
iso = lambda d: d.isoformat()
at = lambda d, n: iso(d + datetime.timedelta(days=n))
THIS = T - datetime.timedelta(days=T.weekday())     # pay weeks start on Monday by default
SRC = THIS + datetime.timedelta(days=14)
TGT = THIS + datetime.timedelta(days=28)
TGT2 = THIS + datetime.timedelta(days=35)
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

IDS = ('id', 'user_id', 'userId', 'copyId', 'equipment_id', 'equipmentId', 'at', 'created_at', 'createdAt', 'updatedAt', 'replace_warned_at')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str): return re.sub(r'(eq-claim-|eq-replace-)\d+', r'\1N', v)
    return v

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    uid = {n: q(lab, f"SELECT id FROM users WHERE name = '{n}'") for n in ['Ann Sample', 'Pat Example', 'Kim Sample']}
    owner = q(lab, "SELECT id FROM users WHERE role = 'owner' ORDER BY id LIMIT 1")
    AJ, KJ = f'/tmp/jb17_{lab}_ann', f'/tmp/jb17_{lab}_kim'
    login(base, '7471', AJ); login(base, '7473', KJ)
    r.append(C('PUT', '/me/push-choices', QUIET)[0])
    held = lambda: q(lab, f"SELECT group_concat(title || ' | ' || body || ' | ' || url, ' || ') FROM (SELECT * FROM push_held WHERE user_id = {owner} ORDER BY id) x")
    clear = lambda: own(lab, f"DELETE FROM push_held WHERE user_id = {owner}")
    audits = lambda pre: q(lab, f"SELECT group_concat(action || ': ' || detail, ' || ') FROM (SELECT * FROM audit WHERE action LIKE '{pre}%' ORDER BY id) x")
    add = lambda who, d, s, e: C('POST', '/schedule', {'userId': uid[who], 'date': d, 'start': s, 'end': e})
    rows = lambda wk: ' || '.join(sorted((q(lab, f"SELECT group_concat(u.name || ' ' || s.start_local || '-' || s.end_local, ' || ') FROM schedule s JOIN users u ON u.id = s.user_id WHERE substr(s.start_local, 1, 10) >= '{iso(wk)}' AND substr(s.start_local, 1, 10) <= '{at(wk, 6)}'") or '').split(' || '), key=lambda x: x.split(' ', 2)[-1])) or None
    for n, c in [('Ann Sample', 1500), ('Pat Example', 1600), ('Kim Sample', 2000)]:
        own(lab, f"UPDATE users SET hourly_cents = {c} WHERE id = {uid[n]}")

    # ===== 1. copying skips closed days =====
    add('Ann Sample', at(SRC, 0), '09:00', '17:00')
    own(lab, f"INSERT INTO schedule (user_id, start_local, end_local) VALUES ({uid['Pat Example']}, '{at(SRC, 1)} 22:00', '{at(SRC, 2)} 06:00')")  # overnight
    add('Kim Sample', at(SRC, 2), '10:00', '14:00')
    add('Ann Sample', at(SRC, 2), '16:00', '20:00')
    add('Pat Example', at(SRC, 4), '12:00', '18:00')
    r.append(C('POST', '/office/closures', {'day': at(TGT, 2), 'reason': 'Staff party'})[0])
    r.append(C('POST', '/office/closures', {'day': at(TGT2, 0), 'reason': 'Holiday'})[0])
    r.append(S('POST', '/schedule/copy-week', {'from': iso(SRC), 'to': iso(TGT), 'dryRun': True}))
    r.append(('nothing saved by the preview', rows(TGT)))
    r.append(S('POST', '/schedule/copy-week', {'from': iso(SRC), 'to': iso(TGT), 'notify': False}))
    r.append(('copied rows', rows(TGT)))
    r.append(S('POST', '/schedule/templates', {'name': 'Party week', 'week': iso(SRC)}))
    TPL = q(lab, "SELECT id FROM schedule_templates WHERE name = 'Party week'")
    r.append(S('POST', f'/schedule/templates/{TPL}/apply', {'week': iso(TGT2), 'dryRun': True}))
    r.append(S('POST', f'/schedule/templates/{TPL}/apply', {'week': iso(TGT2), 'notify': False}))
    r.append(('template rows', rows(TGT2)))
    r.append(('copy audit', audits('schedule.copy')))

    # ===== 2. repair or replace =====
    r.append((st.get('equipment_replace_pct'), st.get('equipment_life_years')))
    r.append(C('PUT', '/settings', {'equipment_replace_pct': -1})[0])
    r.append(C('PUT', '/settings', {'equipment_life_years': 51})[0])
    r.append(C('PUT', '/settings', {'equipment_replace_pct': 'x'})[0])
    r.append(S('POST', '/equipment', {'name': 'Ice machine', 'vendor': 'Cool Air Repair', 'vendorPhone': '555-0100', 'warrantyUntil': at(T, 100), 'purchaseCents': 200000, 'purchasedOn': at(T, -3 * 365)}))
    r.append(S('POST', '/equipment', {'name': 'Fryer', 'purchaseCents': 150000, 'purchasedOn': at(T, -9 * 365 - 3)}))
    r.append(S('POST', '/equipment', {'name': 'Mixer'}))
    r.append(S('POST', '/equipment', {'name': 'Oven', 'purchaseCents': -5}))
    r.append(S('POST', '/equipment', {'name': 'Oven', 'purchasedOn': 'soon'}))
    eq = {n: q(lab, f"SELECT id FROM equipment WHERE name = '{n}'") for n in ['Ice machine', 'Fryer', 'Mixer']}
    ICE, FRY, MIX = eq['Ice machine'], eq['Fryer'], eq['Mixer']
    r.append(S('GET', '/equipment'))
    clear()
    r.append(S('POST', f'/equipment/{ICE}/events', {'kind': 'repair', 'notes': 'New pump', 'costCents': 60000}))
    r.append(S('POST', f'/equipment/{ICE}/events', {'kind': 'service', 'notes': 'Cleaned', 'costCents': 20000}))
    r.append(S('POST', f'/equipment/{ICE}/events', {'kind': 'note', 'notes': 'Noisy', 'costCents': 90000}))       # notes don't count
    own(lab, f"INSERT INTO equipment_events (equipment_id, kind, notes, cost_cents, status, at) VALUES ({ICE}, 'repair', 'Old fix', 99000, 'done', '2000-01-01 10:00:00')")  # older than 12 months
    r.append(S('POST', f'/equipment/{ICE}/events', {'kind': 'repair', 'notes': 'Ann tried', 'costCents': 50000}, j=AJ))  # staff cost is 0
    r.append(('no alert below 50%', held()))
    r.append(S('GET', f'/equipment/{ICE}'))
    r.append(S('POST', f'/equipment/{ICE}/events', {'kind': 'repair', 'notes': 'Compressor', 'costCents': 44000}))  # 124000 of 200000 = 62%
    r.append(('alert at 62%', held()))
    r.append(S('POST', f'/equipment/{ICE}/events', {'kind': 'repair', 'notes': 'Fan', 'costCents': 1000}))
    r.append(('told once', held()))
    r.append(S('POST', '/equipment/replace-check', {}, j=AJ)[0])
    r.append(S('POST', '/equipment/replace-check', {}, j=KJ))
    r.append(C('PUT', '/settings', {'equipment_life_years': 8})[0])
    clear()
    r.append(S('POST', '/equipment/replace-check', {}))                                       # the fryer is 9 years old
    r.append(('age alert', held()))
    r.append(S('POST', '/equipment/replace-check', {}))
    r.append(C('PUT', '/settings', {'equipment_replace_pct': 0})[0])
    r.append([(x['name'], x['repairs12mCents'], x['repairs12mCount'], x['replaceHint']) for x in C('GET', '/equipment')[1]])
    r.append(C('PUT', '/settings', {'equipment_replace_pct': 50, 'equipment_life_years': 0})[0])
    r.append(S('PUT', f'/equipment/{FRY}', {'name': 'Fryer', 'purchaseCents': None, 'purchasedOn': ''}))
    r.append([(x['name'], x['purchase_cents'], x['purchased_on'], x['replaceHint']) for x in C('GET', '/equipment')[1]])
    r.append(('replace audit', audits('equipment.replace')))

    # ===== 3. warranty claims =====
    clear()
    r.append(S('POST', f'/equipment/{ICE}/claims', {'issue': 'Not making ice', 'claimNumber': 'WC-1001', 'vendorContact': 'Cool Air Repair, Lee'}))
    r.append(S('POST', f'/equipment/{ICE}/claims', {'issue': 'x'}, j=AJ)[0])
    r.append(S('POST', f'/equipment/{ICE}/claims', {'issue': '  '}))
    r.append(S('POST', f'/equipment/{ICE}/claims', {'issue': 'Leak', 'openedOn': at(T, 1)}))
    r.append(S('POST', f'/equipment/{ICE}/claims', {'issue': 'Leak', 'openedOn': '2026-02-30'}))
    r.append(S('POST', f'/equipment/{ICE}/claims', {'issue': 'Leak', 'openedOn': at(T, -800)}))
    r.append(S('POST', '/equipment/99999/claims', {'issue': 'Leak'}))
    r.append(S('POST', f'/equipment/{FRY}/claims', {'issue': 'Thermostat'}))                   # no warranty on file
    r.append(C('PUT', f'/equipment/{MIX}', {'name': 'Mixer', 'warrantyUntil': at(T, -10)})[0])
    r.append(S('POST', f'/equipment/{MIX}/claims', {'issue': 'Gearbox', 'openedOn': at(T, -2)}))  # after it ended
    r.append(S('POST', f'/equipment/{ICE}/claims', {'issue': 'Door seal', 'openedOn': at(T, -16), 'vendorContact': 'Cool Air Repair'}))
    r.append(S('POST', f'/equipment/{MIX}/claims', {'issue': 'Bowl lift', 'openedOn': at(T, -20)}))
    needs = C('GET', '/command/autopilot')[1]['needs']
    r.append([strip(re.sub(r'^[^:]*:', '', n['id'])) for n in needs if 'eq-claim' in n['id']])
    r.append([strip({k: n[k] for k in ('severity', 'title', 'detail', 'path')}) for n in needs if 'eq-claim' in n['id']])
    r.append(S('GET', '/equipment/claims'))
    r.append(S('GET', '/equipment/claims?status=open'))
    r.append(S('GET', '/equipment/claims?status=active'))
    r.append(S('GET', '/equipment/claims?status=bogus'))
    r.append(S('GET', '/equipment/claims', j=AJ)[0])
    seal = q(lab, "SELECT id FROM equipment_claims WHERE issue = 'Door seal'")
    lift = q(lab, "SELECT id FROM equipment_claims WHERE issue = 'Bowl lift'")
    r.append(S('PUT', f'/equipment-claims/{seal}', {'status': 'waiting', 'note': 'They are sending a part'}))
    r.append(S('PUT', f'/equipment-claims/{seal}', {'status': 'approved', 'outcome': 'Seal replaced free', 'refundCents': 12500}))
    r.append(S('PUT', f'/equipment-claims/{seal}', {'status': 'closed'}))                    # keeps outcome, refund and note
    r.append(S('PUT', f'/equipment-claims/{seal}', {'status': 'closed', 'refundCents': None, 'note': ''}))
    r.append(S('PUT', f'/equipment-claims/{lift}', {'status': 'lost'}))
    r.append(S('PUT', f'/equipment-claims/{lift}', {'status': 'denied', 'refundCents': -1}))
    r.append(S('PUT', '/equipment-claims/99999', {'status': 'open'}))
    r.append(S('PUT', f'/equipment-claims/{lift}', {'status': 'denied'}, j=AJ)[0])
    r.append(S('GET', '/equipment/claims?status=closed'))
    needs = C('GET', '/command/autopilot')[1]['needs']
    r.append([strip(n['title']) for n in needs if 'eq-claim' in n['id']])
    r.append(S('GET', f'/equipment/{ICE}'))
    r.append(S('GET', f'/equipment/{MIX}', j=AJ))
    r.append([(x['name'], x['openClaims']) for x in C('GET', '/equipment')[1]])
    r.append(('claim audit', audits('equipment.claim')))
    r.append(('claim alerts', held()))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))

n = res['node']
def find(label):
    for x in n:
        if isinstance(x, tuple) and x and x[0] == label: return x
check('quiet hours on', n[0] == 200)
prev = [x for x in n if isinstance(x, tuple) and len(x) == 2 and isinstance(x[1], dict) and 'skipped' in x[1]]
sk = [s['reason'] for s in prev[0][1]['skipped']]
check('copy preview leaves out the closed day', sk.count('Closed that day (Staff party)') == 2 and prev[0][1]['copied'] == 3, prev[0][1])
check('overnight into the closed day is kept', f'{at(TGT, 1)} 22:00-{at(TGT, 2)} 06:00' in (find('copied rows')[1] or ''), find('copied rows'))
check('preview saved nothing', find('nothing saved by the preview')[1] is None)
tk = [s['reason'] for s in prev[2][1]['skipped']]
check('template leaves out the closed day', tk == ['Closed that day (Holiday)'] and prev[2][1]['copied'] == 4, prev[2][1])
check('defaults', ('50', '0') in n)
check('no alert below 50%', find('no alert below 50%')[1] is None)
a62 = find('alert at 62%')[1] or ''
check('alert at 62%', 'Repairs in the last 12 months cost $1,240, 62% of what it cost new. Think about replacing it.' in a62, a62)
check('told once', find('told once')[1] == a62)
check('age alert', 'Fryer' in (find('age alert')[1] or '') and '9 years old' in (find('age alert')[1] or ''), find('age alert'))
ca = find('claim audit')[1] or ''
check('claims audited', ca.count('equipment.claim_open') == 5 and ca.count('equipment.claim_update') == 4, ca)
done()
