"""Round 63, lane B: the "Contains meat" marker on menu items and monthly spending budgets
(reach.js / caterallergy.js / recipescale.js / monthbudget.js / autopilot.js vs their Go ports).

1. Menu details: GET /menu/details adds containsMeat; PUT /menu/:id/details takes containsMeat (left out: kept). A dish
   tagged vegetarian or vegan can't contain meat (400). The catering allergy check warns vegetarian and vegan guests about
   dishes with meat ("2 guests are vegetarian; Chicken wrap contains meat"); meat is not allergen info, so a dish with only
   the meat marker still counts as "no allergen info". The Scale for catering sheet adds containsMeat per dish.
2. Monthly budgets: PUT /budgets/monthly (owner) and GET /budgets/monthly?month= (managers, owners, accountants):
   spending from supplier bills, paid-outs (no category -> other) and recurring bill payments, pct, left, projection,
   status, totals. Job monthly-budget (run now: POST /budgets/monthly/check): one alert per type and level (80, 100)
   per month. Needs you budget-over-<type>."""
import datetime, re
from contractlib import *
from tablekit import sqlite, pg

JN, JG = '/tmp/jb21_n', '/tmp/jb21_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '7392'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Ann Sample', 'role': 'staff', 'pin': '7391'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Lee Example', 'role': 'accountant', 'pin': '7394'}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro'}, jar=jar)

TODAY = call(N, 'GET', '/api/staff/budgets/monthly', jar=JN)[1]['today']
T = datetime.date.fromisoformat(TODAY)
D = lambda n: (T + datetime.timedelta(days=n)).isoformat()
CM = TODAY[:7]
PM = (T.replace(day=1) - datetime.timedelta(days=1)).isoformat()[:7]
NM = (T.replace(day=28) + datetime.timedelta(days=5)).isoformat()[:7]

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def col(lab, sql):
    if lab == 'node': return [list(x.values())[0] for x in sqlite(sql)]
    v = pg(sql); return [x for x in v.split('\n') if x] if v else []
def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}')
IDS = ('id', 'holdId', 'createdAt', 'userId', 'acceptedAt', 'at')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    if isinstance(v, str):
        v = re.sub(r'https?://(localhost|127\.0\.0\.1):\d+', 'BASE', v)
        return re.sub(r'/(cpay|pay|quote)/[A-Za-z0-9_-]{16,}', r'/\1/TOKEN', v)
    return v

DISH = [(993001, 'B21 Chicken wrap', '["wheat"]', '[]'), (993002, 'B21 Surf and turf', '["shellfish"]', '[]'),
        (993003, 'B21 Garden salad', '[]', '["vegan","vegetarian"]'), (993004, 'B21 Plain sausage', '[]', '[]'),
        (993005, 'B21 Cheese plate', '["milk"]', '["vegetarian"]')]
