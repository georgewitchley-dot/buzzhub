"""Fresh-data check for contract tests that read existing rows (see fresh_data.py).

tests/fresh.sh gives both servers the same history by copying Node's data into Postgres. When a test is run
on two servers that only had first-run setup (each with its own data, as in a lane's go.sh run), ensure()
adds the same history to each server through its own API: staff Ana (PIN 5791) and everything in
fresh_data.py, in the same order, so both get the same rows and ids. Tokens and secrets made at random
(QR links, ticket codes, the sign-in secret) differ between the servers in that case, so a test that needs
one reads it from each server. With fresh.sh data in place, ensure() does nothing."""
import subprocess
from contractlib import N, G, call, jarpath
import fresh_data


def _has_ana(base, jar):
    subprocess.run(['rm', '-f', jarpath(jar)])
    call(base, 'POST', '/api/auth/login', {'pin': '8642'}, jar=jar)
    c, users = call(base, 'GET', '/api/staff/users', jar=jar)
    return c == 200 and isinstance(users, list) and any(u.get('name') == 'Ana' for u in users)


def ensure():
    """True when the history was added here (two separate servers), False when it was already there."""
    added = False
    for base, tag in [(N, '-n'), (G, '-g')]:
        jar = f'/tmp/bh-freshkit{tag}'
        if _has_ana(base, jar):
            continue
        c, d = call(base, 'POST', '/api/staff/users', {'name': 'Ana', 'role': 'staff', 'pin': '5791'}, jar=jar)
        if c != 200:
            raise SystemExit(f'freshkit: adding Ana answered {c}: {d}')
        fresh_data.seed(base, tag)
        added = True
    return added

