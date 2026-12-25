"""people.js: availability, time off, shift swaps, performance, two-way guest chat."""
import datetime, os
from contractlib import *
import freshkit; freshkit.ensure()  # fresh_data.py history, when the servers only had first-run setup
JN, JG, AN, AG = '/tmp/j9_ppl_n', '/tmp/j9_ppl_g', '/tmp/j9_ppl_an', '/tmp/j9_ppl_ag'
NODE_DATA = os.environ.get('NODE_DATA', '/tmp/bhm'); PGDB = os.environ.get('PGDB', 'merged')
login(N, '8642', JN); login(G, '8642', JG); login(N, '5791', AN); login(G, '5791', AG)

day = (datetime.date.today() + datetime.timedelta(days=9)).isoformat()
def add_shift_node(uid):
    js = f"const D=require('better-sqlite3');const d=new D('{NODE_DATA}/buzzhub.db');console.log(d.prepare(\"INSERT INTO schedule (user_id,start_local,end_local,role_note) VALUES (?,?,?,?)\").run({uid},'{day} 17:00','{day} 23:00','Server').lastInsertRowid)"
    return int(subprocess.run(['node', '-e', js], capture_output=True, text=True, cwd=os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'server')).stdout.strip())
def add_shift_go(uid):
    out = subprocess.run(['psql', '-h', '/tmp', '-p', '54329', '-U', 'buzzhub', '-d', PGDB, '-tAc',
                          f"INSERT INTO schedule (user_id,start_local,end_local,role_note) VALUES ({uid},'{day} 17:00','{day} 23:00','Server') RETURNING id"], capture_output=True, text=True).stdout
    return int(out.split()[0])

for p in ['/api/staff/me/schedule', '/api/staff/team/requests', '/api/staff/performance', '/api/staff/performance?from=2026-09-01&to=2026-11-23', '/api/staff/chats']:
    same_get(p, JN, JG)
for p in ['/api/staff/performance?from=2026-09-01&to=2026-11-23', '/api/staff/team/requests']:
    a, b = call(N, 'GET', p, jar=JN), call(G, 'GET', p, jar=JG)
    check(f'{p}: same values', a == b, (a, b))
same_get('/api/staff/me/schedule', AN, AG, 'staff: my schedule')
same_get('/api/staff/team/requests', AN, AG, 'staff: team requests forbidden')

