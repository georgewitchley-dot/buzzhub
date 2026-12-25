"""Round 60, lane C: email attachments (notify.js / mailmime.go, emaillog.js, acctpack.js) and the read-only accountant
role (security.js accountant-routes.json / accountant.go), each against its Go port.

1. Attachments. This file runs a fake mail server on 127.0.0.1:$FAKE_MAIL_PORT (default 18322). Both servers must be
   started with the TEST-ONLY mail override:
     BUZZHUB_TEST_PROVIDERS=1 MAIL_API_KEY=mk_test_fake MAIL_API_BASE=http://127.0.0.1:18322
   (tests/run_all.sh does this for lane_c18). The monthly accountant summary goes out with three CSV files attached
   (summary, sales tax for the month, payroll by person): same names, types and contents on both servers. The sent
   emails log lists their names and sizes; Retry sends them again when they were kept, and without them (saying so)
   when they were not.
2. Accountant role: owners add up to 3 (managers can't); an accountant signs in with a PIN and may only make the GET
   requests in the allowlist (200); every other request answers 403 "Accountants can only look at reports.", and the
   device screens treat an accountant as signed out."""
import base64, datetime, json, os, re, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from contractlib import *
from tablekit import sqlite, pg

# ---------------- the fake mail server ----------------
PORT = int(os.environ.get('FAKE_MAIL_PORT', '18322'))
LOG = []; FAIL = set(); LOCK = threading.Lock()

class Fake(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def reply(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0)
        raw_ = self.rfile.read(n).decode() if n else ''
        with LOCK:
            LOG.append({'path': self.path, 'body': json.loads(raw_) if raw_.strip() else None})
        if self.path != '/send': return self.reply(404, {'error': 'no route'})
        if 'mail' in FAIL: return self.reply(500, {'error': 'fake mail server is down'})
        return self.reply(200, {'id': f'msg{len(LOG)}'})

srv = ThreadingHTTPServer(('127.0.0.1', PORT), Fake)
threading.Thread(target=srv.serve_forever, daemon=True).start()

# ---------------- helpers ----------------
JN, JG = '/tmp/jc18_n', '/tmp/jc18_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '7382'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Sam Sample', 'role': 'staff', 'pin': '7381'}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro', 'pay_handles_enabled': '0',
                                             'accountant_email': 'books@example.com'}, jar=jar)

TODAY = call(N, 'GET', '/api/staff/catering-holds', jar=JN)[1]['today']
def addm(m, n):
    k = int(m[:4]) * 12 + int(m[5:7]) - 1 + n
    return f'{k // 12}-{k % 12 + 1:02d}'
CM = TODAY[:7]; PM1 = addm(CM, -1)

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}Z?$')
IDS = ('id', 'retryOf', 'root', 'userId', 'at', 'last_login_at', 'created_at')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    if isinstance(v, str): return re.sub(r'https?://(localhost|127\.0\.0\.1):\d+', 'BASE', v)
    return v

def mails():
    """The emails the fake got since the last call: (to, subject, has html, [(filename, contentType, content)])."""
    with LOCK:
        out = [dict(x) for x in LOG]; LOG.clear()
    b = lambda x: x['body'] or {}
    return [(b(x).get('to'), b(x).get('subject'), bool(b(x).get('html')),
             [(a.get('filename'), a.get('contentType'), base64.b64decode(a.get('content') or '').decode()) for a in (b(x).get('attachments') or [])]) for x in out]

DENY = 'Accountants can only look at reports.'
ALLOWED = ['/settings', '/reports/day', f'/reports/sales-tax?from={PM1}&to={CM}', '/reports/sales-tax/periods', f'/accountant-pack?month={PM1}',
           f'/payroll?from={PM1}-01&to={PM1}-28', '/voids-comps?days=30', '/refunds/stuck', '/invoices', '/supplier-bills?status=open', '/recurring-bills',
           '/paid-outs', '/cash-flow?days=30', '/deposits', '/weekly-report', '/emails']
