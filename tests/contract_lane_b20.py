"""Round 62, lane B: the allergy check on catering events and the day's dietary totals on the kitchen prep list
(caterallergy.js / caterhold.js / house.js / run.js / recipescale.js / autopilot.js vs their Go ports).

1. Dishes on an event (`dishes` [{itemId, portions}] on create, PUT /catering-holds/:id/dishes, carried by Book again),
   checked. The event and the staff list add dishes (allergens from the menu), dietaryWarnings (nut allergy -> tree
   nuts / peanuts, gluten-free -> wheat, dairy-free -> milk, vegan -> milk / eggs / fish / shellfish, vegetarian ->
   fish / shellfish), allergyNote ("N dishes have no allergen info"), allergyChecked and allergyCheckDue. Not on the
   invoice or the client's quote page. POST /allergy-checked (managers, audited); a change to the dishes or the dietary
   needs clears it. Needs you cat-allergy-<id> (store/catering) for booked events up to 14 days ahead.
2. The kitchen prep list (GET /prep, /api/kds/prep) adds the warnings on each catering group and dietaryTotals for the
   day (guests, each count, the other notes with the event, every warning); null with no catering that day.
3. The Scale for catering sheet (POST /recipes/scale) adds allergens and noAllergenInfo per dish."""
import datetime, re
from contractlib import *
from tablekit import sqlite, pg

JN, JG = '/tmp/jb20_n', '/tmp/jb20_g'
login(N, '8642', JN); login(G, '8642', JG)
for base, jar in [(N, JN), (G, JG)]:
    call(base, 'POST', '/api/staff/users', {'name': 'Pat Example', 'role': 'manager', 'pin': '7392'}, jar=jar)
    call(base, 'POST', '/api/staff/users', {'name': 'Ann Sample', 'role': 'staff', 'pin': '7391'}, jar=jar)
    call(base, 'PUT', '/api/staff/settings', {'timezone': 'America/Chicago', 'business_name': 'Sample Bistro'}, jar=jar)

TODAY = call(N, 'GET', '/api/staff/catering-holds', jar=JN)[1]['today']
T = datetime.date.fromisoformat(TODAY)
D = lambda n: (T + datetime.timedelta(days=n)).isoformat()
def dl(d):  # "Saturday, Jan 9"
    x = datetime.date.fromisoformat(d)
    return f"{['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'][x.weekday()]}, {['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][x.month - 1]} {x.day}"

def q(lab, sql):
    if lab == 'node':
        r = sqlite(sql); return list(r[0].values())[0] if r else None
    v = pg(sql); return int(v) if re.fullmatch(r'-?\d+', v or '') else (v or None)
def own(lab, sql):
    if lab == 'node': sqlite(sql)
    else: pg(sql)

TS = re.compile(r'^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}')
IDS = ('id', 'holdId', 'createdAt', 'userId', 'doneAt', 'acceptedAt')
def strip(v):
    if isinstance(v, dict): return {k: strip(x) for k, x in v.items() if k not in IDS}
    if isinstance(v, (list, tuple)): return [strip(x) for x in v]
    if isinstance(v, str) and TS.match(v): return 'TS'
    if isinstance(v, str):
        v = re.sub(r'https?://(localhost|127\.0\.0\.1):\d+', 'BASE', v)
        v = re.sub(r'/(cpay|pay|quote)/[A-Za-z0-9_-]{16,}', r'/\1/TOKEN', v)
        return re.sub(r'cat-allergy-\d+', 'cat-allergy-N', v)
    return v

AK = ('name', 'dishes', 'dietaryWarnings', 'allergyNote', 'allergyChecked', 'allergyCheckDue')
av = lambda x: tuple(strip(x.get(k, 'MISSING')) for k in AK)
DISH = [(992001, 'B20 Pesto pasta', '["tree nuts","milk","wheat"]', '[]'), (992002, 'B20 Fish tacos', '["wheat","fish"]', '[]'),
        (992003, 'B20 Green salad', '[]', '["vegan","vegetarian","gluten free"]'), (992004, 'B20 Mystery stew', '[]', '[]'),
        (992005, 'B20 Peanut noodles', '["soy","peanuts","tree nuts"]', '[]'), (992006, 'B20 Bread', '[]', '[]'),
        (992007, 'B20 Omelette', '["eggs","milk"]', '["vegetarian"]')]

