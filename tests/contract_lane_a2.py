"""nudges.js vs its Go port (nudges.go):
 - "send someone home": GET /watch-alerts/send-home, POST /watch-alerts/send-home/check and the settings
   sendhome_per_person_cents / sendhome_hours (people on the clock come from the Command Center's hourly count);
 - "price change result": GET /price-desk/results/ready, POST /price-desk/results/ready/check (one push per change whose
   14-day window completed in the last 3 days);
 - review reply speed: GET /reviews-desk/reply-speed?months=N.
The business time zone is set so that it is 2 pm locally, so the last full hours are always the same on both servers.
Orders, shifts, price changes and fetched reviews are written straight into the database, as the other suites do."""
import re, datetime, time
from contractlib import *
from tablekit import *

JN, JG = '/tmp/j_la2_n', '/tmp/j_la2_g'
login(N, '8642', JN); login(G, '8642', JG)
STAFF = [('Ann Sample', 'staff', '7231'), ('Pat Example', 'manager', '7232'), ('Lee Example', 'manager', '7233'), ('Kim Sample', 'staff', '7234')]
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
MONTH = re.compile(r'^\d{4}-\d{2}$')
IDS = ('id', 'userId', 'itemId', 'changeId', 'today')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    if isinstance(v, str) and MONTH.match(v): return 'MONTH'
    return v
