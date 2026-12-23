"""Round 45 lane A3, Node vs Go:
 - the "send someone home" push names who could go home (GET /watch-alerts/send-home: text and suggest), by the same
   rule the labor screen uses (GET /labor-now suggestHome: longest on, hourly staff only, keeping the minimum crew);
 - an inspector link remembers when it was first opened (firstViewedAt in GET /inspector-binder/links), once, and a
   broken push device never breaks the inspector's answer;
 - a new 1 or 2 star Google review is pushed right away, once (google_reviews_seen.alerted_at, setting
   review_alert_instant); the 2-day reminder still works for those reviews (alertedAt in GET /reviews-desk/waiting).
   The Google fetch part needs both servers started with PLACES_API_BASE=http://127.0.0.1:$A3_PLACES_PORT and
   A3_PLACES_PORT set for this script (a fake Google answers there); without it that part is skipped on both.
Data is written straight into the databases, as the other suites do."""
import re, datetime, time, os, json, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from contractlib import *
from tablekit import *

JN, JG = '/tmp/j_la3_n', '/tmp/j_la3_g'
login(N, '8642', JN); login(G, '8642', JG)
STAFF = [('Ann Sample', 'staff', '7331'), ('Pat Example', 'manager', '7332'), ('Kim Sample', 'staff', '7334'), ('Lou Example', 'staff', '7335')]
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
IDS = ('id', 'userId', 'today', 'hourNow', 'token', 'link', 'h')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, list): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    return v
now = lambda: datetime.datetime.now(datetime.UTC).replace(tzinfo=None)
fmt = lambda t: t.strftime('%Y-%m-%d %H:%M:%S')
hrs = lambda h: fmt(now() - datetime.timedelta(hours=h))
iso = lambda days: (now() - datetime.timedelta(days=days)).strftime('%Y-%m-%dT%H:%M:%S.123456Z')

# ----- a fake Google Places answer, by place ID -----
PORT = os.environ.get('A3_PLACES_PORT')
LONG = 'Cold food and   a very long wait.\nThe server forgot our drinks twice, and the fries came out soggy and late. Never again.'
def rv(name, author, stars, days, text=''):
    return {'name': name, 'rating': stars, 'text': {'text': text}, 'publishTime': iso(days), 'authorAttribution': {'displayName': author}, 'relativePublishTimeDescription': 'x'}
PLACES = {}
def places_for():
    base = [rv('places/x/reviews/a3-1', 'Pat Example', 1, 1, LONG), rv('places/x/reviews/a3-2', '', 2, 2, ''), rv('places/x/reviews/a3-3', 'Lee Example', 3, 1, 'Fine'),
            rv('places/x/reviews/a3-4', 'Old Example', 1, 10, 'Old news'), rv('places/x/reviews/a3-5', 'Sam Sample', 5, 0.5, 'Great')]
    PLACES['ChIJa3PlaceOneOneOneOne'] = {'rating': 3.4, 'userRatingCount': 50, 'reviews': base}
    PLACES['ChIJa3PlaceTwoTwoTwoTwo'] = {'rating': 3.3, 'userRatingCount': 51, 'reviews': base + [rv('places/x/reviews/a3-6', 'Jo  Q Example', 2, 0.1, 'Short and sad')]}
    PLACES['ChIJa3PlaceThreeThreeThr'] = {'rating': 3.2, 'userRatingCount': 52, 'reviews': [rv('places/x/reviews/a3-7', 'Max Example', 1, 0.1, 'Bad')]}
class H(BaseHTTPRequestHandler):
    def do_GET(self):
        pid = self.path.split('?')[0].rsplit('/', 1)[-1]
        body = json.dumps(PLACES.get(pid, {})).encode()
        self.send_response(200 if pid in PLACES else 404); self.send_header('Content-Type', 'application/json'); self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass
