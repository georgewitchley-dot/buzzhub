import subprocess, uuid
from contractlib import *
JN, JG, CJ = '/tmp/j6_n', '/tmp/j6_g', '/tmp/j6_c'
# a customer account made on Node, then both databases synced so ids match
subprocess.run(['rm', '-f', jarpath(CJ)])
email = f'ct-{uuid.uuid4().hex[:8]}@example.com'
c, d = call(N, 'POST', '/api/c/register', {'name': 'Crm Tester', 'email': email, 'password': 'Correct-Horse-42', 'marketingOptIn': True}, jar=CJ)
check('register customer on node', c == 200, (c, d)); cid = d['customer']['id']
# copy Node's data (now with that customer) into the Go database. Env: NODE_DATA, PGDB, NODE_SERVER (Node checkout with node_modules)
NODE_DATA = os.environ.get('NODE_DATA', '/tmp/bhm'); PGDB = os.environ.get('PGDB', 'merged')
MIGR = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'backend', 'migrations')
r = subprocess.run(['node', 'scripts/export-to-postgres.js', '--data', NODE_DATA, '--migrations', MIGR, '--replace'], cwd=os.environ.get('NODE_SERVER', os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'server')),
                   env={**os.environ, 'DATABASE_URL': f'postgres://buzzhub@localhost:54329/{PGDB}?host=/tmp'}, capture_output=True, text=True)
check('sync data to Postgres', r.returncode == 0, r.stderr[-300:])
login(N, '8642', JN); login(G, '8642', JG)
c, custs = call(N, 'GET', '/api/staff/customers', jar=JN)
ids = [x['id'] for x in (custs if isinstance(custs, list) else custs.get('customers', []))][:4] + [cid]
for p in ['/api/staff/autooffers', '/api/staff/insights', '/api/staff/insights/fees'] + [f'/api/staff/customers/{i}' for i in ids] + \
         [f'/api/staff/customers/{i}/card' for i in ids] + ['/api/staff/customers/99999', '/api/staff/customers/abc/card']:
    same_get(p, JN, JG)
for p in ['/api/staff/autooffers', '/api/staff/insights/fees'] + [f'/api/staff/customers/{i}' for i in ids]:
    a, b = call(N, 'GET', p, jar=JN), call(G, 'GET', p, jar=JG)
    check(f'{p}: values identical', a == b, (a, b))
a, b = call(N, 'GET', '/api/staff/insights', jar=JN), call(G, 'GET', '/api/staff/insights', jar=JG)
untie = lambda h: [{**x, 'top': [t['qty'] for t in x['top']]} for x in h]
check('insights today identical', untie([a[1]['today']]) == untie([b[1]['today']]), (a[1]['today'], b[1]['today']))
# ties in the top sellers come back in any order (unspecified in SQLite and Postgres alike)
untie = lambda h: [{**x, 'top': [t['qty'] for t in x['top']]} for x in h]
check('insights history identical (top-seller ties aside)', untie(a[1]['history']) == untie(b[1]['history']), [(x, y) for x, y in zip(untie(a[1]['history']), untie(b[1]['history'])) if x != y][:2])
same_get('/api/c/profile', CJ, CJ)
a, b = call(N, 'GET', '/api/c/profile'), call(G, 'GET', '/api/c/profile')
check('profile needs sign-in', a == b, (a, b))
res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    r.append(call(base, 'PUT', '/api/c/profile', {'birthday': '13-01'}, jar=CJ))
    r.append(call(base, 'PUT', '/api/c/profile', {'birthday': '04-15'}, jar=CJ))
    r.append(call(base, 'GET', '/api/c/profile', jar=CJ))
    r.append(call(base, 'PUT', '/api/c/profile', {'birthday': None}, jar=CJ))
    r.append(call(base, 'PUT', f'/api/staff/customers/{cid}', {'tags': ['vip', 'vip', ''], 'birthday': '2-30'}, jar=jar))
    r.append(call(base, 'PUT', f'/api/staff/customers/{cid}', {'notes': ' likes window ', 'tags': ['vip', 'nut allergy', 'vip'], 'birthday': '02-29'}, jar=jar))
    r.append(call(base, 'GET', f'/api/staff/customers/{cid}/card', jar=jar))
    c, d = call(base, 'GET', f'/api/staff/customers/{cid}', jar=jar)
    r.append((c, {k: d.get(k) for k in ['notes', 'tags', 'birthday', 'marketing', 'visitsCount', 'orderCount']}))
    r.append(call(base, 'PUT', f'/api/staff/customers/{cid}', {'notes': ''}, jar=jar))
    c, d = call(base, 'POST', '/api/staff/autooffers/run', {}, jar=jar)
    r.append((c, d))
    c, d = call(base, 'POST', '/api/staff/insights/send', {}, jar=jar)
    r.append((c, sorted(d)))
    c, d = call(base, 'GET', '/api/staff/audit', jar=jar)
    rows = d if isinstance(d, list) else d.get('entries', d.get('rows', []))
    r.append([(x.get('action'), x.get('detail')) for x in rows[:3]] if isinstance(rows, list) else rows)
