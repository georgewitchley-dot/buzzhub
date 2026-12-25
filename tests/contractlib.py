"""Shared helpers for Node-vs-Go contract tests. Set NODE / GO env vars to point at other ports."""
import json, os, subprocess, sys, uuid
N = os.environ.get('NODE', 'http://localhost:8099'); G = os.environ.get('GO', 'http://localhost:8097')
# Cookie jars: suites name them with fixed paths ('/tmp/j36b_n'), so two runs at the same time (two lanes running the
# same suite) used to share them: one run's login removed the jar the other was using, and that run's next call went
# out signed out (401) and wrote the empty jar back, so it stayed signed out ("KeyError: 'id'"). jarpath() gives each
# run its own copy of every jar; every helper here and in tablekit uses it, and suites that run curl themselves must too.
_RUN = os.environ.get('CONTRACT_RUN') or str(os.getpid())
_jars = set()
def jarpath(jar):
    if not jar: return jar
    p = f'{jar}.run{_RUN}'; _jars.add(p); return p
def _drop_jars():
    for p in _jars:
        try: os.remove(p)
        except OSError: pass
import atexit; atexit.register(_drop_jars)
_last = {'base': None}
def _second_apart(base):
    """CONTRACT_SPLIT_SECONDS=1: before Go answers right after Node, wait for the next whole second, so anything Go
    saves lands in a later second than what Node just saved. Shows checks that compare a save time exactly between the
    two servers (they pass only when both saves happen to fall in the same second)."""
    if os.environ.get('CONTRACT_SPLIT_SECONDS') == '1' and base == G and _last['base'] == N:
        import time; time.sleep(1.02 - (time.time() % 1))
    _last['base'] = base
def call(base, method, path, body=None, jar=None, csrf=True, ip=None, headers=None):
    _second_apart(base)
    out = f'/tmp/cbody-{uuid.uuid4().hex}'
    cmd = ['curl', '-s', '-o', out, '-w', '%{http_code}', '-X', method, base + path]
    if csrf: cmd += ['-H', 'X-BuzzHub: 1']
    for k, v in (headers or {}).items(): cmd += ['-H', f'{k}: {v}']
    if body is not None: cmd += ['-H', 'Content-Type: application/json', '-d', json.dumps(body)]
    if jar: cmd += ['-b', jarpath(jar), '-c', jarpath(jar)]
    if ip: cmd += ['-H', f'X-Forwarded-For: {ip}']
    code = int(subprocess.run(cmd, capture_output=True, text=True).stdout or 0)
    raw = open(out, 'rb').read(); os.remove(out)
    try: data = json.loads(raw)
    except Exception: data = raw[:80]
    return code, data
ok = 0; bad = 0
def check(name, cond, detail=''):
    global ok, bad
    if cond: ok += 1; print('  ok  ', name)
    else: bad += 1; print('  FAIL', name, str(detail)[:600])
def shape(v):
    if isinstance(v, bool): return 'bool'
    if isinstance(v, (int, float)): return 'number'
    if isinstance(v, dict): return {k: shape(x) for k, x in sorted(v.items())}
    if isinstance(v, list): return [shape(v[0])] if v else []
    return type(v).__name__ if v is not None else 'null'
def diff(a, b, path=''):
    """Differences in fields/types; null on one side and a value on the other is allowed, as are empty lists."""
    out = []
    if isinstance(a, dict) and isinstance(b, dict):
        for k in sorted(set(a) | set(b)):
            if k not in a or k not in b: out.append(f'{path}.{k} only in {"node" if k in a else "go"}'); continue
            out += diff(a[k], b[k], f'{path}.{k}')
    elif isinstance(a, list) and isinstance(b, list):
        if a and b: out += diff(a[0], b[0], path + '[0]')
    elif 'null' in (a, b) or a == b: pass
    else: out.append(f'{path}: node {a} vs go {b}')
    return out
def login(base, pin, jar):
    subprocess.run(['rm', '-f', jarpath(jar)]); return call(base, 'POST', '/api/auth/login', {'pin': pin}, jar=jar)
def same_get(path, jar_n, jar_g, label=None):
    a, b = call(N, 'GET', path, jar=jar_n), call(G, 'GET', path, jar=jar_g)
    check(f'{label or path}: status {a[0]}', a[0] == b[0], (a[0], b[0], b[1] if b[0] >= 400 else ''))
    if a[0] == b[0] == 200:
        d = diff(shape(a[1]), shape(b[1])); check(f'{label or path}: same shape', not d, d)
    return a, b
def done():
    print(f'\n{ok} passed, {bad} failed'); sys.exit(1 if bad else 0)
