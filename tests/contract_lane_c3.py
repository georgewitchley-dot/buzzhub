"""Lane C round 3, Node vs Go:
1. watchreports.js vs watchreports_notes.go: private manager notes on one person's month (add, list, delete), the
   notes count per month in GET /watch-reports/staff/:id/trend, nobody sees notes about themselves, audit without the text.
2. binder.js vs binder.go: the pest control section of the inspector binder (staff copy and the inspector's link),
   and summary.pestOpen."""
import re, datetime
from contractlib import *
from tablekit import *

JN, JG = '/tmp/jlc3_n', '/tmp/jlc3_g'
login(N, '8642', JN); login(G, '8642', JG)
STAFF = [('Ann Sample', 'staff', '5951'), ('Pat Example', 'staff', '5952'), ('Lee Example', 'manager', '5953'), ('Kim Example', 'manager', '5954')]
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in STAFF:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)

def own(lab, sql):
    if lab == 'node': return sqlite(sql)
    return pg(sql)
def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def rows(lab, sql):
    if lab == 'node': return [list(r.values()) for r in sqlite(sql)]
    out = pg(sql)
    return [[(int(x) if re.fullmatch(r'-?\d+', x) else x) for x in line.split('|')] for line in out.split('\n')] if out else []

DROP = {'id', 'at', 'userId', 'resolvedAt', 'expiresAt', 'created_at'}
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in DROP}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    return v
def add_days(d, n):
    return (datetime.date.fromisoformat(d) + datetime.timedelta(days=n)).isoformat()