DENIED = [('GET', '/users', None), ('GET', '/guests', None), ('GET', '/menu', None), ('GET', '/audit', None), ('GET', '/command/overview', None),
          ('GET', '/command-logins', None), ('GET', '/payroll-ids', None), ('GET', '/shifts', None), ('GET', '/emails/1', None),
          ('POST', '/accountant-pack', {'month': PM1}), ('POST', '/accountant-pack/check', {}), ('PUT', '/settings', {'business_name': 'Nope'}),
          ('POST', '/users', {'name': 'Nope', 'role': 'staff', 'pin': '7399'}), ('POST', '/reports/sales-tax/filed', {'period': PM1}),
          ('POST', '/orders', {'items': []}), ('PUT', '/users/1/wage', {'hourlyCents': 100}), ('POST', '/emails/1/retry', {})]

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    MJ = f'/tmp/jc18_{lab}_pat'; login(base, '7382', MJ)
    mails(); FAIL.clear()

    # ================= 2. adding accountants =================
    r['add_mgr'] = S('POST', '/users', {'name': 'Ann Sample', 'role': 'accountant', 'pin': '7391'}, MJ)
    r['add'] = [S('POST', '/users', {'name': n, 'role': 'accountant', 'pin': p}) for n, p in (('Ann Sample', '7391'), ('Lee Example', '7392'), ('Kim Sample', '7393'))]
    r['add_4th'] = S('POST', '/users', {'name': 'Jo Example', 'role': 'accountant', 'pin': '7394'})
    r['add_bad_role'] = S('POST', '/users', {'name': 'Jo Example', 'role': 'auditor', 'pin': '7394'})[0]
    users = C('GET', '/users')[1]
    acc = {u['name']: u['id'] for u in users if u['role'] == 'accountant'}
    r['users'] = sorted((u['name'], u['role'], u['active']) for u in users)
    sam = [u['id'] for u in users if u['name'] == 'Sam Sample'][0]
    r['mgr_edit_acc'] = S('PUT', f"/users/{acc['Kim Sample']}", {'active': False}, MJ)
    r['off'] = S('PUT', f"/users/{acc['Kim Sample']}", {'active': False})
    r['role_to_acc'] = S('PUT', f'/users/{sam}', {'role': 'accountant'})          # 3rd active accountant again: fine
    r['back_on'] = S('PUT', f"/users/{acc['Kim Sample']}", {'active': True})      # would be a 4th
    r['add_again'] = S('POST', '/users', {'name': 'Jo Example', 'role': 'accountant', 'pin': '7394'})
    r['sam_back'] = S('PUT', f'/users/{sam}', {'role': 'staff'})
    r['back_on2'] = S('PUT', f"/users/{acc['Kim Sample']}", {'active': True})
    r['audit'] = sorted(a['detail'] for a in C('GET', '/audit')[1] if a['action'] == 'user.add' and '(accountant)' in (a['detail'] or ''))

    # ================= 2. what an accountant may do =================
    AJ = f'/tmp/jc18_{lab}_ann'
    lg = login(base, '7391', AJ)
    r['login'] = (lg[0], strip(lg[1]))
    r['me'] = strip(call(base, 'GET', '/api/auth/me', jar=AJ))
    r['allowed'] = [(p, C('GET', p, j=AJ)[0]) for p in ALLOWED]
    r['allowed_csv'] = [(p, C('GET', p, j=AJ)[0]) for p in (f'/accountant-pack?month={PM1}&format=csv', f'/reports/sales-tax?from={PM1}&to={CM}&format=csv', f'/payroll?from={PM1}-01&to={PM1}-28&format=csv')]
    r['same_as_owner'] = [S('GET', p, j=AJ) == S('GET', p) for p in (f'/reports/sales-tax?from={PM1}&to={CM}', f'/accountant-pack?month={PM1}', '/invoices', '/voids-comps?days=30')]
    r['denied'] = [(m, p, S(m, p, b, AJ)) for m, p, b in DENIED]
    r['device'] = (lambda x: (x[0], strip(x[1])))(call(base, 'GET', '/api/print/status', jar=AJ))
    r['device_owner'] = call(base, 'GET', '/api/print/status', jar=jar)[0]
    r['acc_emails_list'] = (lambda x: (x[0], sorted(x[1].keys()) if isinstance(x[1], dict) else x[1]))(C('GET', '/emails', j=AJ))
    r['acc_unchanged'] = C('GET', '/settings')[1].get('business_name')
    call(base, 'POST', '/api/auth/logout', {}, jar=AJ)
    r['acc_off_login'] = login(base, '7393', f'/tmp/jc18_{lab}_kim')[0]

    # ================= 1. the accountant summary with attachments =================
    pk = C('GET', f'/accountant-pack?month={PM1}')[1]
    r['pack_files'] = pk.get('attachments')
    r['pack_note'] = pk.get('note')
    r['pack_text_tail'] = strip(pk.get('text', '').split('INVOICES')[-1])
    r['send'] = S('POST', '/accountant-pack', {'month': PM1})
    m = mails()
    r['mail'] = m
    r['mail_files_match_preview'] = [(f[0], f[1], len(f[2].encode())) for f in (m[0][3] if m else [])] == [(a['filename'], a['contentType'], a['size']) for a in pk.get('attachments', [])]
    el = C('GET', '/emails?kind=accountant-pack')[1]
    r['log_list'] = strip(el['emails'])
    sent_id = el['emails'][0]['id']
    d = C('GET', f'/emails/{sent_id}')[1]
    r['log_detail'] = (strip(d.get('attachments')), d.get('attachmentsKept'))
    r['log_db'] = q(lab, f'SELECT attachments_data IS NOT NULL FROM email_log WHERE id = {sent_id}') in (1, True, 't')

    # a failed send keeps its attachments; Retry sends them again
    FAIL.add('mail')
    r['send_fail'] = S('POST', '/accountant-pack', {'month': PM1})
    FAIL.discard('mail')
    mails()
    fid = C('GET', '/emails?status=failed')[1]['emails'][0]['id']
    r['fail_detail'] = (lambda x: (strip(x.get('attachments')), x.get('attachmentsKept'), x.get('canRetry')))(C('GET', f'/emails/{fid}')[1])
    r['retry'] = S('POST', f'/emails/{fid}/retry', {})
    m2 = mails()
    r['retry_mail'] = m2
    r['retry_same_files'] = bool(m and m2) and m2[0][3] == m[0][3]

    # content not kept (too big): Retry sends the email without them and says so
    FAIL.add('mail')
    S('POST', '/accountant-pack', {'month': PM1})
    FAIL.discard('mail')
    mails()
    fid2 = C('GET', '/emails?status=failed')[1]['emails'][0]['id']
    own(lab, f'UPDATE email_log SET attachments_data = NULL WHERE id = {fid2}')
    r['big_detail'] = (lambda x: (strip(x.get('attachments')), x.get('attachmentsKept')))(C('GET', f'/emails/{fid2}')[1])
    r['big_retry'] = S('POST', f'/emails/{fid2}/retry', {})
    r['big_mail'] = mails()
    r['big_log'] = strip(C('GET', '/emails?kind=accountant-pack')[1]['emails'][0])
    r['retry_audit'] = sorted(strip(a['detail']) for a in C('GET', '/audit')[1] if a['action'] == 'email.retry')

    # an accountant sees the list (with attachment names) but not an email
    AJ2 = f'/tmp/jc18_{lab}_lee'; login(base, '7392', AJ2)
    r['acc_list'] = (lambda x: (x[0], [(e['kind'], e['status'], [a['filename'] for a in e['attachments']]) for e in x[1]['emails']]))(C('GET', '/emails', j=AJ2))
    r['acc_detail'] = S('GET', f'/emails/{sent_id}', j=AJ2)