now = lambda: datetime.datetime.now(datetime.UTC).replace(tzinfo=None)
fmt = lambda t: t.strftime('%Y-%m-%d %H:%M:%S')
utc = lambda days=0: fmt(now() + datetime.timedelta(days=days))
hrs = lambda h: fmt(now() - datetime.timedelta(hours=h))

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    J = {}
    for name, role, pin in STAFF:
        J[name.split()[0]] = f'/tmp/j_la2_{lab}_{pin}'; login(base, pin, J[name.split()[0]])
    uid = {k: q(lab, f"SELECT id FROM users WHERE name LIKE '{k} %'") for k in ('Ann', 'Pat', 'Lee', 'Kim')}

    # ================= send someone home =================
    while now().minute >= 57: time.sleep(5)       # keep the whole run inside one hour
    t0 = now(); off = 14 - t0.hour
    if off > 14: off -= 24
    if off < -12: off += 24
    tz = 'Etc/GMT' if off == 0 else (f'Etc/GMT-{off}' if off > 0 else f'Etc/GMT+{-off}')
    r.append(C('PUT', '/settings', {'timezone': tz})[0])
    hour0 = t0.replace(minute=0, second=0, microsecond=0)
    for sql in ("DELETE FROM shifts", "DELETE FROM sendhome_nudges", "DELETE FROM order_items", "DELETE FROM orders"):
        own(lab, sql)
    r.append(C('GET', '/watch-alerts/send-home', j=J['Ann'])[0])                     # managers only
    r.append(S('GET', '/watch-alerts/send-home', j=J['Pat']))                        # off by default
    r.append(S('POST', '/watch-alerts/send-home/check', {}, J['Pat']))
    for bad in ({'sendhome_hours': 0}, {'sendhome_hours': 7}, {'sendhome_per_person_cents': -1}, {'sendhome_per_person_cents': 'x'}):
        r.append(C('PUT', '/settings', bad)[0])
    st, s = C('PUT', '/settings', {'sendhome_per_person_cents': 5000, 'sendhome_hours': 2})
    r.append((st, s.get('sendhome_per_person_cents'), s.get('sendhome_hours')))
    for who in ('Ann', 'Pat', 'Kim'):
        own(lab, f"INSERT INTO shifts (user_id, clock_in) VALUES ({uid[who]}, '{fmt(hour0 - datetime.timedelta(hours=3) + datetime.timedelta(minutes=10))}')")
    sales = [(hour0 - datetime.timedelta(hours=2, minutes=-30), 9000), (hour0 - datetime.timedelta(hours=1, minutes=-30), 12000), (hour0, 50000)]
    for i, (t, cents) in enumerate(sales):
        own(lab, f"INSERT INTO orders (id, number, status, subtotal_cents, total_cents, created_by, created_at, paid_at) VALUES ({970001 + i}, {8801 + i}, 'paid', {cents}, {cents}, 1, '{fmt(t)}', '{fmt(t)}')")
    r.append(S('GET', '/watch-alerts/send-home'))
    r.append(C('POST', '/watch-alerts/send-home/check', {}, J['Ann'])[0])
    r.append(S('POST', '/watch-alerts/send-home/check', {}, J['Pat']))
    r.append(S('POST', '/watch-alerts/send-home/check', {}, J['Lee']))            # once a day
    r.append((q(lab, "SELECT COUNT(*) FROM sendhome_nudges"), q(lab, "SELECT text FROM sendhome_nudges"), q(lab, "SELECT per_person_cents FROM sendhome_nudges"), q(lab, "SELECT staff FROM sendhome_nudges")))
    own(lab, "DELETE FROM sendhome_nudges")
    C('PUT', '/settings', {'sendhome_per_person_cents': 3500})
    r.append(S('GET', '/watch-alerts/send-home'))                                    # 13:00 made $40 a person
    C('PUT', '/settings', {'sendhome_per_person_cents': 4050, 'sendhome_hours': 3})
    r.append(S('GET', '/watch-alerts/send-home'))                                    # 11:00 counts too
    C('PUT', '/settings', {'sendhome_hours': 4})
    r.append(S('GET', '/watch-alerts/send-home'))                                    # nobody on at 10:00
    C('PUT', '/settings', {'sendhome_hours': 1})
    r.append(S('GET', '/watch-alerts/send-home'))
    own(lab, f"UPDATE shifts SET clock_out = '{hrs(0.01)}' WHERE user_id IN ({uid['Ann']}, {uid['Kim']})")
    r.append(S('GET', '/watch-alerts/send-home'))                                    # only one left on now
    r.append(S('POST', '/watch-alerts/send-home/check', {}))
    C('PUT', '/settings', {'sendhome_per_person_cents': 0})
    r.append(S('GET', '/watch-alerts/send-home'))

    # ================= price change result =================
    for sql in ("DELETE FROM price_changes", "DELETE FROM price_result_pushes", "DELETE FROM order_items", "DELETE FROM orders"):
        own(lab, sql)
    items = [(970101, 'A2 Burger', 1500), (970102, 'A2 Latte', 500), (970103, 'A2 Pie', 600), (970104, 'A2 Soup', 950), (970105, 'A2 Tea', 350),
             (970106, 'A2 Cake', 1450), (970107, 'A2 Wrap', 800), (970108, 'A2 Salad', 1000)]
    own(lab, "INSERT INTO menu_items (id, name, category, price_cents) VALUES " + ', '.join(f"({i}, '{n}', 'A2', {p})" for i, n, p in items))
    own(lab, "INSERT INTO price_seen (item_id, cents) VALUES " + ', '.join(f"({i}, {p})" for i, n, p in items) + " ON CONFLICT(item_id) DO UPDATE SET cents = excluded.cents")
    orders = [  # (days ago paid, [(item, qty, price)])
        (-20, [(970101, 6, 1400), (970102, 1, 450)]), (-8, [(970101, 2, 1500), (970102, 5, 500)]),
        (-18, [(970103, 5, 700)]), (-5, [(970103, 1, 650), (970106, 3, 1450)]),
        (-25, [(970104, 4, 900)]), (-12, [(970104, 4, 950)]), (-15, [(970105, 2, 300)]), (-3, [(970105, 1, 350)]),
        (-20, [(970107, 2, 800)]), (-20, [(970108, 3, 1000)]), (-4, [(970108, 1, 1100)]),
    ]
    for i, (d, its) in enumerate(orders):
        own(lab, f"INSERT INTO orders (id, number, status, subtotal_cents, total_cents, created_by, created_at, paid_at) VALUES ({970201 + i}, {8901 + i}, 'paid', 1000, 1000, 1, '{utc(d)}', '{utc(d)}')")
        for it, qty, pc in its:
            own(lab, f"INSERT INTO order_items (order_id, item_id, name, qty, price_cents) VALUES ({970201 + i}, {it}, 'x', {qty}, {pc})")
    changes = [  # (item, name, old, new, days ago, undone)
        (970101, 'A2 Burger', 1400, 1500, -15, False),     # sold fewer, still at the new price: can be put back
        (970102, 'A2 Latte', 450, 500, -16.5, False),      # sold more: working
        (970103, 'A2 Pie', 700, 650, -14.5, False),        # sold fewer, but the price moved on since (now 600)
        (970104, 'A2 Soup', 900, 950, -20, False),         # window completed 6 days ago: too old to push
        (970105, 'A2 Tea', 300, 350, -10, False),          # not two weeks yet
        (970106, 'A2 Cake', 1400, 1450, -15.2, False),     # nothing sold before
        (970107, 'A2 Wrap', 700, 800, -15, True),          # undone
        (970108, 'A2 Salad', 1000, 1100, -16, False),      # old price already put back
    ]
    for it, nm, o, n, d, u in changes:
        own(lab, f"INSERT INTO price_changes (item_id, name, old_cents, new_cents, at, undone_at) VALUES ({it}, '{nm}', {o}, {n}, '{utc(d)}', {repr(utc(d + 1)) if u else 'NULL'})")
    sal = q(lab, "SELECT id FROM price_changes WHERE item_id = 970108")
    own(lab, f"INSERT INTO price_changes (item_id, name, old_cents, new_cents, at, put_back_of) VALUES (970108, 'A2 Salad', 1100, 1000, '{utc(-2)}', {sal})")
    r.append(C('GET', '/price-desk/results/ready', j=J['Ann'])[0])
    r.append(S('GET', '/price-desk/results/ready', j=J['Pat']))
    r.append(C('POST', '/price-desk/results/ready/check', {}, J['Ann'])[0])
    r.append(S('POST', '/price-desk/results/ready/check', {}, J['Pat']))
    r.append(S('POST', '/price-desk/results/ready/check', {}))                       # once per change
    r.append(col(lab, "SELECT name || ': ' || text FROM price_result_pushes ORDER BY name"))
    r.append(S('GET', '/price-desk/results/ready'))

    # ================= review reply speed =================
    own(lab, "DELETE FROM google_reviews_seen"); own(lab, "DELETE FROM google_review_replies")
    rv = [  # (key, author, stars, hours ago posted, reply after hours or None)
        ('a2-1', 'Pat Example', 2, 50.05, 5), ('a2-2', 'Lee Example', 1, 40.05, 20.5), ('a2-3', '', 3, 30.05, None),
        ('a2-4', 'Ann  Q Sample', 3, 100.05, 2), ('a2-5', 'Kim Sample', 2, 60.05, -1), ('a2-6', 'Sam Sample', 5, 20.05, 1),
        ('a2-7', 'Jo Example', 2, 10.05, None), ('a2-8', 'Max Example', 1, 70.05, 1), ('a2-9', 'Lou Example', 1, 45 * 24 + 0.05, 48),
        ('a2-10', 'Old Example', 1, 400 * 24, 3), ('a2-11', 'Two Example', 2, 80.05, 7.25),
    ]
    for k, a, st_, ago, after in rv:
        posted = now() - datetime.timedelta(hours=ago)
        own(lab, f"INSERT INTO google_reviews_seen (review_key, author, rating, text, posted_at, first_seen) VALUES ('{k}', '{a}', {st_}, 'x', '{fmt(posted)}', '{fmt(posted)}')")
        if after is not None:
            own(lab, f"INSERT INTO google_review_replies (review_key, reply, user_id, at) VALUES ('{k}', 'Thanks', 1, '{fmt(posted + datetime.timedelta(hours=after))}')")
    r.append(C('GET', '/reviews-desk/reply-speed', j=J['Ann'])[0])
    r.append(S('GET', '/reviews-desk/reply-speed', j=J['Pat']))
    r.append(S('GET', '/reviews-desk/reply-speed?months=2'))
    r.append(C('GET', '/reviews-desk/reply-speed?months=abc')[1]['months'])
    r.append(C('GET', '/reviews-desk/reply-speed?months=99')[1]['months'])
    r.append(C('GET', '/reviews-desk/reply-speed?months=0')[1]['months'])
    r.append(S('GET', '/reviews-desk/reply-speed?months=24')[1]['total'])

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, [x for x in zip(str(a).split(', '), str(b).split(', ')) if x[0] != x[1]][:4] or (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
done()
