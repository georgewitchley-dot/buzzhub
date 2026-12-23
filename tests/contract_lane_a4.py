"""Round 47 lane A4, Node vs Go:
 - pest control visit reminders: managers and owners are reminded once 7 days before the next visit is due, once when
   it becomes overdue, then at most once a week while overdue (POST /pest/reminders/check, pest_visit_reminders), and
   the Command Center's "Needs you" list shows it (GET /command/autopilot);
 - a "check again on" date on a manager's staff note (POST /watch-reports/staff/:id/notes followUpOn), the reminder on
   that day (POST /watch-reports/follow-ups/check, once per note), and done / dismiss
   (POST /watch-reports/notes/:id/follow-up);
 - a person's manager notes from the last 12 months for the pay review (GET /watch-reports/staff/:id/recent-notes),
   never for the person themself.
Data is written straight into the databases, as the other suites do."""
import re, datetime, os, json
from contractlib import *
from tablekit import *

JN, JG = '/tmp/j_la4_n', '/tmp/j_la4_g'
login(N, '8642', JN); login(G, '8642', JG)
STAFF = [('Ann Sample', 'staff', '7431'), ('Pat Example', 'manager', '7432'), ('Kim Sample', 'staff', '7434'), ('Lou Example', 'manager', '7435')]
for base, jar in [(N, JN), (G, JG)]:
    for name, role, pin in STAFF:
        call(base, 'POST', '/api/staff/users', {'name': name, 'role': role, 'pin': pin}, jar=jar)

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)

def col(lab, sql):
    if lab == 'node': return [str(list(x.values())[0]) for x in sqlite(sql)]
    v = pg(sql); return v.split('\n') if v else []

def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}')
IDS = ('id', 'userId', 'at')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
add = lambda d, n: (datetime.date.fromisoformat(d) + datetime.timedelta(days=n)).isoformat()
def month_back(d, n):
    y, m = int(d[:4]), int(d[5:7]); i = y * 12 + (m - 1) - n
    return f'{i // 12}-{i % 12 + 1:02d}'

