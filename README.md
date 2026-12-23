# BuzzHub

A POS command center and phone-based table buzzer you can set up for any business: restaurants and bars, cafés and counters, salons, clinics and shops.

Guests scan a QR code and their own phone becomes the buzzer, so there's no app or hardware to buy. Staff run the waitlist, floor, register and orders from a PIN-locked command center that updates live on every screen.

## What's in it

**Command center** (`/`)
- PIN keypad unlock, a separate PIN for each person, and auto-lock when idle
- Overview: live waits, tables in use, sales, tips, best sellers and an activity feed
- Waitlist: add a party, show the buzzer QR, buzz (optionally assigning a table), seat, mark a no-show. Quoted wait times and late warnings. Pickup queue for order-ready buzzers.
- Floor: tables by area with open / held / seated / needs-bussing states. Buzz and hold a table for a waiting guest.
- Register: menu grid, ticket, discounts, tax, tips, cash change, and an optional pickup buzzer per order
- Orders: open tickets. Marking one ready buzzes the customer.
- Menu, Staff, Settings and Security log for managers and owners

**Guest buzzer** (`/b/:token`)
- Shows place in line and estimated wait, updated live
- When buzzed: alarm sound, vibration (Android), screen flash, a notification, and a repeat every 20s until they tap "I'm on my way"
- Keeps the screen awake while waiting, and lets the guest leave the list

**Self check-in** (`/join`): guests scan the printed door sign (with your logo in the middle of the QR code) and add themselves.

**Phone notifications, free**: guests tap "Turn on alerts" and allow notifications. Their phone then gets a real notification when they're almost up and when they're buzzed, even with the page closed. This uses standard Web Push, so there's no SMS and no paid service. On iPhone (iOS 16.4+) the guest adds the page to their Home Screen first; the page walks them through it.

**Order ahead**: when the wait drops under the number of minutes you set, guests get an "almost ready" alert and can order drinks or sides from their phone. The order waits until you call the party, then goes to the bar or kitchen attached to their table. You choose which menu items can be ordered ahead.

**Customer accounts and booking** (`/account`): customers create a free account with email and password, book a time slot, get a reminder before it, and tap "I'm here" when they arrive. That puts them in the queue, and they get buzzed when their chair, room or table is ready. You set the open days, hours, slot length and how many bookings fit per slot.

**Email (optional, free)**: add your own mailbox (for example a Gmail app password) as `SMTP_*` variables, and guests who give an email also get alerts by email.

## Back office

- **Licenses and permits**: business license, health permit, liquor license, insurance and lease, with expiry dates and renewal costs. Owners get a phone alert before each one expires, again a week out, and when it lapses.
- **Service contacts**: the plumber, alarm company, landlord and POS support, with emergency contacts at the top and one-tap calling.
- **Lost and found**: log what was left behind, mark it returned to its owner, and donate or discard it after the holding period.
- **Keys and gear**: sign out keys, tablets, radios, uniforms and tools to a person, and see who has what and the full history.
- **Menu price history**: every price change is recorded with the old price, the new price and the percentage.
- **Privacy requests**: download all of a customer's data, or erase them on request. Sales totals stay so the books still add up, and every request is logged.
- **Opening hours and closed days**: weekly hours and holidays show on the join page, and the join form is hidden on a closed day.
- **Staff quizzes**: multiple-choice quizzes with a pass mark. Staff take them on any terminal and managers see who passed.
- **Guest watch list**: "do not serve", "heads up" and note entries. The host sees a warning when a matching name or phone is typed into the waitlist.
- **Settings backup and restore**: download every setting as a file, and restore it with a preview of each change.
- **Organized settings**: Settings has category tabs (Business, Guests, Ordering, Payments, Kitchen and floor, Team), a search box, and only saves what changed.

## The cellar, the taps and the paperwork

