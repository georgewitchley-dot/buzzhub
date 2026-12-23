"""binder.js + lockchange.js vs binder.go + lockchange.go (round 44): read-only inspector links to the binder (hashed
token, expiry, turn off, public copy without private details, photos only through a working link) and the lock change
follow-up (a key, fob or alarm code that went missing opens a task; managers mark it done; late ones in "Needs you")."""
import re, json, base64, datetime, secrets
from contractlib import *
from tablekit import *

JN, JG = '/tmp/j44b2_n', '/tmp/j44b2_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in [('Ann Sample', 'staff', '6931'), ('Pat Example', 'manager', '6932'), ('Lee Tester', 'staff', '6933')]:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)
JAR = {}
for lab, base in [('node', N), ('go', G)]:
    for who, pin in [('ann', '6931'), ('pat', '6932')]:
        JAR[(lab, who)] = f'/tmp/j44b2_{lab}_{who}'; login(base, pin, JAR[(lab, who)])

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
IDS = ('id', 'eventId', 'loanId', 'gearId', 'userId', 'token', 'link')
def strip(v, tok=None):
    if isinstance(v, dict): return {k: strip(x, tok) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x, tok) for x in v]
    if isinstance(v, str):
        if TS.match(v): return 'TS'
        if tok: v = v.replace(tok, 'TOKEN')
        return re.sub(r'\?v=\d+$', '?v=V', re.sub(r'/(service|cert|certificates)/\d+', r'/\1/N', v))
    return v
def keys_of(v, out=None):
    out = set() if out is None else out
    if isinstance(v, dict):
        for k, x in v.items(): out.add(k); keys_of(x, out)
    elif isinstance(v, list):
        for x in v: keys_of(x, out)
    return out
ago = lambda days: (datetime.datetime.now(datetime.UTC).replace(tzinfo=None) - datetime.timedelta(days=days)).strftime('%Y-%m-%d %H:%M:%S')
JPEG = 'data:image/jpeg;base64,' + base64.b64encode(b'\xff\xd8\xff\xe0' + b'binder-test' * 5).decode()
PNG = 'data:image/png;base64,' + base64.b64encode(b'\x89PNG\r\n\x1a\nbinder-cert').decode()

