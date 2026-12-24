"""Lane C round 5, Node vs Go: choose your own pushes (pushchoices.js vs pushchoices.go).
GET/PUT /api/staff/me/push-choices (managers and owners turn kinds of phone alerts off for themselves; safety and
security is always on), GET /api/staff/push-choices/preview?kind=|tag= (owners: who gets that kind, names only), the
kind of many alert tags (push-kinds.json), the audit entry, and pushes still going out (the extra filter in
pushToUsers) after kinds are turned off."""
from contractlib import *

JN, JG = '/tmp/jlc5_n', '/tmp/jlc5_g'
MN, MG = '/tmp/jlc5_mn', '/tmp/jlc5_mg'
SN, SG = '/tmp/jlc5_sn', '/tmp/jlc5_sg'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '6153'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Ann Sample', 'role': 'staff', 'pin': '6154'}, jar=jar)
login(N, '6153', MN); login(G, '6153', MG); login(N, '6154', SN); login(G, '6154', SG)

def both(method, path, body=None, jn=JN, jg=JG):
    return call(N, method, path, body, jar=jn), call(G, method, path, body, jar=jg)

def same(label, a, b):
    check(f'{label}: status {a[0]}', a[0] == b[0], (a, b))
    check(f'{label}: same answer', a[1] == b[1], (a[1], b[1]))

a, b = both('GET', '/api/staff/me/push-choices')
same('owner choices (all on)', a, b)
kinds = a[1]['kinds'] if a[0] == 200 else []
check('fixed list of kinds, every one on', len(kinds) >= 10 and all(k['on'] for k in kinds), kinds)
check('only safety and security is always on', [k['key'] for k in kinds if k['always']] == ['safety'], kinds)
check('there is an Other kind', any(k['key'] == 'other' and not k['always'] for k in kinds), kinds)
same('staff cannot see choices', *both('GET', '/api/staff/me/push-choices', jn=SN, jg=SG))
same('staff cannot change choices', *both('PUT', '/api/staff/me/push-choices', {'off': ['goal']}, jn=SN, jg=SG))
same('manager choices', *both('GET', '/api/staff/me/push-choices', jn=MN, jg=MG))

# validation
for label, body in [('no body', None), ('empty object', {}), ('off not a list', {'off': 'goal'}), ('off with a number', {'off': ['goal', 3]}),
                    ('unknown kind', {'off': ['goal', 'nope']}), ('always-on kind', {'off': ['safety']}), ('too many', {'off': ['goal'] * 31}),
                    ('null off', {'off': None})]:
    same(f'put {label}', *both('PUT', '/api/staff/me/push-choices', body))
check('nothing changed after bad requests', all(k['on'] for k in both('GET', '/api/staff/me/push-choices')[0][1]['kinds']), '')

def audits(base, jar):
    r = call(base, 'GET', '/api/staff/audit', jar=jar)[1]
    rows = r if isinstance(r, list) else r.get('entries', r.get('rows', []))
    return [(x.get('action'), x.get('detail')) for x in rows if x.get('action') == 'push.choices']

a, b = both('PUT', '/api/staff/me/push-choices', {'off': ['prices', 'goal', 'goal', 'notes']})
same('owner turns off sales goal, price changes and notes', a, b)
check('turned-off kinds show off, the rest on', a[0] == 200 and sorted(k['key'] for k in a[1]['kinds'] if not k['on']) == ['goal', 'notes', 'prices'], a)
an, ag = audits(N, JN), audits(G, JG)
check('audit entry identical', an[:1] == ag[:1] and an[:1] == [('push.choices', 'Off: Sales goal and daily numbers, Price changes, Staff notes follow-ups')], (an, ag))
same('same choices again', *both('PUT', '/api/staff/me/push-choices', {'off': ['goal', 'notes', 'prices']}))
check('no audit entry when nothing changed', len(audits(N, JN)) == len(an) and len(audits(G, JG)) == len(ag), (audits(N, JN), audits(G, JG)))
same('manager turns off send someone home', *both('PUT', '/api/staff/me/push-choices', {'off': ['sendhome']}, jn=MN, jg=MG))
same('owner choices after', *both('GET', '/api/staff/me/push-choices'))
same('manager choices after', *both('GET', '/api/staff/me/push-choices', jn=MN, jg=MG))

# who gets a kind (owners only, names only)
for q in ['kind=goal', 'kind=sendhome', 'kind=safety', 'kind=other', 'kind=stock', 'tag=price-result-12', 'tag=pest-4', 'tag=pest-due', 'tag=sendhome',
          'tag=goal-2026-12-23', 'tag=nope', 'tag=', 'kind=nope', 'kind=', '', 'kind=goal&tag=sendhome', 'tag=ot:3:2026-12-21', 'tag=watch-note-5']:
    same(f'preview {q or "(nothing)"}', *both('GET', f'/api/staff/push-choices/preview?{q}'))
