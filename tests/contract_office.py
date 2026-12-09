"""office.js vs office.go: permits, contacts, lost and found, gear, price history, privacy, closures,
quizzes, watch list, back office summary and public hours."""
from contractlib import *
from tablekit import *

JN, JG, SN, SG = '/tmp/j25_n', '/tmp/j25_g', '/tmp/j25_sn', '/tmp/j25_sg'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Ana', 'role': 'staff', 'pin': '5791'}, jar=jar)
login(N, '5791', SN); login(G, '5791', SG)
ana = int(pg("SELECT id FROM users WHERE name = 'Ana'"))
item = int(pg("SELECT id FROM menu_items ORDER BY id LIMIT 1"))

GETS = ['/api/staff/office/summary', '/api/staff/office/permits', '/api/staff/office/contacts', '/api/staff/office/lost', '/api/staff/office/lost?status=all',
        '/api/staff/office/lost?status=bogus', '/api/staff/office/gear', '/api/staff/office/gear/mine', '/api/staff/office/prices', '/api/staff/office/prices?days=abc',
        '/api/staff/office/prices?days=-3', '/api/staff/office/prices?days=9999', f'/api/staff/office/prices/{item}', '/api/staff/office/prices/999999', '/api/staff/office/prices/x',
        '/api/staff/office/privacy', '/api/staff/office/privacy/search?q=a', '/api/staff/office/privacy/search?q=', '/api/staff/office/closures', '/api/staff/office/quizzes',
        '/api/staff/office/quizzes/1', '/api/staff/office/watch', '/api/staff/office/watch/check?name=nobody', '/api/staff/office/gear/1/history']
for p in GETS: same_get(p, JN, JG)
for p in ['/api/staff/office/permits', '/api/staff/office/privacy', '/api/staff/office/watch', '/api/staff/office/prices', '/api/staff/office/summary', '/api/staff/office/contacts']:
    same_get(p, SN, SG, f'staff {p}')
same_get('/api/staff/office/summary', None, None, 'signed out summary')
a, b = call(N, 'GET', '/api/public/hours'), call(G, 'GET', '/api/public/hours')
check('public hours same', a == b, (a, b))