res = {}
for base, jar, lab in [(N, JN, 'node'), (G, JG, 'go')]:
    r = res[lab] = {}
    C = lambda m, p, b=None, j=jar: call(base, m, '/api/staff' + p, b, jar=j) if b is not None or m not in ('GET', 'DELETE') else call(base, m, '/api/staff' + p, jar=j)
    S = lambda m, p, b=None, j=jar: (lambda x: (x[0], strip(x[1])))(C(m, p, b, j))
    MJ = f'/tmp/jb20_{lab}_pat'; login(base, '7392', MJ)
    SJ = f'/tmp/jb20_{lab}_ann'; login(base, '7391', SJ)
    own(lab, "INSERT INTO ingredients (id, name, unit, cost_cents, stock, low, active) VALUES (992001, 'B20 Rice', 'g', 0.3, 900000, 0, 1)")
    for i, n, al, di in DISH:
        own(lab, f"INSERT INTO menu_items (id, name, category, price_cents, active, allergens, diet) VALUES ({i}, '{n}', 'Catering', 1200, 1, '{al}', '{di}')")
    LN = [{'ingredientId': 992001, 'qty': 100}]
    hold = lambda i: next(x for x in (lambda d: d['holds'] + d['done'])(C('GET', '/catering-holds')[1]) if x['id'] == i)
    mk = lambda b, d=5: C('POST', '/catering-holds', {'eventDate': D(d), 'lines': LN, **b})
    needs = lambda: sorted(strip((n['id'].split(':')[-1], n['severity'], n['title'], n['detail'], n['path'])) for n in C('GET', '/command/autopilot', None, MJ)[1]['needs'] if 'cat-allergy' in n['id'])

    # ================= 1. dishes, warnings, checked =================
    r['bad'] = [mk({'name': 'B20 Bad', 'dishes': x}) for x in ('pasta', {'itemId': 992001}, [5], [{'itemId': 'a'}], [{'itemId': 1.5}], [{'portions': 3}],
                                                               [{'itemId': 992001, 'portions': 0}], [{'itemId': 992001, 'portions': '4'}], [{'itemId': 992001, 'portions': 100001}],
                                                               [{'itemId': 992001}, {'itemId': 992001}], [{'itemId': 992001 + k} for k in range(61)], [{'itemId': 999999}])]
    r['bad_rows'] = q(lab, "SELECT COUNT(*) FROM catering_holds WHERE name = 'B20 Bad'")
    full = [{'itemId': 992001, 'portions': 40}, {'itemId': 992002, 'portions': 12.5}, {'itemId': 992003}, {'itemId': 992004, 'portions': None}, {'itemId': 992005, 'portions': 40},
            {'itemId': 992007, 'portions': 10}]
    DIET = {'nutAllergy': 3, 'glutenFree': 1, 'vegan': 2, 'vegetarian': 4, 'dairyFree': 0, 'other': 'One guest has a sesame allergy'}
    x = mk({'name': 'B20 Smith wedding', 'guests': 40, 'dietary': DIET, 'dishes': full})
    a = x[1]['id']
    r['create'] = (x[0], av(x[1]))
    r['list'] = av(hold(a))
    C('PUT', f'/catering-holds/{a}/price', {'priceCents': 100000})
    inv = C('GET', f'/catering-holds/{a}/invoice')[1]
    r['invoice_keys'] = sorted(k for k in ('dishes', 'dietaryWarnings', 'allergyNote', 'allergyChecked', 'allergyCheckDue') if k in inv)
    tok = re.search(r'/quote/([A-Za-z0-9_-]+)', inv['quoteLink']).group(1)
    qp = call(base, 'GET', f'/api/catering-quote/{tok}')
    r['quote_keys'] = (qp[0], sorted(k for k in ('dishes', 'dietaryWarnings', 'allergyNote', 'allergyChecked', 'allergyCheckDue') if k in qp[1]), 'contains' in str(qp[1]))
    # no dietary needs: no warnings, no note, nothing to check
    b = mk({'name': 'B20 Office lunch', 'dishes': [{'itemId': 992001}, {'itemId': 992004}]})[1]['id']
    r['plain'] = av(hold(b))
    r['plain_check'] = C('POST', f'/catering-holds/{b}/allergy-checked', {})
    # an event 20 days away has warnings but isn't due yet; an event today is
    c = mk({'name': 'B20 Far party', 'dietary': {'dairyFree': 1}, 'dishes': [{'itemId': 992001}]}, 20)[1]['id']
    r['far'] = av(hold(c))
    t0 = mk({'name': 'B20 Today brunch', 'guests': 12, 'dietary': {'glutenFree': 2, 'other': 'No pork'}, 'dishes': [{'itemId': 992002}, {'itemId': 992006}, {'itemId': 992003}]}, 0)[1]['id']
    r['today'] = av(hold(t0))
    r['needs'] = needs()
    # checked: managers only, audited, clears Needs you
    r['check_staff'] = C('POST', f'/catering-holds/{a}/allergy-checked', {}, SJ)[0]
    r['check_404'] = C('POST', '/catering-holds/9999999/allergy-checked', {})
    y = C('POST', f'/catering-holds/{a}/allergy-checked', {}, MJ)
    r['check'] = (y[0], av(y[1]))
    r['check_list'] = av(hold(a))
    r['needs_after'] = needs()
    # a change to the dietary needs clears it
    y = C('PUT', f'/catering-holds/{a}/client', {'dietary': {**DIET, 'nutAllergy': 4}})
    r['diet_change'] = (y[0], av(y[1]))
    r['needs_diet'] = needs()
    # a change that is not to the dishes or dietary needs keeps it
    C('POST', f'/catering-holds/{a}/allergy-checked', {})
    y = C('PUT', f'/catering-holds/{a}/client', {'clientName': 'Ann Sample'})
    r['other_change'] = (y[0], strip(y[1]['allergyChecked']), y[1]['allergyCheckDue'])
    # dishes: replaced with PUT /dishes, which clears the check too
    r['put_bad'] = [C('PUT', f'/catering-holds/{a}/dishes', b2) for b2 in ({}, {'dishes': 'x'}, {'dishes': [{'itemId': 992001}, {'itemId': 992001}]}, {'dishes': [{'itemId': 999998}]},
                                                                             {'dishes': [{'itemId': 992001, 'portions': -1}]})]
    r['put_staff'] = C('PUT', f'/catering-holds/{a}/dishes', {'dishes': []}, SJ)[0]
    y = C('PUT', f'/catering-holds/{a}/dishes', {'dishes': [{'itemId': 992003, 'portions': 40}, {'itemId': 992001, 'portions': 40}, {'itemId': 992006}]})
    r['put'] = (y[0], av(y[1]))
    r['needs_put'] = needs()
    y = C('PUT', f'/catering-holds/{a}/dishes', {'dishes': [{'itemId': 992003}, {'itemId': 992006}]})
    r['put_safe'] = (y[0], av(y[1]))
    r['put_safe_check'] = C('POST', f'/catering-holds/{a}/allergy-checked', {})
    y = C('PUT', f'/catering-holds/{a}/dishes', {'dishes': None})
    r['put_clear'] = (y[0], av(y[1]))
    # back to exactly the dishes and needs that were checked: it counts as checked again
    y = C('PUT', f'/catering-holds/{a}/dishes', {'dishes': full})
    r['put_back'] = (y[0], y[1]['allergyCheckDue'], len(y[1]['dietaryWarnings']))
    # the menu's allergens are read each time: marking milk on the salad warns the vegan guests
    r['menu_put'] = C('PUT', '/menu/992003/details', {'allergens': ['milk'], 'diet': ['vegetarian']})[0]
    r['menu_after'] = av(hold(a))
    C('PUT', '/menu/992003/details', {'allergens': [], 'diet': ['vegan', 'vegetarian', 'gluten free']})
    # Book again carries the dishes, not the check
    C('POST', f'/catering-holds/{a}/allergy-checked', {})
    y = C('POST', f'/catering-holds/{a}/copy', {'eventDate': D(9)})
    a2 = y[1]['id']
    r['copy'] = (y[0], av(y[1]))
    r['needs_copy'] = needs()
    # released events: not on Needs you, can't be checked or changed
    C('POST', f'/catering-holds/{a2}/release', {})
    r['released_check'] = C('POST', f'/catering-holds/{a2}/allergy-checked', {})
    r['released_put'] = C('PUT', f'/catering-holds/{a2}/dishes', {'dishes': []})
    r['released'] = av(hold(a2))
    r['needs_released'] = needs()
    r['audit'] = q(lab, "SELECT COUNT(*) FROM audit WHERE action = 'catering.allergy_checked'")
    r['audit_text'] = q(lab, "SELECT detail FROM audit WHERE action = 'catering.allergy_checked' ORDER BY id LIMIT 1")
    r['audit_dishes'] = q(lab, "SELECT detail FROM audit WHERE action = 'catering.dishes' ORDER BY id LIMIT 1")
    r['audit_dishes_n'] = q(lab, "SELECT COUNT(*) FROM audit WHERE action = 'catering.dishes'")

    # ================= 2. the kitchen prep list =================
    # one more event on day 5 and one on day 6 prepped the day before, so day 5 has three
    mk({'name': 'B20 Board meeting', 'guests': 20, 'dietary': {'vegetarian': 3, 'other': 'Shellfish allergy'}, 'dishes': [{'itemId': 992002}]})
    mk({'name': 'B20 Picnic', 'prepDayBefore': True, 'dishes': [{'itemId': 992005}]}, 6)
    p5 = C('GET', f'/prep?date={D(5)}')[1]
    r['prep_groups'] = sorted((g['name'], strip(g.get('dishes', 'MISSING')), strip(g.get('dietaryWarnings', 'MISSING')), g.get('allergyNote', 'MISSING')) for g in p5['catering'])
    r['prep_totals'] = strip(p5.get('dietaryTotals', 'MISSING'))
    r['prep_none'] = C('GET', f'/prep?date={D(40)}')[1].get('dietaryTotals', 'MISSING')
    r['prep_today'] = strip(C('GET', f'/prep?date={D(0)}')[1].get('dietaryTotals', 'MISSING'))
    k = call(base, 'GET', '/api/kds/prep', jar=jar)
    r['kds'] = (k[0], strip(k[1].get('dietaryTotals', 'MISSING')), sorted(strip((g['name'], g.get('dietaryWarnings', 'MISSING'), g.get('allergyNote', 'MISSING'))) for g in k[1].get('catering', [])))

    # ================= 3. the Scale for catering sheet =================
    sc = C('POST', '/recipes/scale', {'lines': [{'itemId': 992005, 'portions': 10}, {'itemId': 992006, 'portions': 5}, {'itemId': 992003, 'portions': 5}]})
    r['scale'] = (sc[0], [(i['name'], i.get('allergens', 'MISSING'), i.get('noAllergenInfo', 'MISSING')) for i in sc[1]['items']])