AK = ('dishes', 'dietaryWarnings', 'allergyNote', 'allergyCheckDue')

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    MJ = f'/tmp/jb21_{lab}_pat'; login(base, '7392', MJ)
    SJ = f'/tmp/jb21_{lab}_ann'; login(base, '7391', SJ)
    AJ = f'/tmp/jb21_{lab}_lee'; login(base, '7394', AJ)

    # ================= 1. Contains meat =================
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents, stock, low, active) VALUES (993001, 'B21 Rice', 'g', 0.3, 900000, 0, 1)")
    for i, n, al, di in DISH:
        own(lab, f"INSERT INTO menu_items (id, name, category, price_cents, active, allergens, diet) VALUES ({i}, '{n}', 'Catering', 1200, 1, '{al}', '{di}')")
    mine = lambda: [(x['id'], x['allergens'], x['diet'], x.get('containsMeat', 'MISSING')) for x in C('GET', '/menu/details')[1]['items'] if 990000 < x['id'] < 999999]
    r['details0'] = mine()
    put = lambda i, b, j=jar: C('PUT', f'/menu/{i}/details', b, j)
    r['put_meat'] = [put(993001, {'allergens': ['wheat'], 'diet': [], 'containsMeat': True}), put(993002, {'allergens': ['shellfish'], 'diet': [], 'containsMeat': True}),
                     put(993004, {'allergens': [], 'diet': [], 'containsMeat': True})]
    r['put_bad'] = [put(993003, {'allergens': [], 'diet': ['vegan', 'vegetarian'], 'containsMeat': True}),
                    put(993001, {'allergens': ['wheat'], 'diet': ['vegetarian']}),  # left out: still meat
                    put(993001, {'allergens': ['wheat'], 'diet': ['vegan'], 'containsMeat': True}),
                    put(993001, {'allergens': ['wheat'], 'diet': [], 'containsMeat': 'yes'}),
                    put(999999, {'allergens': [], 'diet': [], 'containsMeat': True}),
                    put(993001, {'allergens': ['wheat'], 'diet': [], 'containsMeat': False}, SJ)[0]]
    r['put_keep'] = put(993001, {'allergens': ['wheat'], 'diet': ['spicy']})
    r['put_off_on'] = [put(993005, {'allergens': ['milk'], 'diet': [], 'containsMeat': True}), put(993005, {'allergens': ['milk'], 'diet': ['vegetarian'], 'containsMeat': False})]
    r['details1'] = mine()
    r['db_meat'] = col(lab, "SELECT id || ':' || contains_meat FROM menu_items WHERE id BETWEEN 993001 AND 993005 ORDER BY id")
    LN = [{'ingredientId': 993001, 'qty': 100}]
    mk = lambda b, d=5: C('POST', '/catering-holds', {'eventDate': D(d), 'lines': LN, **b})
    x = mk({'name': 'B21 Office lunch', 'guests': 20, 'dietary': {'vegetarian': 2, 'vegan': 1, 'nutAllergy': 0, 'glutenFree': 1},
            'dishes': [{'itemId': 993001}, {'itemId': 993002}, {'itemId': 993003}, {'itemId': 993004}, {'itemId': 993005}]})
    r['hold'] = (x[0], tuple(strip(x[1].get(k, 'MISSING')) for k in AK))
    hid = x[1]['id']
    put(993002, {'allergens': ['shellfish'], 'diet': [], 'containsMeat': False})  # the menu is read each time
    r['hold_after'] = tuple(strip(next(h for h in C('GET', '/catering-holds')[1]['holds'] if h['id'] == hid).get(k, 'MISSING')) for k in AK)
    sc = C('POST', '/recipes/scale', {'lines': [{'itemId': 993001, 'portions': 10}, {'itemId': 993004, 'portions': 5}, {'itemId': 993003, 'portions': 5}]})
    r['scale'] = (sc[0], [(i['name'], i.get('allergens'), i.get('containsMeat', 'MISSING'), i.get('noAllergenInfo')) for i in sc[1]['items']])
    r['public'] = [k for k in ('containsMeat', 'contains_meat') if any(k in i for i in call(base, 'GET', '/api/public/allergens')[1].get('items', []))]

    # ================= 2. monthly budgets =================
    r['empty'] = S('GET', '/budgets/monthly')
    r['roles'] = [C('GET', '/budgets/monthly', None, MJ)[0], C('GET', '/budgets/monthly', None, SJ)[0], C('GET', '/budgets/monthly', None, AJ)[0],
                  C('PUT', '/budgets/monthly', {'food': 100}, MJ)[0], C('PUT', '/budgets/monthly', {'food': 100}, AJ)[0], C('PUT', '/budgets/monthly', {'food': 100}, SJ)[0]]
    r['bad'] = [C('PUT', '/budgets/monthly', b) for b in ({}, [], {'zzz': 1, 'aaa': 1, 'food': 5}, {'food': 0}, {'food': 1.5}, {'food': '100'}, {'food': 100000001},
                                                          {'food': 100, 'drinks': -1}, {'food': True})]
    r['bad_rows'] = q(lab, 'SELECT COUNT(*) FROM monthly_budgets')
    r['bad_month'] = [C('GET', f'/budgets/monthly?month={m}')[0] for m in ('2026-13', 'abc', '', '1999-12', '2026-1', f'{CM}&month={PM}')]
    r['set'] = S('PUT', '/budgets/monthly', {'food': 100000, 'drinks': 50000, 'rent': 200000, 'tips': None, 'supplies': 30000})
    r['unset'] = S('PUT', '/budgets/monthly', {'supplies': None})
    # spending: supplier bills (one void, one last month), paid-outs (one with no category), recurring payments
    for i, (day, cents, cat, st) in enumerate([(f'{CM}-01', 70000, 'food', 'open'), (TODAY, 60000, 'drinks', 'paid'), (TODAY, 5000, 'supplies', 'open'),
                                               (TODAY, 999999, 'food', 'void'), (f'{PM}-15', 12345, 'food', 'open'), (f'{NM}-02', 4000, 'equipment', 'open')]):
        own(lab, f"INSERT INTO supplier_bills (supplier_id, number, bill_date, due_date, amount_cents, status, category) VALUES (1, 'B21-{i}', '{day}', '{day}', {cents}, '{st}', '{cat}')")
    for i, (cents, cat) in enumerate([(15000, 'food'), (2000, None), (700, 'tips')]):
        mid = 993100 + i
        own(lab, f"INSERT INTO cash_moves (id, session_id, kind, amount_cents, reason, user_id, at) VALUES ({mid}, 1, 'out', {cents}, 'B21 paid-out', 1, '{TODAY} 18:00:00')")
        if cat: own(lab, f"INSERT INTO paidout_info (move_id, category, vendor) VALUES ({mid}, '{cat}', '')")
    own(lab, "INSERT INTO cash_moves (id, session_id, kind, amount_cents, reason, user_id, at) VALUES (993110, 1, 'in', 50000, 'B21 cash in', 1, '" + TODAY + " 18:00:00')")
    own(lab, f"INSERT INTO recurring_bills (id, name, category, amount_cents, every, next_due, due_day, active) VALUES (993001, 'B21 Rent', 'rent', 200000, 'monthly', '{NM}-01', 1, 0)")
    own(lab, f"INSERT INTO recurring_paid (bill_id, due_on, paid_on, amount_cents, user_id, created_at) VALUES (993001, '{CM}-01', '{CM}-01', 200000, 1, '{TODAY} 10:00:00')")
    own(lab, f"INSERT INTO recurring_paid (bill_id, due_on, paid_on, amount_cents, user_id, created_at) VALUES (993001, '{PM}-01', '{PM}-01', 190000, 1, '{TODAY} 10:00:00')")
    r['month'] = S('GET', '/budgets/monthly')
    r['month_q'] = S('GET', f'/budgets/monthly?month={CM}')
    r['month_mgr'] = S('GET', '/budgets/monthly', None, MJ)
    r['month_acc'] = S('GET', f'/budgets/monthly?month={PM}', None, AJ)
    r['prev'] = S('GET', f'/budgets/monthly?month={PM}')
    r['next'] = S('GET', f'/budgets/monthly?month={NM}')
    needs = lambda: sorted(strip((n['id'].split(':')[-1], n['severity'], n['title'], n['detail'], n['path'])) for n in C('GET', '/command/autopilot', None, MJ)[1]['needs'] if 'budget-over' in n['id'])
    r['needs'] = needs()
    r['job_roles'] = [C('POST', '/budgets/monthly/check', {}, MJ)[0], C('POST', '/budgets/monthly/check', {}, AJ)[0]]
    r['job'] = C('POST', '/budgets/monthly/check', {})
    r['alerts'] = col(lab, "SELECT key FROM budget_alerts WHERE key LIKE 'budget:month:%' ORDER BY key")
    r['job2'] = C('POST', '/budgets/monthly/check', {})
    r['alerts2'] = q(lab, "SELECT COUNT(*) FROM budget_alerts WHERE key LIKE 'budget:month:%'")
    r['raise'] = S('PUT', '/budgets/monthly', {'drinks': 1000000, 'food': 80000})
    r['needs2'] = needs()
    r['job3'] = C('POST', '/budgets/monthly/check', {})
    r['alerts3'] = col(lab, "SELECT key FROM budget_alerts WHERE key LIKE 'budget:month:%' ORDER BY key")
    r['audit'] = col(lab, "SELECT detail FROM audit WHERE action = 'budget.monthly' ORDER BY id")
    r['jobs_listed'] = [(j['key'], j['name'], j['group'], j['every']) for j in C('GET', '/command/autopilot')[1].get('jobs', []) if j['key'] == 'monthly-budget']

