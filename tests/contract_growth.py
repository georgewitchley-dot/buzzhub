"""growth.js vs growth.go: loyalty rewards and post-visit feedback.
Extra env: NODE_DB (the Node server's SQLite file) and PG (psql connection args) to seed both databases."""
import os, sqlite3, subprocess, uuid
from contractlib import *
NODE_DB = os.environ.get('NODE_DB', '/tmp/bh3a/buzzhub.db')
PG = os.environ.get('PG', '-h /tmp -p 54329 -U buzzhub -d agent3').split()
def both_sql(q):
    """Run the same statement on the Node SQLite file and the Go Postgres database; returns the SQLite rows."""
    db = sqlite3.connect(NODE_DB, timeout=10); cur = db.execute(q); rows = cur.fetchall(); db.commit(); db.close()
    subprocess.run(['psql', *PG, '-qtAc', q], check=True, capture_output=True)
    return rows
def node_sql(q):
    db = sqlite3.connect(NODE_DB, timeout=10); rows = db.execute(q).fetchall(); db.close(); return rows
def pg_sql(q):
    return [r.split('|') for r in subprocess.run(['psql', *PG, '-tAc', q], capture_output=True, text=True).stdout.split('\n') if r]

jn, jg = '/tmp/j3_n', '/tmp/j3_g'
login(N, '8642', jn); login(G, '8642', jg)
sn, sg = '/tmp/j3s_n', '/tmp/j3s_g'
login(N, '5791', sn); login(G, '5791', sg)

# GET routes
for p in ['/api/staff/feedback', '/api/staff/rewards/lookup?code=123456', '/api/staff/rewards/lookup?code=12', '/api/staff/customers/1/rewards',
          '/api/staff/customers/abc/rewards', '/api/f/tokTOKtokTOKtokTOKtok1', '/api/f/th2xxxxxxxxxxxxxxxxx', '/api/f/short', '/api/f/nope-nope-nope-nope-nope', '/api/c/loyalty']:
    a, b = same_get(p, jn, jg)
    if a[0] >= 400: check(f'{p}: same error', a == b, (a, b))
a, b = same_get('/api/staff/feedback', sn, sg, 'feedback as staff')
check('feedback as staff: same error', a == b, (a, b))
a, b = call(N, 'GET', '/api/f/tokTOKtokTOKtokTOKtok1'), call(G, 'GET', '/api/f/tokTOKtokTOKtokTOKtok1')
strip = lambda d: {k: v for k, v in d.items() if k != 'dishes'}  # dishes come from pass.js (h.feedbackDishes), another module
check('feedback page same values', a[0] == b[0] and strip(a[1]) == strip(b[1]), (a, b))
a, b = call(N, 'GET', '/api/staff/feedback', jar=jn), call(G, 'GET', '/api/staff/feedback', jar=jg)
check('feedback list same stats/dist', a[1]['stats'] == b[1]['stats'] and a[1]['dist'] == b[1]['dist'] and len(a[1]['rows']) == len(b[1]['rows']), (a[1]['stats'], b[1]['stats'], a[1]['dist'], b[1]['dist']))
nots = lambda rows: [{k: v for k, v in r.items() if k != 'responded_at'} for r in rows]
check('feedback rows same', nots(a[1]['rows']) == nots(b[1]['rows']), (a[1]['rows'][:2], b[1]['rows'][:2]))

# feedback answers
tok = node_sql("SELECT token FROM feedback WHERE responded_at IS NULL ORDER BY id LIMIT 1")[0][0]
res = {}
for base, lab in [(N, 'node'), (G, 'go')]:
    r = [call(base, 'POST', f'/api/f/{tok}', {'rating': 9}),
         call(base, 'POST', f'/api/f/{tok}', {'rating': 2.5, 'comment': 'x' * 601}),
         call(base, 'POST', f'/api/f/{tok}', {}),
         call(base, 'POST', f'/api/f/{tok}', {'rating': 2, 'comment': '  Slow food, cold fries  ', 'dishes': [{'name': 'Fries', 'liked': 0}]}),
         call(base, 'POST', f'/api/f/{tok}', {'rating': 3}),
         call(base, 'POST', f'/api/f/{tok}/review', {}),
         call(base, 'POST', '/api/f/nope-nope-nope-nope-nope/review', {}),
         call(base, 'POST', '/api/f/nope-nope-nope-nope-nope', {'rating': 5}),
         call(base, 'POST', '/api/f/tokTOKtokTOKtokTOKtok1', {'rating': 5}),
         call(base, 'GET', f'/api/f/{tok}')]
    res[lab] = r
