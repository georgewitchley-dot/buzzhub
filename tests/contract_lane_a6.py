"""Lane A round 6, Node vs Go: quiet hours for phone alerts (pushchoices.js / quiethours.go).
GET/PUT /api/staff/me/push-choices with quietHours {on, start, end}, quietNow and the held list; DELETE
/api/staff/me/push-held. During quiet hours alerts to that manager or owner are kept (one per tag, the newest) instead
of sent, except safety and security; turning quiet hours off (or the 15-minute job) sends them as one summary and marks
them sent. Audit entries push.quiet and push.held.clear."""
import datetime, zoneinfo
from contractlib import *

JN, JG = '/tmp/jla6_n', '/tmp/jla6_g'
MN, MG = '/tmp/jla6_mn', '/tmp/jla6_mg'
SN, SG = '/tmp/jla6_sn', '/tmp/jla6_sg'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '6153'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Ann Sample', 'role': 'staff', 'pin': '6154'}, jar=jar)
login(N, '6153', MN); login(G, '6153', MG); login(N, '6154', SN); login(G, '6154', SG)

def both(method, path, body=None, jn=JN, jg=JG):
    return call(N, method, path, body, jar=jn), call(G, method, path, body, jar=jg)

def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k != 'at'}
    if isinstance(v, list): return [strip(x) for x in v]
    return v

def same(label, a, b):
    check(f'{label}: status {a[0]}', a[0] == b[0], (a, b))
    check(f'{label}: same answer', strip(a[1]) == strip(b[1]), (a[1], b[1]))
    return a

def audits(base, jar, action):
    r = call(base, 'GET', '/api/staff/audit', jar=jar)[1]
    rows = r if isinstance(r, list) else r.get('entries', r.get('rows', []))
    return [(x.get('action'), x.get('detail')) for x in rows if x.get('action') == action]

st = call(N, 'GET', '/api/staff/settings', jar=JN)[1]
tz = zoneinfo.ZoneInfo((st.get('timezone') if isinstance(st, dict) else None) or 'America/New_York')
now = datetime.datetime.now(tz)
hm = lambda mins: (now + datetime.timedelta(minutes=mins)).strftime('%H:%M')
AROUND = {'on': True, 'start': hm(-120), 'end': hm(120)}   # quiet right now (may cross midnight)
LATER = {'on': True, 'start': hm(120), 'end': hm(180)}     # not quiet now

a = same('owner choices: quiet hours off by default', *both('GET', '/api/staff/me/push-choices'))
check('default quiet hours 23:00 to 07:00, nothing held', a[1].get('quietHours') == {'on': False, 'start': '23:00', 'end': '07:00'} and a[1].get('held') == [] and a[1].get('quietNow') is False, a[1])
same('manager choices', *both('GET', '/api/staff/me/push-choices', jn=MN, jg=MG))
same('staff cannot set quiet hours', *both('PUT', '/api/staff/me/push-choices', {'quietHours': AROUND}, jn=SN, jg=SG))
same('staff cannot clear held alerts', *both('DELETE', '/api/staff/me/push-held', jn=SN, jg=SG))

# validation
for label, body in [('null', {'quietHours': None}), ('a list', {'quietHours': []}), ('empty', {'quietHours': {}}), ('on as text', {'quietHours': {'on': 'yes'}}),
                    ('a number', {'quietHours': 5}), ('24:00', {'quietHours': {'on': True, 'start': '24:00'}}), ('7:00', {'quietHours': {'on': True, 'end': '7:00'}}),
                    ('null start', {'quietHours': {'on': True, 'start': None}}), ('number end', {'quietHours': {'on': True, 'end': 700}}),
                    ('minutes 60', {'quietHours': {'on': True, 'start': '22:60'}}), ('same times', {'quietHours': {'on': True, 'start': '08:00', 'end': '08:00'}}),
                    ('end same as default start', {'quietHours': {'on': True, 'end': '23:00'}}), ('spaces', {'quietHours': {'on': True, 'start': ' 22:00'}}),
                    ('good quiet, bad off', {'quietHours': AROUND, 'off': ['nope']}), ('good off, bad quiet', {'quietHours': {'on': 1}, 'off': ['goal']}),
                    ('good quiet, null off', {'quietHours': AROUND, 'off': None})]:
    same(f'put {label}', *both('PUT', '/api/staff/me/push-choices', body))
a = same('nothing changed after bad requests', *both('GET', '/api/staff/me/push-choices'))
check('still off, all kinds on', a[1]['quietHours']['on'] is False and all(k['on'] for k in a[1]['kinds']), a[1])

# quiet hours later today: alerts still come through now
a = same('owner: quiet hours later', *both('PUT', '/api/staff/me/push-choices', {'quietHours': LATER}))
check('saved, not quiet now', a[1]['quietHours'] == LATER and a[1]['quietNow'] is False, a[1])
an, ag = audits(N, JN, 'push.quiet'), audits(G, JG, 'push.quiet')
check('audit entry identical', an[:1] == ag[:1] == [('push.quiet', f"Quiet hours {LATER['start']} to {LATER['end']}")], (an, ag))
same('log note outside quiet hours', *both('POST', '/api/staff/logbook', {'kind': 'note', 'body': 'Before quiet', 'mustRead': True, 'audience': 'managers'}))
a = same('nothing held', *both('GET', '/api/staff/me/push-choices'))
check('held list empty', a[1]['held'] == [], a[1])