# ================= compare =================
n, g = res['node'], res['go']
for k in n:
    check(f'same: {k}', n[k] == g[k], (k, n[k], g[k]))

e = n
E = lambda m, s=400: (s, {'error': m})
VEG = "A vegetarian or vegan dish can't contain meat. Untick Contains meat or take off the vegetarian and vegan tags."
check('details: containsMeat false by default', all(x[3] is False for x in e['details0']) and len(e['details0']) == 5, e['details0'])
check('PUT containsMeat', [x[0] for x in e['put_meat']] == [200, 200, 200], e['put_meat'])
check('PUT: veg + meat refused', e['put_bad'][0] == E(VEG) and e['put_bad'][1] == E(VEG) and e['put_bad'][2] == E(VEG) and e['put_bad'][3][0] == 400
      and e['put_bad'][4] == E('Not found', 404) and e['put_bad'][5] == 403, e['put_bad'])
check('PUT: left out keeps it', e['put_keep'][0] == 200 and (993001, ['wheat'], ['spicy'], True) in e['details1'], e['details1'])
check('PUT: off then vegetarian', [x[0] for x in e['put_off_on']] == [200, 200] and (993005, ['milk'], ['vegetarian'], False) in e['details1'], e['details1'])
check('stored', e['db_meat'] == ['993001:1', '993002:1', '993003:0', '993004:1', '993005:0'], e['db_meat'])
h = e['hold']
texts = [w['text'] for w in h[1][1]]
check('warnings flag meat', h[0] == 200 and texts == ['1 guest needs gluten-free; B21 Chicken wrap contains wheat', '1 guest is vegan; B21 Chicken wrap contains meat',
      '1 guest is vegan; B21 Surf and turf contains meat and shellfish', '1 guest is vegan; B21 Plain sausage contains meat', '1 guest is vegan; B21 Cheese plate contains milk',
      '2 guests are vegetarian; B21 Chicken wrap contains meat', '2 guests are vegetarian; B21 Surf and turf contains meat and shellfish',
      '2 guests are vegetarian; B21 Plain sausage contains meat'], texts)