for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'feedback write #{i}: same answer', a[0] == b[0] and (a[1] == b[1] if i != 3 else set(a[1]) == set(b[1])), (a, b))
check('low rating answered', res['go'][3][0] == 200 and res['go'][3][1]['ok'], res['go'][3])
q = f"SELECT rating, COALESCE(comment, 'NULL'), review_clicked FROM feedback WHERE token = '{tok}'"
check('feedback stored the same', [list(map(str, r)) for r in node_sql(q)] == pg_sql(q), (node_sql(q), pg_sql(q)))
q = "SELECT action, detail FROM audit WHERE action = 'feedback.received' ORDER BY id DESC LIMIT 1"
check('feedback audit the same', [list(r) for r in node_sql(q)] == pg_sql(q), (node_sql(q), pg_sql(q)))

# loyalty: a customer account sees its visits
mail = f'ct{uuid.uuid4().hex[:8]}@example.com'
cn, cg = '/tmp/j3c_n', '/tmp/j3c_g'
for base, jar in [(N, cn), (G, cg)]:
    subprocess.run(['rm', '-f', jar])
    c, d = call(base, 'POST', '/api/c/register', {'name': 'Loyal Tester', 'email': mail, 'password': 'Very-good-pass-123'}, jar=jar)
    check(f'{base}: register customer', c == 200, (c, d))
a, b = call(N, 'GET', '/api/c/loyalty', jar=cn), call(G, 'GET', '/api/c/loyalty', jar=cg)
check('loyalty: same answer', a == b, (a, b))
# countVisit + scheduleFeedback through the seat flow: 4 visits already, the 5th earns a reward
both_sql(f"UPDATE customers SET visits = 4 WHERE email = '{mail}'")
cid = node_sql(f"SELECT id FROM customers WHERE email = '{mail}'")[0][0]
check('same customer id on both', str(cid) == pg_sql(f"SELECT id FROM customers WHERE email = '{mail}'")[0][0])
seat = {}
for base, jar, lab in [(N, jn, 'node'), (G, jg, 'go')]:
    c, d = call(base, 'POST', '/api/staff/guests', {'name': 'Loyal Tester', 'partySize': 2}, jar=jar)
    gid = d['guest']['id']
    (lambda q: (sqlite3.connect(NODE_DB).execute(q).connection.commit()) if lab == 'node' else subprocess.run(['psql', *PG, '-qtAc', q]))(f"UPDATE guests SET customer_id = {cid} WHERE id = {gid}")
    seat[lab] = (call(base, 'POST', f'/api/staff/guests/{gid}/seat', {}, jar=jar), gid)
check('seat ok on both', seat['node'][0][0] == seat['go'][0][0] == 200, seat)
q = f"SELECT visits FROM customers WHERE id = {cid}"
check('visit counted on both', [[str(r[0])] for r in node_sql(q)] == pg_sql(q) == [['5']], (node_sql(q), pg_sql(q)))
check('feedback scheduled on both', node_sql(f"SELECT COUNT(*) FROM feedback WHERE guest_id = {seat['node'][1]}")[0][0] == 1 and pg_sql(f"SELECT COUNT(*) FROM feedback WHERE guest_id = {seat['go'][1]}") == [['1']])
q = "SELECT action, detail FROM audit WHERE action = 'loyalty.earned' ORDER BY id DESC LIMIT 1"
check('reward audit the same', [list(r) for r in node_sql(q)] == pg_sql(q), (node_sql(q), pg_sql(q)))
a, b = call(N, 'GET', '/api/c/loyalty', jar=cn), call(G, 'GET', '/api/c/loyalty', jar=cg)
check('loyalty after reward: same shape', a[0] == b[0] == 200 and not diff(shape(a[1]), shape(b[1])) and len(a[1]['rewards']) == len(b[1]['rewards']) == 1, (a, b))
check('loyalty after reward: same values', {k: v for k, v in a[1].items() if k != 'rewards'} == {k: v for k, v in b[1].items() if k != 'rewards'}, (a, b))
same_get(f'/api/staff/customers/{cid}/rewards', jn, jg)
out = {}
for base, jar, lab in [(N, jn, 'node'), (G, jg, 'go')]:
    rw = call(base, 'GET', f'/api/staff/customers/{cid}/rewards', jar=jar)[1][0]
    lk = call(base, 'GET', f"/api/staff/rewards/lookup?code={rw['code'][:3]}-{rw['code'][3:]}", jar=sn if lab == 'node' else sg)
    r1 = call(base, 'POST', f"/api/staff/rewards/{rw['id']}/redeem", {}, jar=jar)
    r2 = call(base, 'POST', f"/api/staff/rewards/{rw['id']}/redeem", {}, jar=jar)
    r3 = call(base, 'POST', '/api/staff/rewards/0/redeem', {}, jar=jar)
    out[lab] = (lk[0], {k: v for k, v in lk[1].items() if k not in ('id', 'created_at')}, r1, r2, r3)
check('reward lookup/redeem same', out['node'] == out['go'], out)
q = "SELECT action, detail FROM audit WHERE action = 'loyalty.redeem' ORDER BY id DESC LIMIT 1"
check('redeem audit the same', [list(r) for r in node_sql(q)] == pg_sql(q), (node_sql(q), pg_sql(q)))
done()