def month_back(m, n):
    i = int(m[:4]) * 12 + int(m[5:7]) - 1 - n
    return f'{i // 12}-{i % 12 + 1:02d}'

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    J = {}
    for name, role, pin in STAFF:
        J[name.split()[0]] = f'/tmp/jlc3_{lab}_{pin}'; login(base, pin, J[name.split()[0]])
    uid = {n.split()[0]: q(lab, f"SELECT id FROM users WHERE name = '{n}'") for n, _, _ in STAFF}
    t = C('GET', f"/watch-reports/staff/{uid['Ann']}/trend?months=3")[1]
    today = t['to']; cur = today[:7]; prev = month_back(cur, 1); old = month_back(cur, 2)

    # ================= 1. manager notes =================
    A = f"/watch-reports/staff/{uid['Ann']}/notes"
    r.append(strip(C('POST', A, {'month': cur, 'text': '  Talked with Ann on the 3rd about comps; agreed to ask a manager first.  ', 'talkedOn': today})))
    r.append(strip(C('POST', A, {'month': prev, 'text': 'Reminded about the discount rules.'}, J['Lee'])))
    r.append(strip(C('POST', A, {'month': prev, 'text': 'Second note, same month.', 'talkedOn': None}, J['Kim'])))
    r.append(strip(C('POST', f"/watch-reports/staff/{uid['Lee']}/notes", {'month': old, 'text': 'Lee comped a lot of desserts.'})))   # owner about Lee
    r.append(strip(C('POST', f"/watch-reports/staff/{uid['Pat']}/notes", {'month': cur, 'text': 'Pat note by Lee.'}, J['Lee'])))
    # refused
    r.append(C('POST', f"/watch-reports/staff/{uid['Lee']}/notes", {'month': cur, 'text': 'About myself'}, J['Lee']))
    r.append(C('POST', A, {'month': cur, 'text': 'staff try'}, J['Ann'])[0])
    r.append(C('POST', f"/watch-reports/staff/{uid['Pat']}/notes", {'month': cur, 'text': 'staff try'}, J['Ann'])[0])
    for body in ({'month': 'abc', 'text': 'x'}, {'month': '2026-13', 'text': 'x'}, {'month': month_back(cur, -1), 'text': 'x'}, {'month': cur, 'text': '   '},
                 {'month': cur, 'text': 'x' * 1001}, {'month': cur, 'text': 'x', 'talkedOn': '2026-02-30'}, {'month': cur, 'text': 'x', 'talkedOn': add_days(today, 1)},
                 {'month': cur, 'text': 'x', 'talkedOn': ''}, {'month': cur, 'text': 5}, {'text': 'x'}, {}):
        r.append(C('POST', A, body))
    r.append(C('POST', '/watch-reports/staff/99999999/notes', {'month': cur, 'text': 'x'}))
    r.append(C('POST', '/watch-reports/staff/abc/notes', {'month': cur, 'text': 'x'}))
    r.append(strip(C('POST', A, {'month': cur, 'text': 'y' * 1000})))   # exactly 1000 is fine
    # lists: each asker sees "mine" and "canDelete" for themselves
    for who in (None, 'Lee', 'Kim'):
        r.append(strip(C('GET', A, j=J[who] if who else jar)))
    r.append(C('GET', A, j=J['Ann'])[0])
    r.append(strip(C('GET', f"/watch-reports/staff/{uid['Lee']}/notes", j=J['Lee'])))     # never about yourself
    r.append(strip(C('GET', f"/watch-reports/staff/{uid['Lee']}/notes")))                # the owner sees it
    r.append(strip(C('GET', '/watch-reports/staff/99999999/notes')))
    # notes count per month in the trend
    r.append([(m['month'] == cur, m['month'] == prev, m['notes']) for m in C('GET', f"/watch-reports/staff/{uid['Ann']}/trend?months=3")[1]['trend']])
    r.append([m['notes'] for m in C('GET', f"/watch-reports/staff/{uid['Lee']}/trend?months=3")[1]['trend']])
    r.append([m['notes'] for m in C('GET', f"/watch-reports/staff/{uid['Lee']}/trend?months=3", j=J['Lee'])[1]['trend']])
    r.append([m['notes'] for m in C('GET', f"/watch-reports/staff/{uid['Lee']}/trend?months=3", j=J['Kim'])[1]['trend']])
    # deleting
    nid = lambda text: q(lab, f"SELECT id FROM staff_watch_notes WHERE text = '{text}'")
    r.append(C('DELETE', f"/watch-reports/notes/{nid('Reminded about the discount rules.')}", j=J['Kim']))      # Lee's note: not Kim's
    r.append(C('DELETE', f"/watch-reports/notes/{nid('Lee comped a lot of desserts.')}", j=J['Lee']))           # about Lee: Lee can't see it
    r.append(C('DELETE', f"/watch-reports/notes/{nid('Pat note by Lee.')}", j=J['Ann'])[0])
    r.append(C('DELETE', f"/watch-reports/notes/{nid('Reminded about the discount rules.')}", j=J['Lee']))      # own note
    r.append(C('DELETE', f"/watch-reports/notes/{nid('Second note, same month.')}"))                            # owner deletes anyone's
    r.append(C('DELETE', '/watch-reports/notes/99999999'))
    r.append(C('DELETE', '/watch-reports/notes/abc'))
    r.append(strip(C('GET', A, j=J['Lee'])))
    r.append(rows(lab, "SELECT action, detail, user_name FROM audit WHERE action LIKE 'watch.note%' ORDER BY id"))

    # ================= 2. pest control in the inspector binder =================
    own(lab, "DELETE FROM pest_sightings"); own(lab, "DELETE FROM pest_visits")
    r.append(C('POST', '/pest/sightings', {'area': 'Dry storage', 'pest': 'mice', 'severity': 'medium', 'note': 'Droppings by the flour'}, J['Ann'])[0])
    r.append(C('POST', '/pest/sightings', {'area': 'Back door', 'pest': 'flies', 'day': add_days(today, -5)}, J['Pat'])[0])
    r.append(C('POST', '/pest/sightings', {'area': 'Walk-in', 'pest': 'cockroaches', 'severity': 'high', 'day': add_days(today, -60)}, J['Ann'])[0])  # old, still open
    r.append(C('POST', '/pest/sightings', {'area': 'Bar', 'pest': 'ants', 'day': add_days(today, -70)}, J['Pat'])[0])                                  # old, dealt with
    sid = lambda area: q(lab, f"SELECT id FROM pest_sightings WHERE area = '{area}'")
    r.append(C('POST', f"/pest/sightings/{sid('Back door')}/resolve", {'resolution': 'Fixed the door sweep, fly light serviced'}, J['Lee'])[0])
    r.append(C('POST', f"/pest/sightings/{sid('Bar')}/resolve", {'resolution': 'Bait set'}, J['Lee'])[0])
    r.append(strip(C('GET', '/inspector-binder?days=30')[1]['pest']))   # no visit yet
    r.append(C('POST', '/pest/visits', {'day': add_days(today, -100), 'company': 'Sample Pest Co', 'nextDue': add_days(today, -10)})[0])
    r.append(C('POST', '/pest/visits', {'day': add_days(today, -12), 'company': 'Sample Pest Co', 'technician': 'Pat Example', 'reportNo': 'R-1042',
                                          'findings': 'Activity in dry storage', 'treatments': 'Bait stations refilled, gel in walk-in', 'areas': 'Kitchen, storage',
                                          'nextDue': add_days(today, 18)}, J['Lee'])[0])
    for days in (30, 90):
        b = C('GET', f'/inspector-binder?days={days}')[1]
        r.append(strip({'summary': b['summary'], 'pest': b['pest']}))
    r.append(C('GET', '/inspector-binder?days=30', j=J['Ann'])[0])
    st, link = C('POST', '/inspector-binder/links', {'days': 90, 'validDays': 1})
    tok = link['token']
    st, pb = call(base, 'GET', f'/api/public/binder/{tok}')
    r.append((st, strip({'summary': pb['summary'], 'pest': pb['pest']})))
    # an overdue next visit
    own(lab, "UPDATE pest_visits SET next_due = '" + add_days(today, -1) + "' WHERE report_no = 'R-1042'")
    b = C('GET', '/inspector-binder?days=7')[1]
    r.append(strip({'summary': b['summary'], 'pest': b['pest']}))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))