for i, (x, y) in enumerate(zip(res['node'], res['go'])):
    check(f'write step {i} identical', x == y, (x, y))
# a list of existing customers (custimport.js / custimport.go): both servers say and keep the same thing
ROWS = [{'name': ' Lee  Sample ', 'email': 'LEE@Sample.example ', 'phone': '(717) 555-0171', 'birthday': '03-14', 'notes': ' Window ', 'marketing': True},
        {'name': 'Jo Example', 'email': 'jo@example.example', 'phone': '', 'birthday': '', 'notes': None, 'marketing': None},
        {'name': 'Same Phone', 'email': 'else@example.example', 'phone': '+1 717 555 0171'}, {'name': 'Again', 'email': 'lee@sample.example'},
        {'name': 'No Email'}, {'name': 'Odd Email', 'email': 5}, {'name': 'x', 'email': 'a@b'}, {'name': 'x', 'email': 'a b@c.example'}, {'name': '', 'email': 'q@example.example'},
        {'name': 'é' * 40, 'email': 'forty@example.example'}, {'name': '😀' * 10, 'email': 'emoji@example.example'}, {'name': 'x\x00', 'email': 'nul@example.example'},
        {'name': 'x', 'email': 'p@example.example', 'phone': 'ext 5'}, {'name': 'x', 'email': 'b@example.example', 'birthday': '2-30'},
        {'name': 'x', 'email': 'm@example.example', 'marketing': 1}, {'name': 'x', 'email': 'n@example.example', 'notes': 'n' * 501}, None, [], 'x', {'name': 'x', 'email': 'extra@example.example', 'pin': '1'}]
imp = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = imp[lab] = []
    for body in [{'rows': ROWS, 'dryRun': True}, {'rows': ROWS}, {'rows': ROWS}, {}, {'rows': []}, {'rows': [None] * 201}, {'rows': 'x'}, {'rows': ROWS, 'dryRun': 'no'}]:
        r.append(call(base, 'POST', '/api/staff/customers/import', body, jar=jar))
    c, d = call(base, 'GET', '/api/staff/customers', jar=jar)
    r.append(sorted((x['name'], x['email'], x['phone'], x['last_login_at']) for x in d if x['email'].endswith('.example')))
    c, d = call(base, 'GET', '/api/staff/audit', jar=jar)
    rows = d if isinstance(d, list) else d.get('entries', d.get('rows', []))
    r.append([x.get('detail') for x in rows if x.get('action') == 'customer.import'])
    r.append(call(base, 'POST', '/api/c/login', {'email': 'lee@sample.example', 'password': '!'}))
    for em in ['lee@sample.example', 'lee@sample.example']:  # their own account starts clean; the second try is refused
        c, d = call(base, 'POST', '/api/c/register', {'name': 'Lee S', 'email': em, 'password': 'long-enough-pass-1'})
        r.append((c, {k: v for k, v in (d.get('customer') or d).items() if k != 'id'}))
for i, (x, y) in enumerate(zip(imp['node'], imp['go'])):
    check(f'customer list step {i} identical', x == y, (x, y))
check('customer list added', imp['node'][1][1].get('added') == 5 and imp['node'][2][1].get('added') == 0, imp['node'][1])
# staff (not manager) can use the card + edit, not the full profile
SN, SG = '/tmp/j6_sn', '/tmp/j6_sg'
login(N, '5791', SN); login(G, '5791', SG)
same_get(f'/api/staff/customers/{cid}', SN, SG, 'staff: profile forbidden')
same_get(f'/api/staff/customers/{cid}/card', SN, SG, 'staff: card')
a, b = call(N, 'POST', '/api/staff/customers/import', {'rows': ROWS}, jar=SN), call(G, 'POST', '/api/staff/customers/import', {'rows': ROWS}, jar=SG)
check('staff: customer list forbidden', a == b and a[0] == 403, (a, b))
same_get('/api/staff/insights', SN, SG, 'staff: insights forbidden')
a, b = call(N, 'POST', '/api/staff/insights/send', {}, jar=JN.replace('j6_n', 'j6_sn')), call(G, 'POST', '/api/staff/insights/send', {}, jar=SG)
check('insights/send owner only', a == b, (a, b))
done()