check('meat is not allergen info', h[1][2] == '1 dish has no allergen info' and [d.get('containsMeat') for d in h[1][0]] == [True, True, False, True, False], h[1])
check('menu read each time', '2 guests are vegetarian; B21 Surf and turf contains shellfish' in [w['text'] for w in e['hold_after'][1]], e['hold_after'])
check('scale sheet: containsMeat', e['scale'] == (200, [('B21 Chicken wrap', ['wheat'], True, False), ('B21 Plain sausage', [], True, True), ('B21 Garden salad', [], False, False)]), e['scale'])
check('public allergen chart: not shown', e['public'] == [], e['public'])

check('empty month', e['empty'][0] == 200 and e['empty'][1]['categories'] == [] and e['empty'][1]['totals'] == {'budgetCents': 0, 'spentCents': 0, 'budgetedSpentCents': 0, 'pct': None, 'leftCents': None, 'projectedCents': 0}
      and len(e['empty'][1]['allCategories']) == 16, e['empty'])
check('roles', e['roles'] == [200, 403, 200, 403, 403, 403], e['roles'])
check('PUT checked', e['bad'] == [E('Nothing to change'), E('Nothing to change'), E('There is no spending type called aaa')]
      + [E('Give Food an amount from $0.01 to $1,000,000, or leave it empty to remove it')] * 4 + [E('Give Drinks an amount from $0.01 to $1,000,000, or leave it empty to remove it'),
                                                                                          E('Give Food an amount from $0.01 to $1,000,000, or leave it empty to remove it')]
      and e['bad_rows'] == 0, e['bad'])
check('bad month', e['bad_month'] == [400] * 6, e['bad_month'])
check('set', e['set'][0] == 200 and [(c['key'], c['budgetCents']) for c in e['set'][1]['categories']] == [('food', 100000), ('drinks', 50000), ('supplies', 30000), ('rent', 200000)]
      and e['unset'][0] == 200 and [c['key'] for c in e['unset'][1]['categories']] == ['food', 'drinks', 'rent'], (e['set'], e['unset']))
