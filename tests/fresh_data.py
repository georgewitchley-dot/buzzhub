"""Give the fresh Node data a little history, through Node's own API, before it is copied into Postgres.

tests/fresh.sh runs this right after first-run setup (demo data, owner PIN 8642, staff Ana 5791).
Several contract tests read existing rows instead of making their own: paid orders, an order with an
allergy note, a delivery order, a pending feedback request, customers, suppliers, a supplier bill,
ingredients with stock, a second location (uptown), an event ticket, a table QR code, a bar tab, and the settings below. Everything here goes through the Node
server, so Go gets exactly the same rows when the data is exported.
"""
import subprocess, sys
from contractlib import N, call


def seed(N, tag=''):
    """Add the fresh history to the server at N (fresh.sh: Node before the copy; freshkit.py: each server on its own)."""
    OWNER, ANA, CUST = f'/tmp/bh-fresh-owner{tag}', f'/tmp/bh-fresh-ana{tag}', f'/tmp/bh-fresh-cust{tag}'

    def must(label, res):
        code, data = res
        if code != 200:
            sys.exit(f'fresh_data: {label} answered {code}: {data}')
        return data

    def login(pin, jar):
        subprocess.run(['rm', '-f', jar])
        must(f'login {pin}', call(N, 'POST', '/api/auth/login', {'pin': pin}, jar=jar))

    login('8642', OWNER)
    login('5791', ANA)

    # Settings the kitchen, floor and payment tests expect.
    must('settings', call(N, 'PUT', '/api/staff/settings', {
        'kitchen_stations': '["Kitchen","Grill","Bar"]',  # KDS screens for the Grill area
        'curbside': '1',                                  # "I'm here" for pickup orders
        'auto_join_tables': '1',                          # big parties pull in the next tables
        'online_enabled': '1', 'online_delivery': '1',    # online ordering with delivery
        'pay_handles_enabled': '1', 'pay_venmo': 'buzzhub-demo',  # a way to pay online (handles; no card keys)
    }, jar=OWNER))

    # Back office: a supplier and two ingredients.
    must('supplier', call(N, 'POST', '/api/staff/suppliers', {'name': 'Harbor Wholesale', 'email': 'orders@harbor.test', 'phone': '555-0100'}, jar=OWNER))
    must('supplier 2', call(N, 'POST', '/api/staff/suppliers', {'name': 'Valley Produce', 'phone': '555-0101'}, jar=OWNER))
    must('supplier bill', call(N, 'POST', '/api/staff/supplier-bills', {'supplierId': 1, 'number': 'INV-1001', 'billDate': '2026-11-02', 'dueDate': '2026-11-30',
                                                                        'amountCents': 48250, 'category': 'food'}, jar=OWNER))
    for name, unit, cost in [('Burger bun', 'each', 45), ('Beef patty', 'each', 180)]:
        iid = must(f'ingredient {name}', call(N, 'POST', '/api/staff/ingredients', {'name': name, 'unit': unit, 'costCents': cost, 'low': 5, 'par': 20, 'supplierId': 1}, jar=OWNER))['id']
        must(f'count {name}', call(N, 'POST', f'/api/staff/ingredients/{iid}/count', {'qty': 30, 'mode': 'set'}, jar=OWNER))

    # A second location ("uptown") with the same team and menu, for transfers and menu sync.
    must('location', call(N, 'POST', '/api/staff/locations', {'name': 'Uptown', 'type': 'restaurant', 'copyTeam': True, 'copyMenu': True}, jar=OWNER))

    # Customers with accounts.
    for name, email in [('Casey Diner', 'casey@example.test'), ('Robin Regular', 'robin@example.test')]:
        subprocess.run(['rm', '-f', CUST])
        must(f'customer {name}', call(N, 'POST', '/api/c/register', {'name': name, 'email': email, 'password': 'longpassword1'}, jar=CUST))
    subprocess.run(['rm', '-f', CUST])

    menu = must('menu', call(N, 'GET', '/api/staff/menu', jar=OWNER))
    item = {m['name']: m['id'] for m in menu}

    # Register orders: paid in cash, one with an allergy note (staff), one for a customer.
    def order(body, jar=OWNER, pay=True):
        o = must('order', call(N, 'POST', '/api/staff/orders', body, jar=jar))
        must('ready', call(N, 'POST', f"/api/staff/orders/{o['id']}/ready", {}, jar=OWNER))
        if pay:
            must('pay', call(N, 'POST', f"/api/staff/orders/{o['id']}/pay", {'method': 'cash', 'tenderedCents': 100000}, jar=OWNER))
        return o['id']

    order({'items': [{'itemId': item['Smash Burger'], 'qty': 2}, {'itemId': item['Fries'], 'qty': 1}], 'customerName': 'Walk-in'})
    order({'items': [{'itemId': item['Caesar Salad'], 'qty': 1}, {'itemId': item['Iced Tea'], 'qty': 1}], 'customerName': 'Sam', 'allergies': ['peanuts']}, jar=ANA)
    order({'items': [{'itemId': item['Wings (8)'], 'qty': 1}, {'itemId': item['Soda'], 'qty': 2}], 'customerId': 1})
    order({'items': [{'itemId': item['Chicken Sandwich'], 'qty': 1}], 'customerName': 'Open tab'}, pay=False)

    # Online orders: one delivery, one pickup (pay at the door / at pickup).
    for f, extra in [('delivery', {'address': '12 Harbor Street, Springfield'}), ('pickup', {})]:
        must(f'online {f}', call(N, 'POST', '/api/o/checkout', {'items': [{'itemId': item['Smash Burger'], 'qty': 2}], 'fulfillment': f, 'name': 'Jordan Online',
                                                                'phone': '555-0142', 'payNow': False, **extra}))

    # A waitlist guest who was seated (schedules the post-visit feedback request).
    g = must('guest', call(N, 'POST', '/api/staff/guests', {'name': 'Taylor Visit', 'partySize': 2}, jar=OWNER))['guest']
    must('seat guest', call(N, 'POST', f"/api/staff/guests/{g['id']}/seat", {'tableId': 4}, jar=OWNER))

    # A free event in the future with one ticket.
    ev = must('event', call(N, 'POST', '/api/staff/events', {'title': 'Trivia Night', 'description': 'Teams of four', 'startsLocal': '2030-06-01 19:00',
                                                             'capacity': 40, 'priceCents': 0, 'maxPerOrder': 6}, jar=OWNER))
    must('ticket', call(N, 'POST', f"/api/public/events/{ev['id']}/tickets", {'name': 'Quinn Ticket', 'email': 'quinn@example.test', 'qty': 2}))

    # A table QR code for table ordering and the call-server button, and a bar tab opened from it.
    qr = must('table qr', call(N, 'GET', '/api/staff/tables/1/qr', jar=OWNER))['link'].rsplit('/', 1)[1]
    must('tabs on', call(N, 'PUT', '/api/staff/settings', {'bar_tabs': '1'}, jar=OWNER))
    must('open tab', call(N, 'POST', f'/api/t/{qr}/tab', {'name': 'Riley Tab'}))
    must('tabs off', call(N, 'PUT', '/api/staff/settings', {'bar_tabs': '0'}, jar=OWNER))

    for j in (OWNER, ANA):
        subprocess.run(['rm', '-f', j])


if __name__ == '__main__':
    seed(N)
    print('fresh data ready')