GETS = ['/api/staff/inspector-binder/links', '/api/staff/office/lock-changes', '/api/staff/inspector-binder?days=14']
for p in GETS: same_get(p, JN, JG)

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    P = lambda p, tok=None: (lambda x: (x[0], strip(x[1], tok)))(call(base, 'GET', p))
    aj, pj = JAR[(lab, 'ann')], JAR[(lab, 'pat')]
    ann = q(lab, "SELECT id FROM users WHERE name = 'Ann Sample'"); pat = q(lab, "SELECT id FROM users WHERE name = 'Pat Example'"); lee = q(lab, "SELECT id FROM users WHERE name = 'Lee Tester'")

    # ---- things for the binder
    C('POST', '/required-services/setup', {})
    hood = q(lab, "SELECT id FROM equipment WHERE required_kind = 'hood'")
    C('PUT', f'/equipment/{hood}', {'name': 'Hood', 'vendor': 'Clean Hoods Co', 'vendorPhone': '555-0100'})
    r.append(C('POST', f'/equipment/{hood}/events', {'kind': 'service', 'notes': 'Hood cleaned', 'certNumber': 'HC-77', 'photo': JPEG}, pj)[0])
    old_ev = q(lab, "SELECT MIN(id) FROM equipment_events")
    C('POST', '/office/permits', {'name': 'Health permit', 'kind': 'permit', 'number': 'HP-1', 'issuer': 'County health', 'expiresOn': '2030-01-01', 'costCents': 45000, 'notes': 'Paid by card ending 4242'})
    g1 = C('POST', '/safety-gear', {'name': 'Kitchen extinguisher', 'kind': 'extinguisher', 'location': 'Kitchen', 'notes': 'Private note'})[1]['id']
    C('POST', f'/safety-gear/{g1}/check', {'ok': False, 'note': 'Pin missing'}, aj)
    C('POST', '/temp-units', {'name': 'Line fridge', 'min': 33, 'max': 41, 'scale': 'F'})
    u1 = q(lab, "SELECT id FROM temp_units WHERE name = 'Line fridge'")
    C('POST', f'/temps/{u1}', {'value': 38}, aj)
    C('POST', f'/temps/{u1}', {'value': 47, 'corrective': 'Moved food to the walk-in'}, pj)
    own(lab, f"INSERT INTO temp_logs (unit_id, value, ok, user_id, at) VALUES ({u1}, 40, 1, {lee}, '{ago(20)}')")
    c1 = C('POST', '/certificates', {'userId': ann, 'kind': 'Food handler', 'number': 'FH-1', 'expires': '2031-05-01'})[1]['id']
    c2 = C('POST', '/certificates', {'userId': pat, 'kind': 'Food protection manager', 'number': 'FPM-9'})[1]['id']
    r.append(C('PUT', f'/certificates/{c1}/photo', {'dataUrl': PNG})[0])

    # ---- share links: who, checks
    r.append(S('GET', '/inspector-binder/links'))
    r.append(S('GET', '/inspector-binder/links', j=aj)[0])
    r.append(S('POST', '/inspector-binder/links', {}, aj)[0])
    for body in [{'validDays': 0}, {'validDays': 31}, {'days': 0}, {'days': 366}, {'days': 'x'}, {'validDays': 2.5}]:
        r.append(S('POST', '/inspector-binder/links', body))
    st, a = C('POST', '/inspector-binder/links', {})
    tok = a['token']
    r.append((st, sorted(a), a['days'], bool(re.fullmatch(r'[A-Za-z0-9_-]{43}', tok)), a['link'].endswith('/inspect/' + tok)))
    r.append(q(lab, "SELECT COUNT(*) FROM binder_links WHERE token_hash = '%s'" % tok) == 0)  # never stored as is
    r.append(len(q(lab, "SELECT token_hash FROM binder_links ORDER BY id DESC LIMIT 1")))
    st, b7 = C('POST', '/inspector-binder/links', {'days': 14, 'validDays': 1}, pj)
    tok7 = b7['token']
    r.append((st, b7['days']))
    r.append(S('GET', '/inspector-binder/links'))

    # ---- the public copy
    st, pub = call(base, 'GET', f'/api/public/binder/{tok}')
    r.append((st, strip(pub, tok)))
    ks = keys_of(pub)
    r.append(sorted(ks & {'id', 'vendorPhone', 'byName', 'eventId', 'cost_cents', 'notes', 'unitId', 'userId', 'hasPhoto'}))
    r.append([c['name'] for c in pub['certificates']] + [x['by'] for x in pub['temps']['readings']] + [g['lastCheck']['by'] for g in pub['safety'] if g['lastCheck']])
    r.append(json.dumps(pub).count('555-0100') + json.dumps(pub).count('4242'))
    r.append(P(f'/api/public/binder/{tok7}', tok7))
    r.append(P(f'/api/public/binder/{tok7}?l=main', tok7)[0])
    # photos only through a working link and only what the binder shows
    sp = pub['services'][[s['name'] for s in pub['services']].index('Hood')]['lastCertificate']['photo']
    cp = [c['photo'] for c in pub['certificates'] if c['photo']][0]
    r.append((strip(sp, tok), strip(cp, tok)))
    r.append(raw(base, sp))
    r.append(raw(base, cp))
    ev = q(lab, f"SELECT MAX(id) FROM equipment_events WHERE equipment_id = {hood}")
    r.append(call(base, 'GET', f'/api/public/binder/{tok}/service/{ev}')[0])
    r.append(call(base, 'GET', f'/api/public/binder/{tok}/service/{old_ev}')[0] if old_ev != ev else 404)
    r.append(call(base, 'GET', f'/api/public/binder/{tok}/service/{ev + 1000}'))
    r.append(call(base, 'GET', f'/api/public/binder/{tok}/service/abc'))
    r.append(call(base, 'GET', f'/api/public/binder/{tok}/service/1e3'))
    r.append(call(base, 'GET', f'/api/public/binder/{tok}/cert/{c2}'))
    r.append(call(base, 'GET', f'/api/public/binder/{tok}/cert/{c1}')[0])
    # unknown, badly formed and look-alike tokens all get the same answer
    for bad in [secrets.token_urlsafe(32), 'abc', tok[:-1], tok + 'A', tok.upper() if tok.upper() != tok else tok.lower()]:
        r.append(call(base, 'GET', f'/api/public/binder/{bad}'))
        r.append(call(base, 'GET', f'/api/public/binder/{bad}/cert/{c1}'))
    r.append(call(base, 'GET', f'/api/public/binder/{tok}', csrf=False)[0])
    d = C('GET', '/inspector-binder/links')[1]
    r.append([(x['days'], x['views'], x['by'], x['lastViewedAt'] is not None) for x in d])

    # ---- turn off, expire
    lid = [x['id'] for x in d if x['days'] == 14][0]
    r.append(S('DELETE', f'/inspector-binder/links/{lid}', j=aj)[0])
    r.append(S('DELETE', f'/inspector-binder/links/{lid}'))
    r.append(S('DELETE', f'/inspector-binder/links/{lid}'))
    r.append(S('DELETE', '/inspector-binder/links/99999999'))
    r.append(S('DELETE', '/inspector-binder/links/abc'))
    r.append(call(base, 'GET', f'/api/public/binder/{tok7}'))
    own(lab, f"UPDATE binder_links SET expires_at = '{ago(0.01)}' WHERE id = (SELECT MIN(id) FROM binder_links)")
    r.append(call(base, 'GET', f'/api/public/binder/{tok}'))
    r.append(call(base, 'GET', sp.split('?')[0]))
    r.append(call(base, 'GET', cp.split('?')[0]))
    r.append(S('DELETE', f"/inspector-binder/links/{q(lab, 'SELECT MIN(id) FROM binder_links')}"))
    r.append(S('GET', '/inspector-binder/links'))
    r.append([q(lab, f"SELECT COUNT(*) FROM audit WHERE action = '{x}'") for x in ('binder.share', 'binder.unshare')])
    r.append(S('GET', '/inspector-binder?days=14')[1]['certificates'])

    # ---- lock changes
    kinds = [('Front door key', 'key', ann), ('Walk-in fob', 'fob', ann), ('Radio 2', 'radio', ann), ('Back door key', 'key', ann),
             ('Front panel', 'alarm_code', pat), ('Office key', 'key', pat), ('Side door key', 'key', lee)]
    gid = {}
    for name, kind, u in kinds:
        gid[name] = C('POST', '/office/gear', {'name': name, 'kind': kind})[1]['id']
        C('POST', f"/office/gear/{gid[name]}/out", {'userId': u})
    loan = lambda name: q(lab, f"SELECT id FROM gear_loans WHERE gear_id = {gid[name]} AND back_at IS NULL")
    r.append(S('GET', '/office/lock-changes'))
    r.append(S('GET', '/office/lock-changes', j=aj)[0])
    C('POST', '/office/gear/checkin', {})
    r.append(S('POST', f"/office/gear/loans/{loan('Walk-in fob')}/answer", {'have': False}, aj))
    r.append(S('POST', f"/office/gear/loans/{loan('Front door key')}/answer", {'have': True}, aj))
    # a manager marks things lost
    r.append(S('POST', f"/office/gear/loans/{loan('Radio 2')}/lost", {}, aj)[0])
    r.append(S('POST', f"/office/gear/loans/{loan('Radio 2')}/lost", {}, pj))
    r.append(S('POST', f"/office/gear/loans/{loan('Back door key')}/lost", {}))
    r.append(S('POST', f"/office/gear/loans/{loan('Back door key')}/lost", {}))
    r.append(S('POST', '/office/gear/loans/99999999/lost', {}))
    r.append(S('POST', '/office/gear/loans/abc/lost', {}))
    fk = loan('Front door key'); C('POST', f"/office/gear/{gid['Front door key']}/back", {})
    r.append(S('POST', f'/office/gear/loans/{fk}/lost', {}))
    # turned off still holding a key and a code
    r.append(S('PUT', f'/users/{pat}', {'active': False}))
    r.append(S('PUT', f'/users/{pat}', {'active': False})[1])
    d = C('GET', '/office/lock-changes')[1]
    r.append(strip(d))
    r.append([(x['name'], x['task'], x['reason'], x['holder'], x['late']) for x in d['open']])
    # "They still have it" closes the task without a change
    r.append(S('POST', f"/office/gear/loans/{loan('Walk-in fob')}/clear", {}))
    # late ones show in Needs you
    own(lab, f"UPDATE lock_changes SET opened_at = '{ago(8)}' WHERE gear_id IN ({gid['Back door key']}, {gid['Front panel']})")
    d = C('GET', '/office/lock-changes')[1]
    r.append((d['counts'], [(x['name'], x['daysOpen'], x['late']) for x in d['open']]))
    needs = C('GET', '/command/autopilot')[1]['needs']
    r.append([{k: v for k, v in strip(n).items() if k != 'at'} for n in needs if 'lock-changes' in n['id']])
    ids = {x['name']: x['id'] for x in d['open']}
    bk = ids['Back door key']
    for body in [{'doneOn': '2999-01-01'}, {'doneOn': 'soon'}, {'costCents': -1}, {'costCents': 1.5}, {'vendor': 'x' * 81}, {'note': 'y' * 301}]:
        r.append(S('POST', f'/office/lock-changes/{bk}/done', body))
    r.append(S('POST', f'/office/lock-changes/{bk}/done', {}, aj)[0])
    r.append(S('POST', f'/office/lock-changes/{bk}/done', {'costCents': 18500, 'vendor': '  Quick Locksmith  ', 'note': 'New cylinder, 4 keys cut'}))
    r.append(S('POST', f'/office/lock-changes/{bk}/done', {}))
    r.append(S('POST', f'/office/lock-changes/{bk}/skip', {}))
    r.append(S('POST', '/office/lock-changes/99999999/done', {}))
    r.append(S('POST', f"/office/lock-changes/{ids['Front panel']}/done", {'doneOn': '2024-02-03'}))
    r.append(S('POST', f"/office/lock-changes/{ids['Office key']}/skip", {'note': 'Found it in the office'}))
    r.append(S('POST', f"/office/lock-changes/{ids['Office key']}/skip", {}))
    d = C('GET', '/office/lock-changes')[1]
    r.append(strip(d))
    r.append([(x['name'], x['status'], x['doneOn'] if x['doneOn'] != q(lab, "SELECT MAX(done_on) FROM lock_changes WHERE status = 'done' AND done_on <> '2024-02-03'") else 'TODAY', x['costCents'], x['vendor'], x['note'], x['doneBy']) for x in d['done']])
    needs = C('GET', '/command/autopilot')[1]['needs']
    r.append([{k: v for k, v in strip(n).items() if k != 'at'} for n in needs if 'lock-changes' in n['id']])
    r.append([q(lab, f"SELECT COUNT(*) FROM audit WHERE action = '{x}'") for x in ('lock.done', 'lock.skip', 'gear.lost', 'gear.checkin_gone')])
    r.append(q(lab, "SELECT COUNT(*) FROM lock_changes"))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
