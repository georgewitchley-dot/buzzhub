from contractlib import *
import threading, time
JN, JG = '/tmp/j8_n', '/tmp/j8_g'
login(N, '8642', JN); login(G, '8642', JG)
for p in ['/api/staff/printers', '/api/staff/print-jobs', '/api/print/routes']:
    same_get(p, JN, JG)
check('print routes signed out', call(N, 'GET', '/api/print/routes') == call(G, 'GET', '/api/print/routes'), (call(N, 'GET', '/api/print/routes'), call(G, 'GET', '/api/print/routes')))
check('bad kds token', call(N, 'GET', '/api/print/routes', headers={'X-Kds': 'x'}) == call(G, 'GET', '/api/print/routes', headers={'X-Kds': 'x'}))
r = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    o = r[lab] = {}
    c, d = call(base, 'POST', '/api/staff/print-agents', {'name': 'CT helper'}, jar=jar)
    check(f'{lab}: pair helper', c == 200 and d.get('token'), (c, d))
    tok, aid = d['token'], d['id']; H = {'X-Print': tok}
    o['pairErr'] = call(base, 'POST', '/api/staff/print-agents', {'name': ''}, jar=jar)
    o['printerErr'] = call(base, 'POST', '/api/staff/printers', {'name': '', 'connection': 'x', 'jobs': ['nope'], 'width': 33}, jar=jar)
    c, p = call(base, 'POST', '/api/staff/printers', {'name': 'CT Front', 'agentId': aid, 'connection': 'network', 'address': '10.0.0.9', 'jobs': ['ticket', 'receipt', 'test', 'sticker', 'report'], 'drawer': True}, jar=jar)
    check(f'{lab}: add printer', c == 200 and p.get('id'), (c, p)); o['printer'] = p; pid = p['id']
    c, p2 = call(base, 'POST', '/api/staff/printers', {'name': 'CT Backup', 'connection': 'usb', 'jobs': ['receipt'], 'width': 32, 'backupId': pid}, jar=jar)
    o['printer2'] = (c, p2)
    o['agent'] = call(base, 'GET', '/api/print/agent', headers=H)
    o['agentBad'] = call(base, 'GET', '/api/print/agent', headers={'X-Print': 'nope'})
    o['info'] = call(base, 'POST', '/api/print/agent/info', {'version': '1.2', 'host': 'pi', 'platform': 'linux'}, headers=H)
    o['test'] = call(base, 'POST', f'/api/staff/printers/{pid}/test', {}, jar=jar)
    o['test404'] = call(base, 'POST', '/api/staff/printers/999999/test', {}, jar=jar)
    c, jobs = call(base, 'GET', '/api/print/jobs', headers=H)
    check(f'{lab}: helper pulls test job', c == 200 and len(jobs) >= 1 and jobs[0]['kind'] == 'test', (c, jobs)); o['jobs'] = jobs
    o['okRes'] = call(base, 'POST', f'/api/print/jobs/{jobs[0]["id"]}/result', {'ok': True}, headers=H)
    o['res404'] = call(base, 'POST', '/api/print/jobs/999999/result', {'ok': True}, headers=H)
    o['resErr'] = call(base, 'POST', f'/api/print/jobs/{jobs[0]["id"]}/result', {'ok': 'yes'}, headers=H)
    o['nothing'] = call(base, 'POST', '/api/print', {'kind': 'receipt'}, jar=jar)
    o['signedOut'] = call(base, 'POST', '/api/print', {'kind': 'receipt', 'lines': [{'text': 'x'}]})
    o['badJob'] = call(base, 'POST', '/api/print', {'kind': 'bogus', 'lines': [{'text': 5}]}, jar=jar)
    # long poll: a job sent while the helper waits wakes it up
    got = {}
    def waiter():
        got['r'] = call(base, 'GET', '/api/print/jobs?wait=1', headers=H)
    t0 = time.time(); th = threading.Thread(target=waiter); th.start(); time.sleep(1.5)
    o['send'] = call(base, 'POST', '/api/print', {'kind': 'receipt', 'title': 'CT slip', 'lines': [{'text': 'hello', 'bold': True}], 'drawer': True}, jar=jar)
    th.join(30)
    check(f'{lab}: long poll wakes on a new job', got.get('r', (0,))[0] == 200 and got['r'][1] and got['r'][1][0]['title'] == 'CT slip' and time.time() - t0 < 10, (got, time.time() - t0))
    o['wake'] = got.get('r')
    jid = got['r'][1][0]['id'] if got.get('r') and got['r'][1] else 0
    o['failRes'] = call(base, 'POST', f'/api/print/jobs/{jid}/result', {'ok': False, 'error': 'Paper out'}, headers=H)
    o['retry'] = call(base, 'POST', f'/api/staff/print-jobs/{jid}/retry', {}, jar=jar)
    c, lst = call(base, 'GET', '/api/staff/print-jobs', jar=jar); o['joblist'] = (c, lst[:1])
    # tickets and receipts for a register order
    c, menu = call(base, 'GET', '/api/staff/menu', jar=jar)
    for item in [m for m in menu if m['active'] and (m.get('stock') is None or m['stock'] > 5)]:
        c, d = call(base, 'POST', '/api/staff/orders', {'items': [{'itemId': item['id'], 'qty': 1, 'note': 'no ice'}], 'customerName': 'CT'}, jar=jar)
        if c == 200: break
    check(f'{lab}: register order', c == 200, (c, d))
    if c == 200:
        oid = d['id']
        o['tickets'] = call(base, 'POST', f'/api/staff/orders/{oid}/print-tickets', {}, jar=jar)
        o['receipt'] = call(base, 'POST', f'/api/staff/orders/{oid}/print-receipt', {}, jar=jar)
        c, jobs = call(base, 'GET', '/api/print/jobs', headers=H)
        o['autoKinds'] = sorted(j['kind'] for j in jobs)
        o['ticketLines'] = [l['text'] for j in jobs if j['kind'] == 'ticket' for l in j['lines']][1:2]
        o['receiptLines'] = [l.get('text') for j in jobs if j['kind'] == 'receipt' for l in j['lines'] if 'right' in l]
    o['receipt404'] = call(base, 'POST', '/api/staff/orders/999999/print-receipt', {}, jar=jar)
    c, pl = call(base, 'GET', '/api/staff/printers', jar=jar); o['printers'] = (c, pl)
    o['edit'] = call(base, 'PUT', f'/api/staff/printers/{pid}', {'name': 'CT Front 2', 'agentId': aid, 'connection': 'network', 'jobs': ['ticket'], 'area': 'Kitchen', 'backupId': pid}, jar=jar)
    o['mjs'] = call(base, 'GET', '/api/staff/print-agent.mjs', jar=jar)[0]
    o['signout'] = call(base, 'POST', '/api/staff/print-agents/signout-all', {}, jar=jar)
    o['afterSignout'] = call(base, 'GET', '/api/print/agent', headers=H)
    o['delPrinter'] = call(base, 'DELETE', f'/api/staff/printers/{pid}', jar=jar)
    if c == 200 and isinstance(p2, dict) and p2.get('id'): call(base, 'DELETE', f'/api/staff/printers/{p2["id"]}', jar=jar)
    o['delAgent'] = call(base, 'DELETE', f'/api/staff/print-agents/{aid}', jar=jar)
n, g = r['node'], r['go']
for k in ['pairErr', 'printerErr', 'agentBad', 'info', 'test', 'test404', 'okRes', 'res404', 'resErr', 'nothing', 'signedOut', 'badJob', 'send', 'failRes', 'retry', 'tickets', 'receipt', 'receipt404', 'edit', 'signout', 'afterSignout', 'delPrinter', 'delAgent', 'mjs', 'autoKinds', 'ticketLines', 'receiptLines']:
    check(f'same answer: {k}', n.get(k) == g.get(k), (n.get(k), g.get(k)))
for k in ['printer', 'agent', 'jobs', 'wake', 'joblist', 'printers', 'printer2']:
    d = diff(shape(n[k]), shape(g[k])); check(f'same shape: {k}', not d, d)
done()