a, b = both('GET', '/api/staff/push-choices/preview?kind=goal')
check('preview: owner who turned goal off is listed as off', a[0] == 200 and 'Pat Example' in a[1]['on'] and len(a[1]['off']) == 1 and 'Ann Sample' not in a[1]['on'] + a[1]['off'], a)
a, b = both('GET', '/api/staff/push-choices/preview?kind=sendhome')
check('preview: manager who turned send-home off is listed as off', a[0] == 200 and a[1]['off'] == ['Pat Example'], a)
a, b = both('GET', '/api/staff/push-choices/preview?tag=pest-9')
check('preview: a serious pest sighting reaches everyone', a[0] == 200 and a[1]['kind'] == 'safety' and a[1]['always'] and not a[1]['off'], a)
same('preview as manager (owners only)', *both('GET', '/api/staff/push-choices/preview?kind=goal', jn=MN, jg=MG))

# the kind of every sort of tag the servers send
TAGS = ['sendhome', 'labor', 'ot:3:2026-12-21', 'break:9', 'goal', 'goal-2026-12-23', 'pace', 'summary', 'weekly', 'insight-voids', 'review-ab12', 'review-reminder',
        'feedback', 'catfb-3', 'price-result-12', 'price-schedule', 'cost-4', 'pest-due', 'pest-3', 'ing-4', 'sub-2', 'stock-9', '86-3', 'auto-po', 'wine-1', 'keg-2',
        'tank-1', 'standing-4', 'ware-2', 'lots-2026-12-24', 'sold-out-early', 'contract-1', 'watch-note-3', 'staff-watch-month', 'logbook', 'binder-open-2',
        'schedule', 'team', 'swap', 'open-5', 'ts-2026-12-21-4', 'shoutout', 'training', 'tasting-3', 'pulse', 'cert-2', 'mycert-2', '/overtime-requests',
        'here-4', 'pass-4', 'fire-4-2', 'checkback-7', 'call-3', 'vip-3', 'late-3', 'area-Patio', 'table-4', 'slow-9', 'remake-Fries', 'rush', 'drv-4', 'drv-batch',
        'claim-3', 'void', 'refund', 'big-order', 'safe', 'cash-drop', 'drvcash-3', 'bank-3', 'bills', 'bill:3:2026-12-30', 'budget:2026-12-21:food', 'invoice',
        'chargeback', '/walkouts', 'cat-3', 'catering-hold', 'rooms', 'event-3', 'house', 'cool-soon:3:1', 'cool-check:3:2', 'cool-fail:3:1', 'tempdue-2', 'round:3:9',
        'round-problem-3', 'safety-4', 'safety-due', 'safety-exp', 'oil-2', 'line-3', 'eq-2', 'eqdown-2', 'equipment', 'upkeep', 'service-log', 'permit-3', 'gear',
        'security', 'badpin', 'device', 'test', 'gearcheck-late', 'gearcheck-4', 'recall-2', 'incident-5', 'plus', 'something-new', 'Goal', ' goal']
kn, kg = {}, {}
for t in TAGS:
    from urllib.parse import quote
    a, b = both('GET', f'/api/staff/push-choices/preview?tag={quote(t)}')
    kn[t], kg[t] = a[1].get('kind'), b[1].get('kind')
check('every tag gets the same kind on both servers', kn == kg, {t: (kn[t], kg[t]) for t in TAGS if kn[t] != kg[t]})
check('only unknown tags are Other', sorted(t for t in TAGS if kn[t] == 'other') == sorted([' goal', 'Goal', 'plus', 'something-new']), [t for t in TAGS if kn[t] == 'other'])
check('urgent tags are always on', all(kn[t] == 'safety' for t in ['security', 'badpin', 'device', 'pest-3', 'recall-2', 'incident-5', 'cool-fail:3:1', 'gearcheck-4']), kn)

# pushes still go out with kinds turned off (the filter in pushToUsers runs inside the request)
same('log note to read (a Staff notes push, turned off by the owner)', *both('POST', '/api/staff/logbook', {'kind': 'note', 'body': 'Read me', 'mustRead': True, 'audience': 'managers'}))
same('security test push (always on)', *both('POST', '/api/staff/security/push/test'))
same('manager log note', *both('POST', '/api/staff/logbook', {'kind': 'note', 'body': 'Read me too', 'mustRead': True, 'audience': 'all'}, jn=MN, jg=MG))

# everything back on
a, b = both('PUT', '/api/staff/me/push-choices', {'off': []})
same('all back on', a, b)
an, ag = audits(N, JN), audits(G, JG)
check('audit entry for all on identical', an[:1] == ag[:1] == [('push.choices', 'All alerts on')], (an[:2], ag[:2]))
res = {"kinds": kn}
done()