res = {}
for base, jar, sj, lab in [(N, JN, SN, 'node'), (G, JG, SG, 'go')]:
    r = res[lab] = []
    # permits
    r.append(call(base, 'POST', '/api/staff/office/permits', {'name': ''}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/permits', {'name': 'Liquor', 'kind': 'nope'}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/permits', {'name': 'Liquor', 'expiresOn': '12/01/2026'}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/permits', {'name': 'Health permit', 'kind': 'permit', 'number': 'HP-1', 'expiresOn': '2026-12-20', 'costCents': 25000}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/permits', {'name': 'Fire inspection', 'kind': 'inspection', 'expiresOn': '2026-01-05'}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/permits', {'name': 'Business license', 'expiresOn': '2030-01-01', 'notes': ' city '}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/permits', {'name': 'Lease'}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/permits', {'name': 'x'}, jar=sj))
    c, d = call(base, 'GET', '/api/staff/office/permits', jar=jar); r.append((c, d))
    pid = d[0]['id']
    r.append(call(base, 'PUT', f'/api/staff/office/permits/{pid}', {'name': 'Health permit', 'expiresOn': '2027-12-20'}, jar=jar))
    r.append(call(base, 'PUT', '/api/staff/office/permits/99999', {'name': 'x'}, jar=jar))
    r.append(call(base, 'PUT', '/api/staff/office/permits/abc', {'name': ''}, jar=jar))
    r.append(call(base, 'DELETE', '/api/staff/office/permits/99999', jar=jar))
    r.append(call(base, 'DELETE', f'/api/staff/office/permits/{pid + 3}', jar=jar))
    r.append(call(base, 'GET', '/api/staff/office/permits', jar=jar))
    # contacts
    r.append(call(base, 'POST', '/api/staff/office/contacts', {'name': 'Joe', 'email': 'bad'}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/contacts', {'name': 'Joe Plumbing', 'category': 'repair', 'phone': '555-1000', 'emergency': True}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/contacts', {'name': 'Alarm Co', 'category': 'security', 'email': 'help@alarm.example'}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/contacts', {'name': 'Nope'}, jar=sj))
    c, d = call(base, 'GET', '/api/staff/office/contacts', jar=sj); r.append((c, d))
    cid = d[-1]['id']
    r.append(call(base, 'PUT', f'/api/staff/office/contacts/{cid}', {'name': 'Alarm Company', 'category': 'security', 'emergency': False}, jar=jar))
    r.append(call(base, 'PUT', '/api/staff/office/contacts/99999', {'name': 'X'}, jar=jar))
    r.append(call(base, 'DELETE', f'/api/staff/office/contacts/{cid}', jar=jar))
    r.append(call(base, 'DELETE', f'/api/staff/office/contacts/{cid}', jar=jar))
    r.append(call(base, 'GET', '/api/staff/office/contacts', jar=jar))
    # lost and found
    r.append(call(base, 'POST', '/api/staff/office/lost', {'description': ''}, jar=sj))
    r.append(call(base, 'POST', '/api/staff/office/lost', {'description': 'Black umbrella', 'foundWhere': 'Table 4'}, jar=sj))
    r.append(call(base, 'POST', '/api/staff/office/lost', {'description': 'Phone charger'}, jar=sj))
    c, d = call(base, 'GET', '/api/staff/office/lost', jar=sj); r.append((c, [{k: v for k, v in x.items() if k != 'found_at'} for x in d]))
    l1, l2 = d[1]['id'], d[0]['id']
    r.append(call(base, 'POST', f'/api/staff/office/lost/{l1}/claim', {'name': ''}, jar=sj))
    r.append(call(base, 'POST', f'/api/staff/office/lost/{l1}/claim', {'name': 'Kim', 'contact': '555-2222'}, jar=sj))
    r.append(call(base, 'POST', f'/api/staff/office/lost/{l1}/claim', {'name': 'Kim'}, jar=sj))
    r.append(call(base, 'POST', f'/api/staff/office/lost/{l2}/dispose', {'how': 'donated'}, jar=sj))
    r.append(call(base, 'POST', f'/api/staff/office/lost/{l2}/dispose', {'how': 'burned'}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/office/lost/{l2}/dispose', {'how': 'donated'}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/lost/99999/claim', {'name': 'Kim'}, jar=jar))
    for st in ['held', 'claimed', 'disposed', 'all']:
        c, d = call(base, 'GET', f'/api/staff/office/lost?status={st}', jar=jar)
        r.append((c, [{k: v for k, v in x.items() if k not in ('found_at', 'closed_at')} for x in d]))
    # gear
    r.append(call(base, 'POST', '/api/staff/office/gear', {'name': 'Front door key', 'tag': 'K1'}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/gear', {'name': 'tablet two', 'kind': 'device'}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/gear', {'name': 'x', 'kind': 'car'}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/gear', {'name': 'x'}, jar=sj))
    c, d = call(base, 'GET', '/api/staff/office/gear', jar=jar); r.append((c, d))
    gid = [x for x in d if x['name'] == 'Front door key'][0]['id']
    r.append(call(base, 'POST', f'/api/staff/office/gear/{gid}/out', {'userId': 'x'}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/office/gear/{gid}/out', {'userId': 99999}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/office/gear/{gid}/out', {'userId': ana}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/office/gear/{gid}/out', {'userId': ana}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/office/gear/{gid}/out', {'userId': ana}, jar=sj))
    c, d = call(base, 'GET', '/api/staff/office/gear', jar=sj); r.append((c, [{**x, 'out': x['out'] and {k: v for k, v in x['out'].items() if k != 'outAt'}} for x in d]))
    r.append(call(base, 'GET', '/api/staff/office/gear/mine', jar=sj))
    r.append(call(base, 'GET', '/api/staff/office/summary', jar=sj))
    r.append(call(base, 'DELETE', f'/api/staff/office/gear/{gid}', jar=jar))
    r.append(call(base, 'POST', f'/api/staff/office/gear/{gid}/back', jar=sj))
    r.append(call(base, 'POST', f'/api/staff/office/gear/{gid}/back', jar=sj))
    c, d = call(base, 'GET', f'/api/staff/office/gear/{gid}/history', jar=jar)
    r.append((c, [(x['user_name'], x['out_by_name'], x['back_by_name'], x['back_at'] is not None) for x in d]))
    r.append(call(base, 'DELETE', f'/api/staff/office/gear/{gid}', jar=jar))
    r.append(call(base, 'DELETE', f'/api/staff/office/gear/{gid}', jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/gear/99999/back', jar=sj))
    # closures and hours
    r.append(call(base, 'POST', '/api/staff/office/closures', {'day': '2020-01-01', 'reason': 'Past'}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/closures', {'day': 'tomorrow', 'reason': ''}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/closures', {'day': '2027-12-25', 'reason': 'Christmas'}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/closures', {'day': '2027-12-25', 'reason': 'Christmas Day'}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/closures', {'day': '2027-12-26', 'reason': 'x'}, jar=sj))
    r.append(call(base, 'PUT', '/api/staff/settings', {'hours_week': '[1,2]'}, jar=jar))
    r.append(call(base, 'PUT', '/api/staff/settings', {'hours_week': '[null,{"open":"9:00","close":"17:00"},null,null,null,null,null]'}, jar=jar))
    c, d = call(base, 'PUT', '/api/staff/settings', {'hours_week': '[null,{"open":"09:00","close":"17:00"},{"open":"09:00","close":"17:00"},{"open":"09:00","close":"17:00"},{"open":"09:00","close":"17:00"},{"open":"09:00","close":"22:00"},null]', 'permit_alert_days': '45', 'lost_keep_days': '0'}, jar=jar)
    r.append((c, d if c != 200 else 'ok'))
    c, d = call(base, 'PUT', '/api/staff/settings', {'hours_week': '[null,{"open":"09:00","close":"17:00"},{"open":"09:00","close":"17:00"},{"open":"09:00","close":"17:00"},{"open":"09:00","close":"17:00"},{"open":"09:00","close":"22:00"},null]', 'permit_alert_days': '45', 'lost_keep_days': '14'}, jar=jar)
    r.append((c, {k: d.get(k) for k in ('hours_week', 'permit_alert_days', 'lost_keep_days')}))
    r.append(call(base, 'GET', '/api/public/hours'))
    c, d = call(base, 'GET', '/api/staff/office/closures', jar=sj); r.append((c, d['today'], [(x['day'], x['reason']) for x in d['closures']]))
    cl = d['closures'][0]['id']
    r.append(call(base, 'DELETE', f'/api/staff/office/closures/{cl}', jar=jar))
    r.append(call(base, 'DELETE', f'/api/staff/office/closures/{cl}', jar=jar))
    # quizzes
    r.append(call(base, 'POST', '/api/staff/office/quizzes', {'title': 'Allergens', 'questions': []}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/quizzes', {'title': 'Allergens', 'questions': [{'q': 'Peanut?', 'choices': ['a'], 'answer': 0}]}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/quizzes', {'title': 'Allergens', 'questions': [{'q': 'Peanut?', 'choices': ['a', 'b'], 'answer': 5}]}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/quizzes', {'title': 'Allergens', 'passPct': 60, 'questions': [{'q': 'Peanut free?', 'choices': ['Fries', 'Satay'], 'answer': 0}, {'q': 'Gluten?', 'choices': ['Bread', 'Rice', 'Salad'], 'answer': 0}, {'q': 'Shellfish?', 'choices': ['Shrimp', 'Steak'], 'answer': 0}]}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/quizzes', {'title': 'x', 'questions': [{'q': 'y', 'choices': ['a', 'b'], 'answer': 0}]}, jar=sj))
    c, d = call(base, 'GET', '/api/staff/office/quizzes', jar=sj); r.append((c, d))
    qid = d[0]['id']
    r.append(call(base, 'GET', f'/api/staff/office/quizzes/{qid}', jar=sj))
    r.append(call(base, 'GET', f'/api/staff/office/quizzes/{qid}', jar=jar))
    r.append(call(base, 'POST', f'/api/staff/office/quizzes/{qid}/attempt', {'answers': [0]}, jar=sj))
    r.append(call(base, 'POST', f'/api/staff/office/quizzes/{qid}/attempt', {'answers': [1, 1, 1]}, jar=sj))
    r.append(call(base, 'POST', f'/api/staff/office/quizzes/{qid}/attempt', {'answers': [0, 0, 1]}, jar=sj))
    r.append(call(base, 'POST', f'/api/staff/office/quizzes/{qid}/attempt', {'answers': [-1, 'a']}, jar=sj))
    r.append(call(base, 'GET', '/api/staff/office/quizzes', jar=sj))
    c, d = call(base, 'GET', f'/api/staff/office/quizzes/{qid}/results', jar=jar)
    r.append((c, [{k: v for k, v in p.items() if k not in ('last_at', 'user_id')} for p in d['people']]))
    r.append(call(base, 'GET', f'/api/staff/office/quizzes/{qid}/results', jar=sj))
    r.append(call(base, 'PUT', f'/api/staff/office/quizzes/{qid}', {'title': 'Allergens 2', 'questions': [{'q': 'Only one', 'choices': ['a', 'b'], 'answer': 1}]}, jar=jar))
    r.append(call(base, 'GET', f'/api/staff/office/quizzes/{qid}', jar=sj))
    r.append(call(base, 'GET', '/api/staff/office/summary', jar=sj))
    r.append(call(base, 'DELETE', f'/api/staff/office/quizzes/{qid}', jar=jar))
    r.append(call(base, 'GET', f'/api/staff/office/quizzes/{qid}', jar=jar))
    # watch list
    r.append(call(base, 'POST', '/api/staff/office/watch', {'reason': 'x'}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/watch', {'name': 'Bob'}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/watch', {'name': 'Bob Smith', 'phone': '(555) 123-4567', 'level': 'ban', 'reason': 'Fight at the bar'}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/watch', {'email': 'Chargeback@Example.com', 'level': 'warn', 'reason': 'Disputed two card payments'}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/watch', {'name': 'Regular Rita', 'level': 'note', 'reason': 'Likes the corner booth'}, jar=jar))
    r.append(call(base, 'POST', '/api/staff/office/watch', {'name': 'x', 'reason': 'y'}, jar=sj))
    for q in ['name=bob%20smith', 'phone=1-555-123-4567', 'phone=123', 'email=chargeback@example.com', 'name=Regular%20Rita&email=chargeback@example.com', 'name=', '']:
        r.append(call(base, 'GET', f'/api/staff/office/watch/check?{q}', jar=sj))
    c, d = call(base, 'GET', '/api/staff/office/watch', jar=jar)
    r.append((c, [{k: v for k, v in x.items() if k != 'created_at'} for x in d]))
    r.append(call(base, 'DELETE', f'/api/staff/office/watch/{d[0]["id"]}', jar=jar))
    r.append(call(base, 'DELETE', f'/api/staff/office/watch/{d[0]["id"]}', jar=jar))
    # price history
    c, d = call(base, 'GET', '/api/staff/office/prices', jar=jar); r.append((c, d['changes'], d['items']))
    r.append(call(base, 'PUT', f'/api/staff/menu/{item}', {'name': 'Smash Burger', 'category': 'Mains', 'price_cents': 1550, 'color': '#ff6b4a'}, jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/menu/{item}', {'name': 'Smash Burger', 'category': 'Mains', 'price_cents': 1500, 'color': '#ff6b4a'}, jar=jar))
    c, d = call(base, 'GET', '/api/staff/office/prices', jar=jar); r.append((c, [(x['name'], x['old_cents'], x['new_cents'], x['pct']) for x in d['changes']], d['items'], d['ups'], d['downs']))
    r.append(call(base, 'PUT', f'/api/staff/menu/{item}', {'name': 'Smash Burger', 'category': 'Mains', 'price_cents': 1700, 'color': '#ff6b4a'}, jar=jar))
    c, d = call(base, 'GET', f'/api/staff/office/prices/{item}', jar=jar); r.append((c, d['item'], [(x['old_cents'], x['new_cents']) for x in d['changes']]))
    c, d = call(base, 'GET', '/api/staff/office/prices?days=1', jar=jar); r.append((c, d['days'], d['items'], d['ups'], d['downs']))
    # privacy
    r.append(call(base, 'POST', '/api/c/register', {'name': 'Pat Privacy', 'email': 'pat@example.com', 'password': 'longpassword1', 'phone': '5550001111'}, jar=f'/tmp/j25_c_{lab}'))
    c, d = call(base, 'GET', '/api/staff/office/privacy/search?q=pat', jar=jar); r.append((c, [(x['name'], x['email'], x['phone']) for x in d]))
    cust = d[0]['id'] if d else 1
    r.append(call(base, 'GET', '/api/staff/office/privacy/search?q=pat', jar=sj))
    c, d = call(base, 'GET', f'/api/staff/office/privacy/{cust}/export?note=Email%20request', jar=jar)
    r.append((c, sorted(d), sorted(d['customer']) if c == 200 else None, d.get('customer', {}).get('email'), d.get('bookings'), d.get('orders')))
    r.append(call(base, 'GET', '/api/staff/office/privacy/99999/export', jar=jar))
    r.append(call(base, 'POST', f'/api/staff/office/privacy/{cust}/erase', {'confirm': 'erase'}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/office/privacy/{cust}/erase', {}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/office/privacy/{cust}/erase', {'confirm': 'ERASE'}, jar=sj))
    r.append(call(base, 'POST', f'/api/staff/office/privacy/{cust}/erase', {'confirm': 'ERASE', 'note': 'Asked by email'}, jar=jar))
    r.append(call(base, 'POST', f'/api/staff/office/privacy/{cust}/erase', {'confirm': 'ERASE'}, jar=jar))
    c, d = call(base, 'GET', '/api/staff/office/privacy/search?q=erased', jar=jar); r.append((c, [(x['name'], x['phone']) for x in d]))
    c, d = call(base, 'GET', '/api/staff/office/privacy', jar=jar); r.append((c, [(x['label'] == f'#{cust}', x['kind'], x['note'], x['by_name']) for x in d]))
    r.append(call(base, 'GET', '/api/c/me', jar=f'/tmp/j25_c_{lab}'))
    c, d = call(base, 'GET', '/api/staff/office/summary', jar=jar); r.append((c, d))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
for p in GETS: same_get(p, JN, JG)
done()