if PORT:
    srv = ThreadingHTTPServer(('127.0.0.1', int(PORT)), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = []
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m != 'GET' else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    J = {}
    for name, role, pin in STAFF:
        J[name.split()[0]] = f'/tmp/j_la3_{lab}_{pin}'; login(base, pin, J[name.split()[0]])
    uid = {k: q(lab, f"SELECT id FROM users WHERE name LIKE '{k} %'") for k in ('Ann', 'Pat', 'Kim', 'Lou')}

    # ================= 1. send someone home: who =================
    while now().minute >= 55: time.sleep(5)       # keep the whole part inside one hour
    t0 = now(); off = 14 - t0.hour
    if off > 14: off -= 24
    if off < -12: off += 24
    tz = 'Etc/GMT' if off == 0 else (f'Etc/GMT-{off}' if off > 0 else f'Etc/GMT+{-off}')
    r.append(C('PUT', '/settings', {'timezone': tz, 'staff_min': 1, 'labor_target_pct': 25})[0])
    hour0 = t0.replace(minute=0, second=0, microsecond=0)
    for sql in ("DELETE FROM shifts", "DELETE FROM sendhome_nudges", "DELETE FROM order_items", "DELETE FROM orders"):
        own(lab, sql)
    own(lab, f"UPDATE users SET hourly_cents = 1500 WHERE id IN ({uid['Ann']}, {uid['Kim']})")
    own(lab, f"UPDATE users SET hourly_cents = 1800 WHERE id = {uid['Pat']}")
    own(lab, f"UPDATE users SET hourly_cents = 0 WHERE id = {uid['Lou']}")
    C('PUT', '/settings', {'sendhome_per_person_cents': 5000, 'sendhome_hours': 1})
    # Ann on 6.2 h, Kim 3.4 h, Pat (manager) 7 h, Lou (no hourly pay) 8 h: all over the last full hour
    for who, h in (('Ann', 6.2), ('Kim', 3.4), ('Pat', 7.0), ('Lou', 8.0)):
        own(lab, f"INSERT INTO shifts (user_id, clock_in) VALUES ({uid[who]}, '{hrs(h + 0.01)}')")
    t = hour0 - datetime.timedelta(minutes=30)
    own(lab, f"INSERT INTO orders (id, number, status, subtotal_cents, total_cents, created_by, created_at, paid_at) VALUES (980001, 9801, 'paid', 4000, 4000, 1, '{fmt(t)}', '{fmt(t)}')")
    v = C('GET', '/watch-alerts/send-home', j=J['Pat'])[1]
    r.append((v.get('wouldSend'), v.get('text'), strip(v.get('suggest'))))
    r.append(C('GET', '/labor-now', j=J['Pat'])[1].get('suggestHome'))               # same rule on the labor screen
    for mn in (3, 4):                                                                # keep a bigger crew
        C('PUT', '/settings', {'staff_min': mn})
        v = C('GET', '/watch-alerts/send-home')[1]
        r.append((mn, v.get('text'), v.get('suggest'), C('GET', '/labor-now')[1].get('suggestHome')))
    C('PUT', '/settings', {'staff_min': 1})
    r.append(S('POST', '/watch-alerts/send-home/check', {}, J['Pat']))
    r.append((q(lab, "SELECT COUNT(*) FROM sendhome_nudges"), q(lab, "SELECT text FROM sendhome_nudges")))
    r.append(S('POST', '/watch-alerts/send-home/check', {}, J['Pat'])[1].get('sent'))   # once a day
    own(lab, "DELETE FROM sendhome_nudges")
    own(lab, f"UPDATE users SET hourly_cents = 0 WHERE id IN ({uid['Ann']}, {uid['Kim']})")
    v = C('GET', '/watch-alerts/send-home')[1]                                       # no hourly staff: the old text
    r.append((v.get('text'), v.get('suggest')))
    C('PUT', '/settings', {'sendhome_per_person_cents': 0})
    v = C('GET', '/watch-alerts/send-home')[1]
    r.append((v.get('text'), v.get('suggest')))

    # ================= 2. inspector opened the link =================
    own(lab, "DELETE FROM binder_links")
    own(lab, f"INSERT INTO push_subs (user_id, endpoint, p256dh, auth) VALUES (1, 'http://127.0.0.1:9/a3-{lab}', 'not-a-key', 'not-auth')")
    st, mk = C('POST', '/inspector-binder/links', {'days': 14, 'validDays': 3}, J['Pat'])
    st2, mk2 = C('POST', '/inspector-binder/links', {'days': 7}, J['Pat'])
    r.append((st, st2))
    r.append([(x['views'], x['firstViewedAt'], x['lastViewedAt']) for x in C('GET', '/inspector-binder/links')[1]])
    tok = mk['token']
    st, b = call(base, 'GET', f'/api/public/binder/{tok}')
    r.append((st, 'services' in b or 'error' not in b))
    r.append((q(lab, "SELECT COUNT(*) FROM binder_links WHERE first_viewed_at IS NOT NULL"), q(lab, "SELECT views FROM binder_links WHERE first_viewed_at IS NOT NULL")))
    first = q(lab, "SELECT first_viewed_at FROM binder_links WHERE first_viewed_at IS NOT NULL")
    own(lab, f"UPDATE binder_links SET first_viewed_at = '2026-01-02 03:04:05' WHERE first_viewed_at IS NOT NULL")
    st, b = call(base, 'GET', f'/api/public/binder/{tok}')                           # second open: no change
    r.append(st)
    r.append((first is not None, q(lab, "SELECT first_viewed_at FROM binder_links WHERE views = 2")))
    r.append(strip(C('GET', '/inspector-binder/links')[1]))
    r.append(C('GET', '/inspector-binder/links', j=J['Ann'])[0])                    # managers only
    st, b = call(base, 'GET', '/api/public/binder/' + 'x' * 43)
    r.append((st, b, q(lab, "SELECT COUNT(*) FROM binder_links WHERE first_viewed_at IS NOT NULL")))
    own(lab, "DELETE FROM push_subs WHERE endpoint LIKE '%/a3-%'")

    # ================= 3. instant alert for a 1-2 star review =================
    st, s = C('GET', '/settings')
    r.append((st, s.get('review_alert_instant')))
    for bad in ({'review_alert_instant': '2'}, {'review_alert_instant': 1}, {'review_alert_instant': 'yes'}):
        r.append(C('PUT', '/settings', bad)[0])
    r.append(C('PUT', '/settings', {'review_alert_instant': '1'}, J['Pat'])[0])
    own(lab, "DELETE FROM google_reviews_seen"); own(lab, "DELETE FROM google_review_replies")
    if PORT:
        places_for()
        r.append(C('PUT', '/reviews-desk/key', {'key': 'AIzaA3FakeKeyFakeKeyFakeKey1234567'})[0])
        for pid in ('ChIJa3PlaceOneOneOneOne', 'ChIJa3PlaceTwoTwoTwoTwo'):
            C('PUT', '/settings', {'google_place_id': pid})
            st, d = C('GET', '/reviews-desk', j=J['Pat'])
            r.append((st, d.get('configured'), d.get('error'), len(d.get('reviews', []))))
            r.append(col(lab, "SELECT review_key || ' ' || rating FROM google_reviews_seen WHERE alerted_at IS NOT NULL ORDER BY review_key"))
        C('PUT', '/settings', {'review_alert_instant': '0', 'google_place_id': 'ChIJa3PlaceThreeThreeThr'})
        r.append(C('GET', '/reviews-desk')[0])
        r.append(col(lab, "SELECT review_key FROM google_reviews_seen WHERE alerted_at IS NOT NULL ORDER BY review_key"))
        r.append(col(lab, "SELECT review_key FROM google_reviews_seen ORDER BY review_key"))
        C('PUT', '/settings', {'review_alert_instant': '1'})
        # the 2-day reminder still comes for an alerted review with no reply
        own(lab, f"UPDATE google_reviews_seen SET posted_at = '{hrs(60)}' WHERE review_key LIKE '%a3-6'")
        r.append(S('GET', '/reviews-desk/waiting'))
        r.append(S('POST', '/reviews-desk/waiting/check', {}))
        r.append(S('POST', '/reviews-desk/waiting/check', {})[1]['sent'])
    else:
        r.append('google part skipped')
    # alertedAt on the waiting list, without Google
    own(lab, "DELETE FROM google_reviews_seen")
    own(lab, f"INSERT INTO google_reviews_seen (review_key, author, rating, text, posted_at, first_seen, alerted_at) VALUES ('w-1', 'Pat Example', 1, 'x', '{hrs(50)}', '{hrs(50)}', '{hrs(50)}')")
    own(lab, f"INSERT INTO google_reviews_seen (review_key, author, rating, text, posted_at, first_seen) VALUES ('w-2', 'Kim Sample', 3, 'y', '{hrs(55)}', '{hrs(55)}')")
    r.append(S('GET', '/reviews-desk/waiting'))
    r.append(S('POST', '/reviews-desk/waiting/check', {}))
    r.append(q(lab, "SELECT COUNT(*) FROM google_reviews_seen WHERE reminded_at IS NOT NULL"))

for i, (a, b) in enumerate(zip(res['node'], res['go'])):
    check(f'step {i}: same answer', a == b, [x for x in zip(str(a).split(', '), str(b).split(', ')) if x[0] != x[1]][:4] or (a, b))
check('same number of steps', len(res['node']) == len(res['go']))
# the expected answers, not only "the same"
n = res['node']
if os.environ.get('A3_DUMP'): print(json.dumps(n, default=str, indent=None))
check('names who could go home', n[1][1] and 'Ann Sample (6.2 h) or Kim Sample (3.4 h) could go home.' in n[1][1], n[1])
check('labor screen agrees', [x['name'] for x in n[2]] == ['Ann Sample', 'Kim Sample'], n[2])
check('bigger crew: one name', 'Ann Sample (6.2 h) could go home.' in (n[3][1] or ''), n[3])
check('crew at minimum: old text', 'Someone could go home.' in (n[4][1] or '') and n[4][2] == [], n[4])
if PORT:
    g = [x for x in n if isinstance(x, list) and x and all(isinstance(y, str) and ' ' in y and y.startswith('places/') for y in x)]
    check('alerted once each: 1-2 stars, last 7 days', g[:2] == [['places/x/reviews/a3-1 1', 'places/x/reviews/a3-2 2'],
          ['places/x/reviews/a3-1 1', 'places/x/reviews/a3-2 2', 'places/x/reviews/a3-6 2']], g)
done()