m = e['month'][1]
cats = {c['key']: c for c in m['categories']}
day = int(TODAY[8:]); dim = m['daysInMonth']
check('month: types shown', [c['key'] for c in m['categories']] == ['food', 'drinks', 'supplies', 'rent', 'tips', 'other'], m['categories'])
check('month: food (bill + paid-out), near', (cats['food']['spentCents'], cats['food']['billsCents'], cats['food']['paidOutsCents'], cats['food']['pct'], cats['food']['leftCents'], cats['food']['status'])
      == (85000, 70000, 15000, 85, 15000, 'near') and cats['food']['projectedCents'] == round(85000 * dim / day), cats['food'])
check('month: drinks over, rent at 100', (cats['drinks']['status'], cats['drinks']['pct'], cats['drinks']['leftCents']) == ('over', 120, -10000)
      and (cats['rent']['status'], cats['rent']['recurringCents'], cats['rent']['pct']) == ('over', 200000, 100), (cats['drinks'], cats['rent']))
check('month: no budget, no category -> other', (cats['supplies']['status'], cats['supplies']['budgetCents'], cats['supplies']['pct']) == ('none', None, None)
      and cats['other']['paidOutsCents'] == 2000 and cats['tips']['spentCents'] == 700, (cats['supplies'], cats['other']))
check('month: totals', m['totals']['budgetCents'] == 350000 and m['totals']['spentCents'] == 85000 + 60000 + 5000 + 200000 + 700 + 2000
      and m['totals']['budgetedSpentCents'] == 345000 and m['totals']['leftCents'] == 5000 and m['totals']['pct'] == 98.6, m['totals'])
check('month param, manager, accountant', e['month_q'] == e['month'] and e['month_mgr'] == e['month'] and e['month_acc'] == e['prev'], e['month_acc'])
p = e['prev'][1]
check('last month', p['current'] is False and p['daysGone'] == p['daysInMonth'] and [(c['key'], c['spentCents'], c['projectedCents']) for c in p['categories'] if c['spentCents']]
      == [('food', 12345, 12345), ('rent', 190000, 190000)], p)
check('next month', e['next'][1]['daysGone'] == 0 and [(c['key'], c['spentCents']) for c in e['next'][1]['categories'] if c['spentCents']] == [('equipment', 4000)], e['next'])
check('needs you', [x[0] for x in e['needs']] == ['budget-over-drinks', 'budget-over-rent'] and e['needs'][0][1:] == ['soon', "Drinks spending is at 120% of this month's budget",
      f"$600.00 spent of the $500.00 budget for {m['monthName']}. See Supplier bills, Monthly budgets.", '/command/#store/suppliers'], e['needs'])
check('alerts once per level', e['job'] == (200, {'sent': 3}) and e['alerts'] == [f'budget:month:{CM}:drinks:100', f'budget:month:{CM}:drinks:80', f'budget:month:{CM}:food:80',
      f'budget:month:{CM}:rent:100', f'budget:month:{CM}:rent:80'] and e['job2'] == (200, {'sent': 0}) and e['alerts2'] == 5, e['alerts'])
check('raised budget', e['raise'][0] == 200 and ['budget-over-food', 'soon', "Food spending is at 106.3% of this month's budget",
      f"$850.00 spent of the $800.00 budget for {m['monthName']}. See Supplier bills, Monthly budgets.", '/command/#store/suppliers'] in e['needs2'], e['needs2'])
check('needs after raising', sorted(x[0] for x in e['needs2']) == ['budget-over-food', 'budget-over-rent'], e['needs2'])
check('alerts: food at 100 later', e['job3'] == (200, {'sent': 1}) and f'budget:month:{CM}:food:100' in e['alerts3'] and len(e['alerts3']) == 6, e['alerts3'])
check('audited', e['audit'] == ['Food $1000.00, Drinks $500.00, Supplies $300.00, Rent $2000.00, Tips removed', 'Supplies removed', 'Food $800.00, Drinks $10000.00'], e['audit'])
check('run now: owner only', e['job_roles'] == [403, 403], e['job_roles'])
check('job listed', e['jobs_listed'] == [('monthly-budget', 'Monthly budgets', 'Money and suppliers', '1h')], e['jobs_listed'])
done()