R = res['node']
check('owner adds a note, text trimmed, talked-on kept', R[0][0] == 200 and R[0][1]['text'].startswith('Talked with Ann') and R[0][1]['talkedOn'] and R[0][1]['mine'] and R[0][1]['canDelete'], R[0])
check('a manager adds a note', R[1][0] == 200 and R[1][1]['by'] == 'Lee Example' and R[1][1]['talkedOn'] is None, R[1])
check('no note about yourself', R[5] == (400, {'error': "You can't add a note about yourself"}), R[5])
check('staff cannot add notes', R[6] == 403 and R[7] == 403, R[6:8])
bad = R[8:19]
check('bad month refused', bad[0][1]['error'].endswith('Pick a month') and bad[1][0] == 400, bad[:2])
check('next month refused', bad[2] == (400, {'error': 'That month has not started yet'}), bad[2])
check('empty note refused', bad[3][1]['error'].endswith('Write a note'), bad[3])
check('over 1000 characters refused', bad[4][0] == 400, bad[4])
check('bad and future talked-on dates refused', bad[5][1]['error'].endswith('Pick a valid date') and bad[6] == (400, {'error': 'That date is in the future'}), bad[5:7])
check('unknown person 404, bad id 400', R[19][0] == 404 and R[20][0] == 400, R[19:21])
check('exactly 1000 characters is fine', R[21][0] == 200, R[21][0])
own_list, lee_list, kim_list = R[22][1], R[23][1], R[24][1]
check('owner sees all four notes about Ann, newest month first', [n['month'] for n in own_list['notes']] == sorted([n['month'] for n in own_list['notes']], reverse=True) and len(own_list['notes']) == 4, own_list)
check('owner can delete any note', all(n['canDelete'] for n in own_list['notes']), own_list)
check('Kim can delete only her own', [n['canDelete'] for n in kim_list['notes']] == [n['by'] == 'Kim Example' for n in kim_list['notes']], kim_list)
check('staff cannot list notes', R[25] == 403, R[25])
check('Lee never sees notes about Lee', R[26][1]['notes'] == [] and R[26][1]['canAdd'] is False, R[26])
check('the owner sees the note about Lee', len(R[27][1]['notes']) == 1, R[27])
check('trend: notes per month', [x[2] for x in R[29] if x[0]] == [2] and [x[2] for x in R[29] if x[1]] == [2], R[29])
check('trend: Lee sees no counts on his own months', R[31] == [0, 0, 0] and R[30] == [1, 0, 0] and R[32] == [1, 0, 0], R[30:33])
check("a manager cannot delete another manager's note", R[33][0] == 403, R[33])
check('a note about yourself is not found for you', R[34][0] == 404, R[34])
check('staff cannot delete', R[35] == 403, R[35])
check('own note and owner deletes', R[36] == (200, {'ok': True}) and R[37] == (200, {'ok': True}), R[36:38])
aud = R[41]
check('audit: adds and deletes, no note text', [a[0] for a in aud].count('watch.note') == 6 and [a[0] for a in aud].count('watch.note_delete') == 2
      and all('comps' not in (a[1] or '') and 'Reminded' not in (a[1] or '') for a in aud), aud)
p0 = R[48]
check('binder before any visit: no last visit', p0['lastVisit'] is None and p0['visits'] == [], p0)
b30 = R[51]
check('pestOpen counts every open sighting', b30['summary']['pestOpen'] == 2, b30['summary'])
check('30 days: period sightings plus the old open one, oldest first', [s['area'] for s in b30['pest']['sightings']] == ['Walk-in', 'Back door', 'Dry storage'], b30['pest']['sightings'])
check('last visit with report, treatments and next due', b30['pest']['lastVisit']['reportNo'] == 'R-1042' and b30['pest']['overdue'] is False and b30['pest']['daysToNext'] == 18, b30['pest'])
check('resolved sighting shows what was done and by whom', [s for s in b30['pest']['sightings'] if s['area'] == 'Back door'][0]['resolvedBy'] == 'Lee Example', b30['pest'])
b90 = R[52]
check('90 days: the dealt-with old one too; the visit 100 days ago is outside the period', len(b90['pest']['sightings']) == 4 and len(b90['pest']['visits']) == 1, b90['pest'])
check('staff cannot open the binder', R[53] == 403, R[53])
pub = R[54][1]['pest']
check('inspector copy: short names only', {s['by'] for s in pub['sightings']} == {'Ann S.', 'Pat E.'} and pub['lastVisit']['technician'] == 'Pat E.', pub)
check('inspector copy: no ids', 'id' not in str(list(pub['sightings'][0].keys())), pub['sightings'][0])
check('overdue visit', R[55]['pest']['overdue'] is True and R[55]['pest']['daysToNext'] == -1, R[55]['pest'])
done()