# quiet now: kept for the owner, not for the manager
a = same('owner: quiet hours now', *both('PUT', '/api/staff/me/push-choices', {'quietHours': AROUND}))
check('quiet now', a[1]['quietNow'] is True, a[1])
same('same quiet hours again', *both('PUT', '/api/staff/me/push-choices', {'quietHours': AROUND}))
an, ag = audits(N, JN, 'push.quiet'), audits(G, JG, 'push.quiet')
check('one audit entry per change', len(an) == len(ag) == 2, (an, ag))
same('manager: quiet hours across midnight', *both('PUT', '/api/staff/me/push-choices', {'quietHours': {'on': True, 'start': '22:30', 'end': '06:15'}}, jn=MN, jg=MG))
same('manager: quiet hours off again, times kept', *both('PUT', '/api/staff/me/push-choices', {'quietHours': {'on': False}}, jn=MN, jg=MG))
for body in ['First quiet note', 'Second quiet note']:
    same(f'log note: {body}', *both('POST', '/api/staff/logbook', {'kind': 'note', 'body': body, 'mustRead': True, 'audience': 'managers'}))
same('security test push (always on, never held)', *both('POST', '/api/staff/security/push/test'))
a = same('owner held list', *both('GET', '/api/staff/me/push-choices'))
h = a[1]['held']
check('one held alert per tag, the newest', len(h) == 1 and h[0]['kind'] == 'notes' and h[0]['body'] == 'Second quiet note' and h[0]['url'] == '/logbook' and h[0]['sent'] is False
      and h[0]['label'] == 'Staff notes follow-ups', h)
a = same('manager held list', *both('GET', '/api/staff/me/push-choices', jn=MN, jg=MG))
check('manager (not quiet) holds nothing', a[1]['held'] == [] and a[1]['quietHours'] == {'on': False, 'start': '22:30', 'end': '06:15'}, a[1])

# a kind turned off is neither sent nor held
same('owner turns staff notes off', *both('PUT', '/api/staff/me/push-choices', {'off': ['notes']}))
same('log note while notes are off', *both('POST', '/api/staff/logbook', {'kind': 'note', 'body': 'Turned off note', 'mustRead': True, 'audience': 'all'}))
a = same('held list unchanged', *both('GET', '/api/staff/me/push-choices'))
check('turned-off kind not held', [x['body'] for x in a[1]['held']] == ['Second quiet note'], a[1]['held'])

# quiet hours off and notes back on in one go: the held alert goes out as one summary and stays listed as sent
a = same('owner: quiet hours off and notes on', *both('PUT', '/api/staff/me/push-choices', {'off': [], 'quietHours': {'on': False}}))
check('held alert marked sent', len(a[1]['held']) == 1 and a[1]['held'][0]['sent'] is True and a[1]['quietNow'] is False, a[1])
an, ag = audits(N, JN, 'push.quiet'), audits(G, JG, 'push.quiet')
check('audit: quiet hours off', an[:1] == ag[:1] == [('push.quiet', 'Quiet hours off')], (an[:2], ag[:2]))
an, ag = audits(N, JN, 'push.choices'), audits(G, JG, 'push.choices')
check('audit: all alerts on', an[:1] == ag[:1] == [('push.choices', 'All alerts on')], (an[:2], ag[:2]))

# quiet again: a new note with the same tag replaces the sent one
same('owner: quiet hours now again', *both('PUT', '/api/staff/me/push-choices', {'quietHours': {'on': True}}))
same('log note: third', *both('POST', '/api/staff/logbook', {'kind': 'note', 'body': 'Third quiet note', 'mustRead': True, 'audience': 'all'}))
a = same('owner held list again', *both('GET', '/api/staff/me/push-choices'))
check('newest replaces the older one with the same tag', [(x['body'], x['sent']) for x in a[1]['held']] == [('Third quiet note', False)], a[1]['held'])
a = same('changing times but still quiet keeps it waiting', *both('PUT', '/api/staff/me/push-choices', {'quietHours': {'on': True, 'start': hm(-60)}}))
check('still waiting', [x['sent'] for x in a[1]['held']] == [False], a[1]['held'])

# clear the list
a = same('clear held list', *both('DELETE', '/api/staff/me/push-held'))
check('list empty', a[1]['held'] == [], a[1])
an, ag = audits(N, JN, 'push.held.clear'), audits(G, JG, 'push.held.clear')
check('audit: cleared', an == ag == [('push.held.clear', 'Cleared 1 held alert')], (an, ag))
same('clear again (nothing to clear)', *both('DELETE', '/api/staff/me/push-held'))
check('no audit when nothing cleared', len(audits(N, JN, 'push.held.clear')) == len(audits(G, JG, 'push.held.clear')) == 1, '')
same('manager clears an empty list', *both('DELETE', '/api/staff/me/push-held', jn=MN, jg=MG))
same('owner: quiet hours off', *both('PUT', '/api/staff/me/push-choices', {'quietHours': {'on': False}}))
same('owner choices at the end', *both('GET', '/api/staff/me/push-choices'))
res = {}
done()