keys = list(res['node'])
for k in keys:
    check(f'{k}: same answer', res['node'][k] == res['go'].get(k), (res['node'][k], res['go'].get(k)))
check('same steps', set(res['node']) == set(res['go']))
e = res['node']

E = lambda m, s=400: (s, {'error': m})
check('dishes: checked', e['bad'] == [E('Give the dishes as a list')] * 2 + [E('Pick each dish from the menu')] * 4
      + [E('Give the portions as a number above 0, up to 100000')] * 3 + [E('Each dish once'), E('Keep it to 60 dishes or fewer'), E('That dish is not on the menu', 404)]
      and e['bad_rows'] == 0, e['bad'])
W = lambda need, label, n, item, dish, al, text: {'need': need, 'label': label, 'guests': n, 'itemId': item, 'dish': dish, 'allergen': ' and '.join(al) if len(al) < 3 else ', '.join(al[:-1]) + ' and ' + al[-1], 'allergens': al, 'text': text}
WARN = [W('nutAllergy', 'nut-free', 3, 992001, 'B20 Pesto pasta', ['tree nuts'], '3 guests need nut-free; B20 Pesto pasta contains tree nuts'),
        W('nutAllergy', 'nut-free', 3, 992005, 'B20 Peanut noodles', ['tree nuts', 'peanuts'], '3 guests need nut-free; B20 Peanut noodles contains tree nuts and peanuts'),
        W('glutenFree', 'gluten-free', 1, 992001, 'B20 Pesto pasta', ['wheat'], '1 guest needs gluten-free; B20 Pesto pasta contains wheat'),
        W('glutenFree', 'gluten-free', 1, 992002, 'B20 Fish tacos', ['wheat'], '1 guest needs gluten-free; B20 Fish tacos contains wheat'),
        W('vegan', 'vegan', 2, 992001, 'B20 Pesto pasta', ['milk'], '2 guests are vegan; B20 Pesto pasta contains milk'),
        W('vegan', 'vegan', 2, 992002, 'B20 Fish tacos', ['fish'], '2 guests are vegan; B20 Fish tacos contains fish'),
        W('vegan', 'vegan', 2, 992007, 'B20 Omelette', ['milk', 'eggs'], '2 guests are vegan; B20 Omelette contains milk and eggs'),
        W('vegetarian', 'vegetarian', 4, 992002, 'B20 Fish tacos', ['fish'], '4 guests are vegetarian; B20 Fish tacos contains fish')]
