"""timeclock.js: wall time clock (device token), PIN punches, breaks, time cards, who's on."""
from contractlib import *
import freshkit; freshkit.ensure()  # fresh_data.py history, when the servers only had first-run setup
JN, JG, AN, AG = '/tmp/j9_tc_n', '/tmp/j9_tc_g', '/tmp/j9_tc_an', '/tmp/j9_tc_ag'
login(N, '8642', JN); login(G, '8642', JG); login(N, '5791', AN); login(G, '5791', AG)
for p in ['/api/staff/whos-on', '/api/staff/me/timecard']:
    same_get(p, JN, JG)
    same_get(p, AN, AG, 'staff ' + p)
a, b = call(N, 'GET', '/api/staff/whos-on', jar=AN), call(G, 'GET', '/api/staff/whos-on', jar=AG)
nos = lambda r: [{k: v for k, v in p.items() if k != 'since'} for p in r[1]['on']]
check('whos-on (staff view) same values', nos(a) == nos(b), (a, b))

def card_keys(card):  # fields that don't drift with the clock
    return {k: card[k] for k in ('weekStart', 'overtimeAt', 'scheduledToday', 'next', 'clockedIn', 'onBreak')} | {'recent': len(card['recent'])}
def strip(resp):
    c, d = resp
    if isinstance(d, dict):
        d = dict(d)
        if 'card' in d and isinstance(d['card'], dict): d['card'] = card_keys(d['card'])
        if isinstance(d.get('result'), dict) and 'hours' in d['result']: d['result'] = {**d['result'], 'hours': 'h'}
        if 'token' in d: d['token'] = bool(d['token'])
        d.pop('tipout', None)  # filled by line.js's shiftTipout hook (another module)
    return c, d

# the overtime guard (crew.js) would block Ana's clock-in on live hours that differ by a few seconds
ot_saved = {lab: call(base, 'GET', '/api/staff/settings', jar=jar)[1].get('ot_guard', '0') for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]}
res = {}
for base, jar, aj, lab in [(N, JN, AN, 'node'), (G, JG, AG, 'go')]:
    r = res[lab] = {}
    call(base, 'PUT', '/api/staff/settings', {'ot_guard': '0'}, jar=jar)
    r['noauth'] = call(base, 'GET', '/api/clock')
    r['badtok'] = call(base, 'GET', '/api/clock', headers={'X-Clock': 'nope'})
    r['start_staff'] = call(base, 'POST', '/api/staff/timeclock/start', {}, jar=aj)
    c, d = call(base, 'POST', '/api/staff/timeclock/start', {}, jar=jar)
    r['start'] = strip((c, d))
    H = {'X-Clock': d['token']}
    c, v = call(base, 'GET', '/api/clock', headers=H)
    r['clock'] = (c, {k: v[k] for k in v if k != 'on'}, [sorted(p) for p in v['on']])
    r['p_badpin'] = call(base, 'POST', '/api/clock/punch', {'pin': '12'}, headers=H)
    r['p_wrong'] = call(base, 'POST', '/api/clock/punch', {'pin': '00001111'}, headers=H)
    # get Ana off the clock first (she may be on from the shared data)
    call(base, 'POST', '/api/staff/users/2/punch', {'action': 'out'}, jar=jar)
    r['check'] = strip(call(base, 'POST', '/api/clock/punch', {'pin': '5791'}, headers=H))
    r['out_not_in'] = strip(call(base, 'POST', '/api/clock/punch', {'pin': '5791', 'action': 'out'}, headers=H))
    r['in'] = strip(call(base, 'POST', '/api/clock/punch', {'pin': '5791', 'action': 'in'}, headers=H))
    r['in_again'] = strip(call(base, 'POST', '/api/clock/punch', {'pin': '5791', 'action': 'in'}, headers=H))
    r['brk_end_no'] = strip(call(base, 'POST', '/api/clock/punch', {'pin': '5791', 'action': 'break_end'}, headers=H))
    r['brk'] = strip(call(base, 'POST', '/api/clock/punch', {'pin': '5791', 'action': 'break_start'}, headers=H))
    r['brk_again'] = strip(call(base, 'POST', '/api/clock/punch', {'pin': '5791', 'action': 'break_start'}, headers=H))
    c, v = call(base, 'GET', '/api/clock', headers=H)
    r['clock_on'] = [(p['name'], p['onBreak']) for p in v['on']]
    r['whos_mgr'] = [(p['name'], p['onBreak'], p['overnight'], p['scheduledEnd']) for p in call(base, 'GET', '/api/staff/whos-on', jar=jar)[1]['on']]
    r['brk_end'] = strip(call(base, 'POST', '/api/clock/punch', {'pin': '5791', 'action': 'break_end'}, headers=H))
    r['note'] = call(base, 'POST', '/api/clock/punch', {'pin': '5791', 'action': 'note', 'note': 'Restock the lids'}, headers=H)
    r['pulse'] = call(base, 'POST', '/api/clock/punch', {'pin': '5791', 'action': 'pulse', 'rating': 4}, headers=H)
    r['out'] = strip(call(base, 'POST', '/api/clock/punch', {'pin': '5791', 'action': 'out'}, headers=H))
    r['app_off'] = call(base, 'POST', '/api/staff/me/punch', {'action': 'in'}, jar=aj)
    r['mgr_bad'] = call(base, 'POST', '/api/staff/users/2/punch', {'action': 'nap'}, jar=jar)
    r['mgr_404'] = call(base, 'POST', '/api/staff/users/9999/punch', {'action': 'in'}, jar=jar)
    r['mgr_staff'] = call(base, 'POST', '/api/staff/users/2/punch', {'action': 'in'}, jar=aj)
    r['mgr_in'] = strip(call(base, 'POST', '/api/staff/users/2/punch', {'action': 'in'}, jar=jar))
    r['timecard'] = card_keys(call(base, 'GET', '/api/staff/me/timecard', jar=aj)[1])
    r['whos_staff'] = [sorted(p) for p in call(base, 'GET', '/api/staff/whos-on', jar=aj)[1]['on']]
    r['signout'] = call(base, 'POST', '/api/staff/timeclock/signout-all', {}, jar=jar)
    r['after'] = call(base, 'GET', '/api/clock', headers=H)
    r['after_punch'] = call(base, 'POST', '/api/clock/punch', {'pin': '5791'}, headers=H)
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    call(base, 'PUT', '/api/staff/settings', {'ot_guard': ot_saved[lab]}, jar=jar)
n, g = res['node'], res['go']
for k in n:
    check(f'same answer: {k}', n[k] == g[k], (n[k], g[k]))
done()
