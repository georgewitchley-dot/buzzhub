"""seedDemoData (db.js) at first-run setup: row counts per table, Node vs Go, after a fresh setup.

Run against servers started on EMPTY data: a new Node DATA_DIR and a new Postgres database,
both with SETUP_CODE set. Env: NODE, GO, NODE_DATA (Node data dir), PGDB (Go database), SETUP_CODE.
Optional BUSINESS_TYPE (restaurant|cafe|service, default restaurant).
"""
import json, os
from contractlib import *
if not os.environ.get('NODE_DATA') or not os.environ.get('PGDB'):
    print('skipped: needs servers on empty data (set NODE_DATA, PGDB, SETUP_CODE)\n0 passed, 0 failed'); raise SystemExit(0)
NODE_DATA, PGDB = os.environ['NODE_DATA'], os.environ['PGDB']
CODE, TYPE = os.environ.get('SETUP_CODE', '246810'), os.environ.get('BUSINESS_TYPE', 'restaurant')

for base, lab in [(N, 'node'), (G, 'go')]:
    c, d = call(base, 'GET', '/api/setup/status')
    check(f'{lab}: fresh server needs setup', c == 200 and d == {'needsSetup': True}, (c, d))
    c, d = call(base, 'POST', '/api/setup', {'setupCode': CODE, 'businessName': 'Seed Test', 'businessType': TYPE, 'ownerName': 'Owner', 'pin': '8642'}, jar=f'/tmp/j9_seed_{lab}')
    check(f'{lab}: setup', c == 200 and d == {'ok': True}, (c, d))

js = f"""const D=require('better-sqlite3');const d=new D('{NODE_DATA}/buzzhub.db',{{readonly:true}});const o={{}};
for (const t of d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) o[t.name]=d.prepare(`SELECT COUNT(*) n FROM "${{t.name}}"`).get().n;
console.log(JSON.stringify(o))"""
node_counts = json.loads(subprocess.run(['node', '-e', js], capture_output=True, text=True, cwd=os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'server')).stdout)
sql = "SELECT string_agg(format('SELECT %L t, COUNT(*) n FROM public.%I', table_name, table_name), ' UNION ALL ') FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'"
psql = ['psql', '-h', '/tmp', '-p', '54329', '-U', 'buzzhub', '-d', PGDB, '-tAF', '\t', '-c']
q = subprocess.run(psql + [sql], capture_output=True, text=True).stdout.strip()
go_counts = {l.split('\t')[0]: int(l.split('\t')[1]) for l in subprocess.run(psql + [q], capture_output=True, text=True).stdout.split('\n') if '\t' in l}
skip = {'schema_migrations', 'app_secrets'}
for t in sorted(set(node_counts) & set(go_counts) - skip):
    check(f'rows in {t}: {node_counts[t]}', node_counts[t] == go_counts[t], (node_counts[t], go_counts[t]))
check('every Node table exists in Go', not (set(node_counts) - set(go_counts)), set(node_counts) - set(go_counts))
# the demo data itself
for base, lab in [(N, 'node'), (G, 'go')]:
    globals()[f'tables_{lab}'] = sorted((t['label'], t['seats'], t['zone']) for t in call(base, 'GET', '/api/staff/tables', jar=f'/tmp/j9_seed_{lab}')[1])
    globals()[f'menu_{lab}'] = sorted((m['name'], m['category'], m['price_cents'], m['color'], m['sort'], m['guest_orderable']) for m in call(base, 'GET', '/api/staff/menu', jar=f'/tmp/j9_seed_{lab}')[1])
check('same demo tables', tables_node == tables_go, (tables_node, tables_go))
check('same demo menu', menu_node == menu_go, (menu_node, menu_go))
done()