DISHES = [{'itemId': 992001, 'name': 'B20 Pesto pasta', 'portions': 40, 'allergens': ['milk', 'tree nuts', 'wheat'], 'containsMeat': False, 'noInfo': False},
          {'itemId': 992002, 'name': 'B20 Fish tacos', 'portions': 12.5, 'allergens': ['fish', 'wheat'], 'containsMeat': False, 'noInfo': False},
          {'itemId': 992003, 'name': 'B20 Green salad', 'portions': None, 'allergens': [], 'containsMeat': False, 'noInfo': False},
          {'itemId': 992004, 'name': 'B20 Mystery stew', 'portions': None, 'allergens': [], 'containsMeat': False, 'noInfo': True},
          {'itemId': 992005, 'name': 'B20 Peanut noodles', 'portions': 40, 'allergens': ['tree nuts', 'peanuts', 'soy'], 'containsMeat': False, 'noInfo': False},
          {'itemId': 992007, 'name': 'B20 Omelette', 'portions': 10, 'allergens': ['milk', 'eggs'], 'containsMeat': False, 'noInfo': False}]
check('event: dishes, warnings, note, due', e['create'] == (200, ('B20 Smith wedding', DISHES, WARN, '1 dish has no allergen info', None, True)) and e['list'] == e['create'][1], e['create'])
check('not on the invoice or the quote page', e['invoice_keys'] == [] and e['quote_keys'] == (200, [], False), (e['invoice_keys'], e['quote_keys']))
check('no dietary needs: nothing to warn', e['plain'][2:] == ([], None, None, False) and e['plain_check'] == E('Nothing to check: no dish on this event clashes with the dietary needs'), (e['plain'], e['plain_check']))
check('20 days away: not due yet', len(e['far'][2]) == 1 and e['far'][5] is False, e['far'])
check('today: due, with the note', e['today'][3] == '1 dish has no allergen info' and [w['text'] for w in e['today'][2]] == ['2 guests need gluten-free; B20 Fish tacos contains wheat'] and e['today'][5] is True, e['today'])
DET = lambda first, more, d: f'{first}{f" (and {more} more)" if more else ""}. The event is on {dl(D(d))}. Tell the kitchen, then press Checked on the Scale for catering page.'
NA = ['cat-allergy-N', 'soon', 'Check allergies for B20 Smith wedding', DET(WARN[0]['text'], 7, 5), '/command/#store/catering']
NT = ['cat-allergy-N', 'soon', 'Check allergies for B20 Today brunch', DET('2 guests need gluten-free; B20 Fish tacos contains wheat', 0, 0), '/command/#store/catering']
check('Needs you', e['needs'] == sorted([NA, NT]), e['needs'])
check('checked: managers only, 404', e['check_staff'] == 403 and e['check_404'] == E('Not found', 404), (e['check_staff'], e['check_404']))
check('checked', e['check'][0] == 200 and e['check'][1][4] == {'at': 'TS', 'by': 'Pat Example'} and e['check'][1][5] is False and e['check_list'] == e['check'][1]
      and e['needs_after'] == [NT], (e['check'], e['needs_after']))