week = [{'dow': i, 'available': i != 3, 'start': '' if i != 5 else '18:00', 'end': '' if i != 5 else '22:00'} for i in range(7)]
res = {}
for base, jar, aj, lab, addsh in [(N, JN, AN, 'node', add_shift_node), (G, JG, AG, 'go', add_shift_go)]:
    r = res[lab] = {}
    sid = addsh(2); sid2 = addsh(2)
    r['av_len'] = call(base, 'PUT', '/api/staff/me/availability', {'days': week[:3]}, jar=aj)
    r['av_bad'] = call(base, 'PUT', '/api/staff/me/availability', {'days': [{'dow': 9, 'available': True, 'start': '9', 'end': ''}]}, jar=aj)
    r['av_none'] = call(base, 'PUT', '/api/staff/me/availability', {}, jar=aj)
    r['av'] = call(base, 'PUT', '/api/staff/me/availability', {'days': week}, jar=aj)
    r['to_order'] = call(base, 'POST', '/api/staff/me/time-off', {'start': '2099-01-05', 'end': '2099-01-01'}, jar=aj)
    r['to_past'] = call(base, 'POST', '/api/staff/me/time-off', {'start': '2001-01-01', 'end': '2001-01-02'}, jar=aj)
    r['to_bad'] = call(base, 'POST', '/api/staff/me/time-off', {'start': 'soon'}, jar=aj)
    r['to'] = call(base, 'POST', '/api/staff/me/time-off', {'start': day, 'end': day, 'reason': ' family '}, jar=aj)
    r['to2'] = call(base, 'POST', '/api/staff/me/time-off', {'start': '2099-02-01', 'end': '2099-02-03'}, jar=aj)
    sched = call(base, 'GET', '/api/staff/me/schedule', jar=aj)[1]
    r['sched'] = {'availability': sched['availability'], 'timeOff': [{k: v for k, v in t.items() if k not in ('id', 'created_at')} for t in sched['timeOff']][-2:]}
    tid = sched['timeOff'][-1]['id']
    r['to_cancel'] = call(base, 'POST', f'/api/staff/me/time-off/{tid}/cancel', {}, jar=aj)
    r['to_cancel_bad'] = call(base, 'POST', '/api/staff/me/time-off/abc/cancel', {}, jar=aj)
    r['sw_notmine'] = call(base, 'POST', '/api/staff/me/swaps', {'scheduleId': sid}, jar=jar)
    r['sw'] = call(base, 'POST', '/api/staff/me/swaps', {'scheduleId': sid, 'note': 'wedding'}, jar=aj)
    r['sw_dup'] = call(base, 'POST', '/api/staff/me/swaps', {'scheduleId': sid}, jar=aj)
    r['sw2'] = call(base, 'POST', '/api/staff/me/swaps', {'scheduleId': sid2, 'toUser': 1}, jar=aj)
    reqs = call(base, 'GET', '/api/staff/team/requests', jar=jar)[1]
    mine = [w for w in reqs['swaps'] if w['schedule_id'] in (sid, sid2)]
    wid, wid2 = mine[0]['id'], mine[1]['id']
    r['decide_unclaimed'] = call(base, 'POST', f'/api/staff/swaps/{wid}/decide', {'approve': True}, jar=jar)
    r['claim_own'] = call(base, 'POST', f'/api/staff/swaps/{wid}/claim', {}, jar=aj)
    r['claim'] = call(base, 'POST', f'/api/staff/swaps/{wid}/claim', {}, jar=jar)
    r['claim2'] = call(base, 'POST', f'/api/staff/swaps/{wid2}/claim', {}, jar=jar)
    reqs = call(base, 'GET', '/api/staff/team/requests', jar=jar)[1]
    r['reqs'] = sorted([(w['status'], w['from_name'], w['claimed_name'], tuple(w['issues'])) for w in reqs['swaps'] if w['id'] in (wid, wid2)])
    r['reqs_to'] = sorted([(t['name'], t['start_date'], t['shifts'], t['reason']) for t in reqs['timeOff']])
    pend = [t for t in reqs['timeOff'] if t['start_date'] == day]
    r['decide_to'] = call(base, 'POST', f"/api/staff/time-off/{pend[-1]['id']}/decide", {'approve': True}, jar=jar)
    r['decide_to_again'] = call(base, 'POST', f"/api/staff/time-off/{pend[-1]['id']}/decide", {'approve': False}, jar=jar)
    r['decide_bad'] = call(base, 'POST', f"/api/staff/time-off/{pend[-1]['id']}/decide", {}, jar=jar)
    r['sw_decide'] = call(base, 'POST', f'/api/staff/swaps/{wid}/decide', {'approve': True}, jar=jar)
    r['sw_decide2'] = call(base, 'POST', f'/api/staff/swaps/{wid2}/decide', {'approve': False}, jar=jar)
    r['sw_cancel'] = call(base, 'POST', f'/api/staff/swaps/{wid2}/cancel', {}, jar=aj)
    r['owner_sched'] = [(s['start_local'], s['role_note']) for s in call(base, 'GET', '/api/staff/me/schedule', jar=jar)[1]['shifts'] if s['start_local'].startswith(day)]
    # chat
    c, d = call(base, 'POST', '/api/staff/guests', {'name': 'Chatty Guest', 'partySize': 2}, jar=jar)
    gid, tok = d['guest']['id'], d['guest']['token']
    r['g_empty'] = call(base, 'GET', f'/api/g/{tok}/messages')
    r['g_bad'] = call(base, 'POST', f'/api/g/{tok}/messages', {'body': '  '})
    r['g_send'] = call(base, 'POST', f'/api/g/{tok}/messages', {'body': 'Is my table ready?'})
    r['g_404'] = call(base, 'GET', '/api/g/AAAAAAAAAAAAAAAAAAAAAAAA/messages')
    r['s_404'] = call(base, 'GET', '/api/staff/guests/99999999/messages', jar=jar)
    chats = call(base, 'GET', '/api/staff/chats', jar=jar)[1]
    r['chats'] = [{k: v for k, v in x.items() if k not in ('guest_id', 'last_at')} for x in chats['chats'] if x['guest_id'] == gid] + [chats['quick']]
    th = call(base, 'GET', f'/api/staff/guests/{gid}/messages', jar=jar)[1]
    r['thread'] = {'guest': {k: v for k, v in th['guest'].items() if k != 'id'}, 'messages': [(m['sender'], m['body'], m['staff_name'], m['read_at'] is None) for m in th['messages']]}
    r['s_send'] = call(base, 'POST', f'/api/staff/guests/{gid}/messages', {'body': 'Two minutes!'}, jar=aj)
    r['s_bad'] = call(base, 'POST', f'/api/staff/guests/{gid}/messages', {'body': 'x' * 501}, jar=aj)
    gv = call(base, 'GET', f'/api/g/{tok}/messages')[1]
    r['g_view'] = {'enabled': gv['enabled'], 'messages': [(m['sender'], m['from'], m['body'], sorted(m)) for m in gv['messages']]}
    flood = [call(base, 'POST', f'/api/g/{tok}/messages', {'body': f'hi {i}'})[0] for i in range(15)]
    r['flood'] = flood
n, g = res['node'], res['go']
for k in n:
    check(f'same answer: {k}', n[k] == g[k], (n[k], g[k]))
done()