res = {}
K = {'node': {}, 'go': {}}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    J = {}
    for name, role, pin in STAFF:
        J[name.split()[0]] = f'/tmp/j_la4_{lab}_{pin}'; login(base, pin, J[name.split()[0]])
    uid = {k: q(lab, f"SELECT id FROM users WHERE name LIKE '{k} %'") for k in ('Ann', 'Pat', 'Kim', 'Lou')}
    owner = q(lab, "SELECT id FROM users WHERE role = 'owner' ORDER BY id LIMIT 1")
    today = C('GET', '/watch-reports/returns')[1]['today']
    own(lab, f"INSERT INTO push_subs (user_id, endpoint, p256dh, auth) VALUES ({owner}, 'http://127.0.0.1:9/a4-{lab}', 'not-a-key', 'not-auth')")
    pest_need = lambda: [(x['severity'], x['title'], x['detail']) for x in C('GET', '/command/autopilot', j=J['Pat'])[1].get('needs', []) if x['id'].endswith(':pest-visit')]

    # ================= 1. pest control visit reminders =================
    own(lab, "DELETE FROM pest_visits"); own(lab, "DELETE FROM pest_visit_reminders")
    r.append(S('POST', '/pest/reminders/check', {}))                                   # nothing logged: nothing due
    r.append(C('POST', '/pest/reminders/check', {}, J['Ann'])[0])                       # managers only
    r.append(pest_need())
    st, v = C('POST', '/pest/visits', {'day': add(today, -20), 'company': 'Pest Pro Example', 'nextDue': add(today, 10)}, J['Pat'])
    r.append(st)
    r.append(S('POST', '/pest/reminders/check', {}))                                   # 10 days out: not yet
    r.append(pest_need())
    own(lab, f"UPDATE pest_visits SET next_due = '{add(today, 7)}'")
    v = S('POST', '/pest/reminders/check', {}, J['Pat'])                               # 7 days: the first reminder
    r.append(v); K[lab]['soon'] = (v[1]['sent'], v[1]['stage'])
    K[lab]['soon_again'] = S('POST', '/pest/reminders/check', {})[1]['sent']          # once
    r.append(K[lab]['soon_again'])
    r.append(pest_need())
    # The reminders remember each due date's stages; a date further on keeps its history (written here as if sent).
    def history(due, stages):
        own(lab, "DELETE FROM pest_visit_reminders")
        for stg in stages: own(lab, f"INSERT INTO pest_visit_reminders (due, stage, at) VALUES ('{due}', '{stg}', '2026-01-01 00:00:00')")
        own(lab, f"UPDATE pest_visits SET next_due = '{due}'")
    history(add(today, 1), ['soon'])
    r.append(S('POST', '/pest/reminders/check', {})[1]['sent'])                        # still "soon": no second one
    r.append(pest_need())
    history(today, ['soon'])
    r.append(pest_need())
    K[lab]['weekly'] = []
    for back, before in ((1, ['soon']), (3, ['soon', 'overdue-1']), (7, ['soon', 'overdue-1']), (8, ['soon', 'overdue-1']), (14, ['soon', 'overdue-1', 'overdue-2']),
                         (15, ['soon', 'overdue-1', 'overdue-2']), (30, [])):
        history(add(today, -back), before)
        v = S('POST', '/pest/reminders/check', {})[1]
        again = S('POST', '/pest/reminders/check', {})[1]['sent']
        r.append((back, v, again)); K[lab]['weekly'].append((back, v['sent'], v['stage'], again))
    r.append(pest_need())
    r.append(col(lab, "SELECT due || ' ' || stage FROM pest_visit_reminders ORDER BY due, stage"))
    # a new visit with a new due date starts over
    st, v = C('POST', '/pest/visits', {'day': today, 'company': 'Pest Pro Example', 'nextDue': add(today, 5)}, J['Pat'])
    r.append(st)
    r.append(S('POST', '/pest/reminders/check', {}))
    r.append(pest_need())
    st, v = C('POST', '/pest/visits', {'day': today, 'company': 'Pest Pro Example', 'nextDue': None}, J['Pat'])
    r.append(S('POST', '/pest/reminders/check', {}))                                   # no next date: nothing
    r.append(pest_need())
    r.append(S('GET', '/automations')[1]['jobs'] and [x for x in S('GET', '/automations')[1]['jobs'] if x.get('key') in ('pest-visit-reminders', 'staff-note-follow-ups')])

    # ================= 2. follow-up date on a staff note =================
    own(lab, "DELETE FROM staff_watch_notes")
    m0 = today[:7]
    base_note = lambda **k: {'month': m0, 'text': 'Talked about comps on Friday', **k}
    for bad in (today, add(today, 366), 'x', '2026-02-30', 5):
        r.append(C('POST', f"/watch-reports/staff/{uid['Ann']}/notes", base_note(followUpOn=bad), J['Pat']))
    st, n1 = C('POST', f"/watch-reports/staff/{uid['Ann']}/notes", base_note(followUpOn=add(today, 365), talkedOn=today), J['Pat'])
    r.append((st, strip(n1)))
    st, n2 = C('POST', f"/watch-reports/staff/{uid['Ann']}/notes", base_note(followUpOn=add(today, 1)), J['Pat'])
    r.append((st, strip(n2)))
    st, n3 = C('POST', f"/watch-reports/staff/{uid['Ann']}/notes", base_note(text='No follow-up here', followUpOn=None), J['Pat'])
    r.append((st, strip(n3)))
    st, n4 = C('POST', f"/watch-reports/staff/{uid['Kim']}/notes", base_note(followUpOn=add(today, 2)), J['Lou'])
    st, n5 = C('POST', f"/watch-reports/staff/{owner}/notes", base_note(followUpOn=add(today, 2)), J['Pat'])
    r.append(st)
    fu = K[lab]['fu'] = []
    v = S('POST', '/watch-reports/follow-ups/check', {}); r.append(v); fu.append(v[1]['sent'])       # nothing due yet
    own(lab, f"UPDATE staff_watch_notes SET follow_up_on = '{today}' WHERE id = {n2['id']}")
    v = S('POST', '/watch-reports/follow-ups/check', {}, J['Pat']); r.append(v); fu.append(v[1]['sent'])  # Pat's note: due today
    v = S('POST', '/watch-reports/follow-ups/check', {}); r.append(v); fu.append(v[1]['sent'])       # once
    r.append(S('GET', f"/watch-reports/staff/{uid['Ann']}/notes", None, J['Pat']))
    # the writer left: owners get it (but never the owner the note is about)
    own(lab, f"UPDATE staff_watch_notes SET follow_up_on = '{add(today, -2)}' WHERE id IN ({n4['id']}, {n5['id']})")
    own(lab, f"UPDATE users SET active = 0 WHERE id = {uid['Lou']}")
    v = S('POST', '/watch-reports/follow-ups/check', {}, J['Pat']); r.append(v); fu.append(v[1]['sent'])
    own(lab, f"UPDATE users SET active = 1 WHERE id = {uid['Lou']}")
    r.append(col(lab, "SELECT id || ' ' || CASE WHEN follow_up_sent_at IS NULL THEN 'no' ELSE 'yes' END FROM staff_watch_notes ORDER BY id") == col(lab, "SELECT id || ' ' || CASE WHEN follow_up_on <= '" + today + "' THEN 'yes' ELSE 'no' END FROM staff_watch_notes ORDER BY id"))
    # owner looks at notes about themself: none, and can't close one
    r.append(S('GET', f"/watch-reports/staff/{owner}/notes"))
    r.append(C('POST', f"/watch-reports/notes/{n5['id']}/follow-up", {'action': 'done'})[0])
    # done / dismiss
    r.append(C('POST', f"/watch-reports/notes/{n2['id']}/follow-up", {'action': 'done'}, J['Lou']))       # not the writer
    r.append(C('POST', f"/watch-reports/notes/{n2['id']}/follow-up", {'action': 'x'}, J['Pat']))
    r.append(C('POST', f"/watch-reports/notes/{n2['id']}/follow-up", {}, J['Pat']))
    r.append(C('POST', f"/watch-reports/notes/{n2['id']}/follow-up", {'action': 'done'}, J['Ann'])[0])    # staff
    r.append(S('POST', f"/watch-reports/notes/{n2['id']}/follow-up", {'action': 'done'}, J['Pat']))
    r.append(C('POST', f"/watch-reports/notes/{n2['id']}/follow-up", {'action': 'dismiss'}, J['Pat']))   # already closed
    r.append(C('POST', f"/watch-reports/notes/{n3['id']}/follow-up", {'action': 'done'}, J['Pat']))      # no date
    r.append(S('POST', f"/watch-reports/notes/{n1['id']}/follow-up", {'action': 'dismiss'}))             # the owner may
    r.append(C('POST', '/watch-reports/notes/999999/follow-up', {'action': 'done'}))
    r.append(S('POST', '/watch-reports/follow-ups/check', {}, J['Pat']))
    r.append(S('GET', f"/watch-reports/staff/{uid['Ann']}/notes", None, J['Pat']))
    r.append(S('GET', f"/watch-reports/staff/{uid['Kim']}/notes"))
    K[lab]['audit'] = col(lab, "SELECT action || ': ' || detail FROM audit WHERE action LIKE 'watch.note%' ORDER BY id")
    r.append(K[lab]['audit'])

    # ================= 3. notes at the pay review =================
    own(lab, f"INSERT INTO staff_watch_notes (user_id, month, text, created_by, created_at) VALUES ({uid['Ann']}, '{month_back(today, 11)}', 'Eleven months back', {uid['Pat']}, '2025-01-01 10:00:00')")
    own(lab, f"INSERT INTO staff_watch_notes (user_id, month, text, created_by, created_at) VALUES ({uid['Ann']}, '{month_back(today, 12)}', 'Too old', {uid['Pat']}, '2025-01-01 10:00:00')")
    own(lab, f"INSERT INTO staff_watch_notes (user_id, month, text, talked_on, created_by, created_at) VALUES ({uid['Pat']}, '{month_back(today, 1)}', 'About Pat', '{add(today, -20)}', {owner}, '2025-01-01 10:00:00')")
    v = S('GET', f"/watch-reports/staff/{uid['Ann']}/recent-notes")
    r.append(v)
    K[lab]['ann_recent'] = [x['text'] for x in v[1]['notes']]
    v = S('GET', f"/watch-reports/staff/{uid['Pat']}/recent-notes"); r.append(v)        # owner sees notes about Pat
    K[lab]['owner_pat'] = [x['text'] for x in v[1]['notes']]
    v = S('GET', f"/watch-reports/staff/{uid['Pat']}/recent-notes", None, J['Pat']); r.append(v)  # Pat never sees their own
    K[lab]['pat_self'] = (v[1]['self'], v[1]['notes'])
    r.append(S('GET', f"/watch-reports/staff/{owner}/recent-notes"))                     # the owner's own: nothing
    r.append(C('GET', f"/watch-reports/staff/{uid['Ann']}/recent-notes", None, J['Ann'])[0])
    r.append(S('GET', '/watch-reports/staff/999999/recent-notes'))
    own(lab, "DELETE FROM push_subs WHERE endpoint LIKE '%/a4-%'")

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, [x for x in zip(str(a).split(', '), str(b).split(', ')) if x[0] != x[1]][:4] or (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
n = res['node']; k = K['node']
if os.environ.get('A4_DUMP'): print(json.dumps(n, default=str, indent=None))
flat = json.dumps(n, default=str)
check('same check values', K['node'] == K['go'], (K['node'], K['go']))
check('first pest reminder 7 days out, once', k['soon'] == (1, 'soon') and k['soon_again'] == 0, k)
check('overdue: once, then weekly', k['weekly'] == [(1, 1, 'overdue-1', 0), (3, 0, 'overdue-1', 0), (7, 0, 'overdue-1', 0), (8, 1, 'overdue-2', 0),
      (14, 0, 'overdue-2', 0), (15, 1, 'overdue-3', 0), (30, 1, 'overdue-5', 0)], k['weekly'])
check('note text never in the audit', 'Talked about comps' not in json.dumps(k.get('audit')), k.get('audit'))
check('follow-up sent once, owners when the writer left', k.get('fu') == [0, 1, 0, 2], k.get('fu'))
check('Pat never sees notes about Pat', k.get('pat_self') == (True, []) and k.get('owner_pat') == ['About Pat'], (k.get('pat_self'), k.get('owner_pat')))
check('12 months only, newest first', k.get('ann_recent') == ['No follow-up here', 'Talked about comps on Friday', 'Talked about comps on Friday', 'Eleven months back'], k.get('ann_recent'))
done()