check('a dietary change clears it', e['diet_change'][1][4] is None and e['diet_change'][1][5] is True and e['diet_change'][1][2][0]['text'] == '4 guests need nut-free; B20 Pesto pasta contains tree nuts'
      and len(e['needs_diet']) == 2, (e['diet_change'], e['needs_diet']))
check('other changes keep it', e['other_change'] == (200, {'at': 'TS', 'by': 'Owner'}, False), e['other_change'])
check('PUT dishes: checked', e['put_bad'] == [E('Give the dishes as a list'), E('Give the dishes as a list'), E('Each dish once'), E('That dish is not on the menu', 404),
      E('Give the portions as a number above 0, up to 100000')] and e['put_staff'] == 403, e['put_bad'])
check('PUT dishes: replaced, clears the check', e['put'][0] == 200 and [d['name'] for d in e['put'][1][1]] == ['B20 Green salad', 'B20 Pesto pasta', 'B20 Bread']
      and e['put'][1][3] == '1 dish has no allergen info' and e['put'][1][4] is None and e['put'][1][5] is True and len(e['put'][1][2]) == 3 and len(e['needs_put']) == 2, (e['put'], e['needs_put']))
check('PUT dishes: no clash', e['put_safe'][1][2] == [] and e['put_safe'][1][5] is False and e['put_safe_check'][0] == 400
      and e['put_clear'] == (200, ('B20 Smith wedding', [], [], None, None, False)) and e['put_back'] == (200, False, 8), (e['put_safe'], e['put_clear'], e['put_back']))