n, g = res['node'], res['go']
def same(key, label=None, want=None):
    ok_ = n[key] == g[key] and (want is None or want(n[key]))
    check(label or key, ok_, f'node={n[key]!r}\n      go  ={g[key]!r}')

# ---- 2. adding accountants ----
same('add_mgr', 'accountant: a manager cannot add one', lambda v: v == (403, {'error': 'Only the owner can add an accountant'}))
same('add', 'accountant: the owner adds three', lambda v: all(x == (200, {'ok': True}) for x in v))
same('add_4th', 'accountant: at most 3', lambda v: v == (409, {'error': 'You can have up to 3 accountants. Turn one off first.'}))
same('add_bad_role', 'accountant: other roles are refused', lambda v: v == 400)
same('users', 'accountant: listed with their role')
same('mgr_edit_acc', 'accountant: a manager cannot change one', lambda v: v == (403, {'error': 'Only the owner can change an accountant.'}))
same('off', 'accountant: the owner turns one off', lambda v: v[0] == 200)
same('role_to_acc', 'accountant: a person can become one while under 3', lambda v: v[0] == 200)
same('back_on', 'accountant: turning one back on counts too', lambda v: v == (409, {'error': 'You can have up to 3 accountants. Turn one off first.'}))
same('add_again', 'accountant: still 3', lambda v: v[0] == 409)
same('sam_back', 'accountant: role changed back', lambda v: v[0] == 200)
same('back_on2', 'accountant: turned back on once there is room', lambda v: v[0] == 200)
same('audit', 'accountant: adding one is audited', lambda v: len(v) == 3)
same('login', 'accountant: signs in with a PIN', lambda v: v[0] == 200 and v[1]['user']['role'] == 'accountant')
same('me', 'accountant: /auth/me', lambda v: v[0] == 200)
same('allowed', 'accountant: the reports answer 200', lambda v: all(c == 200 for _, c in v))
same('allowed_csv', 'accountant: CSV downloads too', lambda v: all(c == 200 for _, c in v))
same('same_as_owner', 'accountant: sees the same numbers as the owner', lambda v: all(v))
same('denied', 'accountant: everything else answers 403', lambda v: all(x[2] == (403, {'error': DENY}) for x in v))
same('device', 'accountant: the device screens treat them as signed out', lambda v: v[0] == 401)
same('device_owner', 'accountant: (an owner is signed in there)')
same('acc_emails_list', 'accountant: the sent emails list', lambda v: v[0] == 200)
same('acc_unchanged', 'accountant: nothing changed', lambda v: v == 'Sample Bistro')
same('acc_off_login', 'accountant: turned back on, can sign in', lambda v: v == 200)