- **Wine cellar**: every bottle by bin and vintage, what's open by the glass and for how long, and what's below par.
- **Draft beer**: what's on each tap line and how full it is from sales, and how many pours each kicked keg really gave.
- **Gas tanks**: log CO2 and propane swaps, see how long a tank lasts and when to order more.
- **Staff under 18**: daily and weekly hour limits and a latest finish time. The schedule warns you when a shift breaks them.
- **Standing orders**: the same weekly supplier order, made as a draft for you on its day.
- **Event sheets**: one printable page per private party or catering job, started from a room booking.
- **Manager on duty**: who's in charge for the open and the close, filled in from the schedule, shown on the lineup and the clock-in screen.
- **Fire and safety gear**: extinguishers, first-aid kits, the AED, eyewash and exit lights, each with a check interval and an expiry date. Staff tap Checked or report a problem; managers hear about problems and anything overdue or expiring.
- **Delivery app payouts**: paste each app's order report and enter the payouts as they land. It shows what each payout should have been, orders charged more than your agreed commission, refunds, and orders that haven't been paid out.
- **Staff survey**: once a month the clock-in screen asks three anonymous questions (you can change them), scored 1 to 5 with an optional comment. See the trend month by month; nothing shows until at least three people answer.
- **Restroom rounds**: a QR code on each restroom door; whoever checks it scans and types their PIN. See every check and the gaps longer than you want, and managers hear when one is badly overdue.
- **Rest between shifts**: the schedule warns when a close is followed by an open with too little rest (10 hours by default), with a page listing every short turnaround.
- **Tip credit check**: for staff paid below minimum wage, checks each week that wages plus tips reach minimum wage for every hour, and shows the top-up owed.
- **Recurring bills**: rent, loans, leases, insurance and subscriptions with due dates, a monthly total by kind, and reminders before anything not on autopay is due.
- **Storage map**: put every ingredient in an area and on a shelf, in the order you walk; the stock count follows that order.
- **Local events**: concerts, games and festivals nearby, with how sales compared with a normal day afterwards and what to expect from the next similar one.
- **Voids and comps**: pick a reason when voiding (optionally required) or comping, and see totals by person and by reason.
- **Timesheet sign-off**: each week the clock-in screen shows last week's shifts and asks "are these right?". Anything questioned shows on the Timesheet sign-off page, so a manager can fix it before payroll.
- **Open shifts**: post a shift with nobody on it; staff pick it up from the clock-in screen, first come first served, and it goes straight onto their schedule with the usual rest and under-18 warnings.
- **Staff handbook**: write your policies once; everyone signs each one on the clock-in screen, and changing a policy's text asks everyone to sign again. See who hasn't.
- **Leaving checklist**: when someone leaves, one list for future shifts, still clocked in, keys and uniforms back, final pay, the exit conversation and turning off their PIN.
- **Cooling log**: cooked food from 135°F to 70°F within 2 hours and to 41°F within 6, with a reminder when each temperature check is due and an alert if a batch misses its time.
- **Online reviews**: enter Google, Yelp and other reviews by hand, mark which you've answered, and see the rating by month and by site. Nothing is imported automatically.
- **High chairs and access**: note high chairs, boosters, wheelchair access and other needs on bookings and waiting parties, and get a warning when you'd need more than you own at once.
- **86 history**: everything that sold out, when, for how long and how often, with an estimate of the sales it cost.
- **Section history**: who worked which floor section and when, with orders, sales, tips and sales per hour for each section, each server's share of the best section, and a one-tap suggested rotation for the people on the clock.
- **Food cost: recipes vs counts**: what recipes say you used for what you sold, next to what stock counts found, with the unexplained cost per ingredient.
- **Price simulator**: try new menu prices and see estimated sales, revenue, food cost and profit, using how guests reacted to your own past price changes.
- **Purchase budget**: weekly food, drinks and supplies bills as a share of sales, with an owner alert when a week goes over.
- **Paid-outs**: sort drawer paid-outs by category, note who was paid and attach the receipt photo.
- **Paid time off**: hours earned per hours worked with a cap, time taken and adjustments, and the balance on the clock-in screen.
- **Product recalls**: log a recall, see if you have it in stock, record what was pulled, thrown out or sent back, and keep the record for inspectors.
- **House accounts**: charge orders to a business's tab with a credit limit, record payments and print or email a monthly statement.
- **Watch list today**: today's waitlist and bookings checked against the guest watch list, shown at the host stand.
- **Check-backs**: a phone nudge to the server a couple of minutes after their table's food is ready, and each server's check-back rate.
- **Booking waitlist**: on a full day, guests ask to be told when a time opens, and get a push and email the moment someone cancels.
- **Pest control log**: staff report sightings by area, managers log the pest company's visits, treatments and next due date, and print the record for an inspector.
- **Driver cash check-out**: each driver's cash from deliveries, less the cash tips they keep, plus their float, counted and settled at the end of the shift.
- **Comp allowance**: a monthly comp limit for each manager; past it the owner approves with their PIN.
- **Time-off blackouts**: block or flag time-off requests on holidays and big days, with a reason staff see when they ask.
- **Holiday pay**: days that pay time-and-a-half or a flat bonus, added to payroll and the Gusto and ADP files on their own.
- **Spend per guest**: average check per guest by time of day, weekday, server and week.
- **Delivery app prices**: a markup per app, single-item prices, what you keep after the app's cut and food cost, and a price list to download.
- **Set menus**: prix fixe and tasting menus with a choice per course and one price per guest, rung in by seat and fired by course.
- **Theme nights**: weekly nights like trivia on a shared calendar, with sales compared to a normal night.
- **Walkouts**: log a guest who left without paying from the open order, with camera and police notes, and see the section, server and hour where it happens.
- **Server cash-out**: count each server's cash at the end of the shift against the checkout numbers and record any over or short.
- **Overtime pre-approval**: staff ask ahead for extra hours; once a manager approves, they clock in that day without a manager PIN.
- **Employee discount**: an off-duty staff discount rung with the employee's own PIN, with a monthly dollar limit.
- **Catering equipment**: lend chafing dishes and dispensers to catering customers with a deposit and a return date.
- **Seasonal menu**: give a dish its season and it turns itself on and off every year.
- **New dishes**: a dish's first 30 days against the rest of its category, with remakes and food cost.
- **Health inspections**: scores, grades and violations from each visit, fixes, repeat violations and the re-inspection date.
- **Dormant gift cards**: balances nobody has used in a year or more, grouped by how long.
- **Attach rate**: the share of each server's checks with a dessert, drink or side.
- **Corkage and cake cutting**: charge per bottle brought in (with free bottles) and per guest for a cake, and waive it with a reason.
- **Container deposits and bag fees**: a deposit per can or bottle and a bag fee on takeout, added by themselves when a check is rung.
- **Pairings**: what goes with each dish, suggested on open orders, and how often it actually sells together.
- **Lost sales**: log what guests asked for that we could not sell, and see what the 86s and missing items cost.
- **Cash drop alerts**: a push to managers when the drawer goes over a set amount, and how long drops take.
- **Hiring**: applicants from first hello to hired, with notes, ratings, sources and their staff login made in one step.
- **Mystery shopper**: scorecards from each visit, the weakest area to coach and scores by server.
- **Shout-outs**: thank a teammate, they get a notification, and the month's most thanked are at the top.
- **Blind drawer counts**: staff count the drawer before they see what should be there, and a count history shows who is over or short.
- **Tip adjustments**: fix a card tip when the signed slip says something else, with the reason kept and odd changes flagged.
- **Merchandise**: shirts in sizes, hats and bottled sauce, each size with its own stock, kept off the kitchen screen.
- **Recipe history**: every recipe card change, who made it, and what it did to the plate cost.
- **Line cleaning**: log draft line cleanings and get a reminder when a line on tap is overdue.
- **Pay advances**: lend part of a paycheck early and take it back over the next paychecks.
- **Referral bonuses**: staff who refer a hire earn a bonus once the new person stays long enough.
- **Shadow shifts**: new hires work their first shifts beside a trainer, who rates them and signs off their training.
- **Interview scorecards**: the same questions for every applicant, scored 1 to 5, and compared side by side.
- **Fair schedule**: post the week ahead; later changes are logged with any predictability pay owed.
- **Pay rates**: every raise with the reason, and who is due a pay review.
- **Hours wanted**: staff set how many hours they want; managers get a warning when the schedule is outside it.
- **Alcohol service log**: cut-offs, refused sales, fake IDs and rides, signed by a manager.
- **No-shows**: repeat no-shows are flagged on Bookings and can be asked to call instead of booking online.
- **Donations**: track every request, approve or decline, and see whether donated gift cards come back.
- **Ingredient swaps**: when something runs out, everyone is told which dishes gain an allergen.
- **Utility meters**: weekly readings, use per day and per check, and spikes flagged.
- **Supplier contracts**: agreed prices, deliveries billed over them, and a warning before a contract ends.
- **Command Center from anywhere** (`/command/`): the owner's own site, separate from the staff and guest pages, with its own sign-in, home-screen app and offline shell. Owners and managers sign in with their own email and password on a phone or computer. Six areas: **Today** (what needs you, key numbers, Autopilot), **Sales**, **Menu** (switch products, online ordering, price rules), **Store** (live now and last night's close), **Autopilot** and **Setup**. The old addresses `/command`, `/admin`, `/owner` and `/dashboard` redirect to `/command/`.
  - **Autopilot:** every background task (reminders, auto-fire, tab sweep, alerts, clean-ups and the rest) is listed with what it does, when it last ran and whether it worked. The list lives in `server/src/autopilot-jobs.json` (and the same copy in `backend/internal/server/autopilot_jobs.json`); a task that isn't listed there won't start. Each task has a `scope`. **Platform jobs** look after BuzzHub itself (today: clearing unapproved device requests); the owner can switch them off or on here (kept across restarts) or run them now. **App automations** (every other task) work on a location's own guests, team and records, so each location's owner turns them on or off for that location in **Settings → Business → Automations** (owners only; managers and staff don't see it). The Command Center and Watchkeel only show their health and how many locations turned each one off. When this was added, a task that had been paused for everyone was turned off in each existing location instead, so nothing started running unasked.
  - **Watchkeel link:** set `WATCHKEEL_LINK_KEY` on the server (a long random value) and paste the same key into the BuzzHub card on your Watchkeel Command Center. Watchkeel then reads `GET /api/watchkeel/v1/status` (health, key numbers, what needs you, the Autopilot switches and what they did, no guest or staff details) and can switch platform jobs with `POST /api/watchkeel/v1/jobs/{key}` and `{"enabled": false}` or `{"run": true}`. Each job in `/status` carries `"scope": "platform"` or `"account"`, and app automations also `"accountsOff"` (how many locations turned it off); switching or running an app automation answers 409 `{"error":"Each account's administrator controls this in the app."}` and changes nothing. Without the variable these addresses don't exist (404).
  - The older read-only sales key (Security, back office) still works for Watchkeel cards set up before.
- **Watch alerts** (`/watch-alerts`): a push when today's sales are running well behind a normal day for that weekday, while there's still time to act; and owner alerts for unusually large orders, refunds or cash drawer differences, each with its own limit.
- **Prices and reviews** (`/price-desk`): plan a price change by % or amount for the whole menu, a category or chosen dishes, see the effect on sales and food cost before applying it, and undo a change. Also see your latest Google reviews (with a Google Places key), get a suggested reply, copy it and open Google to post it.
- **Command Center phone app** (`client/native-command`): Android and iPhone projects that open the live `/command/`.
- **Staff and guest watch** (`/watch-reports`): discounts, comps, voids and refunds per person, flagged when someone's rate is well above the team's; and how many first-time guests come back within 30, 60 and 90 days.

## Sidework, safety and the bar

- **Breakage**: log broken glasses and plates, see the monthly cost and what has dropped below par.
- **Linen service**: count each linen delivery against the invoice and see what is short and what to claim back.
- **Chemical safety**: every cleaning product with what to wear, first aid and its safety data sheet. Post the QR code and anyone can open it on their phone.
- **Fryer oil**: test strips, filtering and oil changes per fryer, with an alert when the oil is past your limit and the oil cost per week.
- **Break compliance**: long shifts with no break or a short one, by person.
- **Tastings**: the team scores new dishes before they go on the menu.
- **Bar inventory**: weigh open bottles to count the bar, then see what was poured, the pour cost and the gap against drinks sold.
- **Incident reports**: injuries, damage and break-ins with witnesses, photos and follow-up notes, ready to print for insurance.
- **Sidework**: opening, mid and closing jobs handed out in turn. Staff tick them off, including on the lock-screen time card.
- **Valet and coat check**: ticket numbers with a link for the guest. They tap "Bring my car" and staff see it straight away.

## Birthdays, downtime and wait quotes

- **Staff birthdays and anniversaries**: the next two weeks on the dashboard, and today's on the pre-shift lineup.
- **Equipment out of service**: mark the fryer down and the dishes that need it come off the menu by themselves. They come back when it's fixed. Each outage keeps its time, fix and cost.
- **Quoted versus actual wait**: record the wait the host told the party, then see how close the quotes were, by host, party size and hour.
- **Delivery problems**: note a short, damaged or wrong item on a delivery with a photo, email the supplier a credit request, and turn it into a credit on their bill.
- **Missed temperature checks**: get an alert when a fridge or freezer hasn't been checked for a set number of hours.
- **Lost and found photos** and the **guest card on the floor map** (visits, allergies, notes for the seated party).

## Shifts, lineup and kitchen cards

- **More on the lock-screen time card**: give away a shift, pick up someone else's, ask for time off (or withdraw it) and set the hours you can work, all with just your PIN. Today's lineup shows there too.
- **Pre-shift lineup**: managers write the day's notes, specials and focus. 86'd items, low stock, bookings and big parties fill in on their own, and you can see who has read it.
- **Floor sections**: name the parts of the room, pick their tables, and hand a section to a server with one tap.
- **Supplier prices**: what each supplier last charged for every ingredient, from received orders and quotes you type in, with the savings if you switched.
- **Driver mileage**: drivers log miles per day, or work them out from that day's deliveries. Paid back at a rate you set.
- **Recipe cards**: steps with a photo for each, notes and prep time. Scale any recipe to the batch size you need and see the food cost.
- **Menu engineering**: now on its own page, with a "what if I changed the price" calculator.

## Counter tools and the lock screen

- **Time card on the lock screen**: choose "Clock in or out" and type your PIN. Your own time card opens with clock in, break and clock out buttons, your hours today and this week, overtime, estimated pay, recent shifts, your schedule for the next two weeks, time off, gear you have signed out and quizzes to take. It closes by itself.
- **No Unlock button needed**: the PIN pad opens as soon as your PIN is in. It learns the PIN lengths used on each terminal.
- **Organized left menu**: pages are grouped into Front of house, Sell and pay, Kitchen, Menu and stock, Team, Guests and marketing, Money and reports, Upkeep and back office, and Admin. Each group folds away, and "Find a page" jumps to any page by name.
- **Auto-gratuity**: a set percentage is suggested for parties at or above a size you choose.
- **Card surcharge**: an optional fee on card payments (up to 3%), shown in the pay window and on the receipt. Check your state's rules before turning it on.
- **ID checks**: mark items such as alcohol, and the pay window asks staff to confirm the ID. Every check and refusal is logged.
- **Chargebacks**: log card disputes with the bank's reply deadline. Owners get an alert three days before it's due.
- **Settings history**: every settings change with who made it, the old and new value, and one-tap undo.
- **Tax-exempt sales**: a manager removes tax from an order with the guest's certificate number. Certificates can be saved on the customer.
- **Round-up for charity**: guests can round up their bill for a cause you name, with a monthly total.
- **Health inspection practice**: walk a standard checklist, mark each line OK, Fix or N/A, and keep a history of scores.
- **Receipt footer**: your return policy, Wi-Fi password or a thank-you at the bottom of every receipt.
- **Staff meals**: a free daily allowance per person and a discount on the rest, with a weekly report.

## Security

- **PINs**: 4–8 digits, hashed with bcrypt (cost 12), unique per person. Weak PINs (1234, 0000, repeated digits) are rejected.
- **Brute-force lockout**: 5 wrong PINs locks the terminal's IP for 30s, then 2m, 8m and 32m, capped at 1h. There's also a global rate limit on auth routes, and managers get a live alert for every wrong PIN.
- **Sessions**: signed JWT in an `httpOnly`, `SameSite=Strict` cookie (`Secure` in production) that expires after 12h. Changing a PIN or role, disabling a person, or "Sign out everywhere" kills their sessions on the next request.
- **CSRF**: every write must carry a custom `X-BuzzHub` header, on top of the SameSite cookies.
- **Roles**: staff < manager < owner, enforced on the server. Voids, discounts over 10%, menu, staff and settings need a manager or owner.
- **Server-side pricing**: the client sends item IDs and quantities only, and prices come from the database.
- **Validation**: every input is checked with zod. Helmet sets a strict CSP and security headers. JSON bodies are capped at 64 KB.
- **Guest links**: 144-bit random tokens. Guests only see their first name and their own status, and they can't reach any staff data.
- **First-run claim**: setup needs a one-time code printed to the server logs, so a fresh deploy can't be claimed by a stranger.
- **Customer accounts**: passwords are bcrypt-hashed, and a separate `SameSite=Lax` cookie that can never act as a staff session. 8 wrong passwords locks that email for 15 minutes, and a booking is checked against capacity in a write transaction so a slot can't be double-booked.
- **Uploads**: logos are re-encoded to PNG in the browser and checked by file signature on the server. SVG is never accepted, so a logo can't carry script.
- **Guest pre-orders**: prices come from the server, only items you mark as order-ahead can be ordered, quantities are capped per party size, and there's a rate limit.
- **Audit log**: every unlock, failed PIN, sale, void, buzz and settings change, with the person and IP address.

## Running the business

- **Kitchen screen**: tickets with timers that turn red when late, a chime for new tickets, full-screen mode and recall.
- **End-of-day report**: sales, discounts, tax, tips, payment methods, items, staff, refunds, labor, waits and the cash drawer, for any day in your own time zone. Export to CSV or print.
- **Cash drawer**: open with a float, record paid in and out, count by bill and coin, and see if it's over or short (managers get an alert at $5 or more).
- **Shifts**: clock in and out with your PIN on the lock screen, a weekly schedule, time-card fixes, hourly pay (owner only) and labor cost against sales.
- **Floor plan editor**: drag tables to match your room, pick round, square or bar shapes, resize them, use areas as tabs, and assign a server to each table.
- **Pay by phone**: guests scan the check, tip and pay by card, Apple Pay or Google Pay through Stripe Checkout. Set `STRIPE_SECRET_KEY`, and optionally `STRIPE_WEBHOOK_SECRET` with the webhook pointed at `/api/stripe/webhook`.
- **Multiple locations**: each location has its own database (waitlist, menu, team, customers, reports, door sign). Owners add locations, switch with one tap, and see every location live on "All locations". Terminals pick their location on the lock screen.

## Growth

- **Smart wait times** learn from the last 60 days of real seating, by party size and time of day.
- **Loyalty**: every N visits a customer earns a reward with a 6-digit code that staff redeem.
- **Feedback**: after the visit, guests get a rating request on their phone. Happy guests are sent to your review link. Unhappy ones only reach you, and 1–2 stars alert managers.

## Selling more

- **Menu options and add-ons**: required choices (cook temperature) and paid extras, on the register, kitchen tickets and customers' phones.
- **Online ordering** at `/order` for pickup or your own delivery (fee, minimum, area). Pay online with Stripe or pay at pickup. The customer's phone becomes the buzzer.
- **Table QR ordering**: guests order rounds, call their server, and see and split the check from the table.
- **Split checks**: evenly, by item, or "the rest", at the register or with each guest paying by phone.
- **Gift cards**: sell at the register or online at `/gift`, redeem with partial balances.
- **Inventory**: stock goes down with each sale, items turn off at zero, and you get a low-stock alert.
- **Promo codes and offers**: codes with rules, and offers sent by phone alert and email to customers who opted in. Each offer is tracked.
- **Bring your customer list**: add the customers from an old system in batches of 200 (`POST /api/staff/customers/import`, manager or owner; `dryRun` first shows who is new, already here or can't be used). It never changes a customer who is already here, sends nothing and makes no login; offers stay off unless a row says yes. When an added customer makes an account themselves, it starts clean with what they type.

## Running the team

- **Tip pool**: split by hours times points, paid by payroll or cash, with history.
- **Staffing forecast**: people needed per hour for the next 7 days, from your own sales plus free weather data, compared to the schedule.
- **Offline register**: sales made without internet are queued and sent automatically when it returns.

## Getting paid, for less

- One pay page with every method you turn on, cheapest for you listed first: Zelle (no fees), Venmo, cards through Square (including Apple Pay, Google Pay, Cash App Pay and Afterpay), PayPal and Venmo buttons, Cash App and PayPal.me. Stripe is optional.
- Card readers at the counter: Square Terminal or Stripe readers.
- Cash discount at the register, and a report of what each way of paying costs you.

## Pro tools

- Receipts by QR code, print or email, and a kitchen ticket print station.
- Booking deposits that come off the bill at check-in.
- Customer profiles (tags like allergies, notes, birthday, usual order) and automatic birthday, win-back and thank-you offers.
- Insights: a daily summary on the owner's phone, plus alerts for unusual voids, refunds, discounts or a slow kitchen.
- Purchasing: recipes, food cost per item, suppliers and purchase orders. Payroll export with overtime.
- Delivery drivers with live location on the customer's phone. Self-order kiosk. Spanish customer pages.

## Grow and run the business

- **Memberships:** monthly or yearly plans with a member discount and perks. Customers join online, and renewals come with a pay link.
- **Catering quotes and invoices:** customers accept online, then pay a deposit and the balance.
- **Wallet cards:** member and gift cards on the phone, with Google Wallet and Apple Wallet when set up.
- **Allergens and diets** on every item. Customers can filter by allergen, and allergies show on kitchen tickets. Menus are in Spanish too.
- **Accounting export** for QuickBooks Online and Xero.
- **One link page** for Instagram, Facebook, TikTok and Google, with tracking.
- **Team app:** availability, time off, shift swaps, and team performance stats.
- **Two-way messages** with guests on their buzzer.

## Round 7: run the floor and the back office
- **Lobby screen**: a TV shows order numbers being made and ready, plus the waitlist.
- **Add-on suggestions**: "Goes great with" picks from what customers order together, on the register, online and kiosk.
- **Referrals (optional, off until you turn it on)**: customers share a link; both get money off after the friend's first visit.
- **Unhappy guest recovery**: a low rating gets an apology and a single-use come-back code automatically.
- **Checklists and temperature logs**: opening, closing and cleaning lists; fridge and freezer logs with alerts and a printable inspection log.
- **Event tickets**: sell or give seats, QR tickets, check in at the door.
- **Menu sync**: owners send prices and details to other locations.
- **Bank deposits**: record deposits (or import Stripe/Square payouts) and see what matches sales.
- **Menu engineering**: stars, plowhorses, puzzles and dogs, with what to do about each.
- **Prep list**: tomorrow's prep from past sales, and ingredients you're short on.

## Round 8: sell smarter, run tighter
- **Happy hour pricing**: prices change on their own by day and time.
- **Combos**: meal deals with a set price and a choice for each part.
- **Customer display**: a second screen shows the order and lets the customer tap a tip.
- **Recipe cards and training**: step-by-step cards with photos on the kitchen screen; lessons with manager sign-off.
- **Supplier price watch**: alerts when an ingredient costs more, with the dishes that lost profit.
- **Daily specials**: on top of every menu, the lobby screen and the link page, for that day only.
- **Table timers**: long tables are outlined and managers are alerted; slow orders too.
- **Course firing**: hold mains until the server fires them.
- **Sales goals and contests**: a daily target on the register and staff leaderboards.

## Round 9: menus, kitchen and back office
- **Menu schedules**: brunch, lunch and dinner menus switch on their own.
- **Kitchen stations**: a bar screen sees drinks, the kitchen sees food; the order is ready when both are done.
- **Gift card bonuses**: buy $50, get a $10 bonus card, usable in the dates you choose.
- **Punch cards**: sell 10 coffees up front; used one at a time from the customer's account.
- **Scheduled orders**: customers order online for a later day and time.
- **Live labor**: labor against sales on the overview, with who could go home early.
- **Reservation timeline**: bookings by table, drag to move.
- **Waste tracker**: what's thrown out, why and what it cost.
- **Grab-and-go labels**: price, allergens, made-on and use-by dates.

## Round 10: owner tools
- **Order again**: past orders in the customer's account, reordered with one tap.
- **Tip-outs by role**: servers share a percent of sales or tips with bussers, bar and kitchen.
- **Calories**: from recipes or typed in, shown on customer menus.
- **Log book**: shift notes with must-read flags.
- **Equipment**: service schedules, warranties, vendor numbers, problems and repair costs.
- **Auto reorder**: supplier orders drafted when ingredients run low.
- **Member levels**: Silver and Gold by yearly spend, with automatic discounts.
- **Call server**: guests ask for their server, water or the check from the table QR page.
- **Weekly owner report**: every Monday by email and phone.
- **More languages**: French, Chinese and Vietnamese on customer pages.
- **Supplier bills**: what you owe, when it's due, partial payments, aging and CSV.

## Round 11: money in, money out
- **Pay by bank**: big invoices, catering, deposits and tickets paid from the customer's bank (Stripe ACH).
- **Dish photos** on customer menus.
- **Online catering orders** with lead time and deposit.
- **Auto-built schedules** from the forecast and availability.
- **Barcode stock counts** with a phone camera or scanner.
- **Cook timers** on kitchen tickets.
- **Supplier price comparison** with savings and one-tap switch.
- **Supplier bills in the QuickBooks/Xero export.**
- **Review themes**: what guests praise and complain about.
- **Safe log (optional)** with two-person counts.

## Round 24: hardware polish

- **Printer lights** on the server station and every area screen (green, or red and blinking with the problem) from `GET /api/print/status`.
- **Reprint** kitchen tickets and **bag stickers** from the Orders page (`/staff/orders/:id/print-tickets`, `/print-sticker`).
- **Backup printers** (`printers.backup_id`): jobs go to the backup when a printer's helper is offline, and failed jobs (3 tries) are re-sent there.
- **Bag stickers** (job kind `sticker`) print automatically when the packing screen bags an order: name, number, shelf, pickup/delivery, items, allergies.
- **QR codes on printed receipts** (`receipt_qr`) link to the receipt page, which offers rewards sign-up and rating. ESC/POS QR (GS ( k) in both encoders.
- **No sale** button on the Register and Cash drawer pages opens the drawer through drawer-kick printers; needs a manager (approval action `nosale`), logged, owners alerted (`/staff/drawer/no-sales`).
- **Barcode scanners** (USB, Bluetooth, wireless; keyboard mode): scans anywhere in the command center open member profiles, show gift card balances, open stock counts or event tickets (`GET /api/staff/scan`). Test box on Devices.
- **Bump bar keys** set on Devices (`bumpbar_keys`, sent to area screens as `bumpKeys`).
- **End-of-day print** (`eod_print`, `eod_print_hour`, or "Print end of day now"): sales, discounts, tax, tips, refunds, voids, payment methods, hours, sales per hour, best sellers.
- **Idle customer display** (`display_idle`): specials, deals and dish photos (or best sellers) rotate when nobody is paying (`GET /api/display/idle`).

## Round 23: printers, devices and the guest at the table

**Printers and devices** (new `Devices` page, managers):
- **Print helpers** pass jobs from the cloud server to printers at the business. Two kinds, both free:
  - **Chrome page** (`/print-agent`, paired by link): USB printers via Web Serial, **Bluetooth LE** thermal printers via Web Bluetooth, or the computer's normal print dialog (`--kiosk-printing` for silent printing). Works in Chrome/Edge on Windows, Mac, Linux, ChromeOS and Android. iPhone/iPad browsers can't reach USB/Bluetooth printers.
  - **Helper program** (`tools/print-agent.mjs`, Node 18+, no packages; download from Devices): **Wi-Fi/Ethernet** ESC/POS printers on port 9100, and USB or paired classic-Bluetooth printers by device path (`/dev/usb/lp0`, `/dev/rfcomm0`, `\\.\COM3`). Good on a Raspberry Pi.
- **Printers** are set per helper with paper width (58/80 mm), copies, auto-cut, cash-drawer kick, and which jobs they take: kitchen tickets (per area), receipts, allergy slips, labels, checkouts, reports.
- Kitchen tickets print **automatically** on each area's printer when an order goes in or a course fires (`print_tickets_auto`), with table, seat names, allergies, rush/VIP.
- Every print button tries a connected printer first and falls back to the browser print box: receipts (cash receipts open the drawer), allergy slips, prep labels, server/driver checkouts, reports and label sheets.
- Jobs are queued (`print_jobs`) with retries; failures alert staff; Devices shows helper status, printer status, recent prints and "Try again". The page also lists every other paired screen type.
- API: `POST /api/print`, `GET /api/print/routes`, `/api/staff/printers*`, `/api/staff/print-agents*`, helper side `/api/print/agent`, `/api/print/jobs?wait=1`, `/api/print/jobs/:id/result` (header `X-Print`).

**The 10 ideas**: seat history on the station; allergy hand-off on the runner screen (`/staff/allergy-handoffs` log); saved table combos (Settings) that join when a booked party is seated; ask for a tip on the guest screen and charge the card reader from the check; prep labels with use-by dates (`prep_labels`); prep forecast lowered for dishes that keep getting thrown out (`prep_learn`); driver checkout on My shifts; remake alerts (`remake_alerts`, `remake_alert_count`); VIP arrival banner with a profile card; course pacing that learns by party size.

## Round 22: names, slips and nudges

- **Seat names** on the seat map (`seat_allergies.name`, `PUT /api/staff/tables/:id/seat-name`, `order_items.seat_name`); shown on area screens, the runner screen and split checks.
- **Allergy slip**: expo, runner and all-areas screens print a big allergy slip for tickets with an allergy (`printing-slip` print mode).
- **Join tables for big parties** (`auto_join_tables`): seating a party bigger than the table joins the nearest empty tables in the same section.
- **Check on the guest screen**: the check (by seat) goes to the paired customer display from the station.
- **Prep by service** (`prep_split_hour`): the prep list shows before/after amounts from the last 8 same weekdays.
- **Leftover rollover** (`leftover_rollover`): leftovers of dishes with a shelf life become tomorrow's on-hand instead of waste.
- **Tip on the signature screen**: drivers' signature box offers 10/15/20%; tips on already-paid deliveries are added to the order.
- **Recall reasons**: bringing a ticket back asks why; reasons show in the remakes report.
- **VIP arrival alert** (`vip_arrival_alert`): members and top guests trigger a toast and push to the team when they arrive.
- **Fire reminders** (`fire_reminders`): the table's server gets a push when the next course is due and hasn't been fired.

## Round 21: tables, seats and proof

- **Join tables**: Join on the station moves another table's open checks onto this one; its seats continue the numbering (`tables.joined_to`, `POST /api/staff/tables/:id/join|unjoin`).
- **Seat allergies**: mark an allergy on a seat; that seat's dishes get `ALLERGY …` on the ticket and the order's allergy note, so the allergy check applies (`seat_allergies`, cleared when the table is no longer seated).
- **Split by seat** on the check: each seat pays its own dishes (cash or card); shared dishes stay for the last payer (`GET /api/staff/bills/:id/seats`).
- **Your usual**: the station shows each server's 8 most-rung dishes for one-tap adding (`GET /api/staff/me/top-items`).
- **Leftovers at close** on the Prep list log what's left as over-prep waste, once per dish per day (`prep_leftovers`, `POST /api/kds/leftovers`, shared `h.logWaste`).
- **Pay ahead for a pre-order** (`booking_preorder_pay`): pay kind `preorder`; the paid amount is credited on the held order at check-in.
- **Proof on receipts**: delivery photo and signature show on the receipt page (`/api/r/:token/proof/photo|signature`), and the receipt is emailed after delivery when there's proof and an email.
- **Recent** on area screens lists the last 20 finished tickets (16 hours) to bring one back (`GET /api/kds/done-list`).
- **Auto-VIP** (`auto_vip`, `auto_vip_members`, `auto_vip_spend_cents`): a 15-second sweep marks members' and top guests' open tickets VIP.
- **Course pacing hints**: the Fire button shows how long ago the last course landed against the usual gap (median of the last 30 days, else `pace_default_minutes`) and lights up when it's time.

## Round 20: station speed, kitchen visibility

- **Seat map** on the server station: tap seats on a drawing of the table (round or rectangular, from the floor plan).
- **Move a table**: move open checks, the party and the open bill to another table and/or hand them to another server (`POST /api/staff/tables/:id/transfer`, `GET /api/staff/servers-on`).
- **Rush from expo**: expo and all-areas screens can rush or un-rush a ticket.
- **Kitchen colours**: each area screen cycles Standard, High contrast, and Colour-safe (blue/orange plus written LATE/SOON tags).
- **Prep par levels** (Settings, in the courses/deliveries panel): the prep list asks for the bigger of par and forecast, minus what's counted on hand (`menu_items.prep_par`, `prep_counts`, `POST /api/kds/prep-count`).
- **Delivery signature** for orders at or above `delivery_signature_cents` (`delivery_signatures`, `POST /api/staff/orders/:id/signature`). Mark delivered is refused with `needsSignature` until it's signed.
- **Pre-order reminders**: the day before a booking (from `preorder_reminder_hour`), guests without a pre-order get a push/email nudge (`bookings.preorder_reminded`).
- **Station keyboard shortcuts**: 1–9 seat, 0 share, H hold, F fire, R rush, V VIP, Enter send, Esc clear, C check, ? help.
- Fix: the staff Bookings list failed when a booking had no pre-order (round 19).

## Round 19: the server station

- **Server station (/pad, was "Order pad")** is now a workstation layout: tables and the waitlist on the left, the menu in the middle, the new round on the right. It stacks on narrower screens.
- **Fire the next course** from the station: one button per held course on the selected table (`POST /api/staff/tables/:id/fire-course`, `GET /api/staff/tables/:id/held`).
- **Host from the station**: add a party, buzz them, seat them at the selected table.
- **Rush and VIP tickets**: pick Normal, Rush or VIP before sending. Kitchen screens sort these to the top with a chip (`orders.priority`, `POST /api/staff/orders/:id/priority`, `POST /api/kds/priority`).
- **Big text** button on kitchen screens (saved per screen).
- **Prep batch recipes**: the Prep list shows the ingredient totals for each batch, from the dish's recipe.
- **Delivery photo**: drivers take a drop-off photo in the Deliver window; the customer sees it on their buzzer page (`delivery_photos`, `POST /api/staff/orders/:id/drop-photo`, `GET /api/g/:token/drop-photo`).
- **Order ahead with a booking** (Settings > Bookings): guests pick dishes from their account; it becomes a held order at check-in and fires when seated (`bookings.preorder`, `PUT /api/c/bookings/:id/preorder`). Staff see it on Bookings.
- **Same again** on the table QR page re-adds the last round, per tab member when on a tab (`GET /api/t/:token/last-round`).
- **Gift cards and member perks on a table check** (`POST /api/staff/bills/:id/gift`, `POST /api/staff/bills/:id/member`, `GET /api/staff/customer-find`).
- **Server checkout** on My shifts: sales, cash taken, card and cash tips, tip-outs, cash to hand in. Managers see everyone's (`GET /api/staff/me/checkout`, `GET /api/staff/checkouts`).

## Round 18: table to till
- **Split a tab** with friends.
- **My tables** and **pay at the table** on the order pad.
- **Kitchen screens keep working offline.**
- **Table timeline** on expo and the floor.
- **Prep log** that feeds Use first.
- **Delivery route order** with a Google Maps link.
- **"Running late"** for bookings.
- **Server coaching.**
- **Expo photo check.**

## Round 17: front to back
- **Order pad** for servers, by seat.
- **Auto-fire courses.**
- **Ingredient 86** across every dish that uses it.
- **Prep lists per area.**
- **Runner screen** by table and seat.
- **Late-ticket make-goods.**
- **Shelf numbers on the lobby screen.**
- **Delivery batching.**
- **Bar tabs** from the table QR code.
- **Area staffing alerts.**

## Round 16: every seat, shelf and second
- **Seat numbers** on tickets.
- **Pass timer** for food waiting to go out.
- **Messages between kitchen screens.**
- **Batch timers** with alarms.
- **Online pickup slots** with a per-slot limit.
- **Pickup shelves** shown to customers.
- **"On my way"** with live ETA for curbside.
- **Who made it**: speed and remakes per cook.
- **Rate each dish** in guest feedback.
- **Schedules by area.**

## Round 15: the line runs itself
- **Print at each area**, **recipe cards** and **86** right on the area screens.
- **Remakes** with reasons and their cost.
- **Temperature logs** on area screens.
- **Smart pickup times** from the live kitchen speed.
- **Rush mode**: pushes pickup times back, then pauses online orders, automatically or by hand.
- **Shift pulse** at clock-out.
- **Labor by area.**
- **Tip-out at clock-out.**

## Round 14: a faster, safer kitchen
- **Bump bars and keyboard keys** on area screens.
- **Curbside "I'm here"** with car details on the packing screen.
- **Allergy check** before an order can be completed.
- **Kitchen speed report.**
- **Talking tickets** (optional, per screen).
- **Event menus** for private rooms, sent to the kitchen on time.
- **Break planner.**
- **Declared cash tips** in the payroll files.
- **Opening and closing lists** on each area's screen.
- **Ticket pacing** so every area finishes together.

## Round 13: every area gets a screen
- **Kitchen area screens**: one tablet per area (grill, fryer, bar…), an expo screen that completes orders, and a packing screen for to-go.
- **All-day counts** on every kitchen screen.
- **Menu board TV** with live specials and happy-hour prices.
- **Overtime guard** with manager approval at the time clock.
- **Phone clock-in only at work** (optional).
- **Photo at clock-in** (optional).
- **Shift handoff notes.**
- **Gusto and ADP payroll files.**
- **Use-first stock** with use-by dates.
- **Table turn report.**
- **Private room bookings** with minimum spend and deposits.

## Round 12: the clock and the back office
- **Time clock screen**: a big clock and PIN pad on any tablet for clocking in, out and breaks, with who's on.
- **Who's on** everywhere: dashboard, shifts, top bar, plus each person's own time card.
- **Allergen chart**, printable and online for guests.
- **Seating rotation**: who to seat next.
- **Supplier credits** for short or damaged deliveries.
- **Sales tax report** with CSV.
- **Stock transfers** between locations.
- **Staff certificates** with expiry reminders.
- **Cash flow forecast.**
- **Delivery zones** drawn on a map, each with its own fee and minimum.
- **Catering follow-up** emails with ratings.
- Fixed: windows flickering while open.

## More security

- **Two-step sign-in** (authenticator app codes) for owners and managers, with 8 recovery codes. Secrets are encrypted at rest.
- **Approved devices only**: new tablets need the owner's approval, using a code, before anyone can sign in on them.
- **Manager approval** by PIN for voids, discounts over 10%, refunds and closing the drawer. Every approval is logged with who approved it.
- **Security alerts on the owner's phone**: repeated wrong PINs, new devices, big voids and refunds, drawer variance and recovery code use.
- Sessions, approvals and two-step trust are all bound to one location.

## Stack

Node + Express + Socket.IO + SQLite (better-sqlite3) on the server. React + Vite on the client, with [GSAP](https://github.com/greensock/GSAP) for motion, [Lenis](https://github.com/darkroomengineering/lenis) for smooth scrolling, and components from [React Bits](https://github.com/DavidHDev/react-bits) (Aurora, SplitText, ShinyText, SpotlightCard, ClickSpark, StarBorder; MIT + Commons Clause, see `client/src/bits/LICENSE-react-bits.md`).

## Run locally

```bash
npm install          # installs server + client
npm run build        # builds the client
npm start            # http://localhost:8080
```

Watch the logs for the **setup code**, open the app and create the owner PIN.

For development, run `npm run dev:server` (port 8080) and `npm run dev:client` (Vite on 5173, which proxies the API).

## Deploy on Railway

1. Create a service from this repo. `railway.json` sets the build and start commands and a `/healthz` health check.
2. Add a **volume** mounted at `/data` and set `DATA_DIR=/data`. Without it, data is lost on every deploy.
3. Set `JWT_SECRET` (64 random characters) and, optionally, `SETUP_CODE` and `WATCHKEEL_LINK_KEY` (links the Command Center to Watchkeel). For a client system also set the three licence settings below (`WATCHKEEL_URL`, `WATCHKEEL_LICENSE_KEY`, `WATCHKEEL_LICENSE_PUBKEY`).
4. Generate a domain and set `PUBLIC_URL` to it so QR codes point to the right place.
5. Open the deploy logs, copy the setup code and finish setup in the browser.

### Watchkeel licence

Every BuzzHub built from this template checks its licence with Watchkeel at start-up and once a day at a random minute (`server/src/license.js`). Set these three on the service at launch (Watchkeel's Launch Studio gives them; for an older system: Watchkeel → Clients → Licenses → the client → *Show the licence settings*):

| Variable | What it is |
| --- | --- |
| `WATCHKEEL_URL` | Watchkeel's address, e.g. `https://watchkeel.shop` |
| `WATCHKEEL_LICENSE_KEY` | This system's licence key (`wkl_…`). Secret. If it isn't set, `WATCHKEEL_LINK_KEY` is sent instead. |
| `WATCHKEEL_LICENSE_PUBKEY` | Watchkeel's Ed25519 public key (base64). Answers not signed with it are ignored. |

With no licence key and no link key, nothing is checked and BuzzHub works exactly as before. The check also stays off until `WATCHKEEL_URL` and a valid public key are set. The last signed answer is kept in `DATA_DIR/.watchkeel-license.json` (on the volume) and trusted until it expires; after that, or if Watchkeel has never answered, the system runs normally. If Watchkeel can't be reached or answers with an error, nothing changes.

What each mode does:

- **Full**: normal. A warning from Watchkeel (an overdue invoice, updates ended) shows as a line at the top of the staff pages and the Command Center, never to guests.
- **Read-only**: staff and guests can still see everything, staff can sign in and out and download reports and exports, and the lock-screen time card can still be looked at. Anything that adds, changes or deletes (any non-GET API request except sign-in, sign-out, switching location and the licence re-check) is refused with HTTP 423 and Watchkeel's reason, which staff also see as a banner. Autopilot's background jobs pause. Payment webhooks from Stripe and Square are still recorded, since that money has already been taken.
- **Suspended**: the guest pages (buzzer, check-in, online ordering, pay pages, kiosk, screens and the rest) show a plain page with the reason (HTTP 503). The staff app still opens: staff can sign in, look around and export their data; changes are refused as in read-only.
- Handed-over systems are always full; when their updates have lapsed, staff just see the warning.

Managers see the licence (state, holder, last checked, updates until) under Settings → Business → Licence, with a **Check now** button.

Optional email alerts: set `SMTP_HOST` (e.g. smtp.gmail.com), `SMTP_PORT` (587), `SMTP_USER`, `SMTP_PASS` (a Gmail app password) and optionally `SMTP_FROM`. Web Push keys are generated automatically and stored on the volume; you can pin them with `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY`.

## Command Center phone app

`client/native-command` is a native Android and iPhone app (Capacitor) for the phone Command Center, like the owner's other apps have. It doesn't bundle a copy of the site: it opens the live page at `https://buzzhub-web-production.up.railway.app/command/`, so it always runs the latest deploy and keeps the sign-in cookie. Without internet it shows a short "needs a connection" page. App id `com.buzzhub.command`, name "BuzzHub Command".

- **Android:** open `client/native-command/android` in Android Studio, then Build → Build APK(s). Or from `client/` run `npm run command:android` (installs, syncs and opens Android Studio).
- **iPhone:** from `client/` run `npm run command:ios` on a Mac and build in Xcode (Swift Package Manager, no CocoaPods).
- After changing `client/native-command/capacitor.config.json` (for example a new domain), run `npm run command:sync`.

## Limits worth knowing

- iPhones only deliver web notifications to pages added to the Home Screen (iOS 16.4+), and websites can't vibrate on iOS. Guests who skip that step still get the alarm, flash and on-screen alert while the page is open.
- There's no password reset by email unless SMTP is configured. Staff can see customers under Bookings → Customers.
- Card payments at the counter are recorded, not processed. Run cards on your existing terminal. Online, table and phone payments go through Stripe once you add your Stripe key.
- SQLite on one volume means one server instance. That's plenty for a single location.