check('menu allergens are read each time', e['menu_put'] == 200 and '2 guests are vegan; B20 Green salad contains milk' in [w['text'] for w in e['menu_after'][2]], e['menu_after'])
check('Book again carries the dishes, not the check', e['copy'][0] == 200 and e['copy'][1][1] == DISHES and len(e['copy'][1][2]) == 8 and e['copy'][1][4] is None and e['copy'][1][5] is True
      and len(e['needs_copy']) == 2, (e['copy'], e['needs_copy']))
check('released: not due, refused', e['released_check'] == E('This event is no longer booked', 409) and e['released_put'] == E('This event is no longer booked', 409)
      and e['released'][5] is False and len(e['needs_released']) == 1, (e['released_check'], e['released']))
check('audited', e['audit'] == 3 and e['audit_text'] == f'B20 Smith wedding ({D(5)}): 8 allergy warnings checked'
      and e['audit_dishes'] == f'B20 Smith wedding ({D(5)}): B20 Green salad, B20 Pesto pasta, B20 Bread' and e['audit_dishes_n'] == 4, (e['audit'], e['audit_text'], e['audit_dishes']))
check('prep groups carry the warnings', ('B20 Picnic', ['B20 Peanut noodles'], [], None) in e['prep_groups'] and any(g[0] == 'B20 Smith wedding' and len(g[2]) == 8 and g[3] == '1 dish has no allergen info' for g in e['prep_groups'])
      and ('B20 Board meeting', ['B20 Fish tacos'], [{'need': 'vegetarian', 'label': 'vegetarian', 'guests': 3, 'itemId': 992002, 'dish': 'B20 Fish tacos', 'allergen': 'fish', 'allergens': ['fish'],
                                                       'text': '3 guests are vegetarian; B20 Fish tacos contains fish'}], None) in e['prep_groups'], e['prep_groups'])
pt = e['prep_totals']
check('dietary totals for the day', isinstance(pt, dict) and pt['events'] == 4 and pt['guests'] == 60 and pt['noGuestCount'] == 2
      and (pt['vegetarian'], pt['vegan'], pt['glutenFree'], pt['dairyFree'], pt['nutAllergy']) == (7, 2, 1, 0, 4)
      and pt['other'] == [{'event': 'B20 Smith wedding', 'text': 'One guest has a sesame allergy', 'allergy': True}, {'event': 'B20 Board meeting', 'text': 'Shellfish allergy', 'allergy': True}]
      and len(pt['warnings']) == 9 and pt['warnings'][-1]['event'] == 'B20 Board meeting' and pt['allergy'] is True
      and pt['guestsText'] == '60 guests across 4 events (2 without a guest count)' and pt['text'] == '7 vegetarian, 2 vegan, 1 gluten-free, 4 nut allergy', pt)
check('no catering: null', e['prep_none'] is None, e['prep_none'])
check('kitchen screen: today', e['kds'][0] == 200 and e['kds'][1] == e['prep_today'] and e['kds'][1]['guestsText'] == '12 guests across 1 event' and e['kds'][1]['text'] == '2 gluten-free'
      and e['kds'][1]['other'] == [{'event': 'B20 Today brunch', 'text': 'No pork', 'allergy': False}] and e['kds'][1]['allergy'] is True and len(e['kds'][2]) == 1, e['kds'])
check('scale sheet: allergens per dish', e['scale'] == (200, [('B20 Peanut noodles', ['tree nuts', 'peanuts', 'soy'], False), ('B20 Bread', [], True), ('B20 Green salad', [], False)]), e['scale'])
done()