# ---- 1. attachments ----
same('pack_files', 'pack: the preview lists the three CSV files', lambda v: [a['filename'] for a in v] == [f'accountant-summary-{PM1}.csv', f'sales-tax-{PM1}.csv', f'payroll-{PM1}-01-to-{v[2]["filename"][-14:-4]}.csv'] and all(a['contentType'] == 'text/csv' and a['size'] > 0 for a in v))
same('pack_note', 'pack: the note says they are attached', lambda v: 'attached as three spreadsheets' in v)
same('pack_text_tail', 'pack: the email says what is attached and keeps the links', lambda v: 'Attached as spreadsheets (CSV): ' in v and '/api/staff/payroll?' in v)
same('send', 'pack: sent', lambda v: v[0] == 200)
same('mail', 'pack: the email arrives with the same three files, same contents', lambda v: len(v) == 1 and v[0][0] == 'books@example.com' and len(v[0][3]) == 3 and v[0][3][0][2].startswith('Section,Item,Value'))
same('mail_files_match_preview', 'pack: the files match the preview (names, types, sizes)', lambda v: v is True)
same('log_list', 'sent emails: the list shows the attachment names and sizes', lambda v: [a['filename'] for a in v[0]['attachments']] == [f[0] for f in n['mail'][0][3]])
same('log_detail', 'sent emails: the detail too, and their content was kept', lambda v: v[1] is True and len(v[0]) == 3)
same('log_db', 'sent emails: content kept in the log', lambda v: v is True)
same('send_fail', 'retry: a failed send', lambda v: v[0] == 502)
same('fail_detail', 'retry: the failed email kept its attachments', lambda v: v[1] is True and v[2] is True and len(v[0]) == 3)
same('retry', 'retry: sent again', lambda v: v == (200, {'ok': True, 'status': 'sent', 'error': None, 'withoutAttachments': False, 'text': 'Sent.'}))
same('retry_mail', 'retry: the same files went again', lambda v: len(v) == 1 and len(v[0][3]) == 3)
same('retry_same_files', 'retry: identical files', lambda v: v is True)
same('big_detail', 'too big: attachments listed but not kept', lambda v: v[1] is False and len(v[0]) == 3)
same('big_retry', 'too big: Retry sends without them and says so', lambda v: v == (200, {'ok': True, 'status': 'sent', 'error': None, 'withoutAttachments': True, 'text': 'Sent. Attachments were too big to keep; sent without them.'}))
same('big_mail', 'too big: no attachments on the resend', lambda v: len(v) == 1 and v[0][3] == [])
same('big_log', 'too big: the resend is logged without attachments', lambda v: v['attachments'] == [] and v['status'] == 'sent')
same('retry_audit', 'retry: audited', lambda v: any('without its attachments' in x for x in v))
same('acc_list', 'accountant: sees the sent emails list with attachment names', lambda v: v[0] == 200 and len(v[1]) >= 4)
same('acc_detail', 'accountant: but not an email itself', lambda v: v == (403, {'error': DENY}))

res = {'node': n, 'go': g}
done()
