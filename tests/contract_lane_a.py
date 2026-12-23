"""pricedesk.js / watchreports.js vs their Go ports:
 - putting one dish's old price back from "Did it work?" (/price-desk/results flags, POST /price-desk/put-back/:id),
   also out of a planned batch without undoing the rest of it;
 - the monthly staff watch summary (/watch-reports/monthly, POST /watch-reports/monthly/send, the staff_watch_monthly
   setting);
 - low Google reviews waiting for a reply (/reviews-desk/waiting, POST /reviews-desk/waiting/check).
Google itself is never called: orders, price changes and fetched reviews are written straight into the database, as the
other suites do."""
import json, re, datetime
from contractlib import *
from tablekit import *

JN, JG = '/tmp/j_la_n', '/tmp/j_la_g'
login(N, '8642', JN); login(G, '8642', JG)
STAFF = [('Ann Sample', 'staff', '7131'), ('Pat Example', 'manager', '7132'), ('Lee Example', 'manager', '7133')]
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
IDS = ('id', 'userId', 'itemId', 'batch', 'today')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
utc = lambda days=0: (datetime.datetime.now(datetime.UTC).replace(tzinfo=None) + datetime.timedelta(days=days)).strftime('%Y-%m-%d %H:%M:%S')
addd = lambda d, n: (datetime.date.fromisoformat(d) + datetime.timedelta(days=n)).isoformat()

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    J = {}
    for name, role, pin in STAFF:
        J[name.split()[0]] = f'/tmp/j_la_{lab}_{pin}'; login(base, pin, J[name.split()[0]])
    uid = {k: q(lab, f"SELECT id FROM users WHERE name = '{k} {'Sample' if k == 'Ann' else 'Example'}'") for k in ('Ann', 'Pat', 'Lee')}

    # ================= put the old price back =================
    own(lab, "DELETE FROM price_changes")
    own(lab, "INSERT INTO menu_items (id, name, category, price_cents) VALUES (950611, 'LA Burger', 'LA', 1500), (950612, 'LA Latte', 'LA', 500), (950613, 'LA Pie', 'LA', 600), (950614, 'LA Soup', 'LA', 950), (950615, 'LA Tea', 'LA', 300)")
    own(lab, "INSERT INTO price_seen (item_id, cents) VALUES (950611, 1500), (950612, 500), (950613, 600), (950614, 950), (950615, 300)")
    orders = [  # (days ago paid, [(item, qty, price)])
        (-30, [(950611, 6, 1400), (950612, 1, 450)]), (-25, [(950611, 6, 1400)]), (-15, [(950611, 2, 1500), (950612, 3, 500)]), (-8, [(950611, 1, 1500), (950612, 2, 500)]),
        (-18, [(950613, 5, 700)]), (-14, [(950613, 2, 700)]),
        (-6, [(950614, 6, 900)]), (-1, [(950614, 1, 950)]),
        (-40, [(950615, 9, 350)]), (-12, [(950615, 1, 300)]),
    ]
    for i, (d, items) in enumerate(orders):
        own(lab, f"INSERT INTO orders (id, number, status, subtotal_cents, total_cents, created_by, created_at, paid_at) VALUES ({950621 + i}, {9721 + i}, 'paid', 1000, 1000, 1, '{utc(d)}', '{utc(d)}')")
        for it, qty, pc in items:
            own(lab, f"INSERT INTO order_items (order_id, item_id, name, qty, price_cents) VALUES ({950621 + i}, {it}, 'x', {qty}, {pc})")
    changes = [  # (item, old, new, days ago, batch, undone)
        (950611, 1400, 1500, -20, 'cccccccccccc', False),   # sold fewer: can be put back
        (950612, 450, 500, -20, 'cccccccccccc', False),     # same batch, sold more
        (950613, 700, 650, -10, None, False),               # sold fewer, but the price moved on since (now 600)
        (950614, 900, 950, -3, None, False),                # sold fewer, but only 3 days so far
        (950615, 350, 300, -14, 'dddddddddddd', True),      # undone
    ]
    for it, o, n, d, b, u in changes:
        own(lab, f"INSERT INTO price_changes (item_id, name, old_cents, new_cents, at, batch, undone_at) VALUES ({it}, 'LA dish {it}', {o}, {n}, '{utc(d)}', {repr(b) if b else 'NULL'}, {repr(utc(d + 1)) if u else 'NULL'})")
    cid = lambda it: q(lab, f"SELECT id FROM price_changes WHERE item_id = {it} AND put_back_of IS NULL ORDER BY id LIMIT 1")
    flags = lambda d: [(c['name'], c['worse'], c['canPutBack'], c['putBackNote'], c['nowCents'], c['putBackAt'] is not None) for c in d['changes']]
    st, d = C('GET', '/price-desk/results', j=J['Pat'])
    r.append((st, strip(d)))
    r.append(flags(d))
    r.append(flags(C('GET', '/price-desk/results?days=7')[1]))
    r.append(C('POST', f'/price-desk/put-back/{cid(950611)}', {}, J['Ann'])[0])     # staff may not
    r.append(C('POST', f'/price-desk/put-back/{cid(950611)}', {}, J['Pat'])[0])     # nor a manager
    r.append(S('POST', f'/price-desk/put-back/{cid(950611)}', {}))
    r.append(q(lab, "SELECT price_cents FROM menu_items WHERE id = 950611"))
    r.append(q(lab, "SELECT price_cents FROM menu_items WHERE id = 950612"))   # the rest of the batch stays
    r.append(col(lab, "SELECT old_cents || '>' || new_cents || ':' || CASE WHEN put_back_of IS NOT NULL THEN 1 ELSE 0 END || ':' || CASE WHEN batch IS NULL THEN 1 ELSE 0 END FROM price_changes WHERE item_id = 950611 ORDER BY id DESC LIMIT 1"))
    r.append(q(lab, "SELECT COUNT(*) FROM price_changes WHERE item_id = 950611"))
    r.append(q(lab, "SELECT detail FROM audit WHERE action = 'menu.price_put_back' ORDER BY id DESC LIMIT 1"))
    r.append(S('POST', f'/price-desk/put-back/{cid(950611)}', {}))                  # already put back
    r.append(S('POST', f'/price-desk/put-back/{cid(950613)}', {}))                  # changed since
    r.append(S('POST', f'/price-desk/put-back/{cid(950615)}', {}))                  # undone
    r.append(S('POST', '/price-desk/put-back/99999999', {}))
    r.append(C('POST', '/price-desk/put-back/abc', {})[0])
    pb = q(lab, "SELECT id FROM price_changes WHERE put_back_of IS NOT NULL")
    r.append(S('POST', f'/price-desk/put-back/{pb}', {}))                           # a put-back itself
    own(lab, "UPDATE menu_items SET price_cents = 990 WHERE id = 950614")           # edited on the menu: picked up by the sweep
    st, d = C('GET', '/price-desk/results')
    r.append((st, strip(d)))
    r.append(flags(d))
    r.append(S('POST', f'/price-desk/put-back/{cid(950614)}', {}))                  # changed since (a later change)
    r.append(S('POST', '/price-plan/undo/cccccccccccc', {}))                       # the batch: the latte goes back, the burger is skipped
    r.append([(b['count'], b['undone'], [(i['name'], i['oldCents'], i['newCents'], i['nowCents'], i['changedSince']) for i in b['items']]) for b in C('GET', '/price-plan/history')[1]['batches']])
    r.append(flags(C('GET', '/price-desk/results')[1]))
    own(lab, "INSERT INTO price_changes (item_id, name, old_cents, new_cents, at) VALUES (950615, 'LA Tea', 300, 300, '2020-01-01 00:00:00')")
    r.append(S('POST', f'/price-desk/put-back/{q(lab, "SELECT id FROM price_changes WHERE old_cents = new_cents")}', {}))
    own(lab, "DELETE FROM menu_items WHERE id = 950613")
    r.append([c['putBackNote'] for c in C('GET', '/price-desk/results')[1]['changes'] if c['name'] == 'LA dish 950613'])

    # ================= monthly staff watch =================
    r.append(C('GET', '/watch-reports/monthly', j=J['Ann'])[0])
    for sql in ("UPDATE orders SET created_by = NULL", "DELETE FROM void_log", "DELETE FROM refunds", "DELETE FROM staff_watch_months"):
        own(lab, sql)
    st, m = C('GET', '/watch-reports/monthly', j=J['Pat'])
    r.append((st, strip(m)))
    day = addd(m['from'], 5) + ' 16:00:00'
    oid = [960000]
    def order(who, cents, at=day):
        oid[0] += 1
        own(lab, f"INSERT INTO orders (id, number, status, subtotal_cents, total_cents, created_by, created_at, paid_at) VALUES ({oid[0]}, {oid[0] - 950000}, 'paid', {cents}, {cents}, {uid[who]}, '{at}', '{at}')")
        return oid[0]
    ann = [order('Ann', 1000) for _ in range(4)]
    pat = [order('Pat', 1000) for _ in range(10)]
    lee = [order('Lee', 1000) for _ in range(2)]
    for o in ann[:3]: own(lab, f"INSERT INTO void_log (kind, order_id, amount_cents, reason, user_id, at) VALUES ('comp', {o}, 300, 'slow', {uid['Ann']}, '{day}')")
    own(lab, f"INSERT INTO void_log (kind, order_id, amount_cents, reason, user_id, at) VALUES ('comp', {pat[0]}, 100, 'cold', {uid['Pat']}, '{day}')")
    for o in lee[:2] + [pat[1]]: own(lab, f"INSERT INTO refunds (order_id, amount_cents, reason, user_id, at) VALUES ({o}, 500, 'x', {uid['Lee']}, '{day}')")
    order('Ann', 50000, addd(m['to'], 1) + ' 16:00:00')                                 # this month: not counted
    own(lab, f"INSERT INTO void_log (kind, order_id, amount_cents, reason, user_id, at) VALUES ('comp', {pat[2]}, 900, 'x', {uid['Pat']}, '{addd(m['from'], -1)} 16:00:00')")  # the month before
    st, m2 = C('GET', '/watch-reports/monthly')
    r.append((st, strip(m2)))
    r.append((m2['text'], m2['flagged'], m2['top'] and m2['top']['name']))
    st, s = C('PUT', '/settings', {'staff_watch_monthly': '0'}, J['Pat'])
    r.append((st, s.get('staff_watch_monthly')))
    r.append(C('PUT', '/settings', {'staff_watch_monthly': '2'}, J['Pat'])[0])
    r.append(C('GET', '/watch-reports/monthly')[1]['enabled'])
    r.append(C('PUT', '/settings', {'staff_watch_monthly': '1'})[1].get('staff_watch_monthly'))
    r.append(C('POST', '/watch-reports/monthly/send', {}, J['Pat'])[0])            # owners only
    r.append(S('POST', '/watch-reports/monthly/send', {}))
    r.append(S('POST', '/watch-reports/monthly/send', {}))                        # once a month
    r.append((q(lab, "SELECT COUNT(*) FROM staff_watch_months"), q(lab, "SELECT text FROM staff_watch_months")))
    own(lab, f"DELETE FROM void_log WHERE user_id = {uid['Ann']}")
    own(lab, "DELETE FROM refunds")
    r.append(C('GET', '/watch-reports/monthly')[1]['text'])

    # ================= low reviews waiting for a reply =================
    own(lab, "DELETE FROM google_reviews_seen"); own(lab, "DELETE FROM google_review_replies")
    seen = [  # (key, author, rating, days ago)
        ('la-k1', 'Pat Example', 2, -3.2), ('la-k2', '', 3, -1), ('la-k3', 'Lee Example', 1, -40), ('la-k4', 'Ann Sample', 5, -5),
        ('la-k5', 'Sam Sample', 2, -4), ('la-k6', 'Kim Sample', 0, -5),
    ]
    for k, a, rt, d in seen:
        own(lab, f"INSERT INTO google_reviews_seen (review_key, author, rating, text, posted_at, first_seen) VALUES ('{k}', '{a}', {rt}, 'Text {k}', '{utc(d)}', '{utc(d)}')")
    own(lab, f"INSERT INTO google_review_replies (review_key, reply, user_id, at) VALUES ('la-k5', 'Thanks', 1, '{utc(-1)}')")
    r.append(C('GET', '/reviews-desk/waiting', j=J['Ann'])[0])
    r.append(S('GET', '/reviews-desk/waiting', j=J['Pat']))
    r.append(C('POST', '/reviews-desk/waiting/check', {}, J['Ann'])[0])
    r.append(S('POST', '/reviews-desk/waiting/check', {}, J['Pat']))
    r.append(col(lab, "SELECT review_key FROM google_reviews_seen WHERE reminded_at IS NOT NULL ORDER BY review_key"))
    r.append(S('POST', '/reviews-desk/waiting/check', {}))                        # once per review
    r.append(C('POST', '/reviews-desk/replied', {'reviewKey': 'la-k2', 'reply': 'Sorry'}, J['Pat'])[0])
    r.append(C('GET', '/reviews-desk/waiting')[1]['count'])
    r.append(C('POST', '/reviews-desk/replied', {'reviewKey': 'la-k2', 'replied': False})[0])
    r.append(C('GET', '/reviews-desk/waiting')[1]['count'])
    own(lab, f"UPDATE google_reviews_seen SET posted_at = '{utc(-2.5)}' WHERE review_key = 'la-k2'")
    own(lab, f"INSERT INTO google_reviews_seen (review_key, author, rating, text, posted_at, first_seen) VALUES ('la-k7', 'Ann Sample', 3, '', '{utc(-2.1)}', '{utc(-2.1)}')")
    r.append(S('POST', '/reviews-desk/waiting/check', {}))                        # two at once
    r.append(col(lab, "SELECT review_key FROM google_reviews_seen WHERE reminded_at IS NOT NULL ORDER BY review_key"))
    r.append(S('GET', '/reviews-desk/waiting'))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
done()
